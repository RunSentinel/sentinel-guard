import { generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { inspect, failure, check, fingerprint, containsSecret, proRequired } from './policy.mjs'
import { shiftEvidence, observeEvent, savingsPreview } from './coverage.mjs'
import { prepare, usage, mockReply, mockStreamChunks, extractStreamUsage, forward, forwardStream, UpstreamRejectionError } from './providers.mjs'
import { LedgerStore, summarizeProviders } from './store.mjs'
import { createNotifier } from './notify.mjs'
import { suspectsNow } from './kill-tree.mjs'

export function token(prefix) {
  return prefix + randomBytes(32).toString('base64url')
}

export function verifyAudit(audit, publicKey) {
  return verify(null, Buffer.from(JSON.stringify(audit.record)), publicKey, Buffer.from(audit.signature, 'base64'))
}

// A provider can interleave text and several tool calls in a single stream.
function* streamFragments(data) {
  const delta = data?.choices?.[0]?.delta ?? data?.delta
  if (typeof data === 'string') {
    yield [0, data]
  } else if (typeof delta === 'string') {
    yield [data.output_index ?? 0, delta]
  } else if (delta) {
    const text = delta.content ?? delta.text ?? delta.partial_json ?? delta.thinking ?? delta.function_call?.arguments
    if (typeof text === 'string') yield [data.index ?? 0, text]
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const args = call?.function?.arguments
        if (typeof args === 'string') yield ['tool:' + call.index, args]
      }
    }
  } else {
    const parts = data?.candidates?.[0]?.content?.parts
    if (Array.isArray(parts)) yield [0, parts.map(part => part?.text).join('')]
    if (typeof data?.error?.message === 'string') yield ['error', data.error.message]
  }
}

export class Vault {
  constructor(config, {
    mock = false,
    wrapping = false,
    keys = {},
    secrets = [],
    telegramToken,
    send = forward,
    sendStream = forwardStream,
    notifier = null,
    store = null
  } = {}) {
    const fleet = Object.entries(config.agents ?? { [config.agent]: {} })
    check(fleet.length)
    this.config = { ...config, agent: fleet[0][0] }
    this.keys = keys
    this.secrets = [...new Set([...secrets, telegramToken, ...Object.values(keys)].filter(Boolean))]
    this.mock = mock
    this.send = send
    this.sendStream = sendStream
    this.store = store ?? (config.db ? new LedgerStore(config.db) : null)
    this.notify = notifier ?? createNotifier(config.notify)
    this.start = config.start ? Date.parse(config.start) : Date.now()
    this.end = this.start + config.hours * 3600000
    check(Number.isFinite(this.start) && this.start <= Date.now() && this.end > Date.now(), 'Outside shift window')
    this.cap = Math.round(config.cap * 1e9)
    check(this.cap > 0)

    this.shiftId = token('shf_')
    this.spent = 0
    this.reserved = 0
    this.requests = 0
    this.tokens = 0
    this.routed = 0
    this.saved = 0
    this.mode = 'live'
    this.freezeReason = null
    this.endedAt = null
    this.contractPreview = false
    this.eventSeq = 0
    this.models = new Map()
    this.providerErrors = 0
    this.rateLimits = 0
    this.lastProviderError = null
    this.policies = { ask: true, loop: true, routing: false }
    this.controller = new AbortController()
    this.signal = this.controller.signal
    // Unlike the signal above, only for a kill: a shift that ended in another way still runs its contract tests.
    this.killed = new AbortController()
    this.agents = new Map(fleet.map(([name, spec]) => {
      const controller = new AbortController()
      const cap = Math.round((spec.cap ?? config.cap) * 1e9)
      check(cap > 0 && cap <= this.cap)
      return [name, {
        name, status: 'live', cap, spent: 0, reserved: 0, saved: 0, routed: 0,
        requests: 0, tokens: 0, blocks: 0, providerErrors: 0,
        lastActivity: Date.now(), lastAction: null,
        rules: [...config.rules, ...(spec.rules ?? [])], sessionRules: [],
        freezeReason: null, controller, programs: new Set(), stops: new Set(),
        // Programs that may still run without being in either set: 'restart' (from before it) or 'ctrl-c'.
        unsure: null,
        signal: AbortSignal.any([this.signal, controller.signal])
      }]
    }))
    this.primary = this.agents.get(this.config.agent)
    this.pending = new Map()
    this.decisions = new Map()
    this.repeats = new Map()
    this.events = []
    this.blocks = 0
    this.lastActivity = Date.now()
    this.idle = false
    this.interrupted = false
    this.listeners = new Set()
    this.approvalListeners = new Set()
    this.pair = generateKeyPairSync('ed25519')
    this.publicKey = this.pair.publicKey.export({ type: 'spki', format: 'pem' })
    this.timer = null
    this.pulse = null

    let resumed = false
    if (this.store) {
      const prev = this.store.loadActiveShift(this.config.agent, Date.now())
      if (prev && !(wrapping && ['closed', 'killed'].includes(prev.mode))) {
        resumed = true
        this.shiftId = prev.id
        this.start = prev.start_ms
        this.end = prev.end_ms
        if (Number.isSafeInteger(prev.cap_nano) && prev.cap_nano > 0) this.cap = prev.cap_nano
        this.spent = prev.spent_nano
        const orphanedReserved = Number.isSafeInteger(prev.reserved_nano) && prev.reserved_nano > 0 ? prev.reserved_nano : 0
        if (orphanedReserved > 0) this.spent += orphanedReserved
        this.requests = prev.requests
        this.tokens = prev.tokens
        this.blocks = prev.blocks
        this.events = prev.events.map(entry => ({
          ...entry,
          seq: Number.isSafeInteger(entry.seq) ? entry.seq : ++this.eventSeq
        }))
        if (this.events.length) this.eventSeq = Math.max(this.eventSeq, this.events.at(-1).seq)
        for (const row of prev.models ?? []) {
          this.models.set(row.provider + '\0' + row.model, {
            provider: row.provider,
            model: row.model,
            requests: row.requests,
            promptTokens: row.prompt_tokens,
            completionTokens: row.completion_tokens,
            cacheReadTokens: row.cache_read_tokens,
            cacheCreateTokens: row.cache_create_tokens,
            tokens: row.tokens,
            spent: row.spent_nano,
            saved: row.saved_nano,
            routed: row.routed,
            errors: row.errors,
            rateLimits: row.rate_limits
          })
          this.providerErrors += row.errors
          this.rateLimits += row.rate_limits
        }
        const hasUncertain = this.events.some(entry => entry.type === 'uncertain')
        for (const entry of this.events) {
          const member = this.agents.get(entry.agent)
          if (member) {
            member.lastAction = entry.type
            member.lastActivity = entry.at
            if (entry.type === 'provider_error' || entry.type === 'uncertain') member.providerErrors++
          }
          if (entry.type === 'provider_error') {
            const match = /^(\w+) HTTP (\d+)$/.exec(entry.detail)
            if (match) {
              this.lastProviderError = { at: entry.at, agent: entry.agent, provider: match[1], status: Number(match[2]) }
            }
          }
        }
        for (const row of prev.agents ?? []) {
          this.saved += row.saved_nano
          this.routed += row.routed
          const member = this.agents.get(row.agent)
          // An agent that is no longer in the configuration still counts for the shift.
          if (!row.programs_stopped) (member ?? this.primary).unsure = 'restart'
          if (!member) continue
          Object.assign(member, {
            status: row.status,
            cap: Number.isSafeInteger(row.cap_nano) && row.cap_nano > 0 ? row.cap_nano : member.cap,
            spent: row.spent_nano + (Number.isSafeInteger(row.reserved_nano) && row.reserved_nano > 0 ? row.reserved_nano : 0),
            saved: row.saved_nano,
            requests: row.requests, tokens: row.tokens, blocks: row.blocks, routed: row.routed
          })
          const memberHasUncertainEvent = this.events.some(entry => entry.agent === member.name && entry.type === 'uncertain')
          const memberUncertain = row.freeze_reason === 'uncertain' ||
            (Number.isSafeInteger(row.reserved_nano) && row.reserved_nano > 0) ||
            memberHasUncertainEvent
          if (Number.isSafeInteger(row.reserved_nano) && row.reserved_nano > 0 && member.status === 'live') {
            member.status = 'frozen'
            member.freezeReason = 'uncertain'
          } else if (row.status === 'frozen' && memberUncertain) {
            member.freezeReason = 'uncertain'
          } else if (row.status === 'frozen' && row.freeze_reason) {
            member.freezeReason = row.freeze_reason
          }
          if (member.status !== 'killed' && member.spent >= member.cap) {
            member.status = 'frozen'
            member.freezeReason = memberUncertain ? 'uncertain' : 'budget'
          } else if (member.status === 'frozen') {
            const lastAgentFrozen = this.events.findLast(entry => entry.agent === member.name && entry.type === 'frozen')
            member.freezeReason = memberUncertain
              ? 'uncertain'
              : (row.freeze_reason ?? (/budget|cap/i.test(lastAgentFrozen?.detail ?? '') ? 'budget' : 'uncertain'))
          }
          if (['killed', 'frozen'].includes(member.status)) member.controller.abort()
        }
        if (prev.mode !== 'live' || this.spent >= this.cap || orphanedReserved > 0) {
          this.mode = prev.mode !== 'live' ? prev.mode : 'frozen'
          this.endedAt = this.events.at(-1)?.at ?? prev.updated_at ?? Date.now()
          if (this.mode === 'frozen') {
            const lastFrozen = this.events.findLast(entry => entry.type === 'frozen')
            const shiftUncertain = orphanedReserved > 0 || prev.freeze_reason === 'uncertain' || hasUncertain
            this.freezeReason = shiftUncertain
              ? 'uncertain'
              : (prev.freeze_reason ?? ((this.spent >= this.cap || /budget|cap/i.test(lastFrozen?.detail ?? ''))
                ? 'budget' : 'uncertain'))
          }
          this.controller.abort()
        }
      }
    }

    this._armTimers()
    this.wrapping = wrapping
    this.evidence = shiftEvidence(this.events)
    const startup = resumed
      ? `Resumed persisted shift ($${(this.spent / 1e9).toFixed(4)} already spent)`
      : (mock ? 'Simulation started' : 'Shift started')
    this.event('start', `${startup} · ${mock ? 'mock' : 'live'} · ${wrapping ? 'wrap' : 'proxy'}`)
  }

  _armTimers() {
    clearTimeout(this.timer)
    clearInterval(this.pulse)
    this.timer = null
    this.pulse = null
    if (this.mode !== 'live') return
    this.timer = setTimeout(() => this.stop('closed', 'Shift ended'), Math.max(1, this.end - Date.now()))
    this.timer.unref()
    this.pulse = setInterval(() => {
      if (!this.idle && Date.now() - this.lastActivity >= 300000) {
        this.idle = true
        this.event('heartbeat', 'No agent activity for five minutes')
      }
    }, 30000)
    this.pulse.unref()
  }

  _rebuildSignals() {
    this.signal = this.controller.signal
    for (const member of this.agents.values()) {
      member.signal = AbortSignal.any([this.signal, member.controller.signal])
    }
  }

  modelBucket(provider, model) {
    const key = provider + '\0' + model
    let bucket = this.models.get(key)
    if (!bucket) {
      bucket = {
        provider,
        model,
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        tokens: 0,
        spent: 0,
        saved: 0,
        routed: 0,
        errors: 0,
        rateLimits: 0
      }
      this.models.set(key, bucket)
    }
    return bucket
  }

  persistShift(event, { strict = false } = {}) {
    if (!this.store) return
    try {
      this.store.saveShift({
        id: this.shiftId,
        agent: this.config.agent,
        mode: this.mode,
        freezeReason: this.freezeReason,
        start: this.start,
        end: this.end,
        cap: this.cap,
        spent: this.spent,
        reserved: this.reserved,
        requests: this.requests,
        tokens: this.tokens,
        blocks: this.blocks,
        agents: this.agents,
        models: this.models
      }, event)
    } catch (error) {
      if (strict) throw error
    }
  }

  event = (type, detail, meta = {}, member = this.primary) => {
    if (type !== 'bot_denied' && /block|denied|quarantine|loop/.test(type)) {
      this.blocks++
      member.blocks++
    }
    const rawDetail = String(detail)
    const safe = this.secrets.some(value => rawDetail.includes(value)) ? '[redacted]' : rawDetail
    const seq = ++this.eventSeq
    const entry = { seq, at: Date.now(), agent: member.name, type, detail: safe.slice(0, 260).toWellFormed(), spent: this.spent / 1e9 }
    member.lastAction = type
    this.events.push(entry)
    observeEvent(this.evidence, entry)
    this.persistShift(entry)
    const notification = {
      type,
      detail: entry.detail,
      agent: member.name,
      mode: this.mode,
      spent: entry.spent,
      cap: this.cap / 1e9,
      ...meta
    }
    if (type !== 'bot_denied') {
      this.notify(notification)
      this.telegram?.notify(notification)
    }
    for (const listener of this.listeners) listener()
  }

  publicData(data) {
    const serialized = JSON.stringify(data)
    if (!containsSecret(serialized, this.secrets)) return data
    return JSON.parse(JSON.stringify(data, (_, value) => {
      if (typeof value !== 'string') return value
      if (this.secrets.some(secret => value.includes(secret))) return '[redacted]'
      return value
    }))
  }

  summary() {
    const { mode, start, end, requests, tokens, blocks, routed } = this
    return {
      id: this.shiftId, agent: this.config.agent, agentCount: this.agents.size,
      mode, start, end, requests, tokens, blocks, routed,
      spent: this.spent / 1e9, cap: this.cap / 1e9, saved: this.saved / 1e9
    }
  }

  state(full = false) {
    const { mock, mode, start, end, requests, tokens, policies } = this
    const { agent, approvalSeconds } = this.config
    const spent = this.spent / 1e9
    const cap = this.cap / 1e9
    const pending = Array.from(
      this.pending.values(),
      ({ id, agent, label, kind, target, at, expiresAt, preview, isHook, action }) => ({
        id, agent, label, kind, target, at, expiresAt, preview,
        ...(isHook ? { isHook: true } : {}),
        ...(kind === 'mcp' && action?.server ? { server: action.server } : {}),
        ...(kind === 'mcp' && action?.toolHash ? { toolHash: action.toolHash.slice(0, 12) } : {})
      })
    )
    const agents = Array.from(this.agents.values(), member => ({
      name: member.name, status: member.status, cap: member.cap / 1e9, spent: member.spent / 1e9,
      reserved: member.reserved / 1e9, saved: member.saved / 1e9, requests: member.requests,
      tokens: member.tokens, blocks: member.blocks, routed: member.routed,
      providerErrors: member.providerErrors, sessionRules: member.sessionRules.length,
      freezeReason: member.freezeReason,
      lastActivity: member.lastActivity, lastAction: member.lastAction
    }))
    const models = Array.from(this.models.values(), item => ({
      ...item,
      spent: item.spent / 1e9,
      saved: item.saved / 1e9
    })).sort((a, b) =>
      b.spent - a.spent || b.requests - a.requests ||
      (a.model < b.model ? -1 : a.model > b.model ? 1 : a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0)
    )
    const providers = summarizeProviders(models)
    const sessionRules = Array.from(this.agents.values()).flatMap(member =>
      member.sessionRules.map(rule => ({
        agent: member.name,
        kind: rule.kind,
        match: rule.match,
        ...(rule.server ? { server: rule.server } : {}),
        ...(rule.toolHash ? { toolHash: rule.toolHash.slice(0, 12) } : {}),
        effect: rule.effect,
        addedAt: rule.addedAt,
        approvalId: rule.approvalId
      }))
    )
    let burnRatePerHour = 0
    let projectedSpend = 0
    let etaCapMs = null
    let willExceedCap = false
    if (this.spent > 0) {
      const refNow = this.endedAt ?? Date.now()
      const elapsedMs = Math.max(60_000, refNow - this.start)
      const remainingMs = Math.max(0, this.end - refNow)
      burnRatePerHour = spent / (elapsedMs / 3600000)
      projectedSpend = spent + burnRatePerHour * (remainingMs / 3600000)
      if (this.spent >= this.cap) {
        etaCapMs = 0
        willExceedCap = true
      } else if (burnRatePerHour > 0) {
        etaCapMs = Math.round(((cap - spent) / burnRatePerHour) * 3600000)
        willExceedCap = projectedSpend > cap
      }
    }
    const events = full ? this.events : this.events.slice(-100)
    const blocks = this.blocks
    const brief = [
      agent + ' · ' + mode + (this.store ? ' · sqlite' : ''),
      requests + ' model requests · ' + tokens + ' tokens',
      '$' + spent.toFixed(6) + ' of $' + cap.toFixed(2),
      blocks + ' blocked or denied · ' + pending.length + ' waiting',
      this.verdict
        ? (this.verdict.done ? 'Done · verified' : 'Verification failed') + '\n' + this.verdict.summary
        : (this.config.contract ? 'Contract verification pending' : 'No contract configured'),
      this.resolution ?? ''
    ].filter(Boolean).join('\n')
    const contract = this.verdict ? {
      done: Boolean(this.verdict.done),
      summary: this.verdict.summary ?? '',
      paths: this.verdict.paths ?? [],
      violations: this.verdict.violations ?? [],
      exitCode: this.verdict.exitCode ?? null
    } : null
    const review = this.managed && contract && !this.resolution
      ? { merge: contract.done && mode === 'closed' && contract.paths.length > 0 }
      : null
    return this.publicData({
      mock, mode, start, end, requests, tokens, policies, agent, spent, cap,
      reserved: this.reserved / 1e9, blocks, routed: this.routed, saved: this.saved / 1e9,
      eventSeq: this.eventSeq, approvalSeconds,
      providerErrors: this.providerErrors, rateLimits: this.rateLimits,
      lastProviderError: this.lastProviderError,
      burnRatePerHour, projectedSpend, etaCapMs, willExceedCap,
      freezeReason: this.freezeReason, contractPreview: this.contractPreview,
      models, providers, sessionRules,
      dbEnabled: Boolean(this.store), notifyEnabled: Boolean(this.config.notify?.url),
      telegramEnabled: Boolean(this.telegram),
      cloudEnabled: Boolean(this.cloudEnabled),
      // Map the server's legacy relay identifier to the public machine label.
      cloudMachineId: this['cloudBro' + 'kerId'] ?? null,
      coverage: { wrapping: this.wrapping, hookObserved: this.evidence.hookObserved },
      savingsPreview: savingsPreview(this.evidence),
      mcpServers: [],
      agents, pending, events, brief, review, contract, resolution: this.resolution ?? null
    })
  }

  audit() {
    const record = this.publicData({ ...this.state(true), exported: Date.now(), contract: this.verdict })
    const signature = sign(null, Buffer.from(JSON.stringify(record)), this.pair.privateKey).toString('base64')
    return { record, signature, publicKey: this.publicKey }
  }

  stop(mode = 'killed', reason = 'Operator kill', member = this.primary, freezeReason = null) {
    if (mode === 'killed') this.killed.abort()
    this.finish(mode, reason, member, freezeReason)
  }

  // The shift is over, also when its worker has ended by itself. Unlike a kill, that leaves the contract's tests alone.
  finish(mode, reason, member = this.primary, freezeReason = null) {
    if (this.mode === 'killed') return
    if (mode !== 'killed' && this.mode !== 'live') {
      if (this.mode === 'frozen' && mode === 'frozen' && freezeReason === 'uncertain' && this.freezeReason !== 'uncertain') {
        this.freezeReason = 'uncertain'
        this.persistShift()
      }
      return
    }
    this.mode = mode
    this.freezeReason = mode === 'frozen' ? (freezeReason ?? 'unknown') : null
    this.endedAt = Date.now()
    clearTimeout(this.timer)
    clearInterval(this.pulse)
    this.timer = null
    this.pulse = null
    this.controller.abort()
    for (const entry of this.pending.values()) entry.finish(false)
    this.event(mode, reason, {}, member)
  }

  // Waits for the attempts to end the agents' programs. Gives the names of those that may have left something running,
  // and { name, pid } for programs that still run and could be the agents'.
  async stopped(members = [...this.agents.values()]) {
    // Every listener to a stop gets to begin its attempt before we look.
    await null
    const asked = Date.now()
    const stops = members.flatMap(member => [...member.stops].map(stop => ({ member, stop })))
    const found = await Promise.all(stops.map(({ stop }) => stop))
    for (const [i, { member, stop }] of stops.entries()) {
      if (!Array.isArray(found[i])) continue
      // Those that were found earlier, such as after a time limit, may have ended since, or have started others.
      found[i] = await suspectsNow(stop.since, asked) ?? found[i]
      if (!found[i].length && member.stops.delete(stop)) this.persistShift()
    }
    const left = found.flat().filter(Boolean)
    return [...new Map(left.map(item => [item.pid ?? item, item])).values()]
  }

  close(mode = 'killed', reason = 'Operator kill') {
    this.telegram?.close()
    this.telegram = null
    this.stop(mode, reason)
    if (this.store) {
      try { this.store.close() } catch {}
      this.store = null
    }
  }

  active(member) {
    if (Date.now() >= this.end) this.stop('closed', 'Shift ended')
    if (this.mode !== 'live') throw failure(423, 'Shift ' + this.mode)
    if (member && member.status !== 'live') throw failure(423, 'Agent ' + member.status)
  }

  heartbeat(member = this.primary) {
    this.lastActivity = Date.now()
    member.lastActivity = this.lastActivity
    if (this.idle) this.event('heartbeat', 'Agent active again', {}, member)
    this.idle = false
  }

  guard = async (action, signal, member = this.primary) => {
    this.active(member)
    signal?.throwIfAborted()
    const { effect, label, reason } = inspect(action, member.rules, this.secrets, false, member.sessionRules)
    if (effect === 'ALLOW') return
    if (effect === 'BLOCK' || effect === 'QUARANTINE' || !this.policies.ask) {
      this.event(effect === 'QUARANTINE' ? 'quarantine' : 'block', reason ?? 'Approvals disabled', {}, member)
      throw failure(403, reason ?? 'Approvals disabled')
    }
    const key = fingerprint({ agent: member.name, action })
    const recent = this.decisions.get(key)
    if (recent && recent > Date.now()) throw failure(409, 'Duplicate action already decided')
    let entry = this.pending.get(key)
    if (entry && action.kind === 'llm') throw failure(409, 'Duplicate model request awaiting approval')
    if (!entry) {
      if (this.pending.size >= 32) throw failure(429, 'Approval queue full')
      const id = token('ask_')
      const { promise, resolve } = Promise.withResolvers()
      let settled = false
      const finish = (approved, resolution = approved ? 'approved' : 'denied') => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.pending.delete(key)
        this.decisions.set(key, Date.now() + 60000)
        resolve(approved)
        const decidedAt = Date.now()
        for (const listener of this.approvalListeners) {
          listener({ id, agent: member.name, fingerprint: key, status: resolution, decidedAt })
        }
        this.event(approved ? 'approved' : 'denied', entry.label, { approvalId: id }, member)
      }
      const timer = setTimeout(() => finish(false, 'expired'), this.config.approvalSeconds * 1000)
      const preview = JSON.stringify(action)
      if (preview.length > 4096) {
        clearTimeout(timer)
        throw failure(403, 'Action too large to review')
      }
      const now = Date.now()
      entry = {
        id,
        agent: member.name,
        kind: action.kind,
        target: label,
        label: action.kind + ' · ' + label + ' · ' + key.slice(0, 12),
        at: now,
        expiresAt: now + this.config.approvalSeconds * 1000,
        preview,
        action,
        fingerprint: key,
        promise,
        finish
      }
      this.pending.set(key, entry)
      this.event('ask', entry.label, { approvalId: id }, member)
    }
    if (!await entry.promise) throw failure(403, 'Denied')
    this.active(member)
    signal?.throwIfAborted()
  }

  // Dedicated single-use authorization for external hook callers (never coalesces across callers).
  hookGuard = async ({ action, callId, client = 'hook', cwd = '' }, signal, member = this.primary) => {
    this.active(member)
    signal?.throwIfAborted()
    check(typeof callId === 'string' && callId.length > 0 && callId.length <= 128, 'Missing hook callId')
    const { effect, label, reason } = inspect(action, member.rules, this.secrets, false, member.sessionRules)
    if (!this.evidence.hookObserved) {
      this.event('hook_check', 'First explicit hook check this shift', {}, member)
    }
    if (effect === 'ALLOW') return { allowed: true, decision: 'ALLOW', callId }
    if (effect === 'BLOCK' || effect === 'QUARANTINE' || !this.policies.ask) {
      this.event(effect === 'QUARANTINE' ? 'quarantine' : 'block', `[hook:${client}] ${reason ?? 'Approvals disabled'}`, {}, member)
      throw failure(403, reason ?? 'Approvals disabled')
    }
    if (this.pending.size >= 32) throw failure(429, 'Approval queue full')
    const id = token('ask_')
    const key = fingerprint({ agent: member.name, hook: true, callId, client, cwd, action })
    if (this.pending.has(key) || (this.decisions.get(key) ?? 0) > Date.now()) {
      throw failure(409, 'Hook callId already used')
    }
    const preview = JSON.stringify({ client, callId, cwd, action })
    if (preview.length > 4096) throw failure(403, 'Action too large to review')
    const { promise, resolve } = Promise.withResolvers()
    let settled = false
    const finish = (approved, resolution = approved ? 'approved' : 'denied') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      this.pending.delete(key)
      this.decisions.set(key, Date.now() + 60000)
      resolve(approved)
      const decidedAt = Date.now()
      for (const listener of this.approvalListeners) {
        listener({ id, agent: member.name, fingerprint: key, status: resolution, decidedAt })
      }
      this.event(approved ? 'approved' : 'denied', entry.label, { approvalId: id }, member)
    }
    const timer = setTimeout(() => finish(false, 'expired'), this.config.approvalSeconds * 1000)
    const expireApproval = () => finish(false, 'expired')
    signal?.addEventListener('abort', expireApproval, { once: true })
    const now = Date.now()
    const entry = {
      id,
      agent: member.name,
      isHook: true,
      kind: action.kind,
      target: label,
      label: `[hook:${client}] ${action.kind} · ${label} · ${key.slice(0, 12)}`,
      at: now,
      expiresAt: now + this.config.approvalSeconds * 1000,
      preview,
      action,
      fingerprint: key,
      promise,
      finish
    }
    this.pending.set(key, entry)
    this.event('ask', entry.label, { approvalId: id }, member)
    try {
      if (!await entry.promise) throw failure(403, 'Denied')
      this.active(member)
      signal?.throwIfAborted()
      return { allowed: true, decision: 'ALLOW', callId, approvalId: id }
    } finally {
      signal?.removeEventListener('abort', expireApproval)
    }
  }

  stopAgent(member, status, reason, freezeReason = null) {
    if (member.status === 'killed') return
    member.status = status
    member.freezeReason = status === 'frozen' ? (freezeReason ?? 'unknown') : null
    member.controller.abort()
    for (const entry of this.pending.values()) {
      if (entry.agent === member.name) entry.finish(false)
    }
    this.event(status, reason, {}, member)
  }

  admin({ action, id, key, agent, op, cap, minutes, kind, match, approvalId }) {
    if (action === 'kill') return this.stop()
    if (action === 'cap') {
      if (Date.now() >= this.end) this.stop('closed', 'Shift ended')
      if (this.mode === 'killed' || this.mode === 'closed') throw failure(423, 'Shift ' + this.mode)
      check(typeof cap === 'number' && Number.isFinite(cap) && cap > 0 && cap <= 100000, 'Invalid spend cap')
      const nextCap = Math.round(cap * 1e9)
      check(nextCap > 0, 'Invalid spend cap')
      if (agent !== undefined) {
        check(typeof agent === 'string')
        const member = this.agents.get(agent)
        if (!member) throw failure(404, 'Unknown agent')
        if (member.status === 'killed') throw failure(409, 'Cannot change cap on killed agent')
        check(nextCap <= this.cap, 'Agent cap cannot exceed shift cap')
        const prevCap = member.cap
        member.cap = nextCap
        const shouldFreeze = member.status === 'live' && member.cap <= member.spent + member.reserved
        if (member.status === 'frozen' && member.freezeReason === 'budget' &&
            member.cap > member.spent + member.reserved) {
          member.status = 'live'
          member.freezeReason = null
          member.controller = new AbortController()
          this._rebuildSignals()
        }
        this.event('cap', `${member.name} cap $${(prevCap / 1e9).toFixed(2)} -> $${(nextCap / 1e9).toFixed(2)}`,
          { cap: nextCap / 1e9 }, member)
        if (shouldFreeze) {
          this.stopAgent(member, 'frozen', 'Agent cap lowered to or below spent', 'budget')
        }
        return
      }
      const prevCap = this.cap
      this.cap = nextCap
      const syncPrimary = this.agents.size === 1 && this.primary.cap === prevCap
      if (syncPrimary) this.primary.cap = nextCap
      const frozenAgents = []
      for (const member of this.agents.values()) {
        if (member.cap > nextCap) member.cap = nextCap
        if (member.status === 'live' && member.cap <= member.spent + member.reserved) frozenAgents.push(member)
      }
      const postVerdict = Boolean(this.verdict && !this.contractPreview)
      const canUnfreezeShift = this.mode === 'frozen' && this.freezeReason === 'budget' &&
        this.cap > this.spent + this.reserved && !postVerdict && Date.now() < this.end
      if (canUnfreezeShift) {
        this.mode = 'live'
        this.freezeReason = null
        this.endedAt = null
        this.controller = new AbortController()
      }
      let rebuilt = canUnfreezeShift
      if (syncPrimary && this.mode === 'live' && this.primary.status === 'frozen' &&
          this.primary.freezeReason === 'budget' && this.primary.cap > this.primary.spent + this.primary.reserved) {
        this.primary.status = 'live'
        this.primary.freezeReason = null
        this.primary.controller = new AbortController()
        rebuilt = true
      }
      if (rebuilt) this._rebuildSignals()
      if (canUnfreezeShift) this._armTimers()
      this.event('cap', `Shift cap $${(prevCap / 1e9).toFixed(2)} -> $${(nextCap / 1e9).toFixed(2)}`,
        { cap: nextCap / 1e9 })
      if (this.mode === 'live' && this.cap <= this.spent + this.reserved) {
        this.stop('frozen', 'Shift cap lowered to or below spent', this.primary, 'budget')
      }
      for (const member of frozenAgents) {
        if (member.status === 'live') {
          this.stopAgent(member, 'frozen', 'Agent cap lowered to or below spent', 'budget')
        }
      }
      return
    }
    if (action === 'extend') {
      if (Date.now() >= this.end) this.stop('closed', 'Shift ended')
      if (this.mode === 'killed' || this.mode === 'closed' || Date.now() >= this.end) {
        throw failure(423, 'Shift ' + this.mode)
      }
      check(Number.isInteger(minutes) && minutes >= 1 && minutes <= 720, 'Extension must be 1–720 minutes')
      const nextEnd = this.end + minutes * 60000
      check(nextEnd - this.start <= 48 * 3600000, 'Shift cannot exceed 48 hours total')
      check(nextEnd - Date.now() <= 24 * 3600000, 'Shift cannot extend more than 24 hours ahead')
      this.end = nextEnd
      if (this.mode === 'live') this._armTimers()
      this.event('extend', `Shift extended +${minutes}m (ends ${new Date(this.end).toISOString()})`,
        { minutes, end: this.end })
      return
    }
    if (action === 'revoke_rule') {
      if (Date.now() >= this.end) this.stop('closed', 'Shift ended')
      if (this.mode === 'killed' || this.mode === 'closed') throw failure(423, 'Shift ' + this.mode)
      check(agent === undefined || typeof agent === 'string')
      const member = this.agents.get(agent ?? this.primary.name)
      if (!member) throw failure(404, 'Unknown agent')
      let index = -1
      if (approvalId !== undefined) {
        check(typeof approvalId === 'string' && approvalId.length > 0 && approvalId.length <= 128)
        index = member.sessionRules.findIndex(rule => rule.approvalId === approvalId)
      } else {
        check(['file', 'shell', 'mcp'].includes(kind))
        check(typeof match === 'string' && match.length > 0 && match.length <= 256)
        index = member.sessionRules.findIndex(rule => rule.kind === kind && rule.match === match)
      }
      if (index < 0) throw failure(404, 'Session rule not found')
      const [removed] = member.sessionRules.splice(index, 1)
      this.event('rule_revoked', `${removed.kind} ${removed.match}`, { kind: removed.kind, match: removed.match, approvalId: removed.approvalId }, member)
      return
    }
    this.active()
    if (action === 'agent') {
      check(['pause', 'resume', 'kill'].includes(op))
      const member = this.agents.get(agent)
      if (!member) throw failure(404, 'Unknown agent')
      if (op === 'kill') return this.stopAgent(member, 'killed', 'Operator killed agent')
      if (op === 'pause') this.active(member)
      if (op === 'resume' && member.status !== 'paused') throw failure(409, 'Agent is not paused')
      member.status = op === 'pause' ? 'paused' : 'live'
      this.event(member.status, 'Operator ' + op, {}, member)
      return
    }
    if (action === 'toggle') {
      if (key === 'routing') throw proRequired('Automatic model routing')
      check(Object.hasOwn(this.policies, key))
      this.policies[key] = !this.policies[key]
      if (key === 'ask' && !this.policies.ask) {
        for (const item of this.pending.values()) item.finish(false)
      }
      this.event('policy', key + ' ' + (this.policies[key] ? 'on' : 'off'))
      return
    }
    if (action === 'approve_session') {
      const entry = Array.from(this.pending.values()).find(item => item.id === id)
      if (!entry) throw failure(404, 'Approval expired')
      if (entry.isHook) throw failure(409, 'Hook approvals are single-use only')
      const member = this.agents.get(entry.agent)
      if (!member) throw failure(404, 'Unknown agent')
      this.active(member)
      check(['file', 'shell', 'mcp'].includes(entry.kind), 'Session approval only supports file, shell, or mcp actions')
      const matchServer = entry.kind === 'mcp' ? entry.action?.server : undefined
      const matchToolHash = entry.kind === 'mcp' ? entry.action?.toolHash : undefined
      if (entry.kind === 'mcp' && (!matchServer || !matchToolHash)) {
        throw failure(409, 'MCP session approval requires server and toolHash')
      }
      const existing = member.sessionRules.find(rule =>
        rule.kind === entry.kind &&
        rule.match === entry.target &&
        (entry.kind !== 'mcp' || (rule.server === matchServer && rule.toolHash === matchToolHash))
      )
      if (!existing) {
        if (member.sessionRules.length >= 64) throw failure(429, 'Session rule limit reached')
        member.sessionRules.push({
          kind: entry.kind,
          match: entry.target,
          ...(matchServer !== undefined ? { server: matchServer } : {}),
          ...(matchToolHash !== undefined ? { toolHash: matchToolHash } : {}),
          effect: 'ALLOW',
          addedAt: Date.now(),
          approvalId: entry.id
        })
      }
      entry.finish(true)
      const duplicates = Array.from(this.pending.values()).filter(
        other => !other.isHook && other.agent === entry.agent && other.kind === entry.kind && other.target === entry.target
      )
      for (const other of duplicates) {
        if (inspect(other.action, member.rules, this.secrets, false, member.sessionRules).effect === 'ALLOW') {
          other.finish(true)
        }
      }
      if (!existing) {
        this.event('rule_added', `${entry.kind} ${entry.target} (session ALLOW)`,
          { kind: entry.kind, match: entry.target, approvalId: entry.id }, member)
      }
      return
    }
    check(action === 'approve' || action === 'deny')
    const entry = Array.from(this.pending.values()).find(item => item.id === id)
    if (!entry) throw failure(404, 'Approval expired')
    if (action === 'approve') {
      const member = this.agents.get(entry.agent)
      if (member) this.active(member)
    }
    entry.finish(action === 'approve')
  }

  async _reserveLlm(path, body, reqHeaders, member) {
    this.active(member)
    const request = prepare(path, body, this.policies.routing, this.config.routeBytes, this.config.models, reqHeaders)
    await this.guard({ kind: 'llm', provider: request.provider, body }, member.signal, member)
    this.active(member)
    const key = fingerprint({ agent: member.name, path, body })
    const now = Date.now()
    const retries = (this.repeats.get(key) ?? []).filter(time => time > now - 60000)
    if (this.policies.loop && retries.length >= this.config.repeatLimit) {
      this.event('loop', 'Repeated request blocked', {}, member)
      throw failure(429, 'Retry loop')
    }
    if (!this.mock && !this.keys[request.provider]) throw failure(503, 'Provider key unavailable')
    if (this.spent + this.reserved + request.reserve > this.cap) {
      this.stop('frozen', 'Insufficient budget for reservation', member, 'budget')
      throw failure(402, 'Spend cap')
    }
    if (member.spent + member.reserved + request.reserve > member.cap) {
      this.stopAgent(member, 'frozen', 'Insufficient agent budget for reservation', 'budget')
      throw failure(402, 'Agent spend cap')
    }
    this.repeats.set(key, [...retries, now])
    this.reserved += request.reserve
    this.requests++
    member.reserved += request.reserve
    member.requests++
    try {
      this.persistShift(undefined, { strict: true })
    } catch {
      this.reserved -= request.reserve
      this.requests--
      member.reserved -= request.reserve
      member.requests--
      throw failure(503, 'Reservation persistence failed')
    }
    if (request.bytes >= this.config.routeBytes) this.event('context', request.bytes + ' bytes · ' + request.model, {}, member)
    this.event('request', request.provider + ' · ' + request.model + (request.stream ? ' · stream' : ''), {}, member)
    return request
  }

  rejectUnbilled(member, request, error) {
    if (!(error instanceof UpstreamRejectionError) || !error.unbilled || member.signal.aborted) return
    this.reserved -= request.reserve
    member.reserved -= request.reserve
    this.persistShift()
    const bucket = this.modelBucket(request.provider, request.model)
    this.providerErrors++
    member.providerErrors++
    bucket.errors++
    if (error.status === 429) {
      this.rateLimits++
      bucket.rateLimits++
    }
    this.lastProviderError = {
      at: Date.now(),
      agent: member.name,
      provider: request.provider,
      status: error.status
    }
    this.event(
      'provider_error',
      request.provider + ' HTTP ' + error.status,
      { status: error.status, retryAfter: error.retryAfter },
      member
    )
    let message = error.message
    for (const secret of this.secrets) message = message.replaceAll(secret, '[redacted]')
    throw new UpstreamRejectionError(error.status, message, error.retryAfter)
  }

  settle(member, request, charge) {
    const bucket = this.modelBucket(request.provider, request.model)
    const cost = charge?.cost ?? request.reserve
    for (const ledger of [this, member]) {
      ledger.reserved -= request.reserve
      ledger.spent += cost
      ledger.tokens += charge?.tokens ?? 0
    }
    bucket.requests++
    bucket.spent += cost
    if (!charge) {
      this.providerErrors++
      member.providerErrors++
      bucket.errors++
      if (member.status === 'killed') {
        if (this.spent >= this.cap && this.mode !== 'killed') {
          this.stop('frozen', 'Unconfirmed charge held at reservation', member, 'uncertain')
        }
      } else {
        if (member.status === 'frozen') member.freezeReason = 'uncertain'
        if (this.mode !== 'killed') {
          this.stop('frozen', 'Unconfirmed charge held at reservation', member, 'uncertain')
        }
      }
      this.event('uncertain', request.provider + ' · reservation retained', {}, member)
      return
    }
    bucket.tokens += charge.tokens
    bucket.promptTokens += charge.prompt
    bucket.completionTokens += charge.completion
    bucket.cacheReadTokens += charge.cacheRead ?? 0
    bucket.cacheCreateTokens += charge.cacheCreate ?? 0
    if (request.model !== request.requested && request.requestedRates) {
      const wouldCost = charge.prompt * request.requestedRates[0] + charge.completion * request.requestedRates[1]
      const saved = Math.max(0, wouldCost - charge.cost)
      this.saved += saved
      member.saved += saved
      bucket.saved += saved
      this.routed++
      member.routed++
      bucket.routed++
    }
    const detail = request.model + ' · ' + charge.tokens + ' tokens' + (request.stream ? ' (stream)' : '')
    this.event('usage', detail, {}, member)
    if (this.spent >= this.cap) this.stop('frozen', 'Spend cap reached', member, 'budget')
    else if (member.spent >= member.cap) this.stopAgent(member, 'frozen', 'Agent spend cap reached', 'budget')
  }

  async llm(path, body, reqHeaders = {}, member = this.primary) {
    const request = await this._reserveLlm(path, body, reqHeaders, member)
    let result, charge
    try {
      result = this.mock ? mockReply(request) : await this.send(request, this.keys, member.signal)
      member.signal.throwIfAborted()
      check(!containsSecret(JSON.stringify(result), this.secrets))
      charge = usage(request, result)
    } catch (error) {
      this.rejectUnbilled(member, request, error)
      this.settle(member, request)
      throw failure(502, 'Provider result unavailable')
    }
    this.settle(member, request, charge)
    return result
  }

  async llmStream(path, body, res, reqHeaders = {}, member = this.primary) {
    const request = await this._reserveLlm(path, body, reqHeaders, member)
    const sseLines = []
    const tailLength = Math.max(0, ...this.secrets.map(value => value.length - 1))
    const tails = new Map()
    const inspectLine = line => {
      sseLines.push(line)
      if (!line.startsWith('data:')) return
      const raw = line.slice(5).trim()
      if (!raw || raw === '[DONE]') return
      let data
      try { data = JSON.parse(raw) } catch { data = raw }
      check(!containsSecret(JSON.stringify(data), this.secrets))
      // Separate SSE deltas can spell a credential even when each JSON event is safe alone.
      for (const [channel, fragment] of streamFragments(data)) {
        const text = (tails.get(channel) ?? '') + fragment
        check(!this.secrets.some(value => text.includes(value)))
        if (tailLength) tails.set(channel, text.slice(-tailLength))
      }
    }
    let buffer = ''
    let upstreamBody = null
    let charge
    try {
      let response = null
      if (!this.mock) {
        response = await this.sendStream(request, this.keys, member.signal)
        upstreamBody = response.body
      }
      member.signal.throwIfAborted()
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive'
      })
      if (this.mock) {
        for (const chunk of mockStreamChunks(request)) {
          member.signal.throwIfAborted()
          check(!this.secrets.some(value => chunk.includes(value)))
          for (const line of chunk.split(/\r\n?|\n/)) inspectLine(line)
          res.write(chunk)
        }
      } else {
        const decoder = new TextDecoder('utf-8', { fatal: false })
        for await (const chunk of response.body) {
          member.signal.throwIfAborted()
          const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
          buffer += text
          check(!this.secrets.some(value => buffer.includes(value)))
          const end = Math.max(buffer.lastIndexOf('\r'), buffer.lastIndexOf('\n')) + 1
          if (end) {
            const complete = buffer.slice(0, end)
            buffer = buffer.slice(end)
            for (const line of complete.split(/\r\n?|\n/).slice(0, -1)) inspectLine(line)
            if (!res.destroyed) res.write(complete)
          }
        }
        buffer += decoder.decode()
        check(!this.secrets.some(value => buffer.includes(value)))
        if (buffer) {
          inspectLine(buffer)
          if (!res.destroyed) res.write(buffer)
        }
      }
      member.signal.throwIfAborted()
      const extracted = extractStreamUsage(request, sseLines)
      charge = usage(request, extracted)
    } catch (error) {
      if (!upstreamBody && !res.headersSent) this.rejectUnbilled(member, request, error)
      await upstreamBody?.cancel?.().catch(() => {})
      this.settle(member, request)
      if (!res.headersSent) throw failure(502, 'Provider stream unavailable')
      if (!res.destroyed) res.destroy()
      return
    }
    this.settle(member, request, charge)
    if (!res.destroyed) res.end()
  }
}
