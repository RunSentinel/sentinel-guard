import { check, failure } from './policy.mjs'

// Default pricing in integer nanodollars per token (USD per 1M tokens * 1000).
// Users can extend or override any model via `models:` in shift.yaml.
// Tuple shape: [provider, input, output, fallback, cacheRead, cacheCreate].
export const DEFAULT_MODELS = {
  'gpt-4.1': ['openai', 2000, 8000, 'gpt-4.1-mini', 500, 2000],
  'gpt-4.1-mini': ['openai', 400, 1600, undefined, 100, 400],
  'gpt-4o': ['openai', 2500, 10000, 'gpt-4o-mini', 1250, 2500],
  'gpt-4o-mini': ['openai', 150, 600, undefined, 75, 150],
  'gpt-5': ['openai', 1250, 10000, 'gpt-5-mini', 125, 1250],
  'gpt-5.1': ['openai', 1250, 10000, 'gpt-5-mini', 125, 1250],
  'gpt-5.2': ['openai', 1750, 14000, 'gpt-5-mini', 175, 1750],
  'gpt-5-mini': ['openai', 250, 2000, undefined, 25, 250],
  'o3': ['openai', 2000, 8000, 'o4-mini', 500, 2000],
  'o4-mini': ['openai', 1100, 4400, undefined, 275, 1100],
  'claude-sonnet-5': ['anthropic', 2000, 10000, 'claude-haiku-4-5-20251001', 200, 2500],
  'claude-sonnet-4-6': ['anthropic', 3000, 15000, 'claude-haiku-4-5-20251001', 300, 3750],
  'claude-sonnet-4-5': ['anthropic', 3000, 15000, 'claude-haiku-4-5-20251001', 300, 3750],
  'claude-opus-4-6': ['anthropic', 5000, 25000, 'claude-sonnet-4-6', 500, 6250],
  'claude-opus-4-5': ['anthropic', 5000, 25000, 'claude-sonnet-4-5', 500, 6250],
  'claude-haiku-4-5': ['anthropic', 1000, 5000, undefined, 100, 1250],
  'claude-haiku-4-5-20251001': ['anthropic', 1000, 5000, undefined, 100, 1250],
  'gemini-2.5-pro': ['gemini', 1250, 10000, 'gemini-2.5-flash', 313, 1250],
  'gemini-2.5-flash': ['gemini', 300, 2500, 'gemini-3.1-flash-lite', 75, 300],
  'gemini-3.5-flash-lite': ['gemini', 300, 2500, 'gemini-3.1-flash-lite', 75, 300],
  'gemini-3.1-flash-lite': ['gemini', 250, 1500, undefined, 63, 250]
}

export const models = DEFAULT_MODELS

export function cacheRates(spec) {
  const [provider, input, , , cacheRead, cacheCreate] = spec
  const readFactor = { anthropic: 0.1, openai: 0.5, gemini: 0.25 }[provider] ?? 1
  return {
    cacheRead: cacheRead ?? Math.round(input * readFactor),
    cacheCreate: cacheCreate ?? (provider === 'anthropic' ? Math.round(input * 1.25) : input)
  }
}

export function resolveModels(custom) {
  if (!custom) return DEFAULT_MODELS
  const merged = { ...DEFAULT_MODELS }
  for (const [name, spec] of Object.entries(custom)) {
    const input = Math.round(spec.input * 1000)
    const output = Math.round(spec.output * 1000)
    const fallback = spec.fallback
    const cacheRead = spec.cacheRead === undefined ? undefined : Math.round(spec.cacheRead * 1000)
    const cacheCreate = spec.cacheCreate === undefined ? undefined : Math.round(spec.cacheCreate * 1000)
    const resolved = cacheRates([spec.provider, input, output, fallback, cacheRead, cacheCreate])
    merged[name] = [spec.provider, input, output, fallback, resolved.cacheRead, resolved.cacheCreate]
  }
  return merged
}

// Match exact model ID or dated snapshots like "claude-sonnet-4-6-20260514" / "gpt-4.1-2025-04-14"
export function lookupModel(catalog, name) {
  if (typeof name !== 'string' || !name.length || name.length > 128) return null
  if (Object.hasOwn(catalog, name)) return { key: name, spec: catalog[name] }
  const stripped = name.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|latest|preview(?:-[\w.-]+)?)$/i, '')
  if (stripped !== name && Object.hasOwn(catalog, stripped)) return { key: stripped, spec: catalog[stripped] }
  return null
}

function validContent(content) {
  if (typeof content === 'string') return content.length > 0
  if (Array.isArray(content) && content.length > 0 && content.length <= 256) {
    return content.every(part => part && typeof part === 'object' && !Array.isArray(part) && typeof part.type === 'string')
  }
  return false
}

export function extractSafeHeaders(provider, rawHeaders = {}) {
  const passthrough = {}
  if (provider === 'anthropic') {
    const beta = rawHeaders['anthropic-beta']
    if (typeof beta === 'string' && /^[\w,.-]{1,512}$/.test(beta)) passthrough['anthropic-beta'] = beta
    const ver = rawHeaders['anthropic-version']
    if (typeof ver === 'string' && /^20\d\d-\d\d-\d\d$/.test(ver)) passthrough['anthropic-version'] = ver
  } else if (provider === 'openai') {
    const beta = rawHeaders['openai-beta']
    if (typeof beta === 'string' && /^[\w,=. -]{1,256}$/.test(beta)) passthrough['openai-beta'] = beta
  }
  return passthrough
}

export function prepare(path, body, routing, routeBytes, customModels, passthroughHeaders = {}) {
  const catalog = resolveModels(customModels)
  const geminiMatch = /^\/v1beta\/models\/([\w.-]+):(generateContent|streamGenerateContent)$/.exec(path)
  const provider = geminiMatch ? 'gemini' : ({
    '/v1/messages': 'anthropic',
    '/v1/chat/completions': 'openai',
    '/v1/responses': 'openai'
  })[path]
  check(provider, 'Unknown endpoint')
  check(body && typeof body === 'object' && !Array.isArray(body), 'Invalid payload')

  const requested = geminiMatch ? geminiMatch[1] : body.model
  const resolved = lookupModel(catalog, requested)
  check(resolved && resolved.spec[0] === provider, 'Model unavailable')

  let limit
  let stream = false
  let kind = 'chat'

  if (geminiMatch) {
    kind = 'gemini'
    stream = geminiMatch[2] === 'streamGenerateContent'
    const gc = body.generationConfig ?? {}
    check(typeof gc === 'object' && !Array.isArray(gc), 'Invalid generationConfig')
    check(gc.candidateCount === undefined || gc.candidateCount === 1, 'Multiple candidates unsupported')
    limit = gc.maxOutputTokens ?? 4096
    check(Array.isArray(body.contents) && body.contents.length > 0 && body.contents.length <= 512)
    for (const turn of body.contents) {
      check(turn && typeof turn === 'object' && Array.isArray(turn.parts) && turn.parts.length > 0 && turn.parts.length <= 128)
    }
  } else if (path === '/v1/responses') {
    kind = 'responses'
    check(body.stream === undefined || typeof body.stream === 'boolean')
    stream = Boolean(body.stream)
    limit = body.max_output_tokens ?? 4096
    check(
      (typeof body.input === 'string' && body.input.length > 0) ||
      (Array.isArray(body.input) && body.input.length > 0 && body.input.length <= 512)
    )
    if (body.tools !== undefined) check(Array.isArray(body.tools) && body.tools.length <= 256)
  } else if (provider === 'anthropic') {
    kind = 'anthropic'
    check(body.stream === undefined || typeof body.stream === 'boolean')
    stream = Boolean(body.stream)
    check(body.system === undefined || validContent(body.system))
    limit = body.max_tokens ?? 4096
    check(Array.isArray(body.messages) && body.messages.length > 0 && body.messages.length <= 512)
    for (const message of body.messages) {
      check(message && typeof message === 'object' && ['user', 'assistant'].includes(message.role) && validContent(message.content))
    }
    if (body.tools !== undefined) check(Array.isArray(body.tools) && body.tools.length <= 256)
  } else {
    kind = 'chat'
    check(body.n === undefined || body.n === 1, 'Multiple completions unsupported')
    check(body.best_of === undefined || body.best_of === 1, 'best_of unsupported')
    check(body.audio === undefined, 'Audio output unsupported')
    check(body.stream === undefined || typeof body.stream === 'boolean')
    stream = Boolean(body.stream)
    check(!(body.max_completion_tokens !== undefined && body.max_tokens !== undefined))
    limit = body.max_completion_tokens ?? body.max_tokens ?? 4096
    check(Array.isArray(body.messages) && body.messages.length > 0 && body.messages.length <= 512)
    for (const message of body.messages) {
      check(message && typeof message === 'object' && ['user', 'assistant', 'system', 'developer', 'tool'].includes(message.role))
      if (message.role === 'assistant' && Array.isArray(message.tool_calls) && (message.content == null || message.content === '')) continue
      if (message.role === 'tool' && typeof message.content === 'string') continue
      check(validContent(message.content))
    }
    if (body.tools !== undefined) check(Array.isArray(body.tools) && body.tools.length <= 256)
  }

  check(Number.isInteger(limit) && limit >= 1 && limit <= 65536, 'Set a maximum of 1–65536 output tokens')
  const bytes = Buffer.byteLength(JSON.stringify(body))
  // Automatic model downgrade/routing is a Sentinel Guard Pro feature.
  const model = requested
  const [, input, output] = resolved.spec
  const [, reqInput, reqOutput] = resolved.spec
  const { cacheRead: cacheReadRate, cacheCreate: cacheCreateRate } = cacheRates(resolved.spec)

  let payload
  if (kind === 'gemini') {
    payload = { ...body, generationConfig: { ...(body.generationConfig ?? {}), maxOutputTokens: limit } }
  } else if (kind === 'responses') {
    payload = { ...body, model, max_output_tokens: limit }
  } else if (kind === 'anthropic') {
    payload = { ...body, model, max_tokens: limit }
  } else {
    payload = { ...body, model }
    if (body.max_tokens !== undefined) payload.max_tokens = limit
    else payload.max_completion_tokens = limit
    if (stream) {
      payload.stream_options = { ...(body.stream_options ?? {}), include_usage: true }
    }
  }
  const target = geminiMatch
    ? `/v1beta/models/${model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
    : path

  const inputBound = bytes * 2 + 2048
  // Reserve worst-case supported input rate (e.g. Anthropic cache creation at 1.25x input).
  const worstInput = Math.max(input, cacheReadRate, cacheCreateRate)
  const reserve = Math.ceil(inputBound * worstInput) + limit * output
  return {
    provider, kind, model, requested, stream, payload, target, limit, bytes,
    inputBound, input, output, cacheReadRate, cacheCreateRate, reserve,
    requestedRates: [reqInput, reqOutput],
    passthroughHeaders: extractSafeHeaders(provider, passthroughHeaders)
  }
}

export function usage(request, result) {
  const { provider, kind, inputBound, limit, input, output } = request
  const { cacheRead: cacheReadRate, cacheCreate: cacheCreateRate } = cacheRates([
    provider, input, output, undefined, request.cacheReadRate, request.cacheCreateRate
  ])
  const data = provider === 'gemini' ? result?.usageMetadata : result?.usage
  check(data && typeof data === 'object', 'Missing usage metadata')

  let prompt = 0
  let completion = 0
  let cacheCreate = 0
  let cacheRead = 0

  if (kind === 'responses') {
    prompt = data.input_tokens
    completion = data.output_tokens
    cacheRead = data.input_tokens_details?.cached_tokens ?? 0
  } else if (provider === 'openai') {
    prompt = data.prompt_tokens
    completion = data.completion_tokens
    cacheRead = data.prompt_tokens_details?.cached_tokens ?? 0
  } else if (provider === 'anthropic') {
    prompt = data.input_tokens
    completion = data.output_tokens
    cacheCreate = data.cache_creation_input_tokens ?? 0
    cacheRead = data.cache_read_input_tokens ?? 0
  } else {
    prompt = data.promptTokenCount
    completion = data.totalTokenCount - prompt
    cacheRead = data.cachedContentTokenCount ?? 0
  }

  if (provider !== 'anthropic') {
    check(Number.isSafeInteger(prompt) && Number.isSafeInteger(cacheRead) && cacheRead >= 0 && prompt >= cacheRead, 'Out-of-range usage')
    prompt -= cacheRead
  }

  const totalInput = prompt + cacheCreate + cacheRead
  check(
    Number.isSafeInteger(prompt) && prompt >= 0 &&
    Number.isSafeInteger(cacheCreate) && cacheCreate >= 0 &&
    Number.isSafeInteger(cacheRead) && cacheRead >= 0 &&
    totalInput <= inputBound &&
    Number.isSafeInteger(completion) && completion >= 0 && completion <= limit,
    'Out-of-range usage'
  )

  const cost =
    prompt * input +
    cacheCreate * cacheCreateRate +
    cacheRead * cacheReadRate +
    completion * output

  return { tokens: totalInput + completion, prompt: totalInput, completion, cacheRead, cacheCreate, cost }
}

export function mockReply(request) {
  const { provider, kind, model, bytes, limit } = request
  const prompt = Math.ceil(bytes / 4)
  const completion = Math.min(4, limit)
  const text = 'Mock'
  if (kind === 'responses') {
    return {
      id: 'resp_mock', object: 'response', status: 'completed', model,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
      usage: { input_tokens: prompt, output_tokens: completion, total_tokens: prompt + completion }
    }
  }
  if (provider === 'anthropic') {
    return {
      id: 'msg_mock', type: 'message', role: 'assistant', model, stop_reason: 'end_turn',
      content: [{ type: 'text', text }], usage: { input_tokens: prompt, output_tokens: completion }
    }
  }
  if (provider === 'gemini') {
    return {
      modelVersion: model, candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: completion, totalTokenCount: prompt + completion }
    }
  }
  return {
    id: 'chatcmpl-mock', object: 'chat.completion', model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
  }
}

export function mockStreamChunks(request) {
  const { provider, kind, model, bytes, limit } = request
  const prompt = Math.ceil(bytes / 4)
  const completion = Math.min(4, limit)
  if (kind === 'responses') {
    return [
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Mock ' })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'stream' })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_mock', model, usage: { input_tokens: prompt, output_tokens: completion, total_tokens: prompt + completion } } })}\n\n`
    ]
  }
  if (provider === 'anthropic') {
    return [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_mock', model, usage: { input_tokens: prompt, output_tokens: 0 } } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Mock stream' } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: completion } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
    ]
  }
  if (provider === 'gemini') {
    return [
      `data: ${JSON.stringify({ modelVersion: model, candidates: [{ content: { role: 'model', parts: [{ text: 'Mock stream' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: completion, totalTokenCount: prompt + completion } })}\n\n`
    ]
  }
  return [
    `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Mock ' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: 'stream' }, finish_reason: 'stop' }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model, choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } })}\n\n`,
    `data: [DONE]\n\n`
  ]
}

export function extractStreamUsage(request, sseLines) {
  const { provider, kind } = request
  const acc = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
  let seenAnthropic = false
  let found = null

  for (const line of sseLines) {
    if (!line.startsWith('data:')) continue
    const raw = line.slice(5).trim()
    if (!raw || raw === '[DONE]') continue
    let parsed
    try { parsed = JSON.parse(raw) } catch { continue }

    if (kind === 'responses') {
      const u = parsed.response?.usage ?? parsed.usage
      if (u && Number.isSafeInteger(u.input_tokens)) found = { usage: u }
    } else if (provider === 'openai') {
      if (parsed.usage && Number.isSafeInteger(parsed.usage.prompt_tokens)) found = { usage: parsed.usage }
    } else if (provider === 'anthropic') {
      if (parsed.type === 'message_start' && parsed.message?.usage) {
        seenAnthropic = true
        acc.input_tokens = parsed.message.usage.input_tokens ?? 0
        acc.cache_creation_input_tokens = parsed.message.usage.cache_creation_input_tokens ?? 0
        acc.cache_read_input_tokens = parsed.message.usage.cache_read_input_tokens ?? 0
      }
      if (parsed.type === 'message_delta' && parsed.usage) {
        seenAnthropic = true
        acc.output_tokens = parsed.usage.output_tokens ?? acc.output_tokens
      }
    } else if (provider === 'gemini') {
      if (parsed.usageMetadata && Number.isSafeInteger(parsed.usageMetadata.promptTokenCount)) {
        found = { usageMetadata: parsed.usageMetadata }
      }
    }
  }
  if (provider === 'anthropic' && seenAnthropic) found = { usage: acc }
  return found
}

export function upstream(request, keys) {
  const { provider, target, payload, passthroughHeaders = {} } = request
  const key = keys[provider]
  if (!key) throw failure(503, 'Provider key unavailable')
  const host = { openai: 'api.openai.com', anthropic: 'api.anthropic.com', gemini: 'generativelanguage.googleapis.com' }[provider]
  const headers = { 'content-type': 'application/json', ...passthroughHeaders }
  if (provider === 'openai') headers.authorization = 'Bearer ' + key
  if (provider === 'anthropic') {
    headers['x-api-key'] = key
    headers['anthropic-version'] ??= '2023-06-01'
  }
  if (provider === 'gemini') headers['x-goog-api-key'] = key
  return { url: 'https://' + host + target, options: { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'error' } }
}

const unbilledStatuses = new Set([400, 401, 403, 404, 408, 413, 422, 429, 500, 502, 503, 504, 529])

export class UpstreamRejectionError extends Error {
  constructor(status, message, retryAfter) {
    super(message)
    this.name = 'UpstreamRejectionError'
    this.status = status
    this.retryAfter = retryAfter
    this.unbilled = unbilledStatuses.has(status)
  }
}

async function rejectionMessage(response) {
  const fallback = 'Provider rejected request'
  if (!response.body) return fallback
  const reader = response.body.getReader()
  const bytes = Buffer.alloc(4096)
  let length = 0
  try {
    while (length < bytes.length) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value.subarray(0, bytes.length - length)
      bytes.set(chunk, length)
      length += chunk.length
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const text = bytes.toString('utf8', 0, length)
  let message = text
  try {
    const data = JSON.parse(text)
    message = data?.error?.message ?? data?.message ?? data?.error ?? data
  } catch {
    if (length === bytes.length) return fallback
  }
  if (typeof message !== 'string') return fallback
  return message.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').trim() || fallback
}

function parseRetryAfter(header) {
  if (typeof header !== 'string') return undefined
  const value = header.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) {
    const seconds = Number(value)
    return Number.isSafeInteger(seconds) ? seconds : undefined
  }
  const target = Date.parse(value)
  if (!Number.isFinite(target)) return undefined
  const delta = Math.ceil((target - Date.now()) / 1000)
  if (delta <= 0) return undefined
  return Math.min(3600, Math.max(1, delta))
}

async function sendUpstream(request, keys, signal, timeout) {
  const { url, options } = upstream(request, keys)
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  const response = await fetch(url, { ...options, signal: combined })
  if (!response.ok) {
    const message = await rejectionMessage(response)
    combined.throwIfAborted()
    const header = response.headers.get('retry-after')
    throw new UpstreamRejectionError(response.status, message, parseRetryAfter(header))
  }
  return response
}

export async function forward(request, keys, signal) {
  const response = await sendUpstream(request, keys, signal, 90000)
  return response.json()
}

export async function forwardStream(request, keys, signal) {
  const response = await sendUpstream(request, keys, signal, 180000)
  if (!response.body) throw failure(502, 'Provider stream unavailable')
  return response
}
