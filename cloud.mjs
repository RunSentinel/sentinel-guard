import { hostname as osHostname, homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { check, containsSecret, failure, fingerprint, loadConfig } from './policy.mjs'
import { isExplicitLoopbackUrl, safeFetch } from './net-guard.mjs'

export const BROKER_VERSION = '1.0.0-rc.1'
export const DEFAULT_POLL_SECONDS = 15
export const EVENT_BATCH_SIZE = 200
export const MAX_BACKOFF_MS = 60_000
const BASE_BACKOFF_MS = 1_000
const DEFAULT_MIN_UPLOAD_INTERVAL_MS = 2_000
const DEFAULT_FINAL_SYNC_TIMEOUT_MS = 15_000
const ACK_GRACE_MS = 150
const MAX_AUDIT_RECORD_CHARS = 15_000_000
const MAX_MCP_TOOLS = 1000
const MAX_MCP_TOOL_NAME = 128
const CLOUD_POLICY_KEYS = ['cap', 'hours', 'agents', 'rules', 'models', 'approvalSeconds', 'repeatLimit', 'routeBytes']

export function stripControlChars(text) {
  return String(text ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

const TOKEN_PATTERN = /^snt_cloud_[A-Za-z0-9_-]{12,256}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    return Math.min(3600_000, Math.max(0, Number(trimmed) * 1000))
  }
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return null
  return Math.min(3600_000, Math.max(0, parsed - nowMs))
}

export function computeBackoffMs(attempt, { baseMs = BASE_BACKOFF_MS, maxMs = MAX_BACKOFF_MS, random = Math.random } = {}) {
  const exp = Math.min(maxMs, baseMs * (2 ** Math.max(0, attempt - 1)))
  const r = Number(random())
  const jitter = 0.5 + 0.5 * (Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5)
  return Math.min(maxMs, Math.max(1, Math.round(exp * jitter)))
}

export function buildRealtimeUrl(cloudUrl, realtime) {
  if (!realtime || typeof realtime !== 'object' || Array.isArray(realtime)) return null
  let cloudParsed
  try {
    cloudParsed = new URL(cloudUrl)
  } catch {
    return null
  }
  const key = realtime.key
  const rawHost = realtime.host
  const rawPort = realtime.port
  const scheme = typeof realtime.scheme === 'string' ? realtime.scheme.toLowerCase() : ''
  const rawPath = realtime.path ?? ''

  if (typeof key !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(key)) return null
  if (typeof rawHost !== 'string' || !rawHost || /[\s/@?#\x00-\x1f\x7f]/.test(rawHost)) return null
  const port = typeof rawPort === 'number'
    ? rawPort
    : (typeof rawPort === 'string' && /^\d+$/.test(rawPort) ? Number(rawPort) : NaN)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (!['https', 'http', 'wss', 'ws'].includes(scheme)) return null
  if (typeof rawPath !== 'string') return null
  if (rawPath !== '' && (!rawPath.startsWith('/') || /[\s?#\x00-\x1f\x7f]/.test(rawPath) || rawPath.includes('..'))) {
    return null
  }

  const cloudHost = cloudParsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const rtHost = rawHost.toLowerCase().replace(/^\[|\]$/g, '')
  if (rtHost !== cloudHost) return null

  const isLocalHttpCloud = cloudParsed.protocol === 'http:' && LOOPBACK_HOSTS.has(cloudParsed.hostname.toLowerCase())
  const wsScheme = (scheme === 'https' || scheme === 'wss') ? 'wss' : 'ws'
  if (wsScheme !== 'wss' && !isLocalHttpCloud) return null

  const hostPart = rtHost.includes(':') ? `[${rtHost}]` : rtHost
  const cleanPath = rawPath.replace(/\/+$/, '')
  const url = `${wsScheme}://${hostPart}:${port}${cleanPath}/app/${encodeURIComponent(key)}?protocol=7&client=sentinel&version=1`
  try {
    const parsed = new URL(url)
    const parsedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (parsedHost !== cloudHost || parsed.username || parsed.password) return null
    return url
  } catch {
    return null
  }
}

export function defaultCloudConfigPath({
  platform = process.platform,
  env = process.env,
  home = homedir()
} = {}) {
  if (platform === 'win32' && env.APPDATA) {
    return join(env.APPDATA, 'sentinel', 'cloud.json')
  }
  const baseHome = env.HOME || env.USERPROFILE || home
  return join(baseHome, '.sentinel', 'cloud.json')
}

export function normalizeCloudUrl(raw) {
  check(typeof raw === 'string' && raw.trim().length > 0, 'Missing --url')
  let parsed
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw failure(400, 'Invalid --url (expected https://origin)')
  }
  check(!parsed.username && !parsed.password, 'Cloud URL must not include credentials')
  check(!parsed.search && !parsed.hash, 'Cloud URL must not include query string or fragment')
  const isHttps = parsed.protocol === 'https:'
  const isLocalHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  check(isHttps || isLocalHttp, 'Cloud URL must use HTTPS (HTTP is only allowed for localhost/127.0.0.1)')
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return pathname && pathname !== '/' ? parsed.origin + pathname : parsed.origin
}

export function validateCloudToken(token) {
  check(typeof token === 'string' && TOKEN_PATTERN.test(token),
    'Invalid connection key (expected snt_cloud_...)')
  return token
}

export function scrubCloudText(text, secrets = []) {
  let safe = typeof text === 'string' ? text : String(text ?? '')
  for (const secret of secrets) {
    if (secret && safe.includes(secret)) safe = safe.replaceAll(secret, '[redacted]')
  }
  return safe
}

export async function loadCloudConfig(configPath = defaultCloudConfigPath()) {
  if (!existsSync(configPath)) return null
  let parsed
  try {
    parsed = JSON.parse(await readFile(configPath, 'utf8'))
  } catch {
    throw failure(400, 'Invalid cloud configuration file at ' + configPath)
  }
  check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'Invalid cloud configuration file')
  const url = normalizeCloudUrl(parsed.url)
  const token = validateCloudToken(parsed.token)
  const pollSeconds = parsed.pollSeconds === undefined ? DEFAULT_POLL_SECONDS : Number(parsed.pollSeconds)
  check(Number.isInteger(pollSeconds) && pollSeconds >= 1 && pollSeconds <= 300,
    'Invalid pollSeconds in cloud configuration')
  return {
    url,
    token,
    brokerId: Number.isSafeInteger(parsed.brokerId) ? parsed.brokerId : null,
    pollSeconds,
    linkedAt: typeof parsed.linkedAt === 'string' ? parsed.linkedAt : null
  }
}

export async function saveCloudConfig(cfg, configPath = defaultCloudConfigPath()) {
  const dir = dirname(configPath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = `${configPath}.tmp.${process.pid}.${Date.now()}`
  const payload = JSON.stringify({
    url: normalizeCloudUrl(cfg.url),
    token: validateCloudToken(cfg.token),
    brokerId: Number.isSafeInteger(cfg.brokerId) ? cfg.brokerId : null,
    pollSeconds: Number.isInteger(cfg.pollSeconds) ? cfg.pollSeconds : DEFAULT_POLL_SECONDS,
    linkedAt: cfg.linkedAt ?? new Date().toISOString()
  }, null, 2) + '\n'
  await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tempPath, configPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
  try {
    await chmod(configPath, 0o600)
  } catch {
    // Windows NTFS ignores POSIX mode bits.
  }
  return configPath
}

export async function removeCloudConfig(configPath = defaultCloudConfigPath()) {
  if (!existsSync(configPath)) return false
  await rm(configPath, { force: true })
  return true
}

export async function relayRequest(cfg, method, path, body, { fetchImpl = fetch, timeoutMs = 10000, signal = null } = {}) {
  const url = cfg.url + path
  const headers = {
    accept: 'application/json',
    authorization: 'Bearer ' + cfg.token
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const init = {
    method,
    headers,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  let res
  try {
    const localTarget = isExplicitLoopbackUrl(url)
    res = fetchImpl === fetch
      ? await safeFetch(url, init, { allowLoopback: localTarget, requireHttps: !localTarget })
      : await fetchImpl(url, init)
  } catch (error) {
    if (signal?.aborted) {
      const cancelled = failure(499, 'Request cancelled')
      cancelled.aborted = true
      throw cancelled
    }
    const reason = error?.name === 'TimeoutError'
      ? 'Request timed out'
      : 'Could not reach Sentinel Cloud (redirects and TLS errors are rejected)'
    throw failure(502, reason)
  }
  let data = null
  const text = await res.text()
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  return {
    status: res.status,
    ok: res.ok,
    data,
    retryAfter: res.headers?.get('retry-after') ?? null
  }
}

// Several shifts on one computer share a broker, so a running shift says which one is asking.
function heartbeatPayload(shiftId) {
  return {
    hostname: osHostname().slice(0, 191),
    os_platform: process.platform.slice(0, 64),
    broker_version: BROKER_VERSION,
    ...(shiftId && { external_shift_id: shiftId })
  }
}

export function formatYamlDiff(localText, remoteText) {
  const a = localText.replace(/\r\n/g, '\n').split('\n')
  const b = remoteText.replace(/\r\n/g, '\n').split('\n')
  if (a.length === b.length && a.every((line, i) => line === b[i])) return ''
  // Simple bounded Myers-free LCS diff for shift.yaml policies (typically < 400 lines).
  const n = a.length
  const m = b.length
  if (n * m > 250000) {
    return [
      ...a.map(line => '- ' + line),
      ...b.map(line => '+ ' + line)
    ].join('\n')
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const out = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push('  ' + a[i])
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push('- ' + a[i])
      i++
    } else {
      out.push('+ ' + b[j])
      j++
    }
  }
  while (i < n) out.push('- ' + a[i++])
  while (j < m) out.push('+ ' + b[j++])
  return out.join('\n')
}

export async function cloudLink({
  url,
  token,
  pollSeconds = DEFAULT_POLL_SECONDS,
  configPath = defaultCloudConfigPath(),
  fetchImpl = fetch,
  log = console.log
} = {}) {
  const normalizedUrl = normalizeCloudUrl(url)
  const validToken = validateCloudToken(token)
  const poll = Number(pollSeconds)
  check(Number.isInteger(poll) && poll >= 1 && poll <= 300, '--poll-seconds must be an integer between 1 and 300')

  const res = await relayRequest(
    { url: normalizedUrl, token: validToken },
    'POST',
    '/api/relay/v1/heartbeat',
    heartbeatPayload(),
    { fetchImpl }
  )
  if (res.status === 401) throw failure(401, 'Connection key rejected (401 invalid, revoked, or expired)')
  if (!res.ok) throw failure(res.status, 'Sentinel Cloud returned HTTP ' + res.status)

  const brokerId = Number.isSafeInteger(res.data?.broker_id) ? res.data.broker_id : null
  const status = typeof res.data?.status === 'string' ? res.data.status : 'online'
  const linkedAt = new Date().toISOString()

  await saveCloudConfig({ url: normalizedUrl, token: validToken, brokerId, pollSeconds: poll, linkedAt }, configPath)
  log(`Linked! Broker ${brokerId !== null ? '#' + brokerId : ''} ${status} (${normalizedUrl})`.replace(/\s+/g, ' '))
  log('Config saved outside git: ' + configPath)
  log('Next: sentinel demo --cloud')
  return { url: normalizedUrl, brokerId, status, pollSeconds: poll, linkedAt, configPath }
}

export async function cloudStatus({
  configPath = defaultCloudConfigPath(),
  json = false,
  fetchImpl = fetch,
  log = console.log
} = {}) {
  const cfg = await loadCloudConfig(configPath)
  if (!cfg) {
    const result = { linked: false, configPath }
    log(json ? JSON.stringify(result, null, 2) : 'Not linked to Sentinel Cloud. Run: sentinel cloud link --url <origin> --token <snt_cloud_...>')
    return result
  }
  let state
  try {
    const res = await relayRequest(cfg, 'POST', '/api/relay/v1/heartbeat', heartbeatPayload(), { fetchImpl })
    if (res.status === 401) {
      state = {
        linked: true,
        valid: false,
        status: 'revoked',
        httpStatus: 401,
        url: cfg.url,
        brokerId: cfg.brokerId,
        pendingCommands: 0,
        lastHeartbeat: null,
        pollSeconds: cfg.pollSeconds,
        configPath
      }
    } else if (!res.ok) {
      state = {
        linked: true,
        valid: false,
        status: 'error',
        httpStatus: res.status,
        url: cfg.url,
        brokerId: cfg.brokerId,
        pendingCommands: 0,
        lastHeartbeat: null,
        pollSeconds: cfg.pollSeconds,
        configPath
      }
    } else {
      const commands = Array.isArray(res.data?.commands) ? res.data.commands : []
      state = {
        linked: true,
        valid: true,
        status: typeof res.data?.status === 'string' ? res.data.status : 'online',
        httpStatus: res.status,
        url: cfg.url,
        brokerId: Number.isSafeInteger(res.data?.broker_id) ? res.data.broker_id : cfg.brokerId,
        pendingCommands: commands.length,
        lastHeartbeat: typeof res.data?.server_time === 'string' ? res.data.server_time : new Date().toISOString(),
        pollSeconds: cfg.pollSeconds,
        configPath
      }
    }
  } catch (error) {
    state = {
      linked: true,
      valid: false,
      status: 'offline',
      error: error.message,
      url: cfg.url,
      brokerId: cfg.brokerId,
      pendingCommands: 0,
      lastHeartbeat: null,
      pollSeconds: cfg.pollSeconds,
      configPath
    }
  }
  if (json) {
    log(JSON.stringify(state, null, 2))
  } else {
    const label = state.brokerId !== null ? '#' + state.brokerId : '(unknown)'
    log(`Sentinel Cloud · Broker ${label} · ${state.status}`)
    log(`  URL:              ${state.url}`)
    log(`  Token:            ${state.valid ? 'valid' : (state.status === 'revoked' ? '401 revoked' : 'unverified')}`)
    if (state.lastHeartbeat) log(`  Last heartbeat:   ${state.lastHeartbeat}`)
    if (state.valid) log(`  Pending commands: ${state.pendingCommands}`)
    if (state.error) log(`  Error:            ${state.error}`)
    log(`  Config:           ${state.configPath}`)
  }
  return state
}

export async function cloudSyncPolicy({
  configPath = defaultCloudConfigPath(),
  config = 'shift.yaml',
  write = false,
  fetchImpl = fetch,
  log = console.log
} = {}) {
  const cfg = await loadCloudConfig(configPath)
  check(cfg, 'Not linked to Sentinel Cloud. Run: sentinel cloud link --url <origin> --token <snt_cloud_...>')

  const res = await relayRequest(cfg, 'GET', '/api/relay/v1/policy', undefined, { fetchImpl })
  if (res.status === 401) throw failure(401, 'Connection key rejected (401 invalid, revoked, or expired)')
  if (!res.ok) throw failure(res.status, 'Sentinel Cloud returned HTTP ' + res.status)

  const yaml = res.data?.yaml
  const template = res.data?.template ?? null
  if (typeof yaml !== 'string' || !yaml.trim()) {
    log('No remote policy template configured in Sentinel Cloud.')
    return { synced: false, template: null, diff: '', wrote: false, backupPath: null }
  }

  // Only accept safe policy/limit keys from Sentinel Cloud; preserve all local keys (launch, mcp, contract, db, notify, etc.).
  let remoteObj
  try {
    remoteObj = parseYaml(yaml, { schema: 'core', maxAliasCount: 0, stringKeys: true })
  } catch {
    throw failure(400, 'Invalid remote policy YAML')
  }
  check(remoteObj && typeof remoteObj === 'object' && !Array.isArray(remoteObj), 'Invalid remote policy YAML')

  const localExists = existsSync(config)
  const localText = localExists ? await readFile(config, 'utf8') : ''
  let mergedObj
  if (localExists) {
    try {
      mergedObj = parseYaml(localText, { schema: 'core', maxAliasCount: 0, stringKeys: true })
    } catch {
      throw failure(400, 'Invalid local shift configuration at ' + config)
    }
    check(mergedObj && typeof mergedObj === 'object' && !Array.isArray(mergedObj), 'Invalid local shift configuration')
    mergedObj = { ...mergedObj }
  } else {
    mergedObj = {
      agent: typeof remoteObj.agent === 'string' ? remoteObj.agent : 'night-worker',
      cap: 15,
      hours: 8,
      port: 4317,
      approvalSeconds: 300,
      repeatLimit: 3,
      routeBytes: 24000,
      rules: []
    }
  }
  for (const key of CLOUD_POLICY_KEYS) {
    if (Object.hasOwn(remoteObj, key) && remoteObj[key] !== undefined) {
      mergedObj[key] = remoteObj[key]
    }
  }
  if (Object.hasOwn(remoteObj, 'agents') && remoteObj.agents !== undefined) {
    delete mergedObj.agent
  }

  const mergedYaml = stringifyYaml(mergedObj)
  // Validate the merged policy before showing a diff or writing to disk.
  loadConfig(mergedYaml)

  const diff = localExists
    ? formatYamlDiff(localText, mergedYaml)
    : mergedYaml.replace(/\r\n/g, '\n').split('\n').map(l => '+ ' + l).join('\n')

  if (template?.name) {
    const safeName = stripControlChars(template.name)
    const safeVersion = template.version !== undefined ? ' (v' + stripControlChars(template.version) + ')' : ''
    log(`Remote policy: ${safeName}${safeVersion}`)
  }
  if (!diff) {
    log(`${config} already matches Sentinel Cloud policy.`)
    return { synced: true, template, diff: '', wrote: false, backupPath: null }
  }

  log(`Diff against ${config}:`)
  log(stripControlChars(diff))

  let backupPath = null
  if (write) {
    if (localExists) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      backupPath = `${config}.bak.${stamp}`
      await writeFile(backupPath, localText, 'utf8')
      log('Backed up previous config to ' + backupPath)
    }
    await writeFile(config, mergedYaml.endsWith('\n') ? mergedYaml : mergedYaml + '\n', 'utf8')
    log('Updated ' + config)
  } else {
    log('Dry run only. Re-run with --write to apply (previous file will be backed up).')
  }
  return { synced: true, template, diff: stripControlChars(diff), wrote: write, backupPath }
}

export async function cloudUnlink({
  configPath = defaultCloudConfigPath(),
  log = console.log
} = {}) {
  const removed = await removeCloudConfig(configPath)
  if (removed) {
    log('Removed local cloud config: ' + configPath)
  } else {
    log('No local cloud config found at: ' + configPath)
  }
  log('Remember to revoke the connection key in Sentinel Cloud (Settings -> Computers).')
  return { removed, configPath }
}

export function buildShiftPayload(vault) {
  const state = vault.state(false)
  const agents = Array.from(vault.agents.values(), member => ({
    agent_name: member.name.slice(0, 64),
    status: member.status,
    cap_nano: Math.max(0, Math.round(member.cap)),
    spent_nano: Math.max(0, Math.round(member.spent)),
    reserved_nano: Math.max(0, Math.round(member.reserved)),
    saved_nano: Math.max(0, Math.round(member.saved)),
    requests_count: Math.max(0, Math.round(member.requests)),
    tokens_count: Math.max(0, Math.round(member.tokens)),
    blocks_count: Math.max(0, Math.round(member.blocks)),
    routed_count: Math.max(0, Math.round(member.routed)),
    last_action: member.lastAction ? String(member.lastAction).slice(0, 64) : null,
    last_activity_at: member.lastActivity ? new Date(member.lastActivity).toISOString() : null
  }))
  return {
    external_shift_id: vault.shiftId,
    primary_agent: vault.config.agent.slice(0, 64),
    mode: vault.mode,
    is_mock: Boolean(vault.mock),
    cap_nano: Math.max(0, Math.round(vault.cap)),
    spent_nano: Math.max(0, Math.round(vault.spent)),
    reserved_nano: Math.max(0, Math.round(vault.reserved)),
    saved_nano: Math.max(0, Math.round(vault.saved)),
    requests_count: Math.max(0, Math.round(vault.requests)),
    tokens_count: Math.max(0, Math.round(vault.tokens)),
    blocks_count: Math.max(0, Math.round(vault.blocks)),
    routed_count: Math.max(0, Math.round(vault.routed)),
    provider_errors_count: Math.max(0, Math.round(vault.providerErrors ?? 0)),
    public_key_pem: vault.publicKey,
    started_at: new Date(vault.start).toISOString(),
    ends_at: new Date(vault.end).toISOString(),
    ended_at: vault.endedAt ? new Date(vault.endedAt).toISOString() : null,
    // Optional 10x telemetry fields (accepted when Cloud schema includes them)
    freeze_reason: vault.freezeReason ?? null,
    burn_rate_per_hour: Number.isFinite(state.burnRatePerHour) ? state.burnRatePerHour : 0,
    models: state.models ?? [],
    providers: state.providers ?? [],
    agents
  }
}

export function buildEventPayload(entry, secrets = []) {
  return {
    seq: Number.isSafeInteger(entry.seq) && entry.seq >= 0 ? entry.seq : null,
    agent_name: safeSlice(entry.agent ?? '', 64),
    type: safeSlice(entry.type ?? 'event', 48),
    detail: safeSlice(scrubCloudText(entry.detail ?? '', secrets), 2000) || '(empty)',
    spent_nano: Math.max(0, Math.round((Number(entry.spent) || 0) * 1e9)),
    occurred_at: new Date(entry.at ?? Date.now()).toISOString()
  }
}

const TRUNCATED_SUFFIX = '… [truncated]'

function safeSlice(text, maxLength) {
  return String(text ?? '').slice(0, maxLength).toWellFormed()
}

function truncateText(text, maxLength, { markTruncated = false } = {}) {
  const str = String(text ?? '')
  if (str.length <= maxLength) return str.toWellFormed()
  if (markTruncated && maxLength > TRUNCATED_SUFFIX.length) {
    return (str.slice(0, maxLength - TRUNCATED_SUFFIX.length).toWellFormed() + TRUNCATED_SUFFIX).slice(0, maxLength).toWellFormed()
  }
  return str.slice(0, maxLength).toWellFormed()
}

export function buildApprovalPayload(entry, secrets = [], { clockOffsetMs = 0 } = {}) {
  const rawLabel = entry.target || entry.label || entry.kind
  const actionKind = ['file', 'shell', 'mcp', 'llm'].includes(entry.kind) ? entry.kind : 'shell'
  const scrubbedLabel = scrubCloudText(rawLabel, secrets)
  const scrubbedPreview = scrubCloudText(entry.preview ?? '', secrets)
  const fp = typeof entry.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(entry.fingerprint)
    ? entry.fingerprint
    : fingerprint({
        agent: entry.agent,
        action: entry.action ?? { kind: actionKind, label: rawLabel }
      })
  return {
    external_approval_id: String(entry.id).slice(0, 96),
    agent_name: String(entry.agent).slice(0, 64),
    action_kind: actionKind,
    action_label: truncateText(scrubbedLabel, 256) || actionKind,
    sanitized_preview: truncateText(scrubbedPreview, 4096, { markTruncated: true }) || '{}',
    fingerprint: fp,
    expires_at: new Date(entry.expiresAt + clockOffsetMs).toISOString()
  }
}

export function buildContractPayload(vault) {
  const v = vault.verdict
  const resolution = vault.resolution === 'merged'
    ? 'merged'
    : (vault.resolution === 'rolled back' ? 'rolled_back' : 'pending')
  const baseCommit = typeof v.base === 'string'
    ? v.base
    : (typeof v.baseCommit === 'string' ? v.baseCommit : null)
  const treeHash = typeof v.tree === 'string'
    ? v.tree
    : (typeof v.treeHash === 'string' ? v.treeHash : null)
  const rawPaths = Array.isArray(v.paths) ? v.paths : []
  const rawViolations = Array.isArray(v.violations) ? v.violations : []
  const rawDetails = Array.isArray(v.violationDetails) ? v.violationDetails : []
  const violationDetails = rawDetails.slice(0, 100).map(item => ({
    code: safeSlice(String(item?.code ?? 'UNKNOWN').toUpperCase(), 48),
    severity: item?.severity === 'warn' ? 'warn' : 'error',
    ...(item?.path ? { path: safeSlice(scrubCloudText(String(item.path), vault.secrets), 1024) } : {}),
    message: safeSlice(scrubCloudText(String(item?.message ?? ''), vault.secrets), 500)
  }))
  return {
    done: Boolean(v.done),
    exit_code: Number.isInteger(v.exitCode) ? v.exitCode : null,
    summary: safeSlice(scrubCloudText(v.summary ?? '', vault.secrets), 4000),
    changed_paths: rawPaths.slice(0, 500).map(p => safeSlice(scrubCloudText(String(p), vault.secrets), 1024)),
    changed_paths_total: rawPaths.length,
    violations: rawViolations.slice(0, 100).map(item => safeSlice(scrubCloudText(String(item), vault.secrets), 500)),
    violations_total: rawViolations.length,
    ...(violationDetails.length ? { violation_details: violationDetails } : {}),
    base_commit: baseCommit ? safeSlice(baseCommit, 64) : null,
    tree_hash: treeHash ? safeSlice(treeHash, 64) : null,
    resolution,
    verified_at: new Date().toISOString()
  }
}

export function createCloudRelay({
  vault,
  config,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = 10000,
  now = () => Date.now(),
  random = Math.random,
  baseBackoffMs = BASE_BACKOFF_MS,
  wsBaseBackoffMs = BASE_BACKOFF_MS,
  wsStableMs = 60_000,
  knockRetryDelayMs = 1_000,
  heartbeatFailureThreshold = 3,
  minUploadIntervalMs = DEFAULT_MIN_UPLOAD_INTERVAL_MS,
  syncIntervalMs = 10_000,
  finalSyncTimeoutMs = DEFAULT_FINAL_SYNC_TIMEOUT_MS,
  resolveContract = null,
  onWarning = () => {},
  onStatus = null,
  onCommandApplied = () => {},
  autoArchiveOnClose = true
} = {}) {
  const normalized = {
    url: normalizeCloudUrl(config.url),
    token: validateCloudToken(config.token),
    pollSeconds: Number.isInteger(config.pollSeconds) && config.pollSeconds >= 1 && config.pollSeconds <= 300
      ? config.pollSeconds
      : DEFAULT_POLL_SECONDS,
    brokerId: Number.isSafeInteger(config.brokerId) ? config.brokerId : null
  }
  // Ensure the broker token can never leak into events, API output, audits, or LLM calls.
  if (!vault.secrets.includes(normalized.token)) {
    vault.secrets.push(normalized.token)
  }

  let cloudShiftId = null
  let lastSyncedSeq = 0
  const sentApprovals = new Set()
  const attemptedApprovals = new Set()
  const rejectedApprovals = new Set()
  const approvalFingerprints = new Map()
  const pendingResolutions = new Map()
  const resolvedApprovals = new Set()
  const ackedCommands = new Set()
  const pendingAcks = new Map()
  // Kills whose programs are still being ended.
  const runningKills = new Map()
  const inFlightAcks = new Map()
  const latestPauseResumeIdByAgent = new Map()
  const lastMcpInventoryKeys = new Map()
  const pendingMcpInventories = new Map()
  const warnedKeys = new Set()
  let shiftEndedInCloud = false
  let rejectedShiftPayloadKey = null
  let lastContractKey = null
  let lastAuditKey = null
  let serverClockOffsetMs = 0
  let stopped = false
  let requestAbort = new AbortController()
  let heartbeatTimer = null
  let syncTimer = null
  let debounceTimer = null
  let debounceUrgent = false
  let lastUploadAt = 0
  let lastKilledAgentsCount = 0
  let commandChain = Promise.resolve()
  let applyChain = Promise.resolve()
  let uploadLoopPromise = null
  let syncNeeded = false
  let syncForceImmediate = false
  let lastSyncResult = { ok: true }
  let heartbeatRunning = false
  let knockFetchPromise = null
  let knockFetchNeeded = false
  let knockRetryTimer = null
  let knockRetryAttempts = 0
  let latestRealtimeUrl = null
  let wsSocket = null
  let wsWasConnected = false
  let wsOutageWarned = false
  let wsReconnectAttempts = 0
  let wsReconnectTimer = null
  let wsActivityTimer = null
  let wsPongTimer = null
  let wsStableTimer = null
  let heartbeatConnectedNow = false
  let consecutiveHeartbeatFailures = 0
  let warnedHeartbeatOutage = false
  const statusListeners = new Set()
  if (typeof onStatus === 'function') statusListeners.add(onStatus)
  const maxCommandWaitMs = normalized.pollSeconds * 1000
  const commandBackoff = { failures: 0, nextAllowedAt: 0, timer: null }
  const uploadBackoff = { failures: 0, nextAllowedAt: 0, timer: null }
  const approvalBackoff = { failures: 0, nextAllowedAt: 0, timer: null }

  // Restore finished command IDs scoped to (cloudUrl, brokerId) so switching clouds/brokers never skips commands.
  let restoredOriginKey = null
  function restoreSavedCommands() {
    if (!vault.store?.loadCloudCommands) return
    if (!Number.isSafeInteger(normalized.brokerId) || normalized.brokerId <= 0) return
    const originKey = `${normalized.url}\0${normalized.brokerId}`
    if (originKey === restoredOriginKey) return
    restoredOriginKey = originKey
    for (const row of vault.store.loadCloudCommands(vault.shiftId, {
      cloudUrl: normalized.url,
      brokerId: normalized.brokerId
    })) {
      if (!Number.isSafeInteger(row.command_id)) continue
      if (row.acked) {
        ackedCommands.add(row.command_id)
      } else if (!ackedCommands.has(row.command_id) && !pendingAcks.has(row.command_id)) {
        pendingAcks.set(row.command_id, {
          cmd: { id: row.command_id },
          outcome: row.outcome,
          detail: row.detail ?? null,
          fingerprint: null
        })
      }
    }
  }
  function persistCommandRecord(id, outcome, detail, acked) {
    vault.store?.saveCloudCommand?.(vault.shiftId, {
      cloudUrl: normalized.url,
      brokerId: normalized.brokerId,
      id,
      outcome,
      detail,
      acked
    })
  }
  restoreSavedCommands()

  function warn(message) {
    onWarning(message)
  }

  function warnOnce(key, message) {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    warn(message)
  }

  function emitStatus(status, info) {
    if (stopped) return
    for (const listener of statusListeners) {
      try { listener(status, info) } catch {}
    }
  }

  function recordHeartbeatSuccess() {
    consecutiveHeartbeatFailures = 0
    warnedHeartbeatOutage = false
    if (!heartbeatConnectedNow) {
      heartbeatConnectedNow = true
      emitStatus('connected', { brokerId: normalized.brokerId, url: normalized.url })
    }
  }

  function recordHeartbeatFailure(reason) {
    if (stopped) return
    consecutiveHeartbeatFailures++
    if (consecutiveHeartbeatFailures >= heartbeatFailureThreshold && !warnedHeartbeatOutage) {
      warnedHeartbeatOutage = true
      const wasOnline = heartbeatConnectedNow
      heartbeatConnectedNow = false
      const prefix = wasOnline ? 'Cloud relay connection lost' : 'Cloud relay unreachable'
      warn(`${prefix} after ${consecutiveHeartbeatFailures} failed heartbeats (${reason}); local rules stay active while retrying.`)
    }
  }

  function markShiftEndedInCloud() {
    shiftEndedInCloud = true
    clearTimeout(uploadBackoff.timer)
    uploadBackoff.timer = null
    warnOnce('shift_409', 'Cloud relay: shift already ended in Sentinel Cloud (HTTP 409); stopping shift uploads.')
  }

  function recordChannelSuccess(channel) {
    channel.failures = 0
    channel.nextAllowedAt = 0
    clearTimeout(channel.timer)
    channel.timer = null
  }

  function recordChannelRetry(channel, { retryAfter = null, maxWaitMs = MAX_BACKOFF_MS, capRetryAfter = false, trigger }) {
    channel.failures++
    const parsedRetry = retryAfter !== null ? parseRetryAfterMs(retryAfter, now()) : null
    let waitMs = parsedRetry !== null
      ? parsedRetry
      : computeBackoffMs(channel.failures, { baseMs: baseBackoffMs, maxMs: maxWaitMs, random })
    if (capRetryAfter) waitMs = Math.min(waitMs, maxWaitMs)
    channel.nextAllowedAt = now() + waitMs
    clearTimeout(channel.timer)
    if (!stopped && trigger) {
      channel.timer = setTimeout(() => {
        channel.timer = null
        if (!stopped) trigger()
      }, Math.max(1, waitMs))
      channel.timer.unref()
    }
    return waitMs
  }

  async function call(method, path, body, { requestTimeoutMs = timeoutMs, signal = requestAbort.signal } = {}) {
    const res = await relayRequest(normalized, method, path, body, { fetchImpl, timeoutMs: requestTimeoutMs, signal })
    if (res.status === 401) {
      warnOnce('token_401', 'Cloud relay token rejected (401 revoked or invalid). Run: sentinel cloud status')
    }
    return res
  }

  function queueCommand(task) {
    const next = commandChain.then(async () => {
      heartbeatRunning = true
      try {
        return await task()
      } finally {
        heartbeatRunning = false
      }
    }).catch(error => {
      if (error?.aborted || stopped) return
      warn('Cloud relay command warning: ' + (error?.status ? error.message : error?.code ?? 'network error'))
    })
    commandChain = next
    return next
  }

  function triggerSync({ respectBackoff = true } = {}) {
    if (shiftEndedInCloud) return Promise.resolve({ ok: false, status: 409, ended: true })
    syncNeeded = true
    if (!respectBackoff) syncForceImmediate = true
    if (uploadLoopPromise) return uploadLoopPromise
    uploadLoopPromise = (async () => {
      try {
        while (syncNeeded) {
          syncNeeded = false
          const force = syncForceImmediate
          syncForceImmediate = false
          try {
            lastSyncResult = await syncSnapshot({ respectBackoff: !force })
          } catch (error) {
            lastSyncResult = { ok: false, networkError: true }
            if (!error?.aborted && !stopped) {
              warn('Cloud relay sync warning: ' + (error?.status ? error.message : error?.code ?? 'network error'))
            }
          }
          if (stopped || shiftEndedInCloud) break
        }
        return lastSyncResult
      } finally {
        uploadLoopPromise = null
      }
    })()
    return uploadLoopPromise
  }

  function cloudNowMs() {
    return now() + serverClockOffsetMs
  }

  function scrubDetail(text) {
    const safe = scrubCloudText(text ?? '', vault.secrets).trim()
    return safe ? safeSlice(safe, 255) : null
  }

  function validateCommandExpiry(cmd) {
    const isKill = cmd.command_type === 'kill_shift' || cmd.command_type === 'kill_agent'
    if (cmd.expires_at === null || cmd.expires_at === undefined) {
      return isKill ? 'ok' : 'invalid'
    }
    if (typeof cmd.expires_at !== 'string') return 'invalid'
    const expiresMs = Date.parse(cmd.expires_at)
    if (!Number.isFinite(expiresMs)) return 'invalid'
    return cloudNowMs() >= expiresMs ? 'expired' : 'ok'
  }

  function entryFingerprint(entry) {
    if (typeof entry.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(entry.fingerprint)) {
      return entry.fingerprint
    }
    const existing = approvalFingerprints.get(entry.id)
    if (existing) return existing
    const actionKind = ['file', 'shell', 'mcp', 'llm'].includes(entry.kind) ? entry.kind : 'shell'
    const rawLabel = entry.target || entry.label || entry.kind
    return fingerprint({
      agent: entry.agent,
      action: entry.action ?? { kind: actionKind, label: rawLabel }
    })
  }

  // Shown on a phone to the person who pressed kill.
  function killResult(left) {
    if (!left.length) return { outcome: 'applied', detail: null, fingerprint: null }
    const list = (items, max) => items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '')
    const suspects = left.filter(item => item.pid).map(({ name, pid }) => `${safeSlice(name, 20)} (${pid})`)
    const names = left.filter(item => !item.pid)
    const programs = [suspects.length && list(suspects, 2), names.length && 'programs started by ' + list(names, 3)].filter(Boolean)
    return {
      outcome: 'failed',
      detail: 'Stopped: access to AI models and to actions through Sentinel. May still run: ' +
        safeSlice(scrubCloudText(programs.join(', '), vault.secrets), suspects.length ? 80 : 100) + '. ' +
        (suspects.length ? "Sentinel can't tell whether the agent started them. " : '') + 'Check the computer where the shift runs.',
      fingerprint: null
    }
  }

  function killed(members) {
    if (members.some(member => member.unsure === 'restart')) {
      return {
        outcome: 'failed',
        detail: "Stopped: access to AI models and to actions through Sentinel. Sentinel has been started again since this shift began. Programs from before that can't be checked and may still run. Check the computer where the shift runs.",
        fingerprint: null
      }
    }
    if (!members.some(member => member.stops.size)) return killResult([])
    return {
      outcome: 'failed',
      detail: 'Stopped: access to AI models and to actions through Sentinel. Sentinel ended before it knew whether the programs had stopped too. Check the computer where the shift runs.',
      fingerprint: null,
      programs: vault.stopped(members)
    }
  }

  async function executeCommand(cmd) {
    const payload = cmd.payload && typeof cmd.payload === 'object' && !Array.isArray(cmd.payload) ? cmd.payload : {}
    const type = cmd.command_type
    if (type !== 'sync_policy' && (typeof payload.external_shift_id !== 'string' || !payload.external_shift_id)) {
      return { outcome: 'failed', detail: 'Missing external_shift_id', fingerprint: null }
    }
    const expiryState = validateCommandExpiry(cmd)
    if (expiryState === 'invalid') {
      return { outcome: 'failed', detail: 'Invalid or missing expires_at', fingerprint: null }
    }
    if (expiryState === 'expired') {
      return { outcome: 'expired', detail: 'Command expired before application', fingerprint: null }
    }
    try {
      if (type === 'approve' || type === 'deny') {
        const approvalId = payload.external_approval_id ?? payload.id
        if (typeof approvalId !== 'string' || !approvalId) {
          return { outcome: 'failed', detail: 'Missing approval ID', fingerprint: null }
        }
        const pendingEntry = Array.from(vault.pending.values()).find(item => item.id === approvalId)
        const fp = pendingEntry ? entryFingerprint(pendingEntry) : (approvalFingerprints.get(approvalId) ?? null)
        if (fp) approvalFingerprints.set(approvalId, fp)
        vault.admin({ action: type, id: approvalId })
        return { outcome: 'applied', detail: null, fingerprint: fp }
      }
      if (type === 'pause_agent' || type === 'resume_agent' || type === 'kill_agent') {
        const agent = payload.agent
        if (typeof agent !== 'string' || !agent) {
          return { outcome: 'failed', detail: 'Missing agent name', fingerprint: null }
        }
        if (!vault.agents.has(agent)) {
          return { outcome: 'failed', detail: scrubDetail('Unknown agent: ' + agent), fingerprint: null }
        }
        if (type === 'pause_agent' || type === 'resume_agent') {
          if (latestPauseResumeIdByAgent.has(agent) && cmd.id < latestPauseResumeIdByAgent.get(agent)) {
            return { outcome: 'failed', detail: 'A newer pause or resume replaced this one.', fingerprint: null }
          }
          latestPauseResumeIdByAgent.set(agent, cmd.id)
        }
        const op = type === 'pause_agent' ? 'pause' : (type === 'resume_agent' ? 'resume' : 'kill')
        const member = vault.agents.get(agent)
        // The shift had ended before the restart, so there is no agent left to stop.
        if (op === 'kill' && vault.mode !== 'live' && member.unsure === 'restart') return killed([member])
        vault.admin({ action: 'agent', op, agent })
        if (op === 'kill') return killed([member])
        return { outcome: 'applied', detail: null, fingerprint: null }
      }
      if (type === 'kill_shift') {
        const reason = typeof payload.reason === 'string' && payload.reason.trim()
          ? 'Cloud kill: ' + safeSlice(scrubCloudText(payload.reason.trim(), vault.secrets), 120)
          : 'Killed from Sentinel Cloud'
        vault.stop('killed', reason)
        return killed([...vault.agents.values()])
      }
      if (type === 'resolve_contract') {
        const contractAction = payload.action
        if (contractAction !== 'merge' && contractAction !== 'rollback') {
          return { outcome: 'failed', detail: 'Invalid resolve_contract action', fingerprint: null }
        }
        const treeHash = typeof payload.tree_hash === 'string' ? payload.tree_hash.trim() : ''
        if (!treeHash) {
          return { outcome: 'failed', detail: 'Missing tree_hash', fingerprint: null }
        }
        if (typeof resolveContract !== 'function') {
          return { outcome: 'failed', detail: 'Contract resolution unavailable', fingerprint: null }
        }
        await resolveContract(contractAction, { expectedTreeHash: treeHash })
        return { outcome: 'applied', detail: null, fingerprint: null }
      }
      if (type === 'sync_policy') {
        if (payload.contract_action) {
          vault.event('cloud', 'Cloud requested contract action: ' + safeSlice(String(payload.contract_action), 32))
        } else {
          vault.event('cloud', 'Policy sync requested from Sentinel Cloud (run: sentinel cloud sync-policy)')
        }
        return {
          outcome: 'failed',
          detail: 'Run `sentinel cloud sync-policy` on this computer to use it.',
          fingerprint: null
        }
      }
      return { outcome: 'failed', detail: scrubDetail('Unsupported command type: ' + String(type ?? '')), fingerprint: null }
    } catch (error) {
      return {
        outcome: 'failed',
        detail: scrubDetail(error?.status ? error.message : 'Command execution failed'),
        fingerprint: null
      }
    }
  }

  async function sendPendingAck(id, { requestTimeoutMs = timeoutMs, signal = requestAbort.signal } = {}) {
    const existing = inFlightAcks.get(id)
    if (existing) {
      if (!existing.signal?.aborted) return existing.promise
      inFlightAcks.delete(id)
    }
    const pending = pendingAcks.get(id)
    if (!pending) return false
    const entry = { signal, promise: null }
    const task = (async () => {
      try {
        const ackRes = await call('POST', `/api/relay/v1/commands/${id}/ack`, {
          outcome: pending.outcome,
          detail: pending.detail
        }, { requestTimeoutMs, signal })
        if (ackRes.ok) {
          pendingAcks.delete(id)
          ackedCommands.add(id)
          persistCommandRecord(id, pending.outcome, pending.detail, true)
          if (pending.outcome === 'applied') onCommandApplied(pending.cmd)
          return true
        }
        if ([404, 409, 422].includes(ackRes.status)) {
          pendingAcks.delete(id)
          ackedCommands.add(id)
          persistCommandRecord(id, pending.outcome, pending.detail, true)
          warnOnce(`ack_${ackRes.status}`, `Cloud relay: command ack rejected (HTTP ${ackRes.status}); not retrying.`)
          return false
        }
        if (!signal?.aborted && !stopped) {
          warnOnce(`ack_fail_${id}`, `Cloud command acknowledgement failed for #${id} (HTTP ${ackRes.status}); will retry.`)
        }
      } catch (error) {
        if (!error?.aborted && !signal?.aborted && !stopped) {
          warnOnce(`ack_fail_${id}`, `Cloud command acknowledgement failed for #${id}: ` + (error?.status ? error.message : 'error'))
        }
      } finally {
        if (inFlightAcks.get(id) === entry) inFlightAcks.delete(id)
      }
      return false
    })()
    entry.promise = task
    inFlightAcks.set(id, entry)
    return task
  }

  async function flushPendingAcks({ requestTimeoutMs = timeoutMs, signal = requestAbort.signal } = {}) {
    const ids = Array.from(pendingAcks.keys())
    if (!ids.length) return true
    await Promise.allSettled(ids.map(id => sendPendingAck(id, { requestTimeoutMs, signal })))
    return pendingAcks.size === 0
  }

  function isKillForLiveTarget(cmd, payload) {
    if (cmd.command_type === 'kill_shift') return vault.mode !== 'killed'
    if (cmd.command_type === 'kill_agent' && typeof payload.agent === 'string') {
      const member = vault.agents.get(payload.agent)
      return Boolean(member && member.status !== 'killed')
    }
    return false
  }

  async function applyCommand(cmd) {
    if (!cmd || !Number.isSafeInteger(cmd.id)) return { applied: false, ackPromise: null }
    const payload = cmd.payload && typeof cmd.payload === 'object' ? cmd.payload : {}
    // Never ack or apply commands addressed to a different shift.
    if (typeof payload.external_shift_id === 'string' && payload.external_shift_id !== vault.shiftId) {
      return { applied: false, ackPromise: null }
    }
    if (runningKills.has(cmd.id)) return { applied: false, ackPromise: null }
    const liveKill = isKillForLiveTarget(cmd, payload)
    if (ackedCommands.has(cmd.id) && !liveKill) return { applied: false, ackPromise: null }
    if (pendingAcks.has(cmd.id) && !liveKill) {
      return { applied: false, ackPromise: sendPendingAck(cmd.id) }
    }
    const finish = ({ outcome, detail, fingerprint = null }) => {
      runningKills.delete(cmd.id)
      pendingAcks.set(cmd.id, { cmd, outcome, detail, fingerprint })
      persistCommandRecord(cmd.id, outcome, detail, false)
      return sendPendingAck(cmd.id)
    }
    const result = await executeCommand(cmd)
    if (result.programs) {
      // Other commands go on meanwhile. The saved answer is for a program that ends before it knows better.
      persistCommandRecord(cmd.id, result.outcome, result.detail, false)
      runningKills.set(cmd.id, result.programs.then(killResult).then(finish))
      return { applied: true, ackPromise: null }
    }
    return { applied: result.outcome === 'applied', ackPromise: finish(result) }
  }

  const retryHeartbeat = () => queueCommand(() => runHeartbeat({ respectBackoff: true }))
  const retryUpload = () => triggerSync({ respectBackoff: true })

  function updateClockOffset(serverTime, startedAt, finishedAt) {
    if (typeof serverTime !== 'string') return
    const serverMs = Date.parse(serverTime)
    if (Number.isFinite(serverMs)) {
      serverClockOffsetMs = serverMs - Math.round((startedAt + finishedAt) / 2)
    }
  }

  async function processCommands(commands) {
    const applyTask = applyChain.then(async () => {
      const seenIds = new Set()
      const promises = []
      let count = 0
      for (const cmd of commands) {
        if (Number.isSafeInteger(cmd?.id)) seenIds.add(cmd.id)
        const { applied: didApply, ackPromise } = await applyCommand(cmd)
        if (didApply) count++
        if (ackPromise) promises.push(ackPromise)
      }
      for (const id of Array.from(pendingAcks.keys())) {
        if (!seenIds.has(id)) promises.push(sendPendingAck(id))
      }
      return { count, promises }
    })
    applyChain = applyTask.then(() => {}, () => {})
    const { count: applied, promises: ackPromises } = await applyTask
    if (ackPromises.length) {
      // Let fast acks settle without ever letting slow/hanging acks block command polling.
      let graceTimer
      await Promise.race([
        Promise.allSettled(ackPromises),
        new Promise(resolve => {
          graceTimer = setTimeout(resolve, ACK_GRACE_MS)
          graceTimer.unref()
        })
      ])
      clearTimeout(graceTimer)
    }
    if (applied > 0 && !shiftEndedInCloud) void triggerSync({ respectBackoff: true })
    return applied
  }

  function clearKnockRetry() {
    clearTimeout(knockRetryTimer)
    knockRetryTimer = null
    knockRetryAttempts = 0
  }

  function scheduleKnockRetry() {
    if (stopped || knockRetryTimer || knockRetryAttempts >= 3) return
    knockRetryAttempts++
    const delayMs = Math.min(knockRetryDelayMs * (2 ** (knockRetryAttempts - 1)), maxCommandWaitMs)
    knockRetryTimer = setTimeout(() => {
      knockRetryTimer = null
      if (!stopped) void requestCommandFetch({ isRetry: true })
    }, Math.max(1, delayMs))
    knockRetryTimer.unref()
  }

  async function fetchCommands() {
    const reqStartedAt = now()
    let res
    try {
      res = await call('GET', '/api/relay/v1/commands?external_shift_id=' + encodeURIComponent(vault.shiftId))
    } catch (error) {
      return { ok: false, retryable: !error?.aborted && !stopped, commandsApplied: 0 }
    }
    const reqFinishedAt = now()
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        retryable: res.status === 429 || res.status >= 500,
        commandsApplied: 0
      }
    }
    clearKnockRetry()
    updateClockOffset(res.data?.server_time, reqStartedAt, reqFinishedAt)
    const commands = Array.isArray(res.data)
      ? res.data
      : (Array.isArray(res.data?.commands) ? res.data.commands : [])
    const applied = await processCommands(commands)
    return { ok: true, status: res.status, commandsApplied: applied }
  }

  function requestCommandFetch({ isRetry = false } = {}) {
    if (stopped) return Promise.resolve()
    if (!isRetry) clearKnockRetry()
    if (knockFetchPromise) {
      knockFetchNeeded = true
      return knockFetchPromise
    }
    knockFetchPromise = (async () => {
      let lastResult = { ok: true }
      try {
        do {
          knockFetchNeeded = false
          lastResult = await fetchCommands()
        } while (!stopped && knockFetchNeeded)
      } finally {
        knockFetchPromise = null
      }
      if (!stopped && !lastResult.ok && lastResult.retryable) {
        scheduleKnockRetry()
      }
      return lastResult
    })()
    return knockFetchPromise
  }

  function clearWsActivityTimers() {
    clearTimeout(wsActivityTimer)
    clearTimeout(wsPongTimer)
    clearTimeout(wsStableTimer)
    wsActivityTimer = null
    wsPongTimer = null
    wsStableTimer = null
  }

  function abandonSocket(ws) {
    if (!ws) return
    try {
      if (typeof ws.terminate === 'function') ws.terminate()
      else ws.close()
    } catch {}
  }

  function closeWebSocket() {
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
    clearWsActivityTimers()
    const current = wsSocket
    wsSocket = null
    abandonSocket(current)
  }

  function connectWebSocket() {
    if (stopped || !latestRealtimeUrl || normalized.brokerId === null || typeof WebSocketImpl !== 'function') return
    if (wsSocket) return
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
    let ws
    try {
      ws = new WebSocketImpl(latestRealtimeUrl)
    } catch {
      scheduleWsReconnect()
      return
    }
    wsSocket = ws
    let activityTimeoutMs = 30_000
    let closedHandled = false
    const channelName = 'private-broker.' + normalized.brokerId

    const handleDisconnect = () => {
      if (closedHandled) return
      closedHandled = true
      clearWsActivityTimers()
      if (wsSocket === ws) wsSocket = null
      if (wsWasConnected && !stopped) {
        wsWasConnected = false
        if (!wsOutageWarned) {
          wsOutageWarned = true
          warn('Cloud relay: realtime connection lost; continuing with HTTP polling.')
        }
      }
      if (!stopped && latestRealtimeUrl) scheduleWsReconnect()
    }

    const giveUpSocket = () => {
      abandonSocket(ws)
      handleDisconnect()
    }

    const resetActivity = () => {
      if (ws !== wsSocket || stopped) return
      clearWsActivityTimers()
      wsActivityTimer = setTimeout(() => {
        wsActivityTimer = null
        if (ws !== wsSocket || stopped) return
        try {
          ws.send(JSON.stringify({ event: 'pusher:ping', data: {} }))
        } catch {
          giveUpSocket()
          return
        }
        wsPongTimer = setTimeout(() => {
          wsPongTimer = null
          if (ws === wsSocket) giveUpSocket()
        }, 10_000)
        wsPongTimer.unref()
      }, activityTimeoutMs)
      wsActivityTimer.unref()
    }

    ws.addEventListener('message', async event => {
      if (ws !== wsSocket || stopped) return
      resetActivity()
      let rawText
      try {
        if (typeof event.data === 'string') rawText = event.data
        else if (event.data instanceof ArrayBuffer) rawText = new TextDecoder().decode(event.data)
        else if (ArrayBuffer.isView(event.data)) rawText = new TextDecoder().decode(event.data)
        else rawText = String(event.data ?? '')
      } catch {
        return
      }
      let msg
      try {
        msg = JSON.parse(rawText)
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object' || typeof msg.event !== 'string') return

      if (msg.event === 'pusher:connection_established') {
        let info
        try {
          info = typeof msg.data === 'string' ? JSON.parse(msg.data) : msg.data
        } catch {
          return
        }
        const socketId = typeof info?.socket_id === 'string' ? info.socket_id : ''
        if (!socketId) return
        if (Number.isFinite(info?.activity_timeout) && info.activity_timeout >= 5 && info.activity_timeout <= 600) {
          activityTimeoutMs = info.activity_timeout * 1000
          resetActivity()
        }
        try {
          const authRes = await call('POST', '/api/relay/v1/broadcasting/auth', {
            socket_id: socketId,
            channel_name: channelName
          })
          if (ws !== wsSocket || stopped) return
          if (!authRes.ok || typeof authRes.data?.auth !== 'string' || !authRes.data.auth) {
            giveUpSocket()
            return
          }
          ws.send(JSON.stringify({
            event: 'pusher:subscribe',
            data: { channel: channelName, auth: authRes.data.auth }
          }))
        } catch {
          if (ws === wsSocket) giveUpSocket()
        }
        return
      }
      if (msg.event === 'pusher_internal:subscription_succeeded') {
        wsWasConnected = true
        clearTimeout(wsStableTimer)
        wsStableTimer = setTimeout(() => {
          wsStableTimer = null
          if (ws === wsSocket && !stopped) {
            wsReconnectAttempts = 0
            wsOutageWarned = false
          }
        }, wsStableMs)
        wsStableTimer.unref()
        void requestCommandFetch()
        return
      }
      if (msg.event === 'pusher:ping') {
        try { ws.send(JSON.stringify({ event: 'pusher:pong', data: {} })) } catch {}
        return
      }
      if (msg.event === 'pusher:pong') {
        clearTimeout(wsPongTimer)
        wsPongTimer = null
        return
      }
      if (msg.event === 'pusher:error') {
        giveUpSocket()
        return
      }
      // Any other event on our private broker channel means ONLY "fetch commands now".
      // Never inspect or act on the content of a WebSocket message.
      if (msg.channel === channelName && !msg.event.startsWith('pusher:') && !msg.event.startsWith('pusher_internal:')) {
        void requestCommandFetch()
      }
    })

    ws.addEventListener('error', () => {
      giveUpSocket()
    })
    ws.addEventListener('close', handleDisconnect)
    resetActivity()
  }

  function scheduleWsReconnect() {
    if (stopped || !latestRealtimeUrl || wsReconnectTimer) return
    wsReconnectAttempts++
    const waitMs = computeBackoffMs(wsReconnectAttempts, {
      baseMs: wsBaseBackoffMs,
      maxMs: MAX_BACKOFF_MS,
      random
    })
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null
      if (!stopped && latestRealtimeUrl) connectWebSocket()
    }, waitMs)
    wsReconnectTimer.unref()
  }

  function syncRealtimeConfig(realtime) {
    const nextUrl = buildRealtimeUrl(normalized.url, realtime)
    latestRealtimeUrl = nextUrl
    if (!nextUrl) {
      closeWebSocket()
      wsWasConnected = false
      wsOutageWarned = false
      wsReconnectAttempts = 0
      return
    }
    if (!stopped && normalized.brokerId !== null && !wsSocket && !wsReconnectTimer) {
      connectWebSocket()
    }
  }

  async function runHeartbeat({ respectBackoff = false } = {}) {
    if (respectBackoff && now() < commandBackoff.nextAllowedAt) {
      return { ok: false, backedOff: true, commandsApplied: 0 }
    }
    const reqStartedAt = now()
    let res
    try {
      res = await call('POST', '/api/relay/v1/heartbeat', heartbeatPayload(vault.shiftId))
    } catch (error) {
      if (error?.aborted || stopped) return { ok: false, aborted: true, commandsApplied: 0 }
      recordChannelRetry(commandBackoff, { maxWaitMs: maxCommandWaitMs, capRetryAfter: true, trigger: retryHeartbeat })
      recordHeartbeatFailure(error?.status ? error.message : error?.code ?? 'network error')
      return { ok: false, networkError: true, commandsApplied: 0 }
    }
    const reqFinishedAt = now()
    if (res.status === 429) {
      recordChannelRetry(commandBackoff, { retryAfter: res.retryAfter, maxWaitMs: maxCommandWaitMs, capRetryAfter: true, trigger: retryHeartbeat })
      recordHeartbeatFailure('HTTP 429')
      return { ok: false, status: 429, commandsApplied: 0 }
    }
    if (res.status >= 500) {
      recordChannelRetry(commandBackoff, { maxWaitMs: maxCommandWaitMs, capRetryAfter: true, trigger: retryHeartbeat })
      recordHeartbeatFailure(`HTTP ${res.status}`)
      return { ok: false, status: res.status, commandsApplied: 0 }
    }
    if (res.status === 422) {
      warnOnce('422_heartbeat', 'Cloud relay: heartbeat rejected (HTTP 422); check broker protocol format.')
      recordHeartbeatFailure('HTTP 422')
      return { ok: false, status: 422, commandsApplied: 0 }
    }
    if (!res.ok) {
      recordHeartbeatFailure(`HTTP ${res.status}`)
      return { ok: false, status: res.status, commandsApplied: 0 }
    }
    recordChannelSuccess(commandBackoff)
    clearKnockRetry()
    updateClockOffset(res.data?.server_time, reqStartedAt, reqFinishedAt)
    if (Number.isSafeInteger(res.data?.broker_id)) {
      normalized.brokerId = res.data.broker_id
      restoreSavedCommands()
    }
    recordHeartbeatSuccess()
    if (res.data && Object.hasOwn(res.data, 'realtime')) {
      syncRealtimeConfig(res.data.realtime)
    }
    const commands = Array.isArray(res.data?.commands) ? res.data.commands : []
    const applied = await processCommands(commands)
    return { ok: true, status: res.status, commandsApplied: applied }
  }

  async function syncSnapshot({ respectBackoff = false, requestTimeoutMs = timeoutMs, allowRetryTimer = true, signal = requestAbort.signal } = {}) {
    if (shiftEndedInCloud) return { ok: false, status: 409, ended: true }
    const uploadsBackedOff = respectBackoff && now() < uploadBackoff.nextAllowedAt
    const approvalsBackedOff = respectBackoff && now() < approvalBackoff.nextAllowedAt
    if (uploadsBackedOff && approvalsBackedOff) {
      return { ok: false, backedOff: true }
    }
    const reqOpts = { requestTimeoutMs, signal }
    let uploadRetry = null
    let approvalRetry = null
    const noteUploadRetry = res => {
      if (!uploadRetry) uploadRetry = { status: res.status, retryAfter: res.retryAfter ?? null }
    }
    const noteApprovalRetry = res => {
      if (!approvalRetry) approvalRetry = { status: res.status, retryAfter: res.retryAfter ?? null }
    }
    try {
      lastUploadAt = now()
      // 0. Sync shift metadata unless upload channel is backed off AND shift already exists in cloud.
      if (!uploadsBackedOff || cloudShiftId === null) {
        const shiftPayload = buildShiftPayload(vault)
        const shiftPayloadKey = fingerprint(shiftPayload)
        if (shiftPayloadKey !== rejectedShiftPayloadKey) {
          let shiftRes
          try {
            shiftRes = await call('POST', '/api/relay/v1/shifts/sync', shiftPayload, reqOpts)
          } catch (error) {
            if (error?.aborted || signal?.aborted) throw error
            noteUploadRetry({ status: 502, retryAfter: null })
            if (cloudShiftId === null) throw error
            shiftRes = null
          }
          if (shiftRes) {
            if (shiftRes.status === 409) {
              markShiftEndedInCloud()
              return { ok: false, status: 409, ended: true }
            }
            if (shiftRes.status === 402) {
              warnOnce('shift_402', 'Cloud relay: shift sync paused by workspace plan broker limit (HTTP 402); continuing locally and retrying on later snapshots.')
              noteUploadRetry(shiftRes)
              if (cloudShiftId === null) {
                if (allowRetryTimer) recordChannelRetry(uploadBackoff, { trigger: retryUpload })
                return { ok: false, status: 402 }
              }
            } else if (shiftRes.status === 422) {
              warnOnce('422_shift_sync', 'Cloud relay: shift_sync rejected (HTTP 422); skipping invalid payload.')
              rejectedShiftPayloadKey = shiftPayloadKey
              if (cloudShiftId === null) return { ok: false, status: 422 }
            } else if (shiftRes.status === 429 || shiftRes.status >= 500) {
              noteUploadRetry(shiftRes)
              if (cloudShiftId === null) {
                if (allowRetryTimer) recordChannelRetry(uploadBackoff, { retryAfter: shiftRes.status === 429 ? shiftRes.retryAfter : null, trigger: retryUpload })
                return { ok: false, status: shiftRes.status, retryAfter: shiftRes.retryAfter ?? null }
              }
            } else if (!shiftRes.ok) {
              warnOnce(`4xx_shift_sync_${shiftRes.status}`, `Cloud relay: shift sync returned HTTP ${shiftRes.status}.`)
              if (cloudShiftId === null) return { ok: false, status: shiftRes.status }
            } else if (Number.isSafeInteger(shiftRes.data?.id)) {
              cloudShiftId = shiftRes.data.id
            }
          }
        }
      }

      const shiftPath = `/api/relay/v1/shifts/${encodeURIComponent(vault.shiftId)}`

      // 1. Flush owed command acks (never lets an unrelated failing ack block approvals!).
      const acksCleared = await flushPendingAcks(reqOpts)
      if (!acksCleared && !allowRetryTimer) noteUploadRetry({ status: 503, retryAfter: null })

      // 2. Approvals & /resolved run on their own isolated wait (approvalBackoff), independent of /events or /shifts/sync backoff!
      if (!approvalsBackedOff && cloudShiftId !== null) {
        for (const [approvalId, resolution] of Array.from(pendingResolutions.entries())) {
          if (!sentApprovals.has(approvalId) && !attemptedApprovals.has(approvalId)) {
            const stillPending = Array.from(vault.pending.values()).some(item => item.id === approvalId)
            if (!stillPending) pendingResolutions.delete(approvalId)
            continue
          }
          try {
            const res = await call(
              'POST',
              `${shiftPath}/approvals/${encodeURIComponent(approvalId)}/resolved`,
              { status: resolution.status, decided_at: resolution.decided_at },
              reqOpts
            )
            if (res.ok || res.status === 409 || res.status === 404) {
              pendingResolutions.delete(approvalId)
              resolvedApprovals.add(approvalId)
            } else if (res.status === 422) {
              warnOnce('422_approval_resolved', 'Cloud relay: approval_resolved rejected (HTTP 422); skipping invalid payload.')
              pendingResolutions.delete(approvalId)
              resolvedApprovals.add(approvalId)
            } else if (res.status === 429 || res.status >= 500) {
              noteApprovalRetry(res)
            } else {
              warnOnce(`4xx_resolved_${res.status}`, `Cloud relay: approval resolved returned HTTP ${res.status}.`)
            }
          } catch (error) {
            if (error?.aborted || signal?.aborted) throw error
            noteApprovalRetry({ status: 502, retryAfter: null })
          }
        }

        // Only hold back a new approval when an owed ack or /resolved for the SAME action (fingerprint) is still pending!
        const blockedFingerprints = new Set()
        for (const ack of pendingAcks.values()) {
          if (ack.fingerprint) blockedFingerprints.add(ack.fingerprint)
        }
        for (const res of pendingResolutions.values()) {
          if (res.fingerprint) blockedFingerprints.add(res.fingerprint)
        }

        for (const entry of vault.pending.values()) {
          if (sentApprovals.has(entry.id) || rejectedApprovals.has(entry.id)) continue
          const fp = entryFingerprint(entry)
          approvalFingerprints.set(entry.id, fp)
          if (blockedFingerprints.has(fp)) continue
          attemptedApprovals.add(entry.id)
          try {
            const appRes = await call(
              'POST',
              `${shiftPath}/approvals`,
              buildApprovalPayload(entry, vault.secrets, { clockOffsetMs: serverClockOffsetMs }),
              reqOpts
            )
            if (appRes.ok) {
              sentApprovals.add(entry.id)
            } else if (appRes.status === 409) {
              attemptedApprovals.delete(entry.id)
              rejectedApprovals.add(entry.id)
              warnOnce('409_approval', 'Cloud relay: approval rejected (HTTP 409 agent or shift ended); dropping this hold.')
            } else if (appRes.status === 422) {
              attemptedApprovals.delete(entry.id)
              rejectedApprovals.add(entry.id)
              warnOnce('422_approvals', 'Cloud relay: approvals rejected (HTTP 422); skipping invalid payload.')
            } else if (appRes.status === 429 || appRes.status >= 500) {
              noteApprovalRetry(appRes)
              break
            } else {
              warnOnce(`4xx_approvals_${appRes.status}`, `Cloud relay: approvals returned HTTP ${appRes.status}.`)
            }
          } catch (error) {
            if (error?.aborted || signal?.aborted) throw error
            noteApprovalRetry({ status: 502, retryAfter: null })
            break
          }
        }

        if (approvalRetry) {
          if (allowRetryTimer) {
            recordChannelRetry(approvalBackoff, {
              retryAfter: approvalRetry.status === 429 ? approvalRetry.retryAfter : null,
              trigger: retryUpload
            })
          }
        } else {
          recordChannelSuccess(approvalBackoff)
        }
      }

      // 3. Upload events, contract, MCP retries, and audit on uploadBackoff.
      if (!uploadsBackedOff && !uploadRetry && cloudShiftId !== null) {
        const pendingEvents = vault.events.filter(entry => Number.isSafeInteger(entry.seq) && entry.seq > lastSyncedSeq)
        for (let i = 0; i < pendingEvents.length; i += EVENT_BATCH_SIZE) {
          const slice = pendingEvents.slice(i, i + EVENT_BATCH_SIZE)
          const evRes = await call('POST', `${shiftPath}/events`, {
            events: slice.map(entry => buildEventPayload(entry, vault.secrets))
          }, reqOpts)
          if (evRes.ok) {
            lastSyncedSeq = slice.at(-1).seq
          } else if (evRes.status === 422) {
            warnOnce('422_events', 'Cloud relay: events rejected (HTTP 422); skipping invalid payload.')
            lastSyncedSeq = slice.at(-1).seq
          } else if (evRes.status === 429 || evRes.status >= 500) {
            noteUploadRetry(evRes)
            break
          } else {
            warnOnce(`4xx_events_${evRes.status}`, `Cloud relay: events returned HTTP ${evRes.status}; continuing with other uploads.`)
            break
          }
        }

        if (vault.verdict) {
          const contractPayload = buildContractPayload(vault)
          const { verified_at: _verifiedAt, ...comparableContract } = contractPayload
          const contractKey = fingerprint(comparableContract)
          if (contractKey !== lastContractKey) {
            const cRes = await call('POST', `${shiftPath}/contract`, contractPayload, reqOpts)
            if (cRes.ok) {
              lastContractKey = contractKey
            } else if (cRes.status === 422) {
              warnOnce('422_contract', 'Cloud relay: contract rejected (HTTP 422); skipping invalid payload.')
              lastContractKey = contractKey
            } else if (cRes.status === 429 || cRes.status >= 500) {
              noteUploadRetry(cRes)
            } else {
              warnOnce(`4xx_contract_${cRes.status}`, `Cloud relay: contract returned HTTP ${cRes.status}.`)
            }
          }
        }

        for (const [serverName, item] of Array.from(pendingMcpInventories.entries())) {
          try {
            const invRes = await pushMcpInventory(serverName, item.tools, {
              transport: item.transport,
              endpointSummary: item.endpointSummary,
              riskFlags: item.riskFlags,
              shadowingAlerts: item.shadowingAlerts,
              ifChanged: true,
              requestTimeoutMs: reqOpts.requestTimeoutMs,
              signal: reqOpts.signal
            })
            if (invRes.retryable) noteUploadRetry(invRes)
          } catch (error) {
            if (error?.aborted || signal?.aborted) throw error
            noteUploadRetry({ status: 502, retryAfter: null })
          }
        }

        if (autoArchiveOnClose && vault.mode !== 'live') {
          const auditRes = await pushAudit(reqOpts)
          if (auditRes.retryable) noteUploadRetry(auditRes)
        }
      }

      if (!uploadsBackedOff) {
        if (uploadRetry) {
          if (allowRetryTimer) {
            recordChannelRetry(uploadBackoff, {
              retryAfter: uploadRetry.status === 429 ? uploadRetry.retryAfter : null,
              trigger: retryUpload
            })
          }
        } else {
          recordChannelSuccess(uploadBackoff)
        }
      }

      const anyRetry = approvalRetry ?? uploadRetry
      if (anyRetry) {
        return { ok: false, status: anyRetry.status, retryAfter: anyRetry.retryAfter }
      }
      return { ok: true, cloudShiftId }
    } catch (error) {
      if (!error?.aborted && !signal?.aborted && allowRetryTimer) {
        recordChannelRetry(uploadBackoff, { trigger: retryUpload })
      }
      throw error
    }
  }

  async function pushAudit({ requestTimeoutMs = timeoutMs, signal = requestAbort.signal } = {}) {
    if (shiftEndedInCloud) return { ok: false, status: 409, ended: true }
    if (!cloudShiftId) {
      const synced = await syncSnapshot({ requestTimeoutMs, signal })
      if (!synced.ok && !cloudShiftId) return { ok: false, status: synced.status }
    }
    const verdictKey = vault.verdict ? fingerprint(vault.verdict) : ''
    const auditKey = `${vault.eventSeq}:${vault.mode}:${vault.resolution ?? ''}:${verdictKey}`
    if (auditKey === lastAuditKey) return { ok: true, skipped: true }
    const audit = vault.audit()
    const recordJson = JSON.stringify(audit.record)
    if (recordJson.length > MAX_AUDIT_RECORD_CHARS) {
      warnOnce('audit_too_large', `Cloud relay: audit record (${recordJson.length} chars) exceeds the 15,000,000-character cloud limit; keeping local audit only.`)
      lastAuditKey = auditKey
      return { ok: false, status: 413, verified: false }
    }
    const shiftPath = `/api/relay/v1/shifts/${encodeURIComponent(vault.shiftId)}`
    const res = await call('POST', `${shiftPath}/audit`, {
      record_json: recordJson,
      signature_b64: audit.signature,
      public_key_pem: audit.publicKey,
      exported_at: new Date().toISOString()
    }, { requestTimeoutMs, signal })
    if (res.ok) {
      lastAuditKey = auditKey
      return { ok: true, status: res.status, verified: Boolean(res.data?.verified) }
    }
    if (res.status === 422) {
      warnOnce('422_audit', 'Cloud relay: audit rejected (HTTP 422); skipping invalid payload.')
      lastAuditKey = auditKey
      return { ok: false, status: 422, verified: false }
    }
    if (res.status === 429 || res.status >= 500) {
      return { ok: false, status: res.status, retryAfter: res.retryAfter ?? null, retryable: true, verified: false }
    }
    warnOnce(`4xx_audit_${res.status}`, `Cloud relay: audit returned HTTP ${res.status}.`)
    return { ok: false, status: res.status, verified: false }
  }

  async function pushMcpInventory(serverName, tools, { transport = 'stdio', endpointSummary = null, ifChanged = false, riskFlags = null, shadowingAlerts = null, requestTimeoutMs = timeoutMs, signal = requestAbort.signal } = {}) {
    const rawList = Array.isArray(tools) ? tools : []
    if (rawList.length > MAX_MCP_TOOLS) {
      warnOnce(`mcp_limit_${serverName}`, `Cloud relay: MCP server ${serverName} reported ${rawList.length} tools; sending the first ${MAX_MCP_TOOLS}.`)
    }
    const validNamed = rawList.slice(0, MAX_MCP_TOOLS).filter(tool => {
      if (typeof tool?.name === 'string' && tool.name.length > 0 && tool.name.length <= MAX_MCP_TOOL_NAME) return true
      warnOnce(`mcp_name_${serverName}`, `Cloud relay: MCP server ${serverName} has a tool name longer than ${MAX_MCP_TOOL_NAME} characters; skipping that entry.`)
      return false
    })
    const boundedTools = validNamed
    const normalizedTools = boundedTools.map(tool => {
      const { sha256_hash: _ignored, ...whole } = tool
      return {
        ...whole,
        sha256_hash: fingerprint(whole)
      }
    })
    const serializedTools = JSON.stringify(normalizedTools)
    if (containsSecret(serializedTools, vault.secrets)) {
      pendingMcpInventories.delete(serverName)
      warnOnce(`mcp_secret_${serverName}`, `Cloud relay: refused to upload MCP inventory for ${serverName} because a tool definition contains a secret or credential.`)
      return { ok: false, blocked: true }
    }
    const hasRiskArg = riskFlags !== undefined && riskFlags !== null
    const hasShadowArg = shadowingAlerts !== undefined && shadowingAlerts !== null
    const safeRiskFlags = hasRiskArg && typeof riskFlags === 'object' ? riskFlags : null
    const safeShadowing = hasShadowArg && Array.isArray(shadowingAlerts) ? shadowingAlerts.slice(0, 100) : null
    // Hash tool hashes (not raw nested tool objects) so depth-31/32 valid schemas never overflow canonical() depth limits.
    const inventoryKey = fingerprint({
      tools: normalizedTools.map(t => t.sha256_hash),
      riskFlags: safeRiskFlags,
      shadowingAlerts: safeShadowing
    })
    if (ifChanged && lastMcpInventoryKeys.get(serverName) === inventoryKey) {
      pendingMcpInventories.delete(serverName)
      return { ok: true, skipped: true }
    }
    const envelope = {
      server_name: safeSlice(String(serverName), 64),
      transport: ['stdio', 'http', 'sse'].includes(transport) ? transport : 'stdio',
      endpoint_summary: endpointSummary ? safeSlice(scrubCloudText(endpointSummary, vault.secrets), 255) : null,
      ...(cloudShiftId !== null && { shift_id: cloudShiftId }),
      ...(hasRiskArg ? { risk_flags: safeRiskFlags ?? {} } : {}),
      ...(hasShadowArg ? { shadowing_alerts: safeShadowing ?? [] } : {}),
      tools: normalizedTools
    }
    const serializedEnvelope = JSON.stringify(envelope)
    if (containsSecret(serializedEnvelope, vault.secrets)) {
      pendingMcpInventories.delete(serverName)
      warnOnce(`mcp_secret_${serverName}`, `Cloud relay: refused to upload MCP inventory for ${serverName} because payload metadata contains a secret or credential.`)
      return { ok: false, blocked: true }
    }
    let res
    try {
      res = await call('POST', '/api/relay/v1/mcp/inventory', envelope, { requestTimeoutMs, signal })
    } catch (error) {
      pendingMcpInventories.set(serverName, {
        tools: boundedTools,
        transport,
        endpointSummary,
        riskFlags: hasRiskArg ? (safeRiskFlags ?? {}) : undefined,
        shadowingAlerts: hasShadowArg ? (safeShadowing ?? []) : undefined
      })
      throw error
    }
    if (res.ok) {
      pendingMcpInventories.delete(serverName)
      lastMcpInventoryKeys.set(serverName, inventoryKey)
    } else if (res.status === 422 || res.status === 409) {
      pendingMcpInventories.delete(serverName)
      warnOnce(`mcp_${serverName}_${res.status}`, `Cloud relay: MCP inventory for ${serverName} rejected (HTTP ${res.status}); skipping until tool list changes.`)
      lastMcpInventoryKeys.set(serverName, inventoryKey)
    } else if (res.status === 429 || res.status >= 500) {
      pendingMcpInventories.set(serverName, {
        tools: boundedTools,
        transport,
        endpointSummary,
        riskFlags: hasRiskArg ? (safeRiskFlags ?? {}) : undefined,
        shadowingAlerts: hasShadowArg ? (safeShadowing ?? []) : undefined
      })
      return { ok: false, status: res.status, retryAfter: res.retryAfter ?? null, retryable: true, data: res.data }
    } else {
      warnOnce(`mcp_${serverName}_${res.status}`, `Cloud relay: MCP inventory for ${serverName} returned HTTP ${res.status}.`)
    }
    return { ok: res.ok, status: res.status, data: res.data }
  }

  function scheduleSync({ immediate = false } = {}) {
    if (stopped || shiftEndedInCloud) return
    if (debounceTimer) {
      if (!immediate || debounceUrgent) return
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    debounceUrgent = immediate
    const elapsed = now() - lastUploadAt
    const delayMs = immediate
      ? 10
      : Math.max(250, minUploadIntervalMs - elapsed)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      debounceUrgent = false
      if (!stopped && !shiftEndedInCloud) void triggerSync({ respectBackoff: true })
    }, delayMs)
    debounceTimer.unref()
  }

  function hasUrgentUpdate() {
    if (vault.mode !== 'live') return true
    if (pendingResolutions.size > 0) return true
    for (const entry of vault.pending.values()) {
      if (!sentApprovals.has(entry.id) && !rejectedApprovals.has(entry.id)) return true
    }
    let killedAgents = 0
    for (const member of vault.agents.values()) {
      if (member.status === 'killed') killedAgents++
    }
    if (killedAgents > lastKilledAgentsCount) {
      lastKilledAgentsCount = killedAgents
      return true
    }
    return false
  }

  function onVaultChange() {
    scheduleSync({ immediate: hasUrgentUpdate() })
  }

  function onApprovalResolved({ id, fingerprint: fp, status, decidedAt }) {
    if (!id || resolvedApprovals.has(id)) return
    const normalizedStatus = ['approved', 'denied', 'expired'].includes(status) ? status : 'denied'
    const resolvedFp = fp ?? approvalFingerprints.get(id) ?? null
    if (resolvedFp) approvalFingerprints.set(id, resolvedFp)
    pendingResolutions.set(id, {
      status: normalizedStatus,
      decided_at: new Date(decidedAt ?? now()).toISOString(),
      fingerprint: resolvedFp
    })
    scheduleSync({ immediate: true })
  }

  function clearTimers({ abortInFlight = true } = {}) {
    stopped = true
    closeWebSocket()
    clearKnockRetry()
    clearInterval(heartbeatTimer)
    clearInterval(syncTimer)
    clearTimeout(debounceTimer)
    clearTimeout(commandBackoff.timer)
    clearTimeout(uploadBackoff.timer)
    clearTimeout(approvalBackoff.timer)
    heartbeatTimer = null
    syncTimer = null
    debounceTimer = null
    commandBackoff.timer = null
    uploadBackoff.timer = null
    approvalBackoff.timer = null
    vault.listeners.delete(onVaultChange)
    vault.approvalListeners?.delete(onApprovalResolved)
    if (abortInFlight) requestAbort.abort()
  }

  return {
    get brokerId() { return normalized.brokerId },
    get cloudShiftId() { return cloudShiftId },
    get connected() { return heartbeatConnectedNow },
    onStatus(listener) {
      if (typeof listener === 'function') statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    start() {
      if (heartbeatTimer || syncTimer) return Promise.resolve({ ok: true })
      vault.listeners.add(onVaultChange)
      vault.approvalListeners?.add(onApprovalResolved)
      heartbeatTimer = setInterval(() => {
        if (!stopped && !heartbeatRunning) queueCommand(() => runHeartbeat({ respectBackoff: true }))
      }, normalized.pollSeconds * 1000)
      heartbeatTimer.unref()
      syncTimer = setInterval(() => {
        if (!stopped && !uploadLoopPromise && !shiftEndedInCloud) void triggerSync({ respectBackoff: true })
      }, syncIntervalMs)
      syncTimer.unref()
      const hb = queueCommand(() => runHeartbeat())
      const sync = triggerSync({ respectBackoff: false })
      return Promise.all([hb, sync]).then(([hbRes]) => hbRes)
    },
    syncNow() {
      return triggerSync({ respectBackoff: false })
    },
    pollCommands() {
      return queueCommand(() => runHeartbeat())
    },
    archiveAudit() {
      return pushAudit().catch(error => {
        if (!error?.aborted && !stopped) {
          warn('Cloud relay audit warning: ' + (error?.status ? error.message : error?.code ?? 'network error'))
        }
        return { ok: false }
      })
    },
    syncMcpInventory(serverName, tools, options) {
      return pushMcpInventory(serverName, tools, options).catch(error => {
        if (!error?.aborted && !stopped) {
          warn('Cloud relay MCP warning: ' + (error?.status ? error.message : error?.code ?? 'network error'))
        }
        return { ok: false }
      })
    },
    stopTimers() {
      clearTimers()
    },
    async flushAndStop({ signal = null } = {}) {
      if (stopped) return
      clearTimers({ abortInFlight: true })
      const flushAbort = new AbortController()
      const onExternalAbort = () => flushAbort.abort()
      if (signal) {
        if (signal.aborted) flushAbort.abort()
        else signal.addEventListener('abort', onExternalAbort, { once: true })
      }
      const deadline = now() + finalSyncTimeoutMs
      const deadlineTimer = setTimeout(() => flushAbort.abort(), Math.max(1, finalSyncTimeoutMs))
      deadlineTimer.unref()
      let attempt = 0
      let delivered = false
      try {
        // The result of a kill, and the warning if it failed, belong in the last upload.
        await Promise.race([
          Promise.all([vault.stopped(), ...runningKills.values()]),
          new Promise(resolve => {
            if (flushAbort.signal.aborted) resolve()
            else flushAbort.signal.addEventListener('abort', resolve, { once: true })
          })
        ])
        if (shiftEndedInCloud) {
          if (pendingAcks.size === 0) {
            delivered = true
          } else {
            while (!flushAbort.signal.aborted && now() < deadline) {
              attempt++
              const remainingMs = Math.max(50, deadline - now())
              const ok = await flushPendingAcks({ requestTimeoutMs: Math.min(timeoutMs, remainingMs), signal: flushAbort.signal })
              if (ok) { delivered = true; break }
              const left = deadline - now()
              if (left <= 50) break
              const waitMs = computeBackoffMs(attempt, { baseMs: baseBackoffMs, maxMs: MAX_BACKOFF_MS, random })
              if (waitMs >= left) break
              await new Promise(resolve => {
                const onAbortWait = () => { clearTimeout(t); resolve() }
                const t = setTimeout(() => { flushAbort.signal.removeEventListener('abort', onAbortWait); resolve() }, Math.max(1, waitMs))
                t.unref()
                flushAbort.signal.addEventListener('abort', onAbortWait, { once: true })
              })
            }
          }
        } else {
          while (!flushAbort.signal.aborted && now() < deadline) {
            attempt++
            const remainingMs = Math.max(50, deadline - now())
            const reqTimeout = Math.min(timeoutMs, remainingMs)
            // Send owed command acknowledgements before the snapshot so a refused snapshot never skips them.
            if (pendingAcks.size > 0) {
              await flushPendingAcks({ requestTimeoutMs: reqTimeout, signal: flushAbort.signal })
              if (flushAbort.signal.aborted) break
            }
            const syncRemainingMs = Math.max(50, deadline - now())
            const syncReqTimeout = Math.min(timeoutMs, syncRemainingMs)
            let res
            try {
              res = await syncSnapshot({
                respectBackoff: false,
                requestTimeoutMs: syncReqTimeout,
                allowRetryTimer: false,
                signal: flushAbort.signal
              })
            } catch {
              res = { ok: false, networkError: true }
            }
            if (flushAbort.signal.aborted) break
            const acksDone = pendingAcks.size === 0
            if ((res.ok || res.ended || res.status === 401 || res.status === 422) && acksDone) {
              delivered = true
              break
            }
            const left = deadline - now()
            if (left <= 50) break
            const parsedRetry = res.status === 429 && res.retryAfter ? parseRetryAfterMs(res.retryAfter, now()) : null
            const waitMs = parsedRetry !== null
              ? parsedRetry
              : computeBackoffMs(attempt, { baseMs: baseBackoffMs, maxMs: MAX_BACKOFF_MS, random })
            if (waitMs >= left) break
            await new Promise(resolve => {
              const onAbortWait = () => { clearTimeout(t); resolve() }
              const t = setTimeout(() => {
                flushAbort.signal.removeEventListener('abort', onAbortWait)
                resolve()
              }, Math.max(1, waitMs))
              t.unref()
              flushAbort.signal.addEventListener('abort', onAbortWait, { once: true })
            })
          }
        }
      } finally {
        clearTimeout(deadlineTimer)
        if (signal) signal.removeEventListener('abort', onExternalAbort)
      }
      if (!delivered) {
        if (pendingAcks.size > 0) {
          warn(`Cloud relay: final shift sync did not deliver ${pendingAcks.size} owed command acknowledgement(s) before shutdown; local ledger and audit remain intact.`)
        } else {
          warn('Cloud relay: final shift sync did not complete before shutdown; local ledger and audit remain intact.')
        }
      }
    }
  }
}

export async function runCloudDemoSequence({ vault, relay }) {
  const coder = vault.primary
  await relay.syncNow()
  await vault.llm('/v1/chat/completions', {
    model: 'gpt-4.1',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'Sentinel Guard Cloud demo call' }]
  }, {}, coder)
  vault.guard({ kind: 'shell', command: 'git push origin feat/cloud-demo' }, coder.signal, coder).catch(() => {})
  await relay.syncNow()
  await relay.archiveAudit()
}
