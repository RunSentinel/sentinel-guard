import { execFile } from 'node:child_process'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const limitMs = 5000
const windows = process.platform === 'win32'
const system32 = (...path) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...path)

// The first program and everything below it in `ps -o pid,ppid,stat` output, parents first, without ended ones (Z).
export function treeOf(output, root) {
  const rows = [...output.matchAll(/^\s*(\d+)\s+(\d+)\s+([^Z\s]\S*)/gm)].map(row => [Number(row[1]), Number(row[2])])
  const tree = new Set(rows.some(([pid]) => pid === root) ? [root] : [])
  for (const parent of tree) {
    for (const [pid, ppid] of rows) if (ppid === parent) tree.add(pid)
  }
  return [...tree]
}

// False when the program exists and could not be signalled.
function send(pid, signal) {
  try { process.kill(pid, signal) } catch (error) { return error.code === 'ESRCH' }
  return true
}

function running(pid) {
  try { return process.kill(pid, 0) } catch (error) { return error.code !== 'ESRCH' }
}

// Programs that started since then and whose chain of parents is broken: a parent is gone, or its number now belongs to
// a younger program. All that taskkill misses looks like this, but so do programs that have nothing to do with the agent.
// A chain that leads to Sentinel or to a living older program, such as Explorer, belongs to somebody else.
// Without a start time (0) nobody knows whether it is older, except for Windows' own first programs, 0 and 4.
export function suspectsIn(programs, since, self = process.pid) {
  const byPid = new Map(programs.map(program => [program.pid, program]))
  return programs.filter(program => {
    for (const seen = new Set(); (program.at >= since || !program.at && program.pid > 4) && program.pid !== self && !seen.has(program);) {
      seen.add(program)
      const parent = byPid.get(program.parent)
      if (!parent || parent.at > program.at) return true
      program = parent
    }
    return false
  }).sort((a, b) => b.at - a.at)
}

export function programsIn(output) {
  const programs = [...output.matchAll(/^(\d+) (\d+) (\d+) (.+?)\r?$/gm)]
    .map(([, pid, parent, at, name]) => ({ pid: Number(pid), parent: Number(parent), at: Number(at), name }))
  // Where a company's policy restricts PowerShell, the list comes without start times and without an error.
  if (!programs.some(({ pid, at }) => pid === process.pid && Math.abs(at - performance.timeOrigin) < 60000)) {
    throw new Error('Incomplete list of programs')
  }
  return programs
}

const listCommand = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,ExecutablePath | ' +
  // Windows' own console host outlives its program for a moment. A program that still uses it is on the list itself.
  'Where-Object { $_.ExecutablePath -ne "$env:SystemRoot\\System32\\conhost.exe" } | ForEach-Object { ' +
  '$at = 0; if ($_.CreationDate) { $at = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; ' +
  '"$($_.ProcessId) $($_.ParentProcessId) $at $($_.Name)" }'

async function readPrograms() {
  const { stdout } = await execute(system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', listCommand],
    { env: { SystemRoot: process.env.SystemRoot }, timeout: limitMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true })
  return programsIn(stdout)
}

let reading
let nextList
let latest
// Stops that come together share one list. It always starts after the call.
function listPrograms() {
  nextList ??= Promise.all([reading, new Promise(resolve => setTimeout(resolve, 50))]).then(() => {
    nextList = undefined
    const begun = Date.now()
    reading = readPrograms().then(programs => {
      latest = { begun, programs }
      return programs
    }).catch(() => null)
    return reading
  })
  return nextList
}

// Null when the list can't be read in time.
async function listBefore(deadline) {
  let timer
  const late = new Promise(resolve => { timer = setTimeout(resolve, deadline - Date.now()) })
  const programs = await Promise.race([listPrograms(), late])
  clearTimeout(timer)
  return programs ?? null
}

// The suspects by a list that is not older than `asked`. Null when it can't be read in time.
export async function suspectsNow(since, asked) {
  const programs = latest?.begun >= asked ? latest.programs : await listBefore(asked + limitMs)
  return programs && suspectsIn(programs, since)
}

// Never true: taskkill misses programs whose parent has ended, which is normal in Git Bash, and programs that are
// started while it works.
async function killWindows(root) {
  try {
    await execute(system32('taskkill.exe'), ['/PID', String(root), '/T', '/F'], { timeout: limitMs, windowsHide: true })
    return null
  } catch ({ code, killed, stdout, stderr }) {
    if (code === 128 && !stdout) return null // no such program
    // It also fails for programs that ended by themselves meanwhile. Its text is translated, so go by the numbers.
    const left = killed || !stdout || (stderr.match(/\d+/g) ?? []).map(Number)
      .some(pid => pid !== process.pid && running(pid))
    return left ? false : null
  }
}

// Pause the tree before killing it: a paused program starts no new ones, and none loses its parent while we look.
async function killPosix(root) {
  const deadline = Date.now() + limitMs
  const found = new Set()
  let stopped = null
  try {
    for (;;) {
      const { stdout } = await execute('ps', ['-A', '-o', 'pid,ppid,stat'],
        { timeout: Math.max(1, deadline - Date.now()), maxBuffer: 16 * 1024 * 1024 })
      const fresh = treeOf(stdout, root).filter(pid => !found.has(pid))
      if (!fresh.length) break
      for (const pid of fresh) {
        found.add(pid)
        send(pid, 'SIGSTOP')
      }
    }
    if (found.size) stopped = true
  } catch {
    stopped = false
  }
  for (const pid of found) stopped = send(pid, 'SIGKILL') && stopped
  return stopped
}

const ended = child => child.exitCode !== null || child.signalCode !== null

// True when the tree is stopped, false when some of it may still run,
// null when nothing is known to run, but something could have been missed: always on Windows, and elsewhere when
// the first program had ended by itself before anyone could look.
async function killTree(child) {
  if (!child.pid) return true
  // Frozen at once, so that it cannot end and hide what it started. Windows has nothing like it.
  if (!windows) child.kill('SIGSTOP')
  // Let everything else that listens to the stop run first, such as cutting the model connection.
  await new Promise(setImmediate)
  const stopped = ended(child) ? null : await (windows ? killWindows : killPosix)(child.pid)
  child.kill('SIGKILL')
  // Something that got away may still hold these open.
  child.stdout?.destroy()
  child.stderr?.destroy()
  return stopped
}

// Ends the child and all it started when the signal comes. The returned function gives the attempt, if one began.
// With an owner, the attempt also counts for that agent: its stop has succeeded only when all of them have.
export function killOnStop(child, signal, { vault, member } = {}) {
  const agentStop = member?.signal
  const name = basename(child.spawnfile)
  // The program started a moment ago. Whatever started Sentinel itself is older than that.
  const since = Date.now() - 50
  let attempt
  let stopping
  const stop = () => {
    // Without output to hold open, nothing shows that it left something behind.
    if (ended(child) && !child.stdout) return
    const deadline = Date.now() + limitMs
    const interrupted = vault?.interrupted // now: a Ctrl+C during the look must not silence this stop
    attempt = killTree(child)
    stopping = attempt.then(async stopped => {
      // Also when only this program is stopped, such as at a time limit: a later kill must know what got away.
      const look = windows && stopped === null && member
      const programs = look ? await listBefore(deadline) : null
      const suspects = programs && suspectsIn(programs, since)
      if (suspects) stopped = !suspects.length
      // Ctrl+C reaches every program in the terminal, and a program may end by itself when no agent is being stopped.
      if (stopped ?? (interrupted || !look && !agentStop?.aborted)) {
        member?.stops.delete(stopping)
        member?.programs.delete(child)
        if (stopped === null && member && agentStop.aborted) member.unsure ??= 'ctrl-c'
        vault?.persistShift()
        return null
      }
      const message = suspects
        ? `May still run after the stop of ${name}, but Sentinel can't tell whether it started them: ` +
          suspects.slice(0, 5).map(({ name, pid }) => `${name} (${pid})`).join(', ') +
          (suspects.length > 5 ? ` and ${suspects.length - 5} more` : '')
        : `Could not make sure that every program started by ${name} has stopped. Some may still run.`
      console.error(message)
      vault?.event('warning', message, {}, member)
      return suspects ?? name
    })
    stopping.since = since // for another look at a later kill
    member?.stops.add(stopping)
  }
  // Stored at once: if Sentinel crashes, the next one must know that a program may still run.
  if (child.pid && member) {
    member.programs.add(child)
    vault.persistShift()
  }
  child.once('close', () => {
    signal.removeEventListener('abort', stop)
    if (member?.programs.delete(child)) vault.persistShift()
  })
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
  // While the agent goes on, its answer does not wait for the look at what got away.
  return () => member && !agentStop.aborted ? attempt : stopping
}

// Like execFile, but a stop, the time limit and too much output end the whole tree.
export async function runProgram(program, args, { timeout, maxBuffer, signal, ...options }, owner) {
  signal?.throwIfAborted()
  const limit = new AbortController()
  const exceeded = () => limit.abort(new Error('Time or output limit exceeded'))
  const running = execute(program, args, { ...options, windowsHide: true, maxBuffer: Infinity })
  const { child } = running
  const stopping = killOnStop(child, signal ? AbortSignal.any([signal, limit.signal]) : limit.signal, owner)
  const timer = setTimeout(exceeded, timeout)
  for (const stream of [child.stdout, child.stderr]) {
    let size = 0
    stream?.on('data', chunk => {
      size += chunk.length
      if (size <= maxBuffer) return
      stream.pause()
      exceeded()
    })
  }
  try {
    return await running
  } finally {
    clearTimeout(timer)
    await stopping()
    limit.signal.throwIfAborted()
  }
}
