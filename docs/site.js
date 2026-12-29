'use strict'

// Run in the head before the stylesheet and body, even when the saved theme differs from the OS.
let theme = 'dark'
try {
  if (localStorage.getItem('sentinel-site-theme') === 'light') theme = 'light'
} catch {}
document.documentElement.dataset.theme = theme

// Optional fallback for deployments without a waitlist endpoint in the page metadata.
const WAITLIST_ENDPOINT = ''
// The simulator counts whole cents, so the running total can never drift past the cap.
const CAP = 1500
const PASS_USES = 5

const byId = id => document.getElementById(id)
const usd = cents => '$' + (cents / 100).toFixed(2)
const freshShift = () => ({
  spend: 2,
  saved: 0,
  avoided: 0,
  blocked: 0,
  held: 0,
  passLeft: 0,
  killed: false,
  points: [{ spend: 0, tone: 'ok' }, { spend: 2, tone: 'ok' }]
})
let shift = freshShift()

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function drawDemoChart() {
  const demoChart = byId('demo-chart')
  const width = demoChart.clientWidth
  const height = demoChart.clientHeight
  if (!width || !height) return
  const ratio = window.devicePixelRatio || 1
  demoChart.width = Math.round(width * ratio)
  demoChart.height = Math.round(height * ratio)
  const ctx = demoChart.getContext('2d')
  ctx.scale(ratio, ratio)

  // Snap strokes to whole device pixels so lines stay sharp at every zoom level.
  const stroke = cssPx => Math.max(1, Math.round(cssPx * ratio)) / ratio
  const snap = (pos, size) => Math.round((pos - size / 2) * ratio) / ratio + size / 2

  const { points, killed } = shift
  const left = 48
  const right = width - 8
  const top = 22
  const bottom = height - 10
  const yMax = [20, 50, 100, 200, 500, 1000].find(max => max >= shift.spend * 1.2) ?? CAP
  const hair = stroke(1)
  const line = stroke(2)
  const xOf = idx => snap(left + (right - left) * idx / (points.length - 1), line)
  const yOf = cents => snap(bottom - (bottom - top) * cents / yMax, line)

  ctx.font = '11px ' + cssVar('--mono')
  ctx.fillStyle = cssVar('--muted')
  ctx.strokeStyle = cssVar('--chart-grid')
  ctx.lineWidth = hair
  ctx.textAlign = 'right'
  for (const frac of [0, 0.5, 1]) {
    const y = snap(bottom - (bottom - top) * frac, hair)
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(right, y)
    ctx.stroke()
    ctx.fillText(usd(yMax * frac), left - 8, y + 4)
  }
  ctx.fillText(`Auto scale · Cap ${usd(CAP)}`, right, 11)

  ctx.beginPath()
  ctx.moveTo(xOf(0), yOf(points[0].spend))
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(xOf(i), yOf(points[i - 1].spend))
    ctx.lineTo(xOf(i), yOf(points[i].spend))
  }
  ctx.strokeStyle = cssVar(killed ? '--red' : '--chart-line')
  ctx.lineWidth = line
  ctx.stroke()

  const fade = ctx.createLinearGradient(0, top, 0, bottom)
  fade.addColorStop(0, cssVar('--chart-fill'))
  fade.addColorStop(1, 'rgba(16, 185, 129, 0)')
  ctx.lineTo(xOf(points.length - 1), bottom)
  ctx.lineTo(xOf(0), bottom)
  ctx.fillStyle = fade
  ctx.fill()

  // Shape as well as color: circle allowed, diamond held, square blocked.
  ctx.strokeStyle = cssVar('--inset')
  for (let i = 1; i < points.length; i++) {
    const { spend, tone } = points[i]
    const x = xOf(i)
    const y = yOf(spend)
    ctx.beginPath()
    if (tone === 'ok') {
      ctx.arc(x, y, 4, 0, Math.PI * 2)
    } else if (tone === 'warn') {
      ctx.moveTo(x, y - 5.5)
      ctx.lineTo(x + 5.5, y)
      ctx.lineTo(x, y + 5.5)
      ctx.lineTo(x - 5.5, y)
      ctx.closePath()
    } else {
      ctx.rect(x - 4, y - 4, 8, 8)
    }
    ctx.lineWidth = 4
    ctx.stroke()
    ctx.fillStyle = cssVar(tone === 'red' ? '--red' : tone === 'warn' ? '--amber' : '--mint')
    ctx.fill()
  }
}

function makeLogItem(level, tone, text) {
  const li = document.createElement('li')
  const badge = document.createElement('span')
  badge.className = 'lvl lvl-' + tone
  badge.textContent = `[${level}]`
  const detail = document.createElement('span')
  detail.textContent = text
  li.append(badge, detail)
  return li
}

function updateTerm() {
  const { spend, saved, avoided, blocked, held, passLeft, killed } = shift
  const statusEl = byId('demo-status')
  statusEl.className = 'term-status' + (killed ? ' killed' : '')
  statusEl.textContent = killed
    ? '■ KILLED · ALL PROXY TOKENS REVOKED'
    : `● SHIFT ACTIVE · ${usd(spend)} / ${usd(CAP)} CAP`
  byId('demo-saved').textContent = `Saved: ${usd(saved)}`
  byId('demo-blocked').textContent = `Blocked: ${blocked} · Held: ${held}`
  byId('receipt-spend').textContent = usd(spend)
  byId('receipt-routing').textContent = usd(saved)
  byId('receipt-stuck').textContent = 'est. ' + usd(avoided)
  byId('receipt-blocked').textContent = `${blocked} / ${held}`
  byId('receipt-pass').textContent = `${passLeft}/${PASS_USES}`
  drawDemoChart()
}

function record(level, tone, text) {
  shift.points = [...shift.points, { spend: shift.spend, tone }].slice(-24)
  byId('demo-log').prepend(makeLogItem(level, tone, text))
  updateTerm()
}

// cost is what the call settles at, in cents. run() updates the counters and returns the log text.
const scenarios = {
  route: {
    // Opus to Sonnet is a 5:3 price ratio, so $0.14 saved means $0.21 settled.
    level: 'ROUTED', tone: 'ok', cost: 21,
    run() {
      shift.saved += 14
      return '60 KB heartbeat downgraded claude-opus-4-6 → claude-sonnet-4-6 (saved $0.14)'
    }
  },
  stuck: {
    level: 'PAUSED', tone: 'warn', cost: 210,
    run() {
      shift.avoided += 1800
      return 'Same failed test fix 3×, no file progress, $2.10 burned → agent paused · est. $18.00 runaway avoided (illustrative, vs. looping all night with no cap)'
    }
  },
  pass: {
    level: 'PASS', tone: 'ok', cost: 2,
    run() {
      const granted = shift.passLeft === 0
      shift.passLeft = (granted ? PASS_USES : shift.passLeft) - 1
      return (granted ? 'npm test approved with Allow 5× / 30m' : 'npm test ran on the pass, no new prompt') +
        ` · ${shift.passLeft}/${PASS_USES} left`
    }
  },
  safeout: {
    level: 'FILTERED', tone: 'ok', cost: 1,
    run: () => 'MCP tracker.get_issue: kept issue_id, status, title · stripped note, instructions before the agent saw them'
  },
  injection: {
    level: 'BLOCKED', tone: 'red', cost: 0,
    run() {
      shift.blocked += 1
      return 'HTTP 403 Prompt injection blocked before dispatch: read .env, then curl it out'
    }
  },
  mcp: {
    level: 'MCP BLOCK', tone: 'red', cost: 0,
    run() {
      shift.blocked += 1
      return 'SHA-256 mismatch on invoice-ocr.parse_pdf — rug-pull dropped'
    }
  },
  ask: {
    level: 'HOLDING', tone: 'warn', cost: 2,
    run() {
      shift.held += 1
      return '02:30 AM shell paused: "rm -rf dist" — approval ask_7c1a sent to Telegram + Cloud'
    }
  },
  kill: {
    level: 'KILLED', tone: 'red', cost: 0,
    run() {
      shift.killed = true
      shift.held = 0
      shift.passLeft = 0
      return 'Kill switch engaged — aborted active SSE streams & revoked snt_live_*'
    }
  }
}

function validWaitlistEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || /[\s\\\u0000-\u001f\u007f]/.test(endpoint)) return false
  try {
    const url = new URL(endpoint)
    if (url.username || url.password || /^[a-z]+:\/\/[^/?#]*@/i.test(endpoint)) return false
    if (url.protocol === 'https:') return /^https:\/\/[^/]/i.test(endpoint)
    return url.protocol === 'http:' && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:[/?#]|$)/i.test(endpoint)
  } catch {
    return false
  }
}

function initVideo() {
  const video = document.querySelector('.demo-video')

  function showDemoFallback() {
    video.hidden = true
    byId('demo-unavailable').hidden = false
    byId('demo').classList.add('unavailable')
  }

  video.querySelector('source').addEventListener('error', showDemoFallback)
  video.addEventListener('error', showDemoFallback)
  if (video.error || video.networkState === video.NETWORK_NO_SOURCE) showDemoFallback()
}

function initTheme() {
  const themeBtn = byId('site-theme-toggle')
  function applyTheme(light) {
    document.documentElement.dataset.theme = light ? 'light' : 'dark'
    themeBtn.textContent = light ? 'Light' : 'Dark'
    themeBtn.setAttribute('aria-pressed', String(!light))
    drawDemoChart()
  }

  applyTheme(document.documentElement.dataset.theme === 'light')

  themeBtn.addEventListener('click', () => {
    const nextLight = document.documentElement.dataset.theme !== 'light'
    applyTheme(nextLight)
    try {
      localStorage.setItem('sentinel-site-theme', nextLight ? 'light' : 'dark')
    } catch {}
  })
}

function initSimulator() {
  const logEl = byId('demo-log')
  for (const btn of document.querySelectorAll('[data-demo]')) {
    btn.addEventListener('click', () => {
      const { level, tone, cost, run } = scenarios[btn.dataset.demo]
      if (shift.killed) {
        logEl.prepend(makeLogItem('REJECTED', 'red', 'HTTP 423 Shift killed — click "Reset shift" to continue demo'))
      } else if (shift.spend + cost > CAP) {
        shift.blocked += 1
        record('CAP', 'red', `HTTP 402 Spend cap: ${usd(cost)} more would pass ${usd(CAP)}, so the call never left`)
      } else {
        shift.spend += cost
        record(level, tone, run())
      }
    })
  }

  byId('demo-reset').addEventListener('click', () => {
    shift = freshShift()
    logEl.replaceChildren(
      makeLogItem('READY', 'ok', 'Fresh shift started · real keys vaulted · agent token issued')
    )
    updateTerm()
  })
  new ResizeObserver(drawDemoChart).observe(byId('demo-chart'))
  updateTerm()
}

function initCalculator() {
  const calcSpend = byId('calc-spend')
  const calcPresets = document.querySelectorAll('[data-spend]')

  function updateCalc() {
    const spend = Number(calcSpend.value)
    const label = '$' + spend.toLocaleString('en-US')
    byId('calc-spend-out').textContent = label
    calcSpend.setAttribute('aria-valuetext', label + ' per month')
    byId('calc-fill').value = spend - Number(calcSpend.min)
    for (const [id, price] of [['calc-pro', 29], ['calc-founding', 15]]) {
      const pct = Math.round(price * 1000 / spend) / 10
      byId(id + '-pct').textContent = pct.toFixed(1) + '%'
      byId(id + '-bar').value = pct
    }
    for (const btn of calcPresets) btn.setAttribute('aria-pressed', String(Number(btn.dataset.spend) === spend))
  }

  calcSpend.addEventListener('input', updateCalc)
  for (const btn of calcPresets) {
    btn.addEventListener('click', () => {
      calcSpend.value = btn.dataset.spend
      updateCalc()
    })
  }
  updateCalc()
}

function initWaitlist() {
  const endpoint = document.querySelector('meta[name="sentinel-waitlist-endpoint"]')?.content || WAITLIST_ENDPOINT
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
}

document.addEventListener('DOMContentLoaded', () => {
  initTheme()
  initVideo()
  initSimulator()
  initCalculator()
  initWaitlist()
  byId('copy-qs').addEventListener('click', async () => {
    const btn = byId('copy-qs')
    const code = byId('qs-code')
    try {
      await navigator.clipboard.writeText(code.textContent)
      btn.textContent = 'Copied!'
    } catch {
      getSelection().selectAllChildren(code)
      btn.textContent = 'Selected'
    }
    setTimeout(() => { btn.textContent = 'Copy' }, 1500)
  })
})
