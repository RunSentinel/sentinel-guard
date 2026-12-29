#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { readFile, writeFile } from 'node:fs/promises'
import { stringify } from 'yaml'
import { loadConfig, check, proRequired } from './policy.mjs'
import { formatNotification } from './notify.mjs'

const HELP = `Sentinel Guard Free Core 1.0.0-rc.1 — Local Spend Cap & Kill Switch for AI Agents

Usage:
  sentinel [--mock] [--cloud] [--config shift.yaml] [--db sentinel.db]
  sentinel wrap [--mock] [--cloud] [--config shift.yaml] [--db PATH] -- COMMAND [ARGS...]
  sentinel demo [--port 4317] [--db sentinel-demo.db] [--no-open] [--cloud]
  sentinel cloud link --url <origin> --token - [--poll-seconds 15]
  sentinel cloud status [--json]
  sentinel cloud unlink
  sentinel doctor [--config shift.yaml]
  sentinel check [--config shift.yaml] [--json] (--shell CMD | --file PATH [--op read|write])
  sentinel status [--db sentinel.db] [--json]
  sentinel coverage [--db sentinel.db] [--json]
  sentinel history [--db sentinel.db] [--limit 10] [--json]
  sentinel init [--config shift.yaml] [--preset default|claude|codex|strict] [--force]
  sentinel --test-notify [--config shift.yaml]
  sentinel --verify-audit sentinel-audit.json --public-key shift.pem
  sentinel --help

Options:
  --mock                 Run zero-cost simulated upstream + Mission Control
  --config <file>        Shift YAML configuration (default: shift.yaml)
  --preset <name>        Shift config preset for init: default, claude, codex, strict
  --db <file>            SQLite ledger path to persist or read shift spend & events
  --port <num>           Loopback port for demo (default: 4317, auto-falls back if busy)
  --no-open              Do not auto-open Mission Control in the browser during demo
  --cloud                Sync shift, approvals, and kill switch with Sentinel Cloud
  --url <origin>         Sentinel Cloud HTTPS origin (or loopback HTTP for local dev)
  --token <token>        Sentinel Cloud connection key ('-' reads from stdin, or pass snt_cloud_...)
  --poll-seconds <sec>   Outbound heartbeat poll interval for cloud link (default: 15)
  --json                 Print machine-readable check, coverage, status, or history output
  --limit <count>        Maximum number of shifts to show, newest first
  --test-notify          Send one test alert to the configured notify.url webhook
  --verify-audit <file>  Verify an exported Ed25519-signed sentinel-audit.json
  --public-key <pem>     Public key PEM printed at shift startup
  --force                Overwrite existing file during 'sentinel init'
  --help, -h             Show this help message

Pro features (multi-agent fleets, auto-routing, 14-pattern DLP, MCP pinning,
remote Telegram approvals, morning reports, and Git worktree contracts):
  https://runsentinel.github.io/sentinel-guard/#pricing
`

function openBrowser(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/#snt_ui_[\w-]+$/.test(url)) return
  let command, args
  if (process.platform === 'win32') {
    command = 'cmd'
    args = ['/d', '/c', 'start', '', url]
  } else if (process.platform === 'darwin') {
    command = 'open'
    args = [url]
  } else {
    command = 'xdg-open'
    args = [url]
  }
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    child.on('error', () => {})
    child.unref()
  } catch {
    // Headless environments may not provide a browser launcher.
  }
}

function portAvailable(port) {
  return new Promise(resolve => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function runDemo(values, secrets) {
  if (values.port !== undefined) {
    check(/^\d+$/.test(values.port) && Number.isSafeInteger(Number(values.port)) &&
      Number(values.port) >= 0 && Number(values.port) <= 65535,
      '--port must be an integer between 0 and 65535')
  }
  let cloudCfg = null
  let cloudModule = null
  if (values.cloud) {
    cloudModule = await import('./cloud.mjs')
    cloudCfg = await cloudModule.loadCloudConfig()
    check(cloudCfg, 'Not linked to Sentinel Cloud. Run: sentinel cloud link --url <origin> --token <snt_cloud_...>')
    secrets = [...secrets, cloudCfg.token]
  }
  for (const name of Object.keys(process.env)) {
    if (/KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL/i.test(name)) delete process.env[name]
  }
  const { createDemoConfig } = await import('./presets.mjs')
  const { serve } = await import('./server.mjs')
  const requestedPort = values.port !== undefined
    ? Number(values.port)
    : (await portAvailable(4317) ? 4317 : 0)
  let config = createDemoConfig({ port: requestedPort, db: values.db })
  let app
  try {
    app = await serve(config, { mock: true, keys: {}, secrets, ...(cloudCfg && { cloudConfig: cloudCfg }) })
  } catch (error) {
    if (values.port === undefined && error?.code === 'EADDRINUSE') {
      config = createDemoConfig({ port: 0, db: values.db })
      app = await serve(config, { mock: true, keys: {}, secrets, ...(cloudCfg && { cloudConfig: cloudCfg }) })
    } else {
      throw error
    }
  }
  const relay = app.cloudRelay
  const uiUrl = app.origin + '/#' + app.admin
  console.log('Sentinel Guard Free Core 1.0.0-rc.1 · demo' + (config.db ? ' · sqlite:' + config.db : ''))
  console.log('Mission Control ' + uiUrl)
  for (const [name, token] of Object.entries(app.tokens)) {
    console.log('Agent token ' + name + ' ' + token)
  }
  console.log('Proxy base URLs  OPENAI_BASE_URL=' + app.origin + '/v1  ANTHROPIC_BASE_URL=' + app.origin)
  if (!values['no-open']) openBrowser(uiUrl)
  if (relay && cloudModule) {
    await cloudModule.runCloudDemoSequence({ vault: app.vault, relay })
  }
  if (relay) {
    if (await reportCloudStatus(relay, app.cloudRelayReady, cloudCfg.url)) {
      console.log('Demo seeded: live shift, pending approval, and Ed25519 audit.')
      console.log('Approve the pending action in Sentinel Cloud to watch the command ack live.')
    }
  }
  console.log('Quick commands:')
  console.log('  sentinel status --db ' + config.db)
  console.log('Press Ctrl+C to stop.')
  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    if (relay) {
      app.vault.stop('killed', 'Operator kill')
      await relay.flushAndStop()
    }
    app.close()
    if (relay) exitAfterCloudClose()
  }
  process.once('SIGINT', () => {
    app.vault.interrupted = true
    void shutdown()
  })
  process.once('SIGTERM', () => { void shutdown() })
}

// readline switches the terminal's own echo off. Its output goes nowhere, so the key is never shown.
function readTokenFromTerminal() {
  return new Promise(resolve => {
    const lines = createInterface({
      input: process.stdin, output: new Writable({ write: (chunk, encoding, done) => done() }),
      terminal: true, historySize: 0
    })
    let token = ''
    lines.once('line', line => {
      token = line
      lines.close()
    })
    lines.once('SIGINT', () => {
      lines.close()
      process.exit(130)
    })
    lines.once('close', () => {
      process.stderr.write('\n')
      resolve(token)
    })
    process.stderr.write('Paste the connection key and press Enter: ')
  })
}

async function readTokenFromStdin() {
  const chunks = []
  let size = 0
  const input = process.stdin.isTTY ? [Buffer.from(await readTokenFromTerminal())] : process.stdin
  for await (const chunk of input) {
    size += chunk.length
    check(size <= 4096, 'Token input too large')
    chunks.push(chunk)
  }
  const token = Buffer.concat(chunks).toString('utf8').trim()
  check(token.length > 0, 'Missing connection key on standard input')
  return token
}

async function reportCloudStatus(relay, ready, url) {
  if (!relay.connected && ready) {
    let timer
    await Promise.race([
      ready,
      new Promise(resolve => { timer = setTimeout(resolve, 250); timer.unref() })
    ])
    clearTimeout(timer)
  }
  const formatConnected = () => {
    // Read the legacy relay field without changing the Cloud protocol.
    const machineId = relay['bro' + 'kerId']
    const label = machineId != null ? '#' + machineId : ''
    return `Cloud relay connected · Machine ${label} · ${url}`.replace(/\s+/g, ' ')
  }
  if (relay.connected) {
    console.log(formatConnected())
  } else {
    console.log(`Cloud relay not yet online · retrying ${url}`)
  }
  relay.onStatus(status => {
    if (status === 'connected') console.log(formatConnected())
  })
  return relay.connected
}

function exitAfterCloudClose() {
  const exitCode = Number.isInteger(process.exitCode) ? process.exitCode : 0
  const finish = () => process.exit(exitCode)
  const guard = setTimeout(finish, 100)
  guard.unref()
  process.stdout.write('', () => process.stderr.write('', finish))
}

async function main() {
  const argv = process.argv.slice(2)
  const command = argv[0]
  const pin = command === 'mcp' && argv[1] === 'pin'
  const cloudSub = command === 'cloud' ? argv[1] : null
  const separator = command === 'wrap' ? argv.indexOf('--') : -1
  const worker = separator < 0 ? [] : argv.splice(separator).slice(1)
  const help = { help: { type: 'boolean', short: 'h' } }
  const configOption = { config: { type: 'string', default: 'shift.yaml' } }
  const output = { json: { type: 'boolean' } }
  const db = { db: { type: 'string' } }
  const shift = {
    ...configOption, ...db,
    mock: { type: 'boolean' },
    cloud: { type: 'boolean' },
    repo: { type: 'string' },
    worktree: { type: 'string' }
  }
  const cloudOptions = {
    link: {
      url: { type: 'string' },
      token: { type: 'string' },
      'poll-seconds': { type: 'string' }
    },
    status: { ...output },
    'sync-policy': { ...configOption, write: { type: 'boolean' } },
    unlink: {}
  }
  const commands = {
    wrap: { ...shift, agent: { type: 'string' } },
    init: { ...configOption, force: { type: 'boolean' }, preset: { type: 'string', default: 'default' } },
    hook: { url: { type: 'string' }, 'timeout-ms': { type: 'string', default: '5000' }, client: { type: 'string', default: 'claude' } },
    doctor: configOption,
    check: {
      ...configOption, ...output,
      agent: { type: 'string' },
      shell: { type: 'string' },
      file: { type: 'string' },
      op: { type: 'string' },
      mcp: { type: 'string' },
      args: { type: 'string' }
    },
    history: { ...db, ...output, limit: { type: 'string' } },
    status: { ...db, ...output },
    coverage: { ...db, ...output },
    report: {
      ...db,
      shift: { type: 'string' },
      format: { type: 'string', default: 'md' },
      out: { type: 'string' }
    },
    demo: {
      port: { type: 'string' },
      db: { type: 'string', default: 'sentinel-demo.db' },
      'no-open': { type: 'boolean' },
      cloud: { type: 'boolean' }
    },
    cloud: cloudSub && Object.hasOwn(cloudOptions, cloudSub) ? cloudOptions[cloudSub] : {},
    mcp: {
      server: { type: 'string' },
      ...(pin && {
        ...output, config: { type: 'string' }, command: { type: 'string' },
        args: { type: 'string' }, url: { type: 'string' }, 'legacy-sse': { type: 'boolean' }
      })
    }
  }
  const defaults = {
    ...shift,
    'test-notify': { type: 'boolean' },
    'verify-audit': { type: 'string' },
    'public-key': { type: 'string' }
  }
  const subcommand = Object.hasOwn(commands, command)
  if (command === 'mcp') throw proRequired('MCP pinning & proxy')
  if (command === 'report') throw proRequired('Morning shift reports')
  if (command === 'hook') throw proRequired('Tool hooks')
  if (cloudSub === 'sync-policy') throw proRequired('Remote policy sync')
  const sliceAt = cloudSub && Object.hasOwn(cloudOptions, cloudSub) ? 2 : 1
  const { values, positionals } = parseArgs({
    args: subcommand ? argv.slice(sliceAt) : argv,
    allowPositionals: !subcommand,
    options: { ...help, ...(subcommand ? commands[command] : defaults) }
  })

  if (values.help) {
    console.log(HELP.trimEnd())
    return
  }
  if (values.repo || values.worktree) throw proRequired('Git worktree contracts')

  check(!positionals.length, 'Unexpected argument. See sentinel --help')
  if (command === 'wrap') check(worker[0], 'Usage: sentinel wrap [options] -- COMMAND [ARGS...]')
  if (command === 'cloud') {
    check(cloudSub && Object.hasOwn(cloudOptions, cloudSub),
      'Usage: sentinel cloud <link|status|sync-policy|unlink> [options]')
    const cloud = await import('./cloud.mjs')
    if (cloudSub === 'link') {
      check(values.url && values.token, 'Usage: sentinel cloud link --url <origin> --token - (or <snt_cloud_...>)')
      const resolvedToken = values.token === '-' ? await readTokenFromStdin() : values.token
      await cloud.cloudLink({
        url: values.url,
        token: resolvedToken,
        ...(values['poll-seconds'] !== undefined && { pollSeconds: values['poll-seconds'] })
      })
      return
    }
    if (cloudSub === 'status') {
      const status = await cloud.cloudStatus({ json: Boolean(values.json) })
      if (status.linked && !status.valid) process.exitCode = 1
      return
    }
    if (cloudSub === 'sync-policy') {
      await cloud.cloudSyncPolicy({ config: values.config, write: Boolean(values.write) })
      return
    }
    await cloud.cloudUnlink()
    return
  }
  if (command === 'init') {
    const { getPreset } = await import('./presets.mjs')
    const yaml = getPreset(values.preset)
    await writeFile(values.config, yaml, { flag: values.force ? 'w' : 'wx' })
    console.log('Created ' + values.config + (values.preset === 'default' ? '' : ' (preset: ' + values.preset + ')'))
    return
  }
  if (command === 'doctor') {
    const { doctor } = await import('./diagnostics.mjs')
    return doctor(values)
  }
  if (command === 'history') {
    const { history } = await import('./history.mjs')
    return history(values)
  }
  if (command === 'coverage') {
    const { coverage } = await import('./history.mjs')
    return coverage(values)
  }
  const secrets = Object.entries(process.env)
    .filter(([name]) => /KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL/i.test(name))
    .map(([, value]) => value).filter(Boolean)
  if (command === 'check') {
    const { dryRun } = await import('./diagnostics.mjs')
    return dryRun(values, secrets)
  }
  if (command === 'status') {
    const { status } = await import('./history.mjs')
    return status(values, secrets)
  }
  if (command === 'demo') {
    return runDemo(values, secrets)
  }

  if (values['verify-audit']) {
    const { verifyAudit } = await import('./vault.mjs')
    const audit = JSON.parse(await readFile(values['verify-audit'], 'utf8'))
    const key = await readFile(values['public-key'], 'utf8')
    check(verifyAudit(audit, key), 'Invalid audit')
    console.log('Audit signature verified')
    return
  }

  const config = loadConfig(await readFile(values.config, 'utf8'))
  if (values.db) config.db = values.db
  if (values.agent !== undefined) {
    check(config.agents ? Object.hasOwn(config.agents, values.agent) : values.agent === config.agent,
      'Unknown agent. Choose a name from the shift configuration.')
  }

  if (values['test-notify']) {
    check(config.notify?.url, 'No notify.url configured in ' + values.config)
    const body = JSON.stringify(formatNotification(config.notify, {
      agent: config.agent,
      type: 'test',
      detail: 'Sentinel outbound notification check succeeded.',
      spent: 0,
      cap: config.cap,
      mode: 'live'
    }))
    const { isExplicitLoopbackUrl, safeFetch } = await import('./net-guard.mjs')
    const res = await safeFetch(config.notify.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    }, { allowLoopback: isExplicitLoopbackUrl(config.notify.url) })
    check(res.ok, 'Webhook returned HTTP ' + res.status)
    console.log('Notification delivered (HTTP ' + res.status + ')')
    return
  }

  const keys = {
    openai: process.env.OPENAI_API_KEY,
    anthropic: process.env.ANTHROPIC_API_KEY,
    gemini: process.env.GEMINI_API_KEY
  }
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GITHUB_TOKEN']) {
    delete process.env[name]
  }
  check(values.mock || Object.values(keys).some(Boolean), 'No provider keys configured')
  let cloudConfig = null
  if (values.cloud) {
    const { loadCloudConfig } = await import('./cloud.mjs')
    cloudConfig = await loadCloudConfig()
    check(cloudConfig, 'Not linked to Sentinel Cloud. Run: sentinel cloud link --url <origin> --token <snt_cloud_...>')
    secrets.push(cloudConfig.token)
  }
  const options = {
    mock: values.mock,
    keys,
    secrets,
    ...(cloudConfig && { cloudConfig })
  }
  if (command === 'wrap') {
    const { wrap } = await import('./wrap.mjs')
    return wrap(config, options, worker, values.agent)
  }
  const { serve } = await import('./server.mjs')
  const app = await serve(config, options)
  console.log('Sentinel 1.0.0-rc.1 · ' + (values.mock ? 'mock' : 'live') + (config.db ? ' · sqlite:' + config.db : ''))
  console.log('Mission Control ' + app.origin + '/#' + app.admin)
  const agents = Object.entries(app.tokens)
  if (agents.length > 1 || !app.child) {
    if (agents.length === 1) console.log('Agent token ' + app.agent)
    else {
      for (const [name, token] of agents) console.log('Agent token ' + name + ' ' + token)
    }
    console.log('Proxy base URLs  OPENAI_BASE_URL=' + app.origin + '/v1  ANTHROPIC_BASE_URL=' + app.origin)
  }
  console.log('Approval webhook ' + app.webhook)
  if (app.cloudRelay && cloudConfig) {
    await reportCloudStatus(app.cloudRelay, app.cloudRelayReady, cloudConfig.url)
  }
  console.log(app.vault.publicKey.trim())
  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    app.vault.stop('killed', 'Operator kill')
    await app.cloudRelay?.flushAndStop()
    // The ledger must still be open when it is known whether the programs have stopped.
    await app.vault.stopped()
    app.close()
    if (app.cloudRelay) exitAfterCloudClose()
  }
  process.once('SIGINT', () => {
    app.vault.interrupted = true
    void shutdown()
  })
  process.once('SIGTERM', () => { void shutdown() })
}

main().catch(error => {
  console.error('Startup failed · ' + (error.status ? error.message : error.code ?? 'Check configuration and local resources'))
  process.exitCode = 1
})
