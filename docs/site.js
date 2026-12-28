'use strict'

// Optional fallback for deployments without a waitlist endpoint in the page metadata.
const WAITLIST_ENDPOINT = ''
const CAP = 15

const byId = id => document.getElementById(id)
const statusEl = byId('demo-status')
const savedEl = byId('demo-saved')
const blockedEl = byId('demo-blocked')
const logEl = byId('demo-log')
const demoChart = byId('demo-chart')
const themeBtn = byId('site-theme-toggle')
const video = document.querySelector('.demo-video')

function showDemoFallback() {
  video.hidden = true
  byId('demo-unavailable').hidden = false
  byId('demo').classList.add('unavailable')
}

video.querySelector('source').addEventListener('error', showDemoFallback)
video.addEventListener('error', showDemoFallback)
if (video.error || video.networkState === video.NETWORK_NO_SOURCE) showDemoFallback()

let spend = 0.02
let saved = 0
let blocked = 0
let held = 0
let killed = false
let points = [
  { spend: 0, tone: 'ok' },
  { spend: 0.02, tone: 'ok' }
]

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function drawDemoChart() {
  if (!demoChart) return
  const width = demoChart.clientWidth
  const height = demoChart.clientHeight
  if (!width || !height) return
  const ratio = window.devicePixelRatio || 1
  if (demoChart.width !== Math.round(width * ratio) || demoChart.height !== Math.round(height * ratio)) {
    demoChart.width = Math.round(width * ratio)
    demoChart.height = Math.round(height * ratio)
  }
  const ctx = demoChart.getContext('2d')
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, width, height)

  const left = 42
  const right = width - 10
  const top = 14
  const bottom = height - 12
  const plotW = Math.max(1, right - left)
  const plotH = Math.max(1, bottom - top)
  const peak = Math.max(0.25, spend * 1.4)
  const yMax = Math.min(CAP, peak)

  const xOf = idx => left + (points.length <= 1 ? 0 : plotW * idx / (points.length - 1))
  const yOf = val => bottom - plotH * Math.max(0, Math.min(1, val / yMax))

  ctx.font = '10.5px ui-monospace, Consolas, monospace'
  for (const frac of [0, 0.5, 1]) {
    const py = yOf(yMax * frac)
    ctx.strokeStyle = cssVar('--chart-grid')
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(left, py)
    ctx.lineTo(right, py)
    ctx.stroke()
    ctx.fillStyle = cssVar('--muted')
    ctx.textAlign = 'right'
    ctx.fillText('$' + (yMax * frac).toFixed(2), left - 6, py + 3.5)
  }

  ctx.fillStyle = cssVar('--muted')
  ctx.textAlign = 'right'
  ctx.fillText(`Auto-fit · Cap $${CAP.toFixed(2)}`, right, top - 3)

  ctx.beginPath()
  ctx.moveTo(xOf(0), yOf(points[0].spend))
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(xOf(i), yOf(points[i - 1].spend))
    ctx.lineTo(xOf(i), yOf(points[i].spend))
  }
  ctx.strokeStyle = cssVar(killed ? '--red' : '--chart-line')
  ctx.lineWidth = 2
  ctx.stroke()

  const grad = ctx.createLinearGradient(0, top, 0, bottom)
  grad.addColorStop(0, cssVar('--chart-fill'))
  grad.addColorStop(1, 'transparent')
  ctx.lineTo(xOf(points.length - 1), bottom)
  ctx.lineTo(xOf(0), bottom)
  ctx.closePath()
  ctx.fillStyle = grad
  ctx.fill()

  for (let i = 1; i < points.length; i++) {
    const pt = points[i]
    ctx.fillStyle = cssVar(pt.tone === 'red' ? '--red' : pt.tone === 'warn' ? '--amber' : '--mint')
    ctx.beginPath()
    ctx.arc(xOf(i), yOf(pt.spend), 3.4, 0, Math.PI * 2)
    ctx.fill()
  }
}

function applyTheme(light) {
  document.documentElement.dataset.theme = light ? 'light' : 'dark'
  if (themeBtn) {
    themeBtn.textContent = light ? 'Light' : 'Dark'
    themeBtn.setAttribute('aria-pressed', String(!light))
  }
  drawDemoChart()
}

try {
  applyTheme(localStorage.getItem('sentinel-site-theme') !== 'dark')
} catch {
  applyTheme(true)
}

if (themeBtn) {
  themeBtn.addEventListener('click', () => {
    const nextLight = document.documentElement.dataset.theme !== 'light'
    applyTheme(nextLight)
    try {
      localStorage.setItem('sentinel-site-theme', nextLight ? 'light' : 'dark')
    } catch {}
  })
}

function makeLogItem(level, cls, text) {
  const li = document.createElement('li')
  const badge = document.createElement('span')
  badge.className = 'lvl ' + cls
  badge.textContent = `[${level}]`
  const detail = document.createElement('span')
  detail.textContent = text
  li.append(badge, detail)
  return li
}

function pushLog(level, cls, text) {
  logEl.prepend(makeLogItem(level, cls, text))
}

function updateTerm() {
  statusEl.className = 'term-status' + (killed ? ' killed' : '')
  statusEl.textContent = killed
    ? '■ KILLED · ALL PROXY TOKENS REVOKED'
    : `● SHIFT ACTIVE · $${spend.toFixed(2)} / $${CAP.toFixed(2)} CAP`
  savedEl.textContent = `Saved: $${saved.toFixed(2)}`
  blockedEl.textContent = `Blocked: ${blocked} · Held: ${held}`
  drawDemoChart()
}

function recordPoint(tone) {
  points.push({ spend, tone })
  if (points.length > 24) points = points.slice(-24)
}

for (const btn of document.querySelectorAll('[data-demo]')) {
  btn.addEventListener('click', () => {
    const type = btn.dataset.demo
    if (killed && type !== 'kill') {
      pushLog('REJECTED', 'lvl-red', 'HTTP 423 Shift killed — click "Reset shift" to continue demo')
      return
    }
    if (type === 'route') {
      spend += 0.04
      saved += 0.14
      recordPoint('ok')
      pushLog('ROUTED', 'lvl-ok', '60 KB heartbeat downgraded claude-opus-4-6 → claude-sonnet-4-6 (saved $0.14)')
    } else if (type === 'injection') {
      blocked += 1
      recordPoint('red')
      pushLog('BLOCKED', 'lvl-red', 'HTTP 403 Prompt injection & .env path blocked before dispatch')
    } else if (type === 'mcp') {
      blocked += 1
      recordPoint('red')
      pushLog('MCP BLOCK', 'lvl-red', 'SHA-256 schema drift on invoice-ocr.parse_pdf — rug-pull dropped')
    } else if (type === 'ask') {
      held += 1
      spend += 0.02
      recordPoint('warn')
      pushLog('HOLDING', 'lvl-warn', 'Paused shell: "rm -rf dist" — pushed Telegram + UI approval ask_7c1a')
    } else if (type === 'kill') {
      killed = true
      held = 0
      recordPoint('red')
      pushLog('KILLED', 'lvl-red', 'Global Kill Switch engaged — aborted active SSE streams & revoked snt_live_*')
    }
    updateTerm()
  })
}

byId('demo-reset').addEventListener('click', () => {
  spend = 0.02
  saved = 0
  blocked = 0
  held = 0
  killed = false
  points = [
    { spend: 0, tone: 'ok' },
    { spend: 0.02, tone: 'ok' }
  ]
  logEl.replaceChildren(
    makeLogItem('READY', 'lvl-ok', 'Fresh shift started · real keys vaulted · agent token issued')
  )
  updateTerm()
})

byId('copy-qs').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(byId('qs-code').textContent)
    const btn = byId('copy-qs')
    btn.textContent = 'Copied!'
    setTimeout(() => { btn.textContent = 'Copy' }, 1500)
  } catch {}
})

function validWaitlistEndpoint(endpoint) {
  try {
    const url = new URL(endpoint)
    if (url.username || url.password || /[\s\\]/.test(endpoint)) return false
    if (url.protocol === 'https:') return /^https:\/\/[^/]/i.test(endpoint)
    return url.protocol === 'http:' && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:[/?#]|$)/i.test(endpoint)
  } catch {
    return false
  }
}

const endpoint = document.querySelector('meta[name="sentinel-waitlist-endpoint"]')?.content.trim() || WAITLIST_ENDPOINT.trim()
const waitlistForm = byId('waitlist-form')
const waitlistNote = byId('waitlist-note')
const waitlistReady = validWaitlistEndpoint(endpoint)
if (waitlistReady) {
  waitlistNote.textContent = 'Join the private Sentinel Cloud waitlist. Your email is never placed in public GitHub issues.'
  byId('waitlist-actions').hidden = true
  waitlistForm.hidden = false
} else if (endpoint) {
  waitlistNote.textContent = 'Waitlist signup is temporarily unavailable. Please try again later.'
}

waitlistForm.addEventListener('submit', async event => {
  event.preventDefault()
  const input = byId('waitlist-email')
  if (!waitlistReady || input.disabled) return
  const email = input.value.trim()
  const msg = byId('waitlist-msg')
  const submit = waitlistForm.querySelector('button')
  input.disabled = submit.disabled = true
  msg.hidden = false
  msg.textContent = 'Submitting…'
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email, source: 'sentinel-landing' }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    })
    if (response.ok) {
      const data = await response.json().catch(() => null)
      if (data?.ok === true && data?.status === 'registered') {
        msg.textContent = 'Your Sentinel Cloud waitlist request was received.'
        input.value = ''
      } else {
        msg.textContent = 'We couldn’t confirm your signup. Please try again later.'
      }
    } else if (response.status === 429) {
      msg.textContent = 'Too many requests. Please wait a few minutes and try again.'
    } else {
      msg.textContent = 'We couldn’t accept your request. Please try again later.'
    }
  } catch {
    msg.textContent = 'We couldn’t confirm your signup. Check your connection and try again.'
  } finally {
    input.disabled = submit.disabled = false
  }
})

if (demoChart) new ResizeObserver(drawDemoChart).observe(demoChart)
updateTerm()
