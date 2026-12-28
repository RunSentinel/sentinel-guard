import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { stringify } from 'yaml'
import { killOnStop, programsIn, runProgram, suspectsIn, treeOf } from './kill-tree.mjs'
import { loadConfig } from './policy.mjs'
import { serve } from './server.mjs'
import { wrap } from './wrap.mjs'

const config = { ...loadConfig(await readFile(new URL('shift.yaml', import.meta.url), 'utf8')), port: 0 }
const windows = process.platform === 'win32'

function running(pid) {
  try { return process.kill(pid, 0) } catch { return false }
}

async function until(done) {
  const deadline = Date.now() + 8000
  while (!done()) {
    assert.ok(Date.now() < deadline, 'Took too long')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

// Unrelated programs on this computer can be suspects on Windows, so this keeps only ours and what could not be checked.
async function left(app, pid) {
  return (await app.vault.stopped()).filter(item => !item.pid || item.pid === pid)
}

async function fixture(t) {
  const dir = await mkdtemp(join(import.meta.dirname, '.tree-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  // Ends by itself, so that a failing test leaves nothing behind.
  await writeFile(join(dir, 'tool.mjs'), "import { writeFileSync } from 'node:fs'; process.chdir(import.meta.dirname); writeFileSync('pid', String(process.pid)); if (process.env.NOISY) console.log('x'.repeat(5000)); setTimeout(() => {}, 15000)")
  // Through a shell, because Windows already ends the children of a Node program with it.
  const script = join(dir, windows ? 'tool.cmd' : 'tool.sh')
  await writeFile(script, windows
    ? `@"${process.execPath}" "%~dp0tool.mjs"\r\n`
    : `"${process.execPath}" "$(dirname "$0")/tool.mjs"\ntrue\n`)
  const viaShell = windows ? [process.env.ComSpec, '/d', '/c', script] : ['/bin/sh', script]
  return { dir, viaShell, tool: () => existsSync(join(dir, 'pid')) && Number(readFileSync(join(dir, 'pid'), 'utf8')) }
}

test('finds the first program and everything below it in ps output, parents first', () => {
  // The header, other programs, an ended one (Z) and a child listed before its parent.
  const output = `  PID  PPID STAT
    1     0 Ss
   40    30 S
   10     1 S+
   20    10 S+
   21    10 Z+
   30    20 R
   11     1 S
  100    11 S
`
  assert.deepEqual(treeOf(output, 10), [10, 20, 30, 40])
  assert.deepEqual(treeOf(output, 21), [])
  assert.deepEqual(treeOf(output, 99), [])
})

test('after a kill, only a program with a broken chain of parents that started after the agent is a suspect', () => {
  const at = 1000
  const programs = Object.entries({
    // pid: [parent, start, name]
    4: [0, 0, 'System'], 50: [40, 10, 'explorer.exe'], 60: [50, 900, 'sentinel'],
    61: [60, 1500, 'powershell.exe'], // Sentinel's own list
    70: [71, 1100, 'bash.exe'], 72: [70, 1200, 'npm'], 73: [72, 1300, 'node.exe'], // Git Bash's helper 71 has ended
    80: [81, 1400, 'leaf.exe'], 81: [50, 1450, 'notepad.exe'], // 81 was the agent's, and is now a younger program
    90: [50, 1600, 'chrome.exe'], 91: [90, 1610, 'chrome.exe'], // opened by a person
    95: [96, 999, 'old.exe'], 97: [95, 1700, 'new.exe'], // the parent is gone, but it is older than the agent
    98: [99, 1800, 'a'], 99: [98, 1800, 'b'] // never seen, but it must not hang
  }).map(([pid, [parent, at, name]]) => ({ pid: Number(pid), parent, at, name }))
  assert.deepEqual(suspectsIn(programs, at, 60).map(({ pid }) => pid), [80, 73, 72, 70])
  // Sentinel's own parent may be gone, for example when it was started from Git Bash.
  assert.deepEqual(suspectsIn([{ pid: 60, parent: 59, at: 1000 }, { pid: 61, parent: 60, at: 1500 }], at, 60), [])
  // Without a start time (0) nobody knows whether it is older. Windows' own first program is.
  assert.deepEqual(suspectsIn([{ pid: 4, parent: 0, at: 0 }, { pid: 9, parent: 4, at: 1500 }, { pid: 70, parent: 71, at: 0 }], at, 60)
    .map(({ pid }) => pid), [70])
})

test('a list of programs without a believable start time for Sentinel itself is unreadable', () => {
  const list = at => `4 0 0 System\r\n${process.pid} 4 ${at} node.exe\r\n`
  const started = Math.round(performance.timeOrigin)
  assert.deepEqual(programsIn(list(started))[1], { pid: process.pid, parent: 4, at: started, name: 'node.exe' })
  // 0 for every program is what PowerShell gives where a company's policy restricts it.
  for (const at of [0, started - 3600000, started + 3600000]) assert.throws(() => programsIn(list(at)), /Incomplete list/)
  assert.throws(() => programsIn('4 0 0 System\r\n'), /Incomplete list/)
})

for (const way of ['the local page', 'Ctrl+C']) {
  test('wrap ends what the command had started, stopped by ' + way, async t => {
    const { dir, tool, viaShell } = await fixture(t)
    await writeFile(join(dir, 'shift.yaml'), stringify(config))
    // Windows cannot send SIGINT to another program, so the program emits it when told to.
    const child = spawn(process.execPath, ['-e', `
      process.once('message', () => { process.disconnect(); process.emit('SIGINT', 'SIGINT') })
      import(require('node:url').pathToFileURL(process.argv[1]).href)
    `, join(import.meta.dirname, 'sentinel.mjs'), 'wrap', '--mock', '--', ...viaShell], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const exited = once(child, 'exit')
    let output = ''
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { output += data })
    await until(tool)
    if (way === 'Ctrl+C') child.send('stop')
    else {
      const [, origin, token] = /Mission Control (\S+)\/#(\S+)/.exec(output)
      const post = (path, body, cookie = '') => fetch(origin + path, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sentinel': '1', cookie }, body: JSON.stringify(body) })
      const login = await post('/session', { token })
      assert.equal((await post('/admin', { action: 'kill' }, login.headers.get('set-cookie').split(';')[0])).status, 200)
      child.disconnect()
    }
    const [code] = await exited
    assert.equal(running(tool()), false, output)
    assert.equal(code, way === 'Ctrl+C' ? 130 : 137)
    assert.doesNotMatch(output, new RegExp(`Could not make sure|\\(${tool()}\\)`))
  })
}

test('a stop ends what the launched worker had started', async t => {
  const { dir, tool, viaShell } = await fixture(t)
  const app = await serve({ ...config, root: dir, launch: viaShell }, { mock: true })
  t.after(app.close)
  await until(tool)
  app.vault.admin({ action: 'agent', op: 'kill', agent: app.vault.primary.name })
  await until(() => !running(tool()))
  app.vault.stop()
  assert.deepEqual(await left(app, tool()), [])
})

test('without the tool for the tree the first program still ends, and the terminal and the cloud are told', async t => {
  const { dir } = await fixture(t)
  const variable = windows ? 'SystemRoot' : 'PATH'
  const before = process.env[variable]
  const { exitCode } = process
  const errors = t.mock.method(console, 'error', () => {})
  t.mock.method(console, 'log', () => {})
  const exit = t.mock.method(process, 'exit', () => {})
  t.after(() => { process.env[variable] = before; process.exitCode = exitCode })
  const uploaded = []
  const acks = []
  let shift
  await wrap({ ...config, root: dir }, {
    mock: true,
    cloudConfig: { url: 'http://127.0.0.1:1', token: 'snt_cloud_' + 'a'.repeat(40), pollSeconds: 1 },
    cloudFetchImpl: async (url, { body }) => {
      const data = body ? JSON.parse(body) : {}
      if (url.endsWith('/shifts/sync')) shift = data.external_shift_id
      if (url.endsWith('/events')) uploaded.push(...data.events)
      if (url.endsWith('/ack')) acks.push(data)
      const kill = shift && !acks.length && existsSync(join(dir, 'pid'))
      if (kill) process.env[variable] = dir
      return Response.json(url.endsWith('/heartbeat')
        ? { broker_id: 1, commands: kill ? [{ id: 1, command_type: 'kill_shift', payload: { external_shift_id: shift } }] : [] }
        : { id: 1 })
    }
  }, [process.execPath, 'tool.mjs'])
  assert.equal(running(Number(await readFile(join(dir, 'pid'), 'utf8'))), false)
  assert.match(errors.mock.calls.map(call => call.arguments[0]).join('\n'), /may still run/)
  assert.ok(uploaded.some(event => event.type === 'warning' && /may still run/.test(event.detail)))
  assert.equal(acks[0]?.outcome, 'failed')
  assert.match(acks[0].detail, /May still run: programs started by node/)
  await until(() => exit.mock.callCount() > 1)
})

test('a kill ends what an approved command had started', async t => {
  const { dir, tool, viaShell } = await fixture(t)
  const app = await serve({ ...config, root: dir, commands: { deploy: viaShell },
    rules: [{ kind: 'shell', match: 'deploy', effect: 'ASK' }] }, { mock: true })
  t.after(app.close)
  const answer = fetch(app.origin + '/action', { method: 'POST', body: JSON.stringify({ kind: 'shell', command: 'deploy' }),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + app.agent } })
  await until(() => app.vault.pending.size)
  app.vault.admin({ action: 'approve', id: [...app.vault.pending.values()][0].id })
  await until(tool)
  app.vault.stop()
  assert.deepEqual(await left(app, tool()), [])
  assert.equal(running(tool()), false)
  assert.equal((await answer).ok, false)
})

// The shell that starts the tool ends at once, so nothing leads from this program to the tool any more.
async function leaky(t) {
  const { dir, tool, viaShell } = await fixture(t)
  await writeFile(join(dir, 'agent.mjs'), `import { spawn } from 'node:child_process'
    spawn(process.argv[2], ['/d', '/c', 'start', '/b', process.argv[2], '/d', '/c', process.argv[3]], { stdio: 'ignore' }); setTimeout(() => {}, 15000)`)
  return { dir, tool, launch: [process.execPath, 'agent.mjs', viaShell[0], viaShell.at(-1)] }
}

test('on Windows a kill names a program that got away, and leaves it alone', { skip: !windows }, async t => {
  const { dir, tool, launch } = await leaky(t)
  const errors = t.mock.method(console, 'error', () => {})
  const app = await serve({ ...config, root: dir, launch }, { mock: true })
  await until(tool)
  await new Promise(resolve => setTimeout(resolve, 300))
  app.vault.stop()
  const found = await left(app, tool())
  const alive = running(tool())
  if (alive) process.kill(tool())
  app.close()
  assert.equal(alive, true)
  assert.deepEqual(found.map(({ name }) => name), ['node.exe'])
  assert.match(errors.mock.calls.map(call => call.arguments[0]).join(), /May still run after the stop of node.*can't tell/)
})

test('on Windows a later kill names what a command left at its time limit, as long as it runs', { skip: !windows }, async t => {
  const { dir, tool, launch: [program, ...args] } = await leaky(t)
  const errors = t.mock.method(console, 'error', () => {})
  const app = await serve({ ...config, db: join(dir, 'v.db') }, { mock: true })
  const { vault } = app
  try {
    const timedOut = async () => {
      await rm(join(dir, 'pid'), { force: true })
      await assert.rejects(runProgram(program, args, { cwd: dir, timeout: 1500, maxBuffer: 1000 }, { vault, member: vault.primary }), /limit exceeded/)
      assert.ok(running(tool()))
      // The answer did not wait for the look at the running programs.
      assert.equal(await Promise.race([...vault.primary.stops, new Promise(resolve => setImmediate(resolve, 'looking'))]), 'looking')
    }
    await timedOut()
    assert.equal((await left(app, tool())).length, 1)
    assert.match(errors.mock.calls.map(call => call.arguments[0]).join(), /May still run after the stop of node/)
    assert.equal(allStopped(join(dir, 'v.db')), 0)
    process.kill(tool())
    await until(() => !running(tool()))
    const others = await vault.stopped()
    assert.deepEqual(others.filter(({ pid }) => pid === tool()), [])
    assert.equal(allStopped(join(dir, 'v.db')), Number(!others.length))
    // A kill that comes during the look waits for it.
    await timedOut()
    vault.stop()
    assert.equal((await left(app, tool())).length, 1)
  } finally {
    if (tool() && running(tool())) process.kill(tool())
    app.close()
  }
})

test('on Windows a later kill names what a program that got away has started since', { skip: !windows }, async t => {
  const { dir, tool, launch: [program, ...args] } = await leaky(t)
  // Gets away at the time limit, waits to be told, leaves the tool behind and ends.
  await writeFile(join(dir, 'wait.mjs'), `import { spawn } from 'node:child_process'; import { existsSync, writeFileSync } from 'node:fs'
    process.chdir(import.meta.dirname); writeFileSync('waiting', ''); setTimeout(() => process.exit(), 15000)
    setInterval(() => { if (existsSync('go')) { spawn(process.execPath, ['tool.mjs'], { detached: true, stdio: 'ignore' }).unref(); process.exit() } }, 20)`)
  await writeFile(join(dir, 'tool.cmd'), `@"${process.execPath}" "%~dp0wait.mjs"\r\n`)
  t.mock.method(console, 'error', () => {})
  const app = await serve({ ...config, db: join(dir, 'v.db') }, { mock: true })
  const { vault } = app
  try {
    await assert.rejects(runProgram(program, args, { cwd: dir, timeout: 1500, maxBuffer: 1000 }, { vault, member: vault.primary }), /limit exceeded/)
    assert.ok(existsSync(join(dir, 'waiting')))
    const first = (await Promise.all(vault.primary.stops)).flat()
    assert.ok(first.some(({ name }) => name === 'cmd.exe'))
    assert.equal(tool(), false)
    await writeFile(join(dir, 'go'), '')
    await until(() => tool() && !first.some(({ pid }) => running(pid)))
    vault.stop()
    assert.deepEqual((await left(app, tool())).map(({ name }) => name), ['node.exe'])
    process.kill(tool())
    await until(() => !running(tool()))
    const others = await vault.stopped()
    assert.deepEqual(others.filter(({ pid }) => pid === tool()), [])
    assert.equal(allStopped(join(dir, 'v.db')), Number(!others.length))
  } finally {
    if (tool() && running(tool())) process.kill(tool())
    app.close()
  }
})

for (const [end, started] of [['a kill of its only agent', false], ["its agent's spend cap", true]]) {
  test(`wrap records ${started ? 'frozen' : 'killed'} after ${end}`, async t => {
    const { dir } = await fixture(t)
    const { exitCode } = process
    t.mock.method(console, 'error', () => {})
    t.mock.method(console, 'log', () => {})
    const exit = t.mock.method(process, 'exit', () => {})
    t.after(() => { process.exitCode = exitCode })
    await writeFile(join(dir, 'worker.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync('pid', String(process.pid)); setTimeout(() => {}, 15000)
      if (${started}) await fetch(process.env.SENTINEL_URL + '/v1/chat/completions', { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.SENTINEL_TOKEN },
        body: JSON.stringify({ model: 'gpt-4o-mini', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }) })`)
    const events = []
    let sent = false
    let shift
    await wrap({ ...config, root: dir, ...(started && { agents: { [config.agent]: { cap: 1e-9 } } }) }, {
      mock: true,
      cloudConfig: { url: 'http://127.0.0.1:1', token: 'snt_cloud_' + 'a'.repeat(40), pollSeconds: 1 },
      cloudFetchImpl: async (url, { body }) => {
        const data = body ? JSON.parse(body) : {}
        if (url.endsWith('/shifts/sync')) shift = data.external_shift_id
        if (url.endsWith('/events')) events.push(...data.events)
        const kill = !started && !sent && shift && existsSync(join(dir, 'pid'))
        if (kill) sent = true
        return Response.json(url.endsWith('/heartbeat')
          ? { broker_id: 1, commands: kill ? [{ id: 1, command_type: 'kill_agent', payload: { external_shift_id: shift, agent: config.agent } }] : [] }
          : { id: 1 })
      }
    }, [process.execPath, 'worker.mjs'])
    await until(() => exit.mock.callCount() > 1)
    assert.ok(events.some(({ type }) => type === (started ? 'frozen' : 'killed')), JSON.stringify(events))
  })
}

test('a time limit and too much output end the whole tree, a normal end does not', async t => {
  const env = { ...process.env, NOISY: '1' }
  for (const limits of [{ timeout: 1500, maxBuffer: 1e6 }, { timeout: 10000, maxBuffer: 1000 }]) {
    const { dir, tool, viaShell: [program, ...args] } = await fixture(t)
    await assert.rejects(runProgram(program, args, { cwd: dir, env, ...limits }), /limit exceeded/)
    assert.equal(running(tool()), false)
  }
  const { stdout } = await runProgram(process.execPath, ['-e', "console.log('done')"], { timeout: 10000, maxBuffer: 1000 })
  assert.equal(stdout, 'done\n')
})

function allStopped(db) {
  const ledger = new DatabaseSync(db, { readOnly: true })
  try { return ledger.prepare('SELECT programs_stopped AS known FROM agent_runs').get()?.known } finally { ledger.close() }
}

test('the ledger remembers whether a local stop ended everything', async t => {
  const { dir, tool, viaShell } = await fixture(t)
  const db = join(dir, 'v.db')
  const stored = () => allStopped(db)
  const app = await serve({ ...config, root: dir, launch: viaShell, db }, { mock: true })
  t.after(app.close)
  await until(tool)
  app.vault.admin({ action: 'kill' })
  assert.equal(stored(), 0)
  assert.deepEqual(await left(app, tool()), [])
  assert.equal(stored(), Number(!(await app.vault.stopped()).length))

  // Ctrl+C, and the first program had ended before anyone could look: quiet, but not known.
  const errors = t.mock.method(console, 'error', () => {})
  const child = Object.assign(new EventEmitter(), { spawnfile: 'tool', pid: 1, exitCode: 0, kill() {}, stdout: { destroy() {} } })
  app.vault.interrupted = true
  killOnStop(child, app.vault.primary.signal, { vault: app.vault, member: app.vault.primary })
  assert.deepEqual(await left(app, tool()), [])
  if (!windows) assert.equal(stored(), 0)
  assert.equal(errors.mock.calls.some(call => /Could not make sure/.test(call.arguments[0])), false)
  app.close() // before the folder is removed
})

test('Ctrl+C right after a kill does not hide that a program may still run', async t => {
  const app = await serve(config, { mock: true })
  const { SystemRoot } = process.env
  t.after(() => { if (windows) process.env.SystemRoot = SystemRoot; app.close() })
  t.mock.method(console, 'error', () => {})
  const child = Object.assign(new EventEmitter(), { spawnfile: 'gone', pid: 1, exitCode: 0, kill() {}, stdout: { destroy() {} } })
  killOnStop(child, app.vault.primary.signal, { vault: app.vault, member: app.vault.primary })
  if (windows) process.env.SystemRoot = 'C:\\nowhere' // the list of programs can't be read
  app.vault.stop()
  app.vault.interrupted = true
  assert.deepEqual(await app.vault.stopped(), ['gone'])
})

for (const [name, program, end, outcome] of [
  ['a crash with a running program', 'tool', 'crash', 'failed'],
  ['a crash after its program had ended', 'short', 'crash', 'applied'],
  ['a crash without any program', null, 'crash', 'applied'],
  ['a clean stop', 'tool', 'Ctrl+C', 'applied']
]) {
  test(`a new kill after ${name} and a restart is ${outcome}`, async t => {
    const { dir, tool, viaShell } = await fixture(t)
    const db = join(dir, 'v.db')
    const launch = { tool: viaShell, short: [process.execPath, '-v'] }[program]
    await writeFile(join(dir, 'shift.yaml'), stringify({ ...config, root: dir, launch }))
    const first = spawn(process.execPath, ['-e', `
      process.once('message', () => { process.disconnect(); process.emit('SIGINT', 'SIGINT') })
      import(require('node:url').pathToFileURL(process.argv[1]).href)
    `, join(import.meta.dirname, 'sentinel.mjs'), '--mock', '--db', db], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })
    const exited = once(first, 'exit')
    let output = ''
    first.stdout.on('data', data => { output += data })
    await until(() => output.includes('END PUBLIC KEY') && (program !== 'tool' || tool()))
    if (program === 'short') await until(() => allStopped(db))
    if (end === 'crash') first.kill('SIGKILL')
    else first.send('stop')
    await exited
    assert.equal(program === 'tool' && running(tool()), end === 'crash' && program === 'tool')

    const known = allStopped(db)
    const acks = []
    const app = await serve({ ...config, db }, {
      mock: true,
      cloudConfig: { url: 'http://127.0.0.1:1', token: 'snt_cloud_' + 'a'.repeat(40), pollSeconds: 1 },
      cloudFetchImpl: async (url, { body }) => {
        const data = body ? JSON.parse(body) : {}
        if (url.endsWith('/ack')) acks.push(data)
        return Response.json(url.endsWith('/heartbeat')
          ? { broker_id: 1, commands: [{ id: 1, command_type: 'kill_shift', payload: { external_shift_id: data.external_shift_id } }] }
          : { id: 1 })
      }
    })
    try {
      await until(() => acks.length)
      // On Windows an unrelated program can have made the clean stop uncertain.
      if (end !== 'Ctrl+C' || known) assert.equal(acks[0].outcome, outcome)
      if (outcome === 'failed') assert.match(acks[0].detail, /started again since this shift began.*may still run/)
    } finally {
      app.close()
      if (program === 'tool' && running(tool())) process.kill(tool())
    }
  })
}
