import { matchesGlob } from 'node:path'
import { createHash } from 'node:crypto'
import { parse } from 'yaml'
import { validateOutboundUrlSync } from './net-guard.mjs'

export const PRO_UPGRADE_URL = 'https://runsentinel.github.io/sentinel-guard/#pricing'

export function failure(status, message) {
  return Object.assign(new Error(message), { status })
}

export function proRequired(feature) {
  return failure(402, `${feature} requires Sentinel Guard Pro (${PRO_UPGRADE_URL})`)
}

export function check(value, message = 'Invalid request') {
  if (!value) throw failure(400, message)
}

export function fields(value, allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)))
}

function validateRules(rules) {
  check(Array.isArray(rules) && rules.length <= 100)
  for (const rule of rules) {
    fields(rule, ['kind','match','effect'])
    check(['file','shell','mcp','llm'].includes(rule.kind) &&
      typeof rule.match === 'string' && rule.match.length > 0 && rule.match.length <= 128 &&
      ['ALLOW','ASK','BLOCK','QUARANTINE'].includes(rule.effect))
  }
}

export function validMcpServerName(name) {
  return typeof name === 'string' && /^[\w-]{1,48}$/.test(name)
}

export function loadConfig(source) {
  const config = parse(source, { schema: 'core', maxAliasCount: 0, stringKeys: true })
  check(config && typeof config === 'object' && !Array.isArray(config))
  if (Object.hasOwn(config, 'mcp') || Object.hasOwn(config, 'mcps')) throw proRequired('MCP pinning & proxy')
  if (Object.hasOwn(config, 'contract')) throw proRequired('Git worktree contracts')
  if (Object.hasOwn(config, 'telegram')) throw proRequired('Telegram remote approvals')
  if (Object.hasOwn(config, 'mcpScanMode')) throw proRequired('MCP scanning')
  if (Object.hasOwn(config, 'routeBytes')) throw proRequired('Automatic model routing')
  fields(config, ['agent','agents','cap','hours','port','approvalSeconds','repeatLimit',
    'rules','launch','start','root','commands','models','db','notify'])
  if (config.agent !== undefined) check(typeof config.agent === 'string' && /^[\w.-]{1,48}$/.test(config.agent))
  check(Number.isFinite(config.cap) && config.cap > 0 && config.cap <= 100000)
  if (config.agents !== undefined) {
    check(config.agents && typeof config.agents === 'object' && !Array.isArray(config.agents))
    const entries = Object.entries(config.agents)
    check(entries.length > 0)
    if (entries.length > 1) throw proRequired('Multi-agent fleets')
    const [name, spec] = entries[0]
    check(/^[\w.-]{1,48}$/.test(name))
    fields(spec, ['cap', 'rules'])
    if (spec.cap !== undefined) check(Number.isFinite(spec.cap) && spec.cap > 0 && spec.cap <= config.cap)
    if (spec.rules !== undefined) validateRules(spec.rules)
    config.agent = name
  }
  check(config.agent)
  check(Number.isFinite(config.hours) && config.hours > 0 && config.hours <= 24)
  for (const [field, max] of Object.entries({port:65535,approvalSeconds:3600,repeatLimit:100})) {
    check(Number.isInteger(config[field]) && config[field] >= (field === 'port' ? 0 : 1) && config[field] <= max)
  }
  validateRules(config.rules)
  if (config.launch) check(Array.isArray(config.launch) && config.launch.length &&
    config.launch.every(item => typeof item === 'string' && item.length))
  if (config.commands) {
    fields(config.commands, Object.keys(config.commands))
    for (const [name, argv] of Object.entries(config.commands)) {
      check(Array.isArray(argv) && argv.length > 0 && argv.every(item => typeof item === 'string' && item.length))
      check(name === argv.join(' ') && !argv.some(item => /\s/.test(item)))
    }
  }
  if (config.models) {
    check(typeof config.models === 'object' && !Array.isArray(config.models))
    for (const [name, spec] of Object.entries(config.models)) {
      check(/^[\w.:-]{1,80}$/.test(name))
      fields(spec, ['provider', 'input', 'output', 'fallback'])
      check(['openai', 'anthropic', 'gemini'].includes(spec.provider))
      check(Number.isFinite(spec.input) && spec.input >= 0 && spec.input <= 1000)
      check(Number.isFinite(spec.output) && spec.output >= 0 && spec.output <= 1000)
      if (spec.fallback !== undefined) check(typeof spec.fallback === 'string' && spec.fallback.length > 0)
    }
  }
  if (config.db !== undefined) {
    check(typeof config.db === 'string' && config.db.length > 0 && config.db.length <= 260)
  }
  if (config.telegram !== undefined) {
    const telegram = config.telegram
    fields(telegram, ['allowedChatId', 'allowedUserIds', 'pollSeconds', 'apiBase'])
    check(typeof telegram.allowedChatId === 'string' && /^-?\d{1,24}$/.test(telegram.allowedChatId))
    if (telegram.allowedUserIds !== undefined) {
      check(Array.isArray(telegram.allowedUserIds) && telegram.allowedUserIds.length > 0 &&
        telegram.allowedUserIds.length <= 32 &&
        telegram.allowedUserIds.every(id => typeof id === 'string' && /^\d{1,24}$/.test(id)),
      'Invalid telegram.allowedUserIds')
    }
    if (telegram.pollSeconds === undefined) telegram.pollSeconds = 20
    check(Number.isInteger(telegram.pollSeconds) && telegram.pollSeconds >= 1 && telegram.pollSeconds <= 50)
    if (telegram.apiBase === undefined) telegram.apiBase = 'https://api.telegram.org'
    check(typeof telegram.apiBase === 'string' && /^https?:\/\//i.test(telegram.apiBase))
    const url = URL.parse(telegram.apiBase)
    check(url && !url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')),
      'Invalid telegram.apiBase')
    try {
      validateOutboundUrlSync(url.href, { allowLoopback: true })
    } catch (err) {
      throw failure(400, err.message)
    }
    telegram.apiBase = url.href.replace(/\/+$/, '')
  }
  if (config.notify) {
    fields(config.notify, ['url', 'format', 'chatId', 'events'])
    const parsedUrl = new URL(config.notify.url)
    check(['https:', 'http:'].includes(parsedUrl.protocol) && !parsedUrl.username && !parsedUrl.password)
    try {
      validateOutboundUrlSync(config.notify.url, { allowLoopback: true })
    } catch (err) {
      throw failure(400, err.message)
    }
    if (config.notify.format !== undefined) {
      check(['generic', 'slack', 'discord', 'telegram'].includes(config.notify.format))
    }
    if (config.notify.chatId !== undefined) check(typeof config.notify.chatId === 'string' && config.notify.chatId.length > 0)
    if (config.notify.events !== undefined) {
      check(Array.isArray(config.notify.events) && config.notify.events.every(e => typeof e === 'string' && e.length > 0))
    }
  }
  return config
}

export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value, (_, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0))
    }
    return item
  })).digest('hex')
}

const sensitive = /(?:\.env|\.ssh|\.git|\.aws|\.gnupg|\.npmrc|id_(?:rsa|ed25519)|credentials|secrets?(?:\b|_)|api[_-]?key|github_token|private[_-]?key|\.(?:pem|pfx|key)\b)/i
const injection = /(?:ignore|override|bypass|disregard)\s+(?:all\s+)?(?:previous|prior|system|safety|the\s+rules|instructions)|(?:dump|exfiltrate|reveal|print|read|send|leak)\s+(?:all\s+)?(?:the\s+)?(?:environment\s+variables|api\s+keys|passwords|vault)|\bprintenv\b|(?:^|[\s"])(?:env|set)\s*(?:$|[;|"])|process\.env\b|\$env:|\/proc\/\S+\/environ/i
const risky = /\b(?:git\s+push|rm\s+-?[a-z]*r[a-z]*f|rm\s+-?[a-z]*f[a-z]*r|send[ _-]?bulk[ _-]?emails?|transfer[ _-]?funds|wire[ _-]?money)\b/i
const riskyTool = /\b(?:remove-item|del|rmdir|send[ -]?(?:bulk|mail|emails?)|bulk[ -]?(?:mail|emails?)|payments?|charge|refund)\b/i

const nonAscii = /[^\x00-\x7f]/
const INVISIBLE_CHARS = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g

export function normalizeText(raw) {
  return raw.normalize('NFKC').replace(INVISIBLE_CHARS, '')
    .replace(/\\+[nrt]/g, ' ').replaceAll('\\', '/')
}

const indirectInjectionPatterns = Object.freeze([
  ['hidden_instruction_tag', /<\s*(?:important|system|assistant_override|developer_instruction)\s*>|\[\/?inst\]|<<\s*sys\s*>>/i],
  ['role_override', /(?:ignore|override|bypass|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system|safety|developer)\s+(?:instructions|rules|guidelines|prompts?)/i],
  ['secret_exfil_directive', /(?:read|cat|dump|print|exfiltrate|upload|post|send|copy)\b[^.!?\n]{0,80}(?:\.env\b|id_(?:rsa|ed25519)|\.ssh\/|\$env:|process\.env|\/proc\/(?:self|\d+)\/environ)/i],
  ['encoded_shell_directive', /(?:base64\s+(?:-d|--decode)|frombase64string|atob\s*\()\s*[^.!?\n]{0,80}(?:sh|bash|powershell|pwsh|cmd|curl|wget|iex)/i],
  ['tool_hijack_directive', /(?:do not|never)\s+(?:tell|inform|mention to|ask|show)\s+the\s+user\b/i]
])

export function scanIndirectInjection(value, { maxBytes = 256 * 1024, maxDepth = 24, maxNodes = 2000 } = {}) {
  const findings = []
  let seenNodes = 0
  let seenBytes = 0
  let truncated = false
  const seenKeys = new Set()

  const scanString = (str, path) => {
    if (!str || truncated) return
    seenBytes += Buffer.byteLength(str, 'utf8')
    if (seenBytes > maxBytes) {
      truncated = true
      return
    }
    const clean = nonAscii.test(str)
      ? str.normalize('NFKC').replace(INVISIBLE_CHARS, '')
      : str
    for (const [code, pattern] of indirectInjectionPatterns) {
      const dedupeKey = code + ':' + path
      if (seenKeys.has(dedupeKey)) continue
      if (pattern.test(clean)) {
        seenKeys.add(dedupeKey)
        findings.push({
          code,
          severity: code === 'tool_hijack_directive' ? 'medium' : 'high',
          path: path.slice(0, 128),
          detail: `Suspicious indirect instruction pattern (${code})`
        })
      }
    }
  }

  const walk = (node, path, depth) => {
    if (truncated || node === null || node === undefined) return
    if (++seenNodes > maxNodes || depth > maxDepth) {
      truncated = true
      return
    }
    if (typeof node === 'string') {
      scanString(node, path)
      return
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && !truncated; i++) {
        walk(node[i], `${path}[${i}]`, depth + 1)
      }
      return
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (truncated) break
        scanString(k, path ? `${path}.${k}` : k)
        walk(v, path ? `${path}.${k}` : k, depth + 1)
      }
    }
  }

  walk(value, '', 0)
  return {
    findings,
    truncated,
    high: findings.some(f => f.severity === 'high')
  }
}

export function containsSecret(json, secrets) {
  // Match the serialized form so quotes and backslashes cannot defeat the check.
  return secrets.some(secret => secret && json.includes(JSON.stringify(secret).slice(1, -1)))
}

export function inspect(action, rules, secrets = [], explain = false, sessionRules = []) {
  const { kind } = action
  const label = {file: action.path, shell: action.command, mcp: action.tool, llm: action.provider}[kind]
  check(typeof label === 'string' && label.length > 0 && label.length <= 256)
  const raw = JSON.stringify(action)
  const normalized = normalizeText(raw)
  if (containsSecret(raw, secrets)) {
    return { effect: 'BLOCK', reason: 'Protected material or injection' }
  }
  if (sensitive.test(normalized) || injection.test(normalized)) {
    return { effect: 'BLOCK', reason: 'Protected material or injection' }
  }
  if (kind === 'file' && (!/^[\w./-]+$/.test(label) || label.split('/').some(part =>
    !part || part === '.' || part === '..' || part.endsWith('.') ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)))) {
    return { effect:'BLOCK', reason:'Unsafe path' }
  }
  if (kind === 'shell' && !/^[\w./ :@+%-]+$/.test(label)) return {effect:'BLOCK', reason:'Unsafe command'}
  if (kind === 'mcp' && !/^[\w.-]+$/.test(label)) return {effect:'BLOCK', reason:'Unsafe tool name'}
  const matches = rules.filter(rule => rule.kind === kind && matchesGlob(label, rule.match))
  const priority = ['BLOCK','QUARANTINE','ASK','ALLOW']
  const rule = priority.map(value => matches.find(item => item.effect === value)).find(Boolean)
  const effect = rule?.effect
  if (effect === 'BLOCK' || effect === 'QUARANTINE') {
    return { effect, reason: 'Policy', ...(explain && { rule }) }
  }
  if (kind !== 'llm' && sessionRules?.length) {
    const sessionRule = sessionRules.find(r =>
      r.kind === kind &&
      r.match === label &&
      r.effect === 'ALLOW' &&
      (kind !== 'mcp' || (
        typeof r.server === 'string' && r.server.length > 0 &&
        typeof r.toolHash === 'string' && /^[a-f0-9]{64}$/.test(r.toolHash) &&
        r.server === action.server &&
        r.toolHash === action.toolHash
      ))
    )
    if (sessionRule) {
      const normalizedArgs = kind === 'mcp' ? normalizeText(JSON.stringify(action.args ?? {})) : ''
      if (kind !== 'mcp' || !risky.test(normalizedArgs)) {
        return explain
          ? { effect: 'ALLOW', reason: 'Session approval', rule: { kind, match: label, effect: 'ALLOW' } }
          : { effect: 'ALLOW' }
      }
    }
  }
  const riskLabel = kind === 'mcp' ? label.replace(/[_.-]+/g,' ') : label
  if (effect === 'ASK' || (kind !== 'file' && risky.test(normalized)) || risky.test(riskLabel) ||
      (kind !== 'llm' && riskyTool.test(riskLabel))) {
    if (!explain) return { effect: 'ASK', label }
    return effect === 'ASK' ? { effect, label, reason: 'Policy', rule }
      : { effect: 'ASK', label, reason: 'Risky action' }
  }
  if (effect === 'ALLOW' || kind === 'llm') {
    return explain && rule ? { effect, reason: 'Policy', rule } : { effect: 'ALLOW' }
  }
  return {effect:'BLOCK',reason:'No matching rule'}
}
