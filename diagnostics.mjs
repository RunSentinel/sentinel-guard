import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { delimiter, isAbsolute, join, sep } from 'node:path'
import { check, inspect, loadConfig } from './policy.mjs'

function sanitizeText(text, secrets = []) {
  let safe = String(text ?? '')
  for (const secret of secrets) {
    if (secret) safe = safe.replaceAll(secret, '[redacted]')
  }
  return safe.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

function report(level, message) {
  console.log(`[${level}] ${message}`)
  if (level === 'FAIL') process.exitCode = 1
}

function available(port) {
  return new Promise(resolve => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function executable(command) {
  if (typeof command !== 'string') return false
  const windows = process.platform === 'win32'
  // Match the search path used by the MCP subprocess with its restricted environment.
  const search = windows ? ['.', ...(process.env.PATH ?? '').split(delimiter)] : ['/usr/bin', '/bin']
  const locations = isAbsolute(command) || command.includes('/') || command.includes(sep)
    ? [command]
    : search.map(dir => join(dir, command))
  const extensions = windows && !/\.(exe|com)$/i.test(command) ? ['.exe', '.com'] : ['']
  for (const path of locations) {
    for (const extension of extensions) {
      try {
        const file = path + extension
        await access(file, constants.X_OK)
        if ((await stat(file)).isFile()) return true
      } catch {
        // Continue searching for an executable file.
      }
    }
  }
  return false
}

export async function doctor(values) {
  const [major, minor] = process.versions.node.split('.').map(Number)
  report(major > 22 || (major === 22 && minor >= 13) ? 'PASS' : 'FAIL',
    `Node.js ${process.versions.node} (requires >=22.13)`)
  const sqlite = await import('node:sqlite').catch(() => null)
  report(sqlite?.DatabaseSync ? 'PASS' : 'FAIL', 'node:sqlite availability')

  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) {
    const present = Boolean(process.env[name])
    report(present ? 'PASS' : 'WARN', `${name} ${present ? 'set' : 'missing'}`)
  }

  let config
  try {
    config = loadConfig(await readFile(values.config, 'utf8'))
  } catch (error) {
    report('FAIL', error?.status === 402 ? error.message : 'Config YAML or schema validation failed')
    if (error.code === 'ERR_INVALID_URL') report('FAIL', 'Invalid notify.url')
    return
  }
  report('PASS', 'Config YAML and schema')
  report(await available(config.port) ? 'PASS' : 'FAIL', `Loopback port ${config.port}`)
  if (config.notify) {
    const https = new URL(config.notify.url).protocol === 'https:'
    report(https ? 'PASS' : 'WARN', https ? 'notify.url uses HTTPS' : 'notify.url uses HTTP, HTTPS recommended')
  }
  try {
    const { loadCloudConfig } = await import('./cloud.mjs')
    const cloudCfg = await loadCloudConfig()
    if (cloudCfg) report('PASS', `Sentinel Cloud linked (${cloudCfg.url})`)
    else report('INFO', 'Sentinel Cloud not linked (optional)')
  } catch {
    report('WARN', 'Sentinel Cloud config invalid (run: sentinel cloud unlink)')
  }
}

function parseAction(values) {
  const { shell, file, mcp, op, args } = values
  check([shell, file, mcp].filter(value => value !== undefined).length === 1,
    'Specify exactly one of --shell, --file or --mcp')
  check(op === undefined || file !== undefined, '--op requires --file')
  check(args === undefined || mcp !== undefined, '--args requires --mcp')
  if (shell !== undefined) return { kind: 'shell', command: shell }
  if (file !== undefined) {
    check(op === undefined || op === 'read' || op === 'write', '--op must be read or write')
    return { kind: 'file', path: file, op: op ?? 'read' }
  }
  let parsed
  try {
    parsed = JSON.parse(args ?? '{}')
  } catch {
    check(false, '--args must be a JSON object')
  }
  check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '--args must be a JSON object')
  return { kind: 'mcp', tool: mcp, args: parsed }
}

function describeAction(action, secrets) {
  if (action.kind === 'shell') return `shell ${sanitizeText(action.command, secrets)}`
  if (action.kind === 'file') return `file (${action.op}) ${sanitizeText(action.path, secrets)}`
  return `mcp ${sanitizeText(action.tool, secrets)} ${sanitizeText(JSON.stringify(action.args), secrets)}`
}

export async function dryRun(values, secrets = []) {
  const action = parseAction(values)
  const config = loadConfig(await readFile(values.config, 'utf8'))
  const availableAgents = config.agents ? Object.keys(config.agents) : [config.agent]
  const agent = values.agent
  if (agent !== undefined) {
    check(availableAgents.includes(agent),
      'Unknown agent. Available agents: ' + availableAgents.join(', '))
  }
  const agentRules = agent !== undefined ? (config.agents?.[agent]?.rules ?? []) : []
  const rules = [...config.rules, ...agentRules]
  const { effect, reason, rule } = inspect(action, rules, secrets, true)
  const scope = !rule ? 'guardrail' : agentRules.includes(rule) ? 'agent' : 'global'
  const verdict = { effect, reason }
  if (agent !== undefined) {
    verdict.agent = agent
    verdict.scope = scope
  }
  if (rule) {
    const safeMatch = sanitizeText(rule.match, secrets)
    const hidden = safeMatch !== rule.match || secrets.some(secret => secret && rule.match.includes(secret))
    verdict.rule = hidden ? { ...rule, match: '[redacted]' } : rule
  } else {
    verdict.guardrail = reason
  }
  if (values.json) {
    console.log(JSON.stringify(verdict))
    return
  }
  const source = rule ? `rule ${rule.kind} ${JSON.stringify(verdict.rule.match)}` : 'built-in guardrail'
  if (agent !== undefined) {
    console.log(`${effect} · agent:${agent} · ${reason} · ${source} (${scope})`)
  } else {
    console.log(`${effect} · ${reason} · ${source}`)
  }
  console.log(`Action: ${describeAction(action, secrets)}`)
  const scopeLabel = scope === 'agent'
    ? `agent (${agent})`
    : scope === 'guardrail'
      ? 'built-in guardrail'
      : 'global'
  console.log(`Scope: ${scopeLabel}`)
}
