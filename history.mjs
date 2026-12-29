import { stat } from 'node:fs/promises'
import { check } from './policy.mjs'
import { LedgerStore } from './store.mjs'
import { shiftEvidence, savingsPreview } from './coverage.mjs'

const TOKEN_PATTERN = /\bsnt_(?:live|ui|hook|cookie)_[\w-]+\b/g

function scrub(text, secrets = []) {
  let out = String(text ?? '').replace(TOKEN_PATTERN, '[redacted]')
  const sorted = [...new Set(secrets.filter(value => typeof value === 'string' && value.length > 0))]
    .sort((a, b) => b.length - a.length)
  for (const secret of sorted) {
    out = out.replaceAll(secret, '[redacted]')
    const escaped = JSON.stringify(secret).slice(1, -1)
    if (escaped !== secret) out = out.replaceAll(escaped, '[redacted]')
  }
  return out
}

function formatDuration(ms) {
  if (ms === null || !Number.isFinite(ms)) return 'n/a'
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

function budgetBar(pct, width = 20) {
  const ratio = Math.max(0, Math.min(1, pct / 100))
  const filled = Math.round(ratio * width)
  return '[' + '#'.repeat(filled) + '-'.repeat(width - filled) + ']'
}

function formatTable(rows, rightAlignFrom) {
  const widths = rows[0].map((_, column) => rows.reduce(
    (width, row) => Math.max(width, row[column].length), 0
  ))
  return rows.map(row => row.map((cell, column) => column < rightAlignFrom
    ? cell.padEnd(widths[column])
    : cell.padStart(widths[column])).join('  '))
}

export async function openReadOnly(dbPath) {
  try {
    await stat(dbPath)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  return new LedgerStore(dbPath, { readOnly: true })
}

async function readShifts(path, limit) {
  const store = await openReadOnly(path)
  if (!store) return null
  try {
    return store.listShifts(limit)
  } finally {
    store.close()
  }
}

export async function history({ db = 'sentinel.db', limit = '10', json }) {
  check(/^\d+$/.test(limit) && Number.isSafeInteger(Number(limit)) && Number(limit) > 0,
    '--limit must be a positive integer')
  const shifts = await readShifts(db, Number(limit))
  if (json) {
    console.log(JSON.stringify(shifts ?? []))
    return
  }
  if (!shifts?.length) {
    console.log(shifts ? 'No shifts recorded yet.' : 'No ledger found at ' + db + '. Run a shift with --db to record history.')
    return
  }

  const rows = [
    ['Started (UTC)', 'Agent', 'Mode', 'Requests', 'Tokens', 'Spent / cap', 'Blocks'],
    ...shifts.map(shift => [
      new Date(shift.start).toISOString(), shift.agent, shift.mode,
      String(shift.requests), String(shift.tokens),
      '$' + shift.spent.toFixed(6) + ' / $' + shift.cap.toFixed(2), String(shift.blocks)
    ])
  ]
  for (const line of formatTable(rows, 3)) console.log(line)
}

async function latestShift(db) {
  const store = await openReadOnly(db)
  if (!store) return { shift: null, reason: 'No ledger found at ' + db + '. Run a shift with --db to record status.' }
  try {
    const [latest] = store.listShifts(1)
    return latest ? { shift: store.getShift(latest.id) } : { shift: null, reason: 'No shifts recorded yet.' }
  } finally {
    store.close()
  }
}

export async function coverage({ db = 'sentinel.db', json = false } = {}) {
  const { shift } = await latestShift(db)
  const env = process.env
  const sentinelEnvPresent = Boolean(env.SENTINEL_URL && env.SENTINEL_TOKEN)
  const loopbackBases = ['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'GEMINI_API_BASE'].filter(name => {
    const url = URL.parse(env[name])
    return url && ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  })
  const { launch, source, hookObserved } = shiftEvidence(shift?.events ?? [])
  const lastShift = shift && { launch, source, hookObserved, mode: shift.mode, requests: shift.requests }
  const scope = [
    'Local settings and ledger history cannot verify a running wrapper, installed hooks or proxy connectivity.',
    'sentinel wrap supplies proxy URLs and an agent token. Clients must use the proxy URL for the hard spend cap and kill switch to cover model requests.',
    'Only explicit /guard, /action or /hook submissions get file and shell policy checks. The sentinel hook CLI requires Pro.',
    'Direct filesystem, shell and network calls bypass Sentinel, including direct provider calls from wrapped programs.'
  ]
  if (json) {
    console.log(JSON.stringify({ sentinelEnvPresent, loopbackBases, lastShift, scope }, null, 2))
    return
  }
  console.log('Free Core coverage · local observations only')
  console.log(`This environment · Sentinel URL and token ${sentinelEnvPresent ? 'present' : 'not both present'}`)
  console.log('Provider settings pointing to loopback · ' + (loopbackBases.join(', ') || 'none detected'))
  console.log(lastShift
    ? `Last recorded shift · launch: ${lastShift.launch} · source: ${lastShift.source} · ${lastShift.mode} · ${lastShift.requests} model requests · hook check ${lastShift.hookObserved ? 'observed' : 'not recorded'}`
    : 'No recorded shift. Wrap and hook activity unknown.')
  for (const line of scope) console.log(line)
}

function printPreview(preview) {
  console.log('\nPotential Pro Savings Preview')
  console.log(preview.message)
  console.log(preview.note)
}

export async function status({ db = 'sentinel.db', json = false } = {}, secrets = []) {
  const { shift, reason } = await latestShift(db)
  if (!shift) {
    console.log(json ? 'null' : reason)
    if (!json) printPreview(savingsPreview(shiftEvidence([])))
    return
  }

  const now = Date.now()
  const events = shift.events ?? []
  const expired = now >= shift.end
  const lastAt = events.length ? events[events.length - 1].at : null
  const effectiveEnd = shift.mode === 'live'
    ? Math.min(now, shift.end)
    : lastAt !== null
      ? Math.min(Math.max(shift.start, lastAt), shift.end)
      : Math.min(now, shift.end)
  const elapsedMs = Math.max(0, effectiveEnd - shift.start)
  const remainingMs = shift.mode === 'closed' || shift.mode === 'killed' ? 0 : Math.max(0, shift.end - now)
  const spent = Number(shift.spent ?? 0)
  const cap = Number(shift.cap ?? 0)
  const remainingBudget = Math.max(0, cap - spent)
  const budgetPct = cap > 0 ? Number(((spent / cap) * 100).toFixed(2)) : 0
  const saved = Number(shift.saved ?? 0)
  const routed = Number(shift.routed ?? 0)
  const requests = Number(shift.requests ?? 0)
  const tokens = Number(shift.tokens ?? 0)
  const blocks = Number(shift.blocks ?? 0)
  const burnRatePerHour = elapsedMs > 0 && spent > 0 ? (spent / elapsedMs) * 3600000 : 0
  const projectedRunwayMs = burnRatePerHour > 0
    ? Math.round((remainingBudget / burnRatePerHour) * 3600000)
    : null

  let pendingApprovals = 0
  if (shift.mode === 'live' && !expired) {
    for (const entry of events) {
      if (entry.type === 'ask') pendingApprovals++
      else if ((entry.type === 'approved' || entry.type === 'denied') && pendingApprovals > 0) pendingApprovals--
    }
  }

  const agents = (shift.agents ?? []).map(agent => {
    const aSpent = Number(agent.spent ?? 0)
    const aCap = Number(agent.cap ?? 0)
    return {
      ...agent,
      name: scrub(agent.name, secrets),
      spent: aSpent,
      cap: aCap,
      saved: Number(agent.saved ?? 0),
      budgetPct: aCap > 0 ? Number(((aSpent / aCap) * 100).toFixed(2)) : 0
    }
  })

  const models = Array.isArray(shift.models)
    ? shift.models.map(item => ({
        ...item,
        ...(item.model !== undefined && { model: scrub(item.model, secrets) }),
        ...(item.provider !== undefined && { provider: scrub(item.provider, secrets) })
      }))
    : undefined

  const rawLast = events.length ? events[events.length - 1] : null
  const lastEvent = rawLast ? {
    at: rawLast.at,
    agent: scrub(rawLast.agent ?? '', secrets),
    type: scrub(rawLast.type ?? '', secrets),
    detail: scrub(rawLast.detail ?? '', secrets),
    spent: rawLast.spent
  } : null

  const snapshot = {
    id: scrub(shift.id, secrets),
    agent: scrub(shift.agent, secrets),
    mode: shift.mode,
    expired,
    start: shift.start,
    end: shift.end,
    spent,
    cap,
    remainingBudget,
    budgetPct,
    saved,
    routed,
    requests,
    tokens,
    blocks,
    elapsedMs,
    remainingMs,
    burnRatePerHour,
    projectedRunwayMs,
    pendingApprovals,
    savingsPreview: savingsPreview(shiftEvidence(events)),
    agents,
    ...(models !== undefined && { models }),
    lastEvent
  }

  if (json) {
    console.log(JSON.stringify(snapshot, null, 2))
    return
  }

  const badge = '[' + String(snapshot.mode).toUpperCase() + (expired && snapshot.mode === 'live' ? ' · EXPIRED' : '') + ']'
  console.log(`Sentinel Shift Status · ${snapshot.id} · ${badge}`)
  console.log(`Started: ${new Date(snapshot.start).toISOString()} · Elapsed: ${formatDuration(elapsedMs)} · Remaining: ${formatDuration(remainingMs)}`)
  console.log(`Budget:  ${budgetBar(budgetPct)} ${budgetPct.toFixed(1)}% ($${spent.toFixed(4)} / $${cap.toFixed(2)} · $${remainingBudget.toFixed(4)} left)`)
  console.log(`Burn:    $${burnRatePerHour.toFixed(4)}/hr · Runway: ${formatDuration(projectedRunwayMs)} · Saved: $${saved.toFixed(4)} (${routed} routed)`)
  console.log(`Metrics: ${requests} requests · ${tokens} tokens · ${blocks} blocks · ${pendingApprovals} pending approvals`)

  if (agents.length) {
    console.log('')
    const rows = [
      ['Agent', 'Status', 'Spent / Cap', 'Budget', 'Saved', 'Requests', 'Blocks'],
      ...agents.map(agent => [
        agent.name,
        agent.status,
        '$' + agent.spent.toFixed(4) + ' / $' + agent.cap.toFixed(2),
        agent.budgetPct.toFixed(1) + '%',
        '$' + agent.saved.toFixed(4),
        String(agent.requests ?? 0),
        String(agent.blocks ?? 0)
      ])
    ]
    for (const line of formatTable(rows, 2)) console.log(line)
  }

  console.log('')
  if (lastEvent) {
    const actor = lastEvent.agent ? `[${lastEvent.agent}] ` : ''
    console.log(`Last event: ${new Date(lastEvent.at).toISOString()} · ${actor}${lastEvent.type} · ${lastEvent.detail}`)
  } else {
    console.log('Last event: none')
  }
  printPreview(snapshot.savingsPreview)
}
