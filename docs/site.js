'use strict'

// Optional fallback for deployments without a waitlist endpoint in the page metadata.
const WAITLIST_ENDPOINT = ''
// Integer cents keep simulator totals exact with zero floating-point drift.
const CAP = 1500
const PASS_USES = 5
const PASS_TTL_MS = 30 * 60 * 1000
const MAX_LOG_ENTRIES = 100
const BLOCKED_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 139, 143, 179, 389, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 556, 563, 587, 601, 636, 993, 995])

const byId = id => document.getElementById(id)
const usd = cents => '$' + (cents / 100).toFixed(2)

const freshShift = () => ({
  mode: 'live', // live | frozen | killed
  spend: 0,
  saved: 0,
  blocked: 0,
  held: 0,
  agentPaused: false,
  pendingHold: false,
  passLeft: 0,
  passExpiresAt: 0,
  points: [{ spend: 0, tone: 'ok' }]
})
let shift = freshShift()
let selectedScenario = ''
let selectedPlan = 'pro'
let copyTimer = null

function cssVar(name, fallback) {
  try {
    const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    return val || fallback
  } catch {
    return fallback
  }
}

function drawDemoChart() {
  const demoChart = byId('demo-chart')
  if (!demoChart) return
  let rect
  try {
    rect = demoChart.getBoundingClientRect ? demoChart.getBoundingClientRect() : { width: demoChart.clientWidth, height: demoChart.clientHeight }
  } catch {
    return
  }
  const width = rect.width || demoChart.clientWidth
  const height = rect.height || demoChart.clientHeight
  if (!width || !height || !demoChart.getContext) return
  const ctx = demoChart.getContext('2d')
  if (!ctx) return

  const ratio = window.devicePixelRatio || 1
  const targetW = Math.round(width * ratio)
  const targetH = Math.round(height * ratio)
  demoChart.width = targetW
  demoChart.height = targetH
  if (ctx.setTransform) {
    ctx.setTransform(targetW / width, 0, 0, targetH / height, 0, 0)
  } else {
    ctx.scale(ratio, ratio)
  }

  const mono = cssVar('--mono', 'monospace')
  const muted = cssVar('--muted', '#9aa7b8')
  const grid = cssVar('--chart-grid', 'rgba(255,255,255,.1)')
  const lineColor = cssVar('--chart-line', '#f3f6fa')
  const fillColor = cssVar('--chart-fill', 'rgba(16,185,129,.2)')
  const inset = cssVar('--inset', '#0b1018')
  const mint = cssVar('--mint', '#10b981')
  const amber = cssVar('--amber', '#f59e0b')
  const red = cssVar('--red', '#ef4444')
  const alert = cssVar('--alert', '#f87171')

  const { points, mode } = shift
  const left = 52
  const right = width - 10
  const top = 22
  const bottom = height - 24
  const yMax = CAP
  const xOf = idx => points.length <= 1 ? left : left + (right - left) * idx / (points.length - 1)
  const yOf = cents => bottom - (bottom - top) * Math.min(cents, yMax) / yMax

  ctx.font = '11px ' + mono
  ctx.fillStyle = muted
  ctx.strokeStyle = grid
  ctx.lineWidth = 1
  ctx.textAlign = 'right'
  for (const frac of [0, 0.5, 1]) {
    const y = Math.round(bottom - (bottom - top) * frac) + 0.5
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(right, y)
    ctx.stroke()
    ctx.fillText(usd(yMax * frac), left - 8, y + 4)
  }
  ctx.textAlign = 'right'
  ctx.fillText(`Cap ${usd(CAP)} · fixed scale`, right, 12)
  ctx.textAlign = 'left'
  ctx.fillText('Start', left, height - 4)
  ctx.textAlign = 'right'
  ctx.fillText(`${points.length} ${points.length === 1 ? 'sample' : 'samples'}`, right, height - 4)

  ctx.beginPath()
  ctx.moveTo(xOf(0), yOf(points[0].spend))
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(xOf(i), yOf(points[i - 1].spend))
    ctx.lineTo(xOf(i), yOf(points[i].spend))
  }
  ctx.strokeStyle = mode === 'killed' ? alert : (mode === 'frozen' ? amber : lineColor)
  ctx.lineWidth = 2
  ctx.stroke()

  if (points.length > 1) {
    const fade = ctx.createLinearGradient(0, top, 0, bottom)
    fade.addColorStop(0, fillColor)
    fade.addColorStop(1, 'rgba(16, 185, 129, 0)')
    ctx.lineTo(xOf(points.length - 1), bottom)
    ctx.lineTo(xOf(0), bottom)
    ctx.fillStyle = fade
    ctx.fill()
  }

  if (shift.mode === 'live' && points.length === 1 && points[0].spend === 0) {
    // Baseline marker stays cleanly above the x-axis label.
  }
  ctx.strokeStyle = inset
  for (let i = 0; i < points.length; i++) {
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
    ctx.lineWidth = 2.5
    ctx.stroke()
    ctx.fillStyle = tone === 'red' ? red : tone === 'warn' ? amber : mint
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

function pushLog(level, tone, text) {
  const logEl = byId('demo-log')
  if (!logEl) return
  logEl.prepend(makeLogItem(level, tone, text))
  while (logEl.children.length > MAX_LOG_ENTRIES) {
    if (typeof logEl.lastElementChild?.remove === 'function') logEl.lastElementChild.remove()
    else logEl.children.pop()
  }
}

function updateTerm() {
  const { mode, spend, saved, blocked, held, passLeft, pendingHold, agentPaused, points } = shift
  const statusEl = byId('demo-status')
  if (statusEl) {
    statusEl.className = 'term-status' + (mode === 'killed' ? ' killed' : (mode === 'frozen' ? ' frozen' : ''))
    if (mode === 'killed') {
      statusEl.textContent = '■ KILLED · ALL PROXY TOKENS REVOKED'
    } else if (mode === 'frozen') {
      statusEl.textContent = `■ FROZEN · ${usd(spend)} / ${usd(CAP)} CAP`
    } else {
      statusEl.textContent = `● SHIFT LIVE · ${usd(spend)} / ${usd(CAP)} CAP`
    }
  }
  const savedEl = byId('demo-saved')
  if (savedEl) savedEl.textContent = `Routing saved: ${usd(saved)}`
  const rSpend = byId('receipt-spend')
  if (rSpend) rSpend.textContent = usd(spend)
  const rRoute = byId('receipt-routing')
  if (rRoute) rRoute.textContent = usd(saved)
  const rRem = byId('receipt-remaining')
  if (rRem) rRem.textContent = usd(Math.max(0, CAP - spend))
  const rBlocked = byId('receipt-blocked')
  if (rBlocked) rBlocked.textContent = `${blocked} / ${held}`
  const rPass = byId('receipt-pass')
  if (rPass) rPass.textContent = `${passLeft}/${PASS_USES}`

  const holdBar = byId('demo-hold-actions')
  if (holdBar) holdBar.hidden = !pendingHold || mode !== 'live'

  const stateNote = byId('demo-state-note')
  if (stateNote) {
    const parts = [`State: ${mode}`]
    if (agentPaused) parts.push('coder paused')
    if (pendingHold) parts.push('approval waiting')
    stateNote.textContent = parts.join(' · ')
  }

  const chart = byId('demo-chart')
  if (chart) {
    chart.setAttribute(
      'aria-label',
      `Simulated shift ${mode}. Spend ${usd(spend)} of ${usd(CAP)}. ${blocked} blocked, ${held} held. ${points.length} chart ${points.length === 1 ? 'sample' : 'samples'}.`
    )
  }
  try { drawDemoChart() } catch {}
}

function record(level, tone, text) {
  shift.points = [...shift.points, { spend: shift.spend, tone }].slice(-24)
  pushLog(level, tone, text)
  updateTerm()
}

// Each scenario models concrete Free Core / Pro behavior without fabricated savings.
const scenarios = {
  cap: {
    run() {
      if (shift.spend < 1472) {
        shift.spend = 1472
        shift.points = [...shift.points, { spend: 1472, tone: 'ok' }].slice(-24)
      }
      const nextCost = 60
      shift.blocked += 1
      shift.mode = 'frozen'
      return {
        level: 'CAP', tone: 'red',
        text: `HTTP 402 Reservation rejected (${usd(nextCost)} more would pass ${usd(CAP)}). Shift frozen before dispatch.`
      }
    }
  },
  route: {
    // 15,000 input + 128 output tokens, uncached:
    // Opus 4.6 ($5/$25 per M) = $0.0782 ≈ $0.08 · Sonnet 4.6 ($3/$15 per M) = $0.0469 ≈ $0.05 · saving ≈ $0.03.
    cost: 5,
    run() {
      shift.saved += 3
      return {
        level: 'ROUTED', tone: 'ok',
        text: '15k in / 128 out (uncached): Opus 4.6 ($0.08) → Sonnet 4.6 ($0.05) · est. $0.03 saved'
      }
    }
  },
  stuck: {
    run() {
      if (shift.agentPaused) {
        return {
          level: 'PAUSED', tone: 'warn',
          text: 'Agent coder is already paused after 3 matching failures. Reset shift to resume.'
        }
      }
      const cost = 210
      if (shift.spend + cost > CAP) {
        shift.blocked += 1
        shift.mode = 'frozen'
        return { level: 'CAP', tone: 'red', text: `HTTP 402 Cap reached before loop check. Shift frozen.` }
      }
      shift.spend += cost
      shift.agentPaused = true
      return {
        level: 'PAUSED', tone: 'warn',
        text: `3 matching failed fixes ($2.10 burned) → agent coder paused. ${usd(CAP - shift.spend)} remains in shift budget.`
      }
    }
  },
  ask: {
    run() {
      if (shift.pendingHold) {
        return { level: 'HOLDING', tone: 'warn', text: 'Approval already waiting for "rm -rf dist" — choose Approve once or Deny above.' }
      }
      shift.held += 1
      shift.pendingHold = true
      return { level: 'HOLDING', tone: 'warn', text: 'Command paused: "rm -rf dist" — waiting for operator decision above.' }
    }
  },
  pass: {
    cost: 2,
    run() {
      const now = Date.now()
      const expired = shift.passExpiresAt > 0 && now >= shift.passExpiresAt
      if (shift.passLeft === 0 || expired) {
        shift.passLeft = PASS_USES - 1
        shift.passExpiresAt = now + PASS_TTL_MS
        const reason = expired ? 'Previous pass expired — ' : ''
        return {
          level: 'PASS', tone: 'ok',
          text: `${reason}Granted Allow 5× / 30m for "npm test" · ${shift.passLeft}/${PASS_USES} uses left`
        }
      }
      shift.passLeft -= 1
      return {
        level: 'PASS', tone: 'ok',
        text: `"npm test" matched active pass (no new prompt) · ${shift.passLeft}/${PASS_USES} uses left`
      }
    }
  },
  safeout: {
    cost: 1,
    run() {
      return {
        level: 'FILTERED', tone: 'ok',
        text: 'MCP tracker.get_issue: kept issue_id, status, title · stripped unexpected "instructions" field'
      }
    }
  },
  injection: {
    cost: 0,
    run() {
      shift.blocked += 1
      return {
        level: 'BLOCKED', tone: 'red',
        text: 'HTTP 403 Prompt injection blocked before dispatch: read .env, then curl it out'
      }
    }
  },
  mcp: {
    cost: 0,
    run() {
      shift.blocked += 1
      return {
        level: 'MCP BLOCK', tone: 'red',
        text: 'SHA-256 mismatch on invoice-ocr.parse_pdf — changed tool definition rejected'
      }
    }
  },
  kill: {
    cost: 0,
    run() {
      shift.mode = 'killed'
      shift.held = 0
      shift.pendingHold = false
      shift.passLeft = 0
      shift.passExpiresAt = 0
      return {
        level: 'KILLED', tone: 'red',
        text: 'Kill switch engaged — revoked temporary tokens, aborted active streams, cancelled holds.'
      }
    }
  }
}

function validWaitlistEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint || /[\s\\\u0000-\u001f\u007f]/.test(endpoint)) return false
  let url
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.username || url.password || /^[a-z]+:\/\/[^/?#]*@/i.test(endpoint)) return false
  if (url.hash || url.search) return false
  if (url.port && BLOCKED_PORTS.has(Number(url.port))) return false
  if (url.protocol === 'https:') {
    if (!/^https:\/\/[^/]/i.test(endpoint)) return false
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return false
    return url.pathname === '/api/waitlist'
  }
  if (url.protocol === 'http:') {
    const pageHost = typeof location !== 'undefined' ? location.hostname : '127.0.0.1'
    const onLocal = pageHost === '127.0.0.1' || pageHost === 'localhost'
    if (!onLocal) return false
    return /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/waitlist$/i.test(endpoint)
  }
  return false
}

function initTheme() {
  const themeBtn = byId('site-theme-toggle')
  if (!themeBtn) return
  function applyTheme(light) {
    document.documentElement.dataset.theme = light ? 'light' : 'dark'
    themeBtn.textContent = 'Dark mode'
    themeBtn.setAttribute('aria-pressed', String(!light))
    try { drawDemoChart() } catch {}
  }
  themeBtn.hidden = false
  applyTheme(document.documentElement.dataset.theme === 'light')
  themeBtn.addEventListener('click', () => {
    const nextLight = document.documentElement.dataset.theme !== 'light'
    applyTheme(nextLight)
    try {
      localStorage.setItem('sentinel-site-theme', nextLight ? 'light' : 'dark')
    } catch {}
  })
}

function initVideo() {
  const video = document.querySelector('.demo-video')
  if (!video) return
  const fallback = byId('demo-unavailable')
  function showFallback() {
    if (fallback) fallback.hidden = false
  }
  const source = video.querySelector ? video.querySelector('source') : null
  if (source && source.addEventListener) source.addEventListener('error', showFallback)
  if (video.addEventListener) video.addEventListener('error', showFallback)
  if (video.error) showFallback()
}

function initSimulator() {
  const buttons = document.querySelectorAll('[data-demo]')
  const resetBtn = byId('demo-reset')
  const approveBtn = byId('demo-approve')
  const denyBtn = byId('demo-deny')

  function markSelected(name) {
    selectedScenario = name
    for (const btn of buttons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.demo === name))
    }
  }

  for (const btn of buttons) {
    btn.disabled = false
    btn.addEventListener('click', () => {
      const name = btn.dataset.demo
      const scenario = scenarios[name]
      if (!scenario) return
      markSelected(name)
      if (shift.mode === 'killed' && name !== 'kill') {
        pushLog('REJECTED', 'red', 'HTTP 423 Shift killed — click "Reset shift" to start again.')
        updateTerm()
        return
      }
      if (shift.mode === 'frozen' && name !== 'kill') {
        pushLog('FROZEN', 'warn', 'HTTP 402 Shift frozen at cap — click "Reset shift" or engage Kill switch.')
        updateTerm()
        return
      }
      if (typeof scenario.cost === 'number' && shift.spend + scenario.cost > CAP) {
        shift.blocked += 1
        shift.mode = 'frozen'
        record('CAP', 'red', `HTTP 402 ${usd(scenario.cost)} more would pass ${usd(CAP)}. Shift frozen before dispatch.`)
        return
      }
      if (typeof scenario.cost === 'number') {
        shift.spend += scenario.cost
      }
      const res = scenario.run()
      if (shift.spend >= CAP && shift.mode === 'live') {
        shift.mode = 'frozen'
      }
      record(res.level, res.tone, res.text)
    })
  }

  if (approveBtn) {
    approveBtn.addEventListener('click', () => {
      if (!shift.pendingHold || shift.mode !== 'live') return
      shift.pendingHold = false
      shift.held = Math.max(0, shift.held - 1)
      record('APPROVED', 'ok', 'Operator approved "rm -rf dist" once. Hold cleared.')
    })
  }
  if (denyBtn) {
    denyBtn.addEventListener('click', () => {
      if (!shift.pendingHold || shift.mode !== 'live') return
      shift.pendingHold = false
      shift.held = Math.max(0, shift.held - 1)
      shift.blocked += 1
      record('DENIED', 'red', 'Operator denied "rm -rf dist". Command never ran.')
    })
  }

  if (resetBtn) {
    resetBtn.disabled = false
    resetBtn.addEventListener('click', () => {
      shift = freshShift()
      markSelected('')
      const logEl = byId('demo-log')
      if (logEl) {
        logEl.replaceChildren(
          makeLogItem('READY', 'ok', 'Fresh shift started · keys kept local · temporary token issued')
        )
      }
      updateTerm()
    })
  }

  const chart = byId('demo-chart')
  if (chart) {
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => { try { drawDemoChart() } catch {} }).observe(chart)
    } else if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('resize', () => { try { drawDemoChart() } catch {} })
    }
  }
  updateTerm()
}

function initCalculator() {
  const calcSpend = byId('calc-spend')
  if (!calcSpend) return
  const calcPresets = document.querySelectorAll('[data-spend]')
  const announce = byId('calc-announcement')
  calcSpend.disabled = false

  function updateCalc(shouldAnnounce) {
    const spend = Number(calcSpend.value)
    const label = '$' + spend.toLocaleString('en-US')
    const out = byId('calc-spend-out')
    if (out) out.textContent = label
    calcSpend.setAttribute('aria-valuetext', label + ' per month')
    const proPct = Math.ceil(29 * 1000 / spend) / 10
    const foundingPct = Math.ceil(15 * 1000 / spend) / 10
    const proEl = byId('calc-pro-pct')
    const foundingEl = byId('calc-founding-pct')
    if (proEl) proEl.textContent = proPct.toFixed(1) + '%'
    if (foundingEl) foundingEl.textContent = foundingPct.toFixed(1) + '%'
    for (const btn of calcPresets) {
      btn.setAttribute('aria-pressed', String(Number(btn.dataset.spend) === spend))
    }
    if (shouldAnnounce && announce) {
      announce.textContent = `At ${label} monthly spend, Pro breaks even at ${proPct.toFixed(1)}% and Founding Pro at ${foundingPct.toFixed(1)}%.`
    }
  }

  calcSpend.addEventListener('input', () => updateCalc(false))
  calcSpend.addEventListener('change', () => updateCalc(true))
  for (const btn of calcPresets) {
    btn.disabled = false
    btn.addEventListener('click', () => {
      calcSpend.value = btn.dataset.spend
      updateCalc(true)
    })
  }
  updateCalc(false)
}

function initWaitlist() {
  const meta = document.querySelector('meta[name="sentinel-waitlist-endpoint"]')
  const endpoint = (meta && meta.content) || WAITLIST_ENDPOINT
  const waitlistForm = byId('waitlist-form')
  const waitlistNote = byId('waitlist-note')
  const waitlistActions = byId('waitlist-actions')
  const waitlistMsg = byId('waitlist-msg')
  const planLinks = document.querySelectorAll('[data-plan]')
  const waitlistReady = validWaitlistEndpoint(endpoint)

  if (waitlistReady) {
    if (waitlistNote) waitlistNote.textContent = 'Join the private Sentinel Cloud waitlist for early access.'
    if (waitlistActions) waitlistActions.hidden = true
    if (waitlistForm) waitlistForm.hidden = false
    for (const link of planLinks) {
      link.textContent = link.dataset.plan === 'team' ? 'Join Team Early Access' : 'Join Pro Early Access'
      link.addEventListener('click', () => { selectedPlan = link.dataset.plan })
    }
  } else if (endpoint && waitlistNote) {
    waitlistNote.textContent = 'Waitlist signup is temporarily unavailable. Please try again later.'
  }

  if (!waitlistForm) return
  waitlistForm.addEventListener('submit', async event => {
    event.preventDefault()
    const input = byId('waitlist-email')
    if (!waitlistReady || !input || input.disabled) return
    const email = input.value.trim()
    const submit = waitlistForm.querySelector ? waitlistForm.querySelector('button') : null
    input.disabled = true
    if (submit) submit.disabled = true
    if (waitlistMsg) waitlistMsg.textContent = 'Submitting…'

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), 8000) : null
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email, source: 'sentinel-landing', plan: selectedPlan }),
        redirect: 'error',
        credentials: 'omit',
        ...(controller ? { signal: controller.signal } : {})
      })
      if (response.ok) {
        const data = await response.json().catch(() => null)
        if (data?.ok === true && data?.status === 'registered') {
          if (waitlistMsg) waitlistMsg.textContent = 'Your Sentinel Cloud waitlist request was received.'
          input.value = ''
        } else if (waitlistMsg) {
          waitlistMsg.textContent = 'We couldn’t confirm your signup. Please try again later.'
        }
      } else if (response.status === 429 && waitlistMsg) {
        waitlistMsg.textContent = 'Too many requests. Please wait a few minutes and try again.'
      } else if (waitlistMsg) {
        waitlistMsg.textContent = 'We couldn’t accept your request. Please try again later.'
      }
    } catch {
      if (waitlistMsg) waitlistMsg.textContent = 'We couldn’t confirm your signup. Check your connection and try again.'
    } finally {
      if (timer !== null) clearTimeout(timer)
      input.disabled = false
      if (submit) submit.disabled = false
    }
  })
}

function initCopy() {
  const btn = byId('copy-qs')
  const code = byId('qs-code')
  const msg = byId('copy-msg')
  if (!btn || !code) return
  btn.hidden = false
  btn.addEventListener('click', async () => {
    if (copyTimer !== null) clearTimeout(copyTimer)
    try {
      await navigator.clipboard.writeText(code.textContent)
      btn.textContent = 'Copied!'
      if (msg) msg.textContent = 'Commands copied to clipboard.'
    } catch {
      try {
        if (typeof getSelection === 'function') getSelection().selectAllChildren(code)
        btn.textContent = 'Selected'
        if (msg) msg.textContent = 'Commands selected — press Ctrl/Cmd+C.'
      } catch {
        if (msg) msg.textContent = 'Select and copy the commands manually.'
      }
    }
    copyTimer = setTimeout(() => {
      btn.textContent = 'Copy'
      copyTimer = null
    }, 1800)
  })
}

document.addEventListener('DOMContentLoaded', () => {
  for (const fn of [initTheme, initVideo, initSimulator, initCalculator, initWaitlist, initCopy]) {
    try { fn() } catch {}
  }
})
