import { isExplicitLoopbackUrl, safeFetch } from './net-guard.mjs'

const DEFAULT_EVENTS = new Set(['ask', 'frozen', 'killed', 'block', 'quarantine', 'loop', 'contract'])

export function formatNotification(config, payload) {
  const format = config.format ?? 'generic'
  const header = `[Sentinel · ${payload.agent}] ${payload.type.toUpperCase()}`
  const lines = [
    header,
    payload.detail,
    `Spend: $${payload.spent.toFixed(4)} / $${payload.cap.toFixed(2)} · Mode: ${payload.mode}`
  ]
  if (payload.approvalId) {
    lines.push(`Approval ID: ${payload.approvalId} (approve/deny via Mission Control or /webhook)`)
  }
  if (Number.isSafeInteger(payload.retryAfter)) {
    lines.push(`Retry-After: ${payload.retryAfter}s`)
  }
  const text = lines.join('\n')

  if (format === 'slack') return { text }
  if (format === 'discord') return { content: text }
  if (format === 'telegram') {
    return {
      ...(config.chatId ? { chat_id: config.chatId } : {}),
      text
    }
  }
  return { ...payload, text }
}

export function createNotifier(config, { send = fetch } = {}) {
  if (!config?.url) return () => {}
  const allowed = config.events ? new Set(config.events) : DEFAULT_EVENTS
  return payload => {
    if (!allowed.has(payload.type)) return
    const body = JSON.stringify(formatNotification(config, payload))
    Promise.resolve()
      .then(() => {
        const init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(5000)
        }
        return send === fetch
          ? safeFetch(config.url, init, { allowLoopback: isExplicitLoopbackUrl(config.url) })
          : send(config.url, init)
      })
      .then(res => res?.body?.cancel?.())
      .catch(() => {})
  }
}
