'use strict'

const byId = id => document.getElementById(id)
const set = (id, value) => {
  const node = byId(id)
  if (node) node.textContent = value
}

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

function button(text, className, handler) {
  const node = element('button', text, className)
  node.type = 'button'
  if (handler) node.addEventListener('click', handler)
  return node
}

const time = (at, seconds = false) => new Date(at).toLocaleTimeString('en-GB', {
  hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined
})

function money(amount) {
  const value = Number.isFinite(amount) ? amount : 0
  return '$' + value.toFixed(value > 0 && value < 0.01 ? 6 : 2)
}

function moneyCompact(amount) {
  const value = Number.isFinite(amount) ? amount : 0
  if (value > 0 && value < 0.01) return '$' + value.toFixed(4)
  return '$' + value.toFixed(2)
}

function moneyParts(amount) {
  const value = Number.isFinite(amount) ? amount : 0
  if (value > 0 && value < 0.01) {
    const full = '$' + value.toFixed(6)
    return { main: full.slice(0, 5), sub: full.slice(5) }
  }
  return { main: '$' + value.toFixed(2), sub: '' }
}

function moneyAxis(value) {
  if (value === 0) return '$0'
  if (value < 0.01) return '$' + value.toFixed(4)
  if (value < 1) return '$' + value.toFixed(2)
  if (value < 10 && Math.abs(value - Math.round(value)) > 0.001) return '$' + value.toFixed(1)
  return '$' + value.toFixed(0)
}

function compactNum(value) {
  const n = Number(value) || 0
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k'
  return n.toLocaleString('en-US')
}

function formatDuration(ms) {
  const safe = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(safe / 3600)
  const mins = Math.floor((safe % 3600) / 60)
  const secs = safe % 60
  if (hours > 0) return `${hours}h ${mins}m`
  if (mins > 0) return `${mins}m ${secs}s`
  return `${secs}s`
}

function niceCeil(value) {
  if (!Number.isFinite(value) || value <= 0) return 0.01
  const exp = Math.floor(Math.log10(value))
  const base = Math.pow(10, exp)
  const frac = value / base
  for (const step of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (frac <= step) return step * base
  }
  return 10 * base
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function roundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.arcTo(x + w, y, x + w, y + h, rad)
  ctx.arcTo(x + w, y + h, x, y + h, rad)
  ctx.arcTo(x, y + h, x, y, rad)
  ctx.arcTo(x, y, x + w, y, rad)
  ctx.closePath()
}

function setupCanvas(canvas) {
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (!width || !height) return null
  const ratio = window.devicePixelRatio || 1
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
  }
  const ctx = canvas.getContext('2d')
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, width, height)
  return { ctx, width, height }
}

const gaugeCanvas = byId('gauge-canvas')
const chart = byId('chart')
const modelBar = byId('model-bar')
const switches = document.querySelectorAll('[data-key]')
const simButtons = document.querySelectorAll('[data-sim]')
const filterChips = document.querySelectorAll('[data-filter]')
const scaleButtons = document.querySelectorAll('[data-scale]')
const windowButtons = document.querySelectorAll('[data-window]')
const snippetTabs = document.querySelectorAll('[data-snippet]')
const rulesTabs = document.querySelectorAll('[data-rules-tab]')
const pendingActions = new Set()

const fleetCards = new Map()
const queueCards = new Map()
const feedRows = new Map()

let state
let connected = false
let activeFilter = 'all'
let activeAgentFilter = ''
let expandedEventKey = null
let activeSnippet = 'claude'
let activeScale = 'auto'
let activeWindow = 'active'
let chartInspectPoints = []
let chartHoverIdx = -1
let chartBounds = null
let alertsReady = false
let lastSeenSeq = 0
let lastSeenAt = 0
let contractKey
let modelKey
let sessionRulesKey
let ruleRequest
let rulesData = null
let rulesRequest = null
let activeRulesTab = 'global'
let paletteItems = []
let paletteActiveIdx = 0
let confirmAction = null
let lastChartTick = 0

function wireBackdropClose(dialog) {
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close()
  })
}

for (const id of ['palette-dialog', 'rules-drawer', 'history-drawer', 'cap-dialog', 'connect-modal', 'confirm-dialog']) {
  wireBackdropClose(byId(id))
}

function redrawCanvases() {
  drawGauge()
  drawChart()
  drawModelBar()
}

function applyTheme(light) {
  document.documentElement.dataset.theme = light ? 'light' : 'dark'
  set('theme-toggle', light ? 'Light' : 'Dark')
  byId('theme-toggle').setAttribute('aria-pressed', String(!light))
  redrawCanvases()
}

try {
  applyTheme(localStorage.getItem('sentinel-theme') === 'light')
} catch {
  applyTheme(false)
}

byId('theme-toggle').addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme !== 'light')
  try {
    localStorage.setItem('sentinel-theme', document.documentElement.dataset.theme)
  } catch {
    toast('Theme changed', 'Browser storage is unavailable.', 'warn')
  }
})

function toast(title, detail, tone = 'ok') {
  const el = element('div', undefined, 'toast' + (tone === 'alert' ? ' alert' : tone === 'warn' ? ' warn' : ''))
  el.append(element('strong', title), element('span', detail))
  byId('toasts').append(el)
  setTimeout(() => {
    el.classList.add('leaving')
    setTimeout(() => el.remove(), 260)
  }, 3600)
}

function eventKey(ev) {
  return ev.seq != null ? 'seq:' + ev.seq : `${ev.at}:${ev.agent ?? ''}:${ev.type}:${ev.detail}`
}

function eventTone(type) {
  if (/block|kill|denied|error|fail|quarantine|mcp_block/i.test(type)) return 'alert'
  if (/hold|ask|pending|frozen|loop|uncertain|paused/i.test(type)) return 'warn'
  return 'ok'
}

function sortedEvents(events) {
  return (events ?? []).slice().sort((a, b) => {
    if (a.seq != null && b.seq != null) return a.seq - b.seq
    return a.at - b.at
  })
}

function computeBurnRate(s) {
  if (Number.isFinite(s.burnRatePerHour)) return s.burnRatePerHour
  const elapsedMs = Math.max(60000, (s.mode === 'live' ? Date.now() : (lastEventTime(s) || Date.now())) - s.start)
  return s.spent > 0 ? s.spent / (elapsedMs / 3600000) : 0
}

function lastEventTime(s) {
  const list = s.events ?? []
  let max = s.start
  for (const ev of list) {
    if (ev.at > max) max = ev.at
  }
  return max
}

function drawGauge() {
  const surface = setupCanvas(gaugeCanvas)
  if (!surface) return
  const { ctx, width, height } = surface
  const cap = state?.cap || 1
  const spent = state?.spent || 0
  const reserved = state?.reserved || 0
  const usedFrac = Math.max(0, Math.min(1, spent / cap))
  const heldFrac = Math.max(0, Math.min(1 - usedFrac, reserved / cap))

  roundedRect(ctx, 0, 0, width, height, height / 2)
  ctx.fillStyle = cssVar('--track')
  ctx.fill()

  ctx.save()
  roundedRect(ctx, 0, 0, width, height, height / 2)
  ctx.clip()

  const usedW = usedFrac * width
  const heldW = heldFrac * width
  if (usedW > 0) {
    ctx.fillStyle = usedFrac >= 0.98 ? cssVar('--red') : usedFrac >= 0.8 ? cssVar('--amber') : cssVar('--mint')
    ctx.fillRect(0, 0, usedW, height)
  }
  if (heldW > 0) {
    ctx.fillStyle = cssVar('--amber')
    ctx.fillRect(usedW, 0, heldW, height)
  }

  ctx.fillStyle = cssVar('--panel')
  ctx.globalAlpha = 0.35
  for (const frac of [0.25, 0.5, 0.75]) {
    ctx.fillRect(Math.round(width * frac), 0, 1, height)
  }
  ctx.restore()
}

function drawChart() {
  if (!state) return
  const surface = setupCanvas(chart)
  if (!surface) return
  const { ctx, width, height } = surface
  const { start, end, cap, spent, reserved = 0, mode } = state
  const chronological = sortedEvents(state.events)

  const latestAt = chronological.length ? chronological[chronological.length - 1].at : start
  const stopTime = mode === 'live'
    ? Math.min(end, Math.max(start + 1000, latestAt, Date.now()))
    : Math.min(end, Math.max(start + 1000, latestAt))

  const tMin = start
  let tMax = Math.max(end, stopTime)
  if (activeWindow === 'active') {
    const activeSpan = Math.max(stopTime - start, 60000)
    const padded = stopTime + Math.max(activeSpan * 0.18, 15000)
    tMax = (stopTime - start) >= (end - start) * 0.78 ? end : Math.min(end, padded)
  }
  const timeSpan = Math.max(1000, tMax - tMin)

  const burnRate = computeBurnRate(state)
  const projHorizonMs = Math.max(0, tMax - stopTime)
  const projAtTMax = mode === 'live' && burnRate > 0
    ? spent + burnRate * (projHorizonMs / 3600000)
    : spent

  let yMax = Math.max(cap || 1, spent)
  if (activeScale === 'auto') {
    const peak = Math.max(spent * 1.35, (spent + reserved) * 1.18, Math.min(cap, projAtTMax * 1.1), 0.001)
    yMax = Math.min(Math.max(cap || 1, spent * 1.05), niceCeil(peak))
  }
  if (!Number.isFinite(yMax) || yMax <= 0) yMax = 1

  const left = 58
  const right = width - 12
  const top = 20
  const bottom = height - 24
  const plotW = Math.max(1, right - left)
  const plotH = Math.max(1, bottom - top)
  chartBounds = { left, right, top, bottom }

  const xOf = at => left + Math.max(0, Math.min(plotW, plotW * (at - tMin) / timeSpan))
  const yOf = dollars => bottom - plotH * Math.max(0, Math.min(1, dollars / yMax))

  ctx.font = '11.5px "Segoe UI", system-ui, sans-serif'

  // Horizontal grid + Y labels
  for (const frac of [0, 0.5, 1]) {
    const val = yMax * frac
    const py = yOf(val)
    const isCapLine = frac === 1 && yMax >= cap * 0.999
    ctx.strokeStyle = cssVar(isCapLine ? '--chart-cap' : '--chart-grid')
    ctx.setLineDash(isCapLine ? [5, 4] : [])
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(left, py)
    ctx.lineTo(right, py)
    ctx.stroke()
    ctx.setLineDash([])
    ctx.fillStyle = cssVar(isCapLine ? '--amber' : '--chart-label')
    ctx.textAlign = 'right'
    ctx.fillText(moneyAxis(val), left - 8, py + 4)
  }

  // Cap line if visible within plot below top
  if (cap > 0 && cap < yMax) {
    const cy = yOf(cap)
    ctx.strokeStyle = cssVar('--chart-cap')
    ctx.setLineDash([5, 4])
    ctx.beginPath()
    ctx.moveTo(left, cy)
    ctx.lineTo(right, cy)
    ctx.stroke()
    ctx.setLineDash([])
  }

  // Top-right scale/cap indicator
  ctx.fillStyle = cssVar(yMax < cap ? '--muted' : '--amber')
  ctx.textAlign = 'right'
  ctx.fillText(
    yMax < cap ? `Auto scale ${moneyAxis(yMax)} · Cap ${money(cap)}` : `Cap ${money(cap)}`,
    right, top - 6
  )

  // Vertical time grid + X labels
  const showSec = timeSpan <= 10 * 60000
  ctx.strokeStyle = cssVar('--chart-grid')
  ctx.fillStyle = cssVar('--chart-label')
  ctx.lineWidth = 1
  for (let i = 0; i <= 4; i++) {
    const px = left + plotW * i / 4
    ctx.beginPath()
    ctx.moveTo(px, top)
    ctx.lineTo(px, bottom)
    ctx.stroke()
    ctx.textAlign = i === 0 ? 'left' : i === 4 ? 'right' : 'center'
    ctx.fillText(time(tMin + timeSpan * i / 4, showSec), px, height - 6)
  }

  // Build step curve + inspectable timeline points
  const points = [{ px: xOf(tMin), py: yOf(0), at: tMin, spent: 0, event: null, tone: 'ok' }]
  ctx.beginPath()
  ctx.moveTo(left, bottom)
  let level = 0
  for (const ev of chronological) {
    const evTime = Math.max(tMin, Math.min(stopTime, ev.at))
    const nextLevel = Number.isFinite(ev.spent) ? ev.spent : level
    if (nextLevel !== level) {
      ctx.lineTo(xOf(evTime), yOf(level))
      level = nextLevel
      ctx.lineTo(xOf(evTime), yOf(level))
    }
    const tone = markerTone(ev)
    if (tone || nextLevel !== points[points.length - 1].spent) {
      points.push({ px: xOf(evTime), py: yOf(level), at: ev.at, spent: level, event: ev, tone })
    }
  }
  const nowX = xOf(stopTime)
  ctx.lineTo(nowX, yOf(level))
  ctx.lineTo(nowX, yOf(spent))
  ctx.strokeStyle = cssVar('--chart-line')
  ctx.lineWidth = 2.2
  ctx.stroke()

  // Gradient fill under step curve
  const gradient = ctx.createLinearGradient(0, top, 0, bottom)
  gradient.addColorStop(0, cssVar('--chart-fill'))
  gradient.addColorStop(1, 'transparent')
  ctx.lineTo(nowX, bottom)
  ctx.closePath()
  ctx.fillStyle = gradient
  ctx.fill()

  // Dashed projected burn line
  if (mode === 'live' && burnRate > 0 && stopTime < tMax) {
    const clampedTarget = Math.min(yMax, projAtTMax)
    let projX = xOf(tMax)
    if (projAtTMax > yMax && projAtTMax > spent) {
      const frac = (yMax - spent) / (projAtTMax - spent)
      projX = xOf(stopTime + projHorizonMs * frac)
    }
    ctx.save()
    ctx.strokeStyle = cssVar(state.willExceedCap ? '--amber' : '--muted')
    ctx.setLineDash([4, 4])
    ctx.lineWidth = 1.6
    ctx.beginPath()
    ctx.moveTo(nowX, yOf(spent))
    ctx.lineTo(projX, yOf(clampedTarget))
    ctx.stroke()
    ctx.setLineDash([])
    ctx.fillStyle = cssVar('--panel')
    ctx.beginPath()
    ctx.arc(projX, yOf(clampedTarget), 3.2, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    ctx.restore()
  }

  // Notable event marker dots
  for (const pt of points) {
    if (!pt.event || !pt.tone) continue
    ctx.fillStyle = cssVar(pt.tone === 'alert' ? '--red' : pt.tone === 'warn' ? '--amber' : '--mint')
    ctx.beginPath()
    ctx.arc(pt.px, pt.py, 3.6, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = cssVar('--panel')
    ctx.lineWidth = 1.2
    ctx.stroke()
  }

  // Current tip dot
  ctx.fillStyle = cssVar(mode === 'killed' ? '--red' : mode === 'frozen' ? '--amber' : '--chart-dot')
  ctx.beginPath()
  ctx.arc(nowX, yOf(spent), 4.4, 0, Math.PI * 2)
  ctx.fill()

  points.push({ px: nowX, py: yOf(spent), at: stopTime, spent, event: null, tone: 'now' })
  chartInspectPoints = points

  if (chartHoverIdx >= chartInspectPoints.length) chartHoverIdx = chartInspectPoints.length - 1
  if (chartHoverIdx >= 0) drawChartTooltip(ctx, width, height, chartInspectPoints[chartHoverIdx])
}

function markerTone(ev) {
  if (/block|kill|denied|error|provider_error|fail|quarantine|mcp_block/i.test(ev.type)) return 'alert'
  if (/ask|loop|frozen|uncertain/i.test(ev.type)) return 'warn'
  if (/context|rule_added/i.test(ev.type) || (/usage/i.test(ev.type) && /rout/i.test(ev.detail ?? ''))) return 'mint'
  return null
}

function drawChartTooltip(ctx, width, height, pt) {
  if (!pt || !chartBounds) return
  const { top, bottom } = chartBounds

  // Crosshair
  ctx.save()
  ctx.strokeStyle = cssVar('--line-bright')
  ctx.setLineDash([3, 3])
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(pt.px, top)
  ctx.lineTo(pt.px, bottom)
  ctx.stroke()
  ctx.setLineDash([])

  // Highlight ring
  ctx.strokeStyle = cssVar('--text')
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.arc(pt.px, pt.py, 6, 0, Math.PI * 2)
  ctx.stroke()

  const line1 = `${time(pt.at, true)}  ·  ${money(pt.spent)}`
  const line2 = pt.event
    ? `${pt.event.type.replaceAll('_', ' ')}${pt.event.agent ? ' · ' + pt.event.agent : ''}`
    : (pt.tone === 'now' ? 'Current shift spend' : 'Shift start')
  const rawDetail = pt.event?.detail ?? ''
  const line3 = rawDetail.length > 42 ? rawDetail.slice(0, 41) + '…' : rawDetail

  const lines = line3 ? [line1, line2, line3] : [line1, line2]
  ctx.font = '600 11.5px "Segoe UI", system-ui, sans-serif'
  const w1 = ctx.measureText(line1).width
  ctx.font = '11px ui-monospace, Consolas, monospace'
  const w2 = ctx.measureText(line2).width
  const w3 = line3 ? ctx.measureText(line3).width : 0
  const padX = 10
  const padY = 7
  const lineH = 15
  const tipW = Math.min(width - 16, Math.max(w1, w2, w3) + padX * 2)
  const tipH = lines.length * lineH + padY * 2

  let tipX = pt.px + 12
  if (tipX + tipW > width - 8) tipX = pt.px - tipW - 12
  tipX = Math.max(8, Math.min(width - tipW - 8, tipX))
  let tipY = pt.py - tipH / 2
  tipY = Math.max(6, Math.min(height - tipH - 6, tipY))

  roundedRect(ctx, tipX, tipY, tipW, tipH, 7)
  ctx.fillStyle = cssVar('--chart-tip-bg')
  ctx.fill()
  ctx.strokeStyle = cssVar('--chart-tip-border')
  ctx.lineWidth = 1
  ctx.stroke()

  ctx.textAlign = 'left'
  ctx.font = '600 11.5px "Segoe UI", system-ui, sans-serif'
  ctx.fillStyle = cssVar('--text')
  ctx.fillText(line1, tipX + padX, tipY + padY + 11)

  ctx.font = '11px ui-monospace, Consolas, monospace'
  ctx.fillStyle = cssVar(pt.tone === 'alert' ? '--alert' : pt.tone === 'warn' ? '--amber' : '--mint')
  ctx.fillText(line2, tipX + padX, tipY + padY + 11 + lineH)

  if (line3) {
    ctx.fillStyle = cssVar('--muted')
    ctx.fillText(line3, tipX + padX, tipY + padY + 11 + lineH * 2)
  }
  ctx.restore()
}

function announceChartPoint(pt) {
  if (!pt) {
    set('chart-live', '')
    return
  }
  const desc = pt.event
    ? `${pt.event.type.replaceAll('_', ' ')} ${pt.event.detail ?? ''}`
    : (pt.tone === 'now' ? 'Current spend' : 'Shift start')
  set('chart-live', `${time(pt.at, true)}, ${money(pt.spent)}, ${desc}`)
}

function inspectChartAtClientX(clientX) {
  if (!chartInspectPoints.length || !chartBounds) return
  const rect = chart.getBoundingClientRect()
  const mx = clientX - rect.left
  if (mx < chartBounds.left - 12 || mx > chartBounds.right + 12) {
    if (chartHoverIdx !== -1) {
      chartHoverIdx = -1
      drawChart()
    }
    return
  }
  let best = -1
  let bestDist = Infinity
  for (let i = 0; i < chartInspectPoints.length; i++) {
    const dist = Math.abs(chartInspectPoints[i].px - mx)
    if (dist < bestDist) {
      bestDist = dist
      best = i
    }
  }
  if (best !== chartHoverIdx) {
    chartHoverIdx = best
    drawChart()
  }
}

chart.addEventListener('pointermove', event => inspectChartAtClientX(event.clientX))
chart.addEventListener('pointerleave', () => {
  if (chartHoverIdx !== -1) {
    chartHoverIdx = -1
    drawChart()
  }
})
chart.addEventListener('touchmove', event => {
  if (event.touches.length) inspectChartAtClientX(event.touches[0].clientX)
}, { passive: true })
chart.addEventListener('keydown', event => {
  if (!chartInspectPoints.length) return
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    chartHoverIdx = chartHoverIdx <= 0 ? chartInspectPoints.length - 1 : chartHoverIdx - 1
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    chartHoverIdx = chartHoverIdx < 0 || chartHoverIdx >= chartInspectPoints.length - 1 ? 0 : chartHoverIdx + 1
  } else if (event.key === 'Home') {
    event.preventDefault()
    chartHoverIdx = 0
  } else if (event.key === 'End') {
    event.preventDefault()
    chartHoverIdx = chartInspectPoints.length - 1
  } else if (event.key === 'Escape') {
    chartHoverIdx = -1
  } else {
    return
  }
  drawChart()
  announceChartPoint(chartInspectPoints[chartHoverIdx])
})
chart.addEventListener('blur', () => {
  if (chartHoverIdx !== -1) {
    chartHoverIdx = -1
    drawChart()
  }
})

for (const btn of scaleButtons) {
  btn.addEventListener('click', () => {
    activeScale = btn.dataset.scale
    for (const b of scaleButtons) {
      const on = b === btn
      b.classList.toggle('active', on)
      b.setAttribute('aria-pressed', String(on))
    }
    drawChart()
  })
}

for (const btn of windowButtons) {
  btn.addEventListener('click', () => {
    activeWindow = btn.dataset.window
    for (const b of windowButtons) {
      const on = b === btn
      b.classList.toggle('active', on)
      b.setAttribute('aria-pressed', String(on))
    }
    drawChart()
  })
}

function drawModelBar() {
  const models = state?.models ?? []
  if (!models.length) return
  const surface = setupCanvas(modelBar)
  if (!surface) return
  const { ctx, width, height } = surface
  const totalSpent = models.reduce((sum, m) => sum + (m.spent || 0), 0)
  const totalReq = models.reduce((sum, m) => sum + (m.requests || 0), 0) || 1

  roundedRect(ctx, 0, 0, width, height, height / 2)
  ctx.fillStyle = cssVar('--track')
  ctx.fill()

  ctx.save()
  roundedRect(ctx, 0, 0, width, height, height / 2)
  ctx.clip()
  let cursor = 0
  models.forEach((m, i) => {
    const share = totalSpent > 0 ? (m.spent || 0) / totalSpent : (m.requests || 0) / totalReq
    const segW = Math.max(share > 0 ? 3 : 0, share * width)
    ctx.fillStyle = cssVar('--series-' + (i % 6))
    ctx.fillRect(cursor, 0, segW, height)
    cursor += segW + (segW > 0 ? 1 : 0)
  })
  ctx.restore()
}

function renderModels() {
  const models = state.models ?? []
  const container = byId('model-breakdown')
  container.hidden = models.length === 0
  if (!models.length) return

  const key = JSON.stringify(models)
  if (key === modelKey) return
  modelKey = key

  const providers = new Set(models.map(m => m.provider).filter(Boolean))
  set('model-summary', `${models.length} ${models.length === 1 ? 'model' : 'models'} · ${providers.size} ${providers.size === 1 ? 'provider' : 'providers'}`)
  const totalSpent = models.reduce((sum, m) => sum + (m.spent || 0), 0)
  const totalReq = models.reduce((sum, m) => sum + (m.requests || 0), 0) || 1

  const items = models.map((m, i) => {
    const row = element('li', undefined, 'model-row')
    const swatch = element('span', undefined, 'swatch swatch-' + (i % 6))
    swatch.setAttribute('aria-hidden', 'true')
    const name = element('span', m.model, 'model-name')
    const prov = element('span', m.provider || 'llm', 'badge')
    const parts = [
      `${(m.requests || 0).toLocaleString('en-US')} req`,
      `${compactNum(m.tokens || 0)} tok`
    ]
    if (m.cacheReadTokens > 0) parts.push(`${compactNum(m.cacheReadTokens)} cached`)
    const metrics = element('span', parts.join(' · '), 'model-metrics')
    row.append(swatch, name, prov, metrics)

    if ((m.saved || 0) > 0 || (m.routed || 0) > 0) {
      row.append(element('span', `Saved ${money(m.saved || 0)}${m.routed ? ' · ' + m.routed + ' routed' : ''}`, 'badge badge-mint'))
    }
    if ((m.errors || 0) > 0 || (m.rateLimits || 0) > 0) {
      const errText = [m.errors ? `${m.errors} err` : '', m.rateLimits ? `${m.rateLimits} 429` : ''].filter(Boolean).join(' · ')
      row.append(element('span', errText, 'badge badge-alert'))
    }
    const sharePct = totalSpent > 0 ? ((m.spent || 0) / totalSpent * 100) : ((m.requests || 0) / totalReq * 100)
    row.append(element('span', `${money(m.spent || 0)} (${sharePct.toFixed(0)}%)`, 'model-spend'))
    return row
  })

  byId('model-list').replaceChildren(...items)
  drawModelBar()
}

function controls() {
  const offline = !connected || !state
  const stopping = pendingActions.has('kill')
  const mode = state?.mode
  const inactive = offline || mode !== 'live' || stopping
  const canAdjustCap = !offline && !stopping && (mode === 'live' || mode === 'frozen')

  byId('kill').disabled = offline || mode === 'killed' || stopping
  const openCapBtn = byId('open-cap')
  openCapBtn.disabled = !canAdjustCap
  const budgetFrozen = mode === 'frozen' && state?.freezeReason === 'budget'
  openCapBtn.className = budgetFrozen ? 'btn-inline btn-warn-highlight' : 'btn-inline'
  openCapBtn.textContent = budgetFrozen ? 'Raise cap to unfreeze' : 'Adjust cap'
  byId('extend-shift').disabled = !canAdjustCap || pendingActions.has('extend')
  byId('test-rule').disabled = inactive || Boolean(ruleRequest)
  byId('merge').disabled = offline || pendingActions.has('merge') || pendingActions.has('rollback')
  byId('rollback').disabled = byId('merge').disabled

  const agentMap = new Map((state?.agents ?? []).map(a => [a.name, a]))
  const simAgent = agentMap.get(byId('sim-agent').value)
  byId('sim-agent').disabled = inactive
  byId('preview-mock-contract').disabled = inactive || !state?.mock || simAgent?.status !== 'live' || pendingActions.has('sim:contract_preview')

  for (const sw of switches) {
    sw.disabled = inactive || pendingActions.has(sw.dataset.key)
  }
  for (const btn of simButtons) {
    const scenario = btn.dataset.sim
    btn.disabled = inactive || !state?.mock || simAgent?.status !== 'live' || pendingActions.has('sim:' + scenario)
  }

  for (const btn of document.querySelectorAll('#roster button')) {
    const agent = agentMap.get(btn.dataset.agent)
    const op = btn.dataset.op
    if (op === 'filter') {
      btn.disabled = offline
    } else if (op === 'cap') {
      btn.disabled = !canAdjustCap || !agent || agent.status === 'killed'
    } else {
      btn.disabled = inactive || !['live', 'paused'].includes(agent?.status) || pendingActions.has('agent:' + btn.dataset.agent)
    }
  }

  for (const btn of document.querySelectorAll('#queue button')) {
    const { agent, id } = btn.dataset
    const member = agentMap.get(agent)
    btn.disabled = inactive || !['live', 'paused'].includes(member?.status) ||
      pendingActions.has('agent:' + agent) || pendingActions.has(id)
  }

  for (const btn of document.querySelectorAll('#session-allows button')) {
    btn.disabled = inactive || pendingActions.has(btn.dataset.revokeKey)
  }

  for (const btn of document.querySelectorAll('#cap-dialog [data-extend]')) {
    btn.disabled = !canAdjustCap || pendingActions.has('extend')
  }
}

function post(path, payload, signal) {
  return fetch(path, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', 'X-Sentinel': '1' },
    body: JSON.stringify(payload)
  })
}

async function admin(payload) {
  const key = payload.action === 'agent'
    ? 'agent:' + payload.agent
    : payload.action === 'revoke_rule'
      ? `revoke:${payload.agent}:${payload.approvalId ?? `${payload.kind}:${payload.match}`}`
      : payload.id ?? payload.key ?? payload.action
  if (pendingActions.has(key)) return { ok: false }
  pendingActions.add(key)
  controls()
  byId('notice').hidden = true
  try {
    const result = await post('/admin', payload)
    if (!result.ok) {
      const err = await result.json().catch(() => ({}))
      throw new Error(err.error || 'Action could not be confirmed.')
    }
    return { ok: true }
  } catch (error) {
    set('notice', error.message || 'Action could not be confirmed. Check the current shift state.')
    byId('notice').hidden = false
    return { ok: false, error: error.message }
  } finally {
    pendingActions.delete(key)
    controls()
  }
}

async function runSimulation(scenario) {
  const key = 'sim:' + scenario
  if (pendingActions.has(key) || !state?.mock) return
  pendingActions.add(key)
  controls()
  set('simstatus', 'Running ' + scenario.replaceAll('_', ' ') + '…')
  try {
    const payload = { scenario }
    if (state.agents.length > 1 && byId('sim-agent').value) payload.agent = byId('sim-agent').value
    const res = await post('/simulate', payload)
    const data = await res.json().catch(() => ({}))
    set('simstatus', res.ok ? (data.detail ?? 'Simulated') : (data.error ?? 'Blocked'))
  } catch {
    set('simstatus', 'Simulation call failed')
  } finally {
    pendingActions.delete(key)
    controls()
  }
}

function agentMetricsSummary(agent) {
  return [
    (agent.requests ?? 0).toLocaleString('en-US') + ' requests',
    (agent.tokens ?? 0).toLocaleString('en-US') + ' tokens',
    (agent.blocks ?? 0) + ' blocked',
    money(agent.saved ?? 0) + ' saved · ' + (agent.routed ?? 0) + ' routed'
  ]
}

function syncSelectOptions(select, names, includeAllLabel = null) {
  const expected = includeAllLabel ? ['', ...names] : names
  if (expected.length === select.options.length && expected.every((v, i) => select.options[i].value === v)) return
  const selected = select.value
  const opts = includeAllLabel
    ? [new Option(includeAllLabel, ''), ...names.map(n => new Option(n, n))]
    : names.map(n => new Option(n, n))
  select.replaceChildren(...opts)
  if (expected.includes(selected)) select.value = selected
}

function createAgentCard(name) {
  const card = element('article', undefined, 'agent-card')
  const head = element('div', undefined, 'agent-head')
  const title = element('strong', name)
  const badges = element('div', undefined, 'agent-badges')
  const statusBadge = element('span', '', 'badge status')
  const reasonBadge = element('span', '', 'badge badge-amber')
  reasonBadge.hidden = true
  const sessionBadge = element('span', '', 'badge badge-mint')
  sessionBadge.hidden = true
  badges.append(sessionBadge, reasonBadge, statusBadge)
  head.append(title, badges)

  const costRow = element('div', undefined, 'agent-cost-row')
  const cost = element('div', '', 'agent-cost')
  const pct = element('span', '', 'agent-pct')
  costRow.append(cost, pct)

  const progress = element('progress')
  progress.setAttribute('aria-label', name + ' budget used')

  const metrics = element('div', undefined, 'agent-metrics')
  const reqVal = element('strong', '0')
  const tokVal = element('strong', '0')
  const blkVal = element('strong', '0', 'stat-alert')
  const savVal = element('strong', '$0.00', 'stat-mint')
  for (const [label, node] of [['Requests', reqVal], ['Tokens', tokVal], ['Blocked', blkVal], ['Saved', savVal]]) {
    const box = element('div', undefined, 'agent-metric')
    box.append(element('span', label), node)
    metrics.append(box)
  }

  const activity = element('small', '', 'agent-last')
  const actions = element('div', undefined, 'agent-controls')

  const filterBtn = button('Filter', 'btn-subtle', () => {
    activeAgentFilter = activeAgentFilter === name ? '' : name
    byId('feed-agent').value = activeAgentFilter
    renderFleet()
    renderFeed(true)
  })
  filterBtn.dataset.agent = name
  filterBtn.dataset.op = 'filter'
  filterBtn.setAttribute('aria-label', 'Filter flight feed to ' + name)

  const capBtn = button('Cap', 'btn-subtle', () => openCapDialog(name))
  capBtn.dataset.agent = name
  capBtn.dataset.op = 'cap'
  capBtn.setAttribute('aria-label', 'Adjust cap for ' + name)

  const toggleBtn = button('Pause', 'btn-subtle', () => {
    const op = toggleBtn.dataset.toggleOp || 'pause'
    admin({ action: 'agent', agent: name, op })
  })
  toggleBtn.dataset.agent = name
  toggleBtn.dataset.op = 'toggle'

  const killBtn = button('Kill', 'danger', () => admin({ action: 'agent', agent: name, op: 'kill' }))
  killBtn.dataset.agent = name
  killBtn.dataset.op = 'kill'
  killBtn.setAttribute('aria-label', 'Kill ' + name)

  actions.append(filterBtn, capBtn, toggleBtn, killBtn)
  card.append(head, costRow, progress, metrics, activity, actions)

  return {
    card, statusBadge, reasonBadge, sessionBadge, cost, pct, progress,
    reqVal, tokVal, blkVal, savVal, activity, filterBtn, capBtn, toggleBtn, killBtn
  }
}

function renderFleet() {
  const agents = state.agents ?? []
  const names = agents.map(a => a.name)
  syncSelectOptions(byId('rule-agent'), names)
  syncSelectOptions(byId('sim-agent'), names)
  syncSelectOptions(byId('feed-agent'), names, 'All agents')
  byId('sim-agent').hidden = names.length < 2
  byId('feed-agent').hidden = names.length < 2

  const liveCount = agents.filter(a => a.status === 'live').length
  const pausedCount = agents.filter(a => a.status === 'paused').length
  const stoppedCount = agents.length - liveCount - pausedCount
  set('fleet-summary', `${liveCount} live${pausedCount ? ` · ${pausedCount} paused` : ''}${stoppedCount ? ` · ${stoppedCount} stopped` : ''}`)

  const actionTimes = new Map()
  for (const ev of state.events ?? []) {
    if (ev.agent && (!actionTimes.has(ev.agent) || ev.at > actionTimes.get(ev.agent))) {
      actionTimes.set(ev.agent, ev.at)
    }
  }

  const roster = byId('roster')
  const seen = new Set()

  agents.forEach((agent, idx) => {
    seen.add(agent.name)
    let refs = fleetCards.get(agent.name)
    if (!refs) {
      refs = createAgentCard(agent.name)
      fleetCards.set(agent.name, refs)
    }
    const { card, statusBadge, reasonBadge, sessionBadge, cost, pct, progress, reqVal, tokVal, blkVal, savVal, activity, filterBtn, capBtn, toggleBtn } = refs

    card.className = 'agent-card' + (agent.status === 'frozen' ? ' agent-frozen' : agent.status === 'killed' ? ' agent-killed' : '')
    statusBadge.textContent = agent.status
    statusBadge.className = 'badge status ' + agent.status

    if (agent.freezeReason) {
      reasonBadge.textContent = agent.freezeReason === 'budget' ? 'Budget cap' : 'Uncertain charge'
      reasonBadge.hidden = false
    } else {
      reasonBadge.hidden = true
    }

    const ruleCount = agent.sessionRules ?? 0
    if (ruleCount > 0) {
      sessionBadge.textContent = ruleCount + (ruleCount === 1 ? ' shift allow' : ' shift allows')
      sessionBadge.hidden = false
    } else {
      sessionBadge.hidden = true
    }

    const usedPct = agent.cap > 0 ? Math.min(100, (agent.spent / agent.cap) * 100) : 0
    cost.textContent = money(agent.spent) + ' / ' + money(agent.cap)
    pct.textContent = usedPct.toFixed(1) + '%'
    progress.max = agent.cap || 1
    progress.value = Math.min(agent.cap || 1, agent.spent)

    reqVal.textContent = (agent.requests ?? 0).toLocaleString('en-US')
    tokVal.textContent = compactNum(agent.tokens ?? 0)
    const errNote = (agent.providerErrors ?? 0) > 0 ? ` · ${agent.providerErrors} err` : ''
    blkVal.textContent = (agent.blocks ?? 0) + errNote
    savVal.textContent = money(agent.saved ?? 0) + (agent.routed ? ` (${agent.routed})` : '')

    const at = actionTimes.get(agent.name) ?? agent.lastActivity
    activity.textContent = (agent.lastAction ?? 'Waiting') + ' · ' + time(at, true)

    const isFiltered = activeAgentFilter === agent.name
    filterBtn.classList.toggle('active', isFiltered)
    filterBtn.setAttribute('aria-pressed', String(isFiltered))

    const budgetFrozen = agent.freezeReason === 'budget' || (agent.status === 'frozen' && agent.spent >= agent.cap * 0.99)
    capBtn.className = budgetFrozen ? 'btn-warn-highlight' : 'btn-subtle'
    capBtn.textContent = budgetFrozen ? 'Raise cap' : 'Cap'

    const toggleOp = agent.status === 'paused' ? 'resume' : 'pause'
    const toggleTitle = toggleOp === 'resume' ? 'Resume' : 'Pause'
    toggleBtn.dataset.toggleOp = toggleOp
    toggleBtn.textContent = toggleTitle
    toggleBtn.setAttribute('aria-label', toggleTitle + ' ' + agent.name)

    if (roster.children[idx] !== card) {
      roster.insertBefore(card, roster.children[idx] || null)
    }
  })

  for (const [name, refs] of fleetCards.entries()) {
    if (!seen.has(name)) {
      refs.card.remove()
      fleetCards.delete(name)
    }
  }
}

function parseApprovalMeta(item) {
  let parsed = null
  try { parsed = JSON.parse(item.preview || '') } catch {}
  const kind = (item.kind ?? parsed?.kind ?? (item.label?.split('·')[0]?.trim().toLowerCase()) ?? 'action').toLowerCase()
  const target = item.target ?? parsed?.command ?? parsed?.path ?? parsed?.tool ?? item.label
  const defaultMs = (state?.approvalSeconds ?? 300) * 1000
  const expiresAt = item.expiresAt ?? (item.at + defaultMs)
  const durationMs = Math.max(1000, expiresAt - item.at)
  const rawText = parsed ? JSON.stringify(parsed, null, 2) : (item.preview ?? '')
  return { kind, target, expiresAt, durationMs, rawText }
}

function createApprovalCard(item) {
  const meta = parseApprovalMeta(item)
  const card = element('article', undefined, 'item')

  const top = element('div', undefined, 'item-meta')
  const kindBadge = element('span', meta.kind.toUpperCase(), 'item-kind')
  const agentBadge = element('span', item.agent, 'badge')
  const stamp = element('time', time(item.at, true))
  const ttlText = element('span', '', 'item-ttl')
  top.append(kindBadge, agentBadge, stamp, ttlText)

  const ttlBar = element('progress', undefined, 'ttl-bar')
  ttlBar.max = 1000
  ttlBar.value = 1000

  const targetEl = element('code', meta.target, 'item-target')

  const details = element('details', undefined, 'item-raw')
  details.append(element('summary', 'Raw payload'), element('pre', meta.rawText))

  const actions = element('div', undefined, 'actions')
  const approveOnce = button('Approve once', 'btn-primary', () => admin({ action: 'approve', id: item.id }))
  approveOnce.dataset.id = item.id
  approveOnce.dataset.agent = item.agent

  const allowShift = button('Allow for shift', 'btn-session', () => admin({ action: 'approve_session', id: item.id }))
  allowShift.dataset.id = item.id
  allowShift.dataset.agent = item.agent
  allowShift.hidden = meta.kind === 'llm' || Boolean(item.isHook) || (meta.kind === 'mcp' && (!item.server || !item.toolHash))

  const denyBtn = button('Deny', 'btn-subtle', () => admin({ action: 'deny', id: item.id }))
  denyBtn.dataset.id = item.id
  denyBtn.dataset.agent = item.agent

  const killBtn = button('Kill agent', 'danger', () => admin({ action: 'agent', op: 'kill', agent: item.agent }))
  killBtn.dataset.id = item.id
  killBtn.dataset.agent = item.agent

  actions.append(approveOnce, allowShift, denyBtn, killBtn)
  card.append(top, ttlBar, targetEl, details, actions)

  return { card, ttlText, ttlBar, expiresAt: meta.expiresAt, durationMs: meta.durationMs }
}

function updateApprovalTimers() {
  const now = Date.now()
  for (const refs of queueCards.values()) {
    const remaining = Math.max(0, refs.expiresAt - now)
    refs.ttlText.textContent = remaining > 0 ? formatDuration(remaining) + ' left' : 'Expiring…'
    refs.ttlBar.value = Math.round(Math.max(0, Math.min(1, remaining / refs.durationMs)) * 1000)
  }
}

function renderQueue() {
  const pending = state.pending ?? []
  set('count', pending.length)
  byId('clear').hidden = pending.length > 0
  if (pending.length > 0) byId('approvals-panel').dataset.urgent = 'true'
  else delete byId('approvals-panel').dataset.urgent

  const queue = byId('queue')
  const seen = new Set()
  pending.forEach((item, idx) => {
    seen.add(item.id)
    let refs = queueCards.get(item.id)
    if (!refs) {
      refs = createApprovalCard(item)
      queueCards.set(item.id, refs)
    } else if (item.expiresAt) {
      refs.expiresAt = item.expiresAt
    }
    if (queue.children[idx] !== refs.card) {
      queue.insertBefore(refs.card, queue.children[idx] || null)
    }
  })
  for (const [id, refs] of queueCards.entries()) {
    if (!seen.has(id)) {
      refs.card.remove()
      queueCards.delete(id)
    }
  }
  updateApprovalTimers()
  renderSessionAllows()
}

function renderSessionAllows() {
  const rules = state.sessionRules ?? []
  const key = JSON.stringify(rules)
  if (key === sessionRulesKey) return
  sessionRulesKey = key

  const container = byId('session-allows')
  container.hidden = rules.length === 0
  set('session-allows-count', rules.length)
  if (!rules.length) {
    byId('session-allows-list').replaceChildren()
    return
  }

  const pills = rules.map(rule => {
    const pill = element('div', undefined, 'session-pill')
    const scope = rule.kind === 'mcp' && (rule.server || rule.toolHash)
      ? ` [${rule.server ?? '?'}${rule.toolHash ? '@' + rule.toolHash : ''}]`
      : ''
    pill.append(
      element('span', rule.agent, 'badge'),
      element('code', `${rule.kind}: ${rule.match}${scope}`)
    )
    const revokePayload = rule.approvalId
      ? { action: 'revoke_rule', agent: rule.agent, approvalId: rule.approvalId }
      : { action: 'revoke_rule', agent: rule.agent, kind: rule.kind, match: rule.match }
    const revoke = button('Revoke', '', () => admin(revokePayload))
    revoke.dataset.revokeKey = `revoke:${rule.agent}:${rule.approvalId ?? `${rule.kind}:${rule.match}`}`
    revoke.setAttribute('aria-label', `Revoke shift allow for ${rule.agent} ${rule.match}`)
    pill.append(revoke)
    return pill
  })
  byId('session-allows-list').replaceChildren(...pills)
}

function matchesFilter(ev, query) {
  if (activeAgentFilter && ev.agent !== activeAgentFilter) return false
  if (activeFilter === 'blocked' && !/block|denied|quarantine|loop|kill|frozen|mcp_block/i.test(ev.type)) return false
  if (activeFilter === 'approval' && !/ask|approved|denied|rule_added|rule_revoked/i.test(ev.type)) return false
  if (activeFilter === 'llm' && !/request|usage|context|uncertain/i.test(ev.type)) return false
  if (activeFilter === 'error' && !/provider_error|error|fail|uncertain/i.test(ev.type) && !/HTTP (?:429|5\d\d)/i.test(ev.detail ?? '')) return false
  if (activeFilter === 'policy' && !/policy|start|closed|heartbeat|contract|cap|extend|rule_added|rule_revoked|paused|live|action/i.test(ev.type)) return false
  if (query && ![ev.type, ev.detail, ev.agent].some(v => v?.toLowerCase().includes(query))) return false
  return true
}

function createFeedRow(ev, key) {
  const li = element('li')
  const rowBtn = element('button', undefined, 'event-row')
  rowBtn.type = 'button'
  rowBtn.setAttribute('aria-expanded', 'false')

  const stamp = element('time', time(ev.at, true))
  const tone = eventTone(ev.type)
  const typeEl = element('strong', ev.type.replaceAll('_', ' '), 'event-type' + (tone === 'alert' ? ' alert' : tone === 'warn' ? ' warn' : ''))
  const detailEl = element('span', ev.detail, 'event-detail')
  const agentEl = element('span', ev.agent || '', 'feed-agent')
  rowBtn.append(stamp, typeEl, detailEl, agentEl)

  const meta = element('div', '', 'event-meta')
  meta.hidden = true
  meta.textContent = [
    `at: ${new Date(ev.at).toISOString()}  |  seq: ${ev.seq ?? '—'}  |  agent: ${ev.agent ?? '—'}`,
    `type: ${ev.type}  |  cumulative spend: ${money(ev.spent ?? 0)}`,
    `detail: ${ev.detail}`
  ].join('\n')

  rowBtn.addEventListener('click', () => {
    expandedEventKey = expandedEventKey === key ? null : key
    renderFeed(true)
  })

  li.append(rowBtn, meta)
  return { li, rowBtn, meta }
}

function renderFeed() {
  const query = (byId('feed-search').value || '').trim().toLowerCase()
  const descending = sortedEvents(state.events).reverse()
  const filtered = descending.filter(ev => matchesFilter(ev, query))

  set('feed-count', filtered.length)
  byId('feed-empty').hidden = filtered.length > 0

  const list = byId('events')
  const seen = new Set()

  filtered.forEach((ev, idx) => {
    const key = eventKey(ev)
    seen.add(key)
    let refs = feedRows.get(key)
    if (!refs) {
      refs = createFeedRow(ev, key)
      feedRows.set(key, refs)
    }
    const expanded = expandedEventKey === key
    refs.rowBtn.setAttribute('aria-expanded', String(expanded))
    refs.meta.hidden = !expanded
    if (list.children[idx] !== refs.li) {
      list.insertBefore(refs.li, list.children[idx] || null)
    }
  })

  for (const [key, refs] of feedRows.entries()) {
    if (!seen.has(key)) {
      refs.li.remove()
      feedRows.delete(key)
    }
  }
}

function checkNewAlerts() {
  const list = sortedEvents(state.events)
  const maxSeq = state.eventSeq ?? list.reduce((m, ev) => Math.max(m, ev.seq ?? 0), 0)
  const maxAt = list.reduce((m, ev) => Math.max(m, ev.at ?? 0), 0)

  if (!alertsReady) {
    alertsReady = true
    lastSeenSeq = maxSeq
    lastSeenAt = maxAt
    return
  }

  const added = list.filter(ev => ev.seq != null ? ev.seq > lastSeenSeq : ev.at > lastSeenAt)
  if (maxSeq > lastSeenSeq) lastSeenSeq = maxSeq
  if (maxAt > lastSeenAt) lastSeenAt = maxAt

  for (const ev of added.slice(-2)) {
    if (/block|quarantine|kill|mcp_block|provider_error/i.test(ev.type)) {
      toast(ev.type.replaceAll('_', ' '), ev.detail, 'alert')
    } else if (/ask|frozen|loop|uncertain/i.test(ev.type)) {
      toast(ev.type.replaceAll('_', ' '), ev.detail, 'warn')
    } else if (/cap|extend|rule_added|rule_revoked/i.test(ev.type)) {
      toast(ev.type.replaceAll('_', ' '), ev.detail, 'ok')
    }
  }
}

function renderDiffStat(container, summary) {
  container.replaceChildren()
  if (!summary) return
  for (const line of String(summary).split(/\r?\n/)) {
    const row = element('div', undefined, 'diff-line')
    const barMatch = line.match(/^(.*\|\s*\d+\s+)(\+*)(-*)$/)
    if (barMatch) {
      row.append(document.createTextNode(barMatch[1]))
      if (barMatch[2]) row.append(element('span', barMatch[2], 'diff-add'))
      if (barMatch[3]) row.append(element('span', barMatch[3], 'diff-del'))
    } else if (/^\+(?!\+\+)/.test(line)) {
      row.append(element('span', line, 'diff-add'))
    } else if (/^-(?!--)/.test(line)) {
      row.append(element('span', line, 'diff-del'))
    } else if (/^(?:@@|diff |index )/.test(line)) {
      row.append(element('span', line, 'diff-meta'))
    } else if (/\b(?:insertion|deletion)/.test(line)) {
      const parts = line.split(/(\d+\s+insertions?\(\+\)|\d+\s+deletions?\(-\))/)
      for (const part of parts) {
        if (!part) continue
        if (part.includes('(+)')) row.append(element('span', part, 'diff-add'))
        else if (part.includes('(-)')) row.append(element('span', part, 'diff-del'))
        else row.append(document.createTextNode(part))
      }
    } else {
      row.textContent = line
    }
    container.append(row)
  }
}

function renderContract() {
  const { contract, contractPreview, mock } = state
  const key = JSON.stringify([contract, Boolean(contractPreview), Boolean(mock)])
  if (key === contractKey) return
  contractKey = key

  byId('contract').hidden = !contract
  byId('contract-empty').hidden = Boolean(contract)
  byId('preview-mock-contract').hidden = !mock

  if (!contract) return

  const { done, exitCode, paths = [], violations = [], summary = '' } = contract
  byId('contract-preview-pill').hidden = !contractPreview
  set('contract-verdict', done ? 'Verified' : 'Failed')
  byId('contract-verdict').className = 'badge verdict ' + (done ? 'allow' : 'block')
  set('contract-exit', exitCode === null ? 'No exit code' : 'exit ' + exitCode)
  byId('contract-exit').className = 'badge verdict ' + (exitCode === null ? '' : exitCode === 0 ? 'allow' : 'block')
  set('contract-count', paths.length + (paths.length === 1 ? ' changed file' : ' changed files'))

  for (const [id, entries] of [['contract-paths', paths], ['contract-violations', violations]]) {
    byId(id).hidden = entries.length === 0
    byId(id).replaceChildren(...entries.map(entry => element('li', entry)))
  }

  byId('contract-diff').hidden = !summary
  renderDiffStat(byId('contract-summary'), summary)
}

function updateCountdown() {
  if (!state) return
  const { mode, end } = state
  if (mode === 'live') {
    const remaining = end - Date.now()
    set('countdown', remaining > 0 ? formatDuration(remaining) + ' left' : 'Ending…')
  } else {
    set('countdown', { frozen: 'Paused by freeze', killed: 'Halted', closed: 'Shift ended' }[mode] ?? '')
  }
}

function renderBurnBadge() {
  const badge = byId('burn-badge')
  const { mode, freezeReason, willExceedCap, etaCapMs } = state
  const burnRate = computeBurnRate(state)
  badge.hidden = false

  if (mode === 'frozen' && freezeReason === 'budget') {
    badge.textContent = 'Budget frozen — raise cap'
    badge.className = 'badge badge-amber'
  } else if (mode === 'frozen') {
    badge.textContent = freezeReason === 'uncertain' ? 'Frozen — unconfirmed charge' : 'Shift frozen'
    badge.className = 'badge badge-alert'
  } else if (mode === 'killed') {
    badge.textContent = 'Shift killed'
    badge.className = 'badge badge-alert'
  } else if (mode === 'closed') {
    badge.textContent = 'Shift closed'
    badge.className = 'badge'
  } else if (willExceedCap && etaCapMs != null) {
    badge.textContent = 'Cap in ~' + formatDuration(etaCapMs)
    badge.className = 'badge ' + (etaCapMs < 30 * 60000 ? 'badge-alert' : 'badge-amber')
  } else if (burnRate > 0) {
    badge.textContent = money(burnRate) + '/hr · On track'
    badge.className = 'badge badge-mint'
  } else {
    badge.textContent = 'Idle · On track'
    badge.className = 'badge'
  }
}

function render() {
  const {
    mode, start, end, spent, reserved = 0, cap, tokens = 0, requests = 0,
    blocks = 0, saved = 0, routed = 0, providerErrors = 0, rateLimits = 0
  } = state

  byId('topbar').dataset.mode = mode
  byId('environment').hidden = false
  set('environment', state.mock ? 'Mock' : 'Upstream')
  byId('badge-db').hidden = !state.dbEnabled
  byId('badge-notify').hidden = !state.notifyEnabled
  byId('badge-telegram').hidden = !state.telegramEnabled
  const cloudBadge = byId('badge-cloud')
  if (cloudBadge) {
    cloudBadge.hidden = !state.cloudEnabled
    cloudBadge.textContent = state.cloudMachineId != null
      ? 'Cloud · #' + state.cloudMachineId
      : 'Cloud'
  }
  byId('coverage').hidden = !state.coverage
  if (state.coverage) {
    const { wrapping, hookObserved } = state.coverage
    set('coverage-pill', (wrapping ? 'Wrap + proxy' : 'Proxy') + ' · ' + (hookObserved ? 'hook check seen' : 'no hook checks seen'))
    set('coverage-observed', `${wrapping ? 'Launched with sentinel wrap' : 'Started without sentinel wrap'}. ${requests} model requests this shift. Hook installation is unverified.`)
  }
  byId('savings-preview').hidden = !state.savingsPreview
  if (state.savingsPreview) {
    set('preview-message', state.savingsPreview.message)
    set('preview-note', state.savingsPreview.note)
  }
  const mcpCount = state.mcpServers?.length ?? 0
  byId('badge-mcp').hidden = !mcpCount
  set('badge-mcp', 'MCP · ' + mcpCount)
  byId('connect-mcp').hidden = !mcpCount
  byId('simbar').hidden = !state.mock

  set('mode-text', { live: 'Shift active', frozen: 'Frozen', killed: 'Killed', closed: 'Closed' }[mode] ?? mode)
  byId('mode').dataset.mode = mode
  set('agent', state.agent)
  set('hours', time(start) + ' – ' + time(end))
  updateCountdown()

  const parts = moneyParts(spent)
  set('spent-main', parts.main)
  set('spent-sub', parts.sub)
  set('cap', 'of ' + money(cap))
  set('reserved', reserved > 0 ? money(reserved) + ' reserved' : '')
  const usedPct = cap > 0 ? Math.min(100, spent / cap * 100) : 0
  set('percent', usedPct.toFixed(1) + '%')
  byId('gauge').setAttribute('aria-valuenow', usedPct.toFixed(1))
  renderBurnBadge()

  const burnRate = computeBurnRate(state)
  set('remaining', money(Math.max(0, cap - spent - reserved)))
  set('burn-rate', burnRate > 0 ? moneyCompact(burnRate) + '/h' : '$0.00/h')
  set('tokens', tokens.toLocaleString('en-US'))
  set('requests', requests.toLocaleString('en-US'))
  set('blocked', blocks.toLocaleString('en-US'))
  const errEl = byId('provider-errors')
  if (providerErrors > 0 || rateLimits > 0) {
    errEl.textContent = [
      providerErrors ? `${providerErrors} err` : '',
      rateLimits ? `${rateLimits} 429` : ''
    ].filter(Boolean).join(' · ')
    errEl.hidden = false
  } else {
    errEl.hidden = true
  }
  set('saved', money(saved) + (routed ? ` (${routed})` : ''))

  const diff = state.contract?.summary
  set('brief', diff ? state.brief.replace('\n' + diff, '') : state.brief)
  renderContract()
  byId('review').hidden = !state.review
  byId('merge').hidden = !state.review?.merge

  for (const sw of switches) {
    sw.setAttribute('aria-checked', String(Boolean(state.policies?.[sw.dataset.key])))
  }

  renderModels()
  renderFleet()
  renderQueue()
  renderFeed()
  drawGauge()
  drawChart()
  controls()
  checkNewAlerts()
}

function connection(online) {
  connected = online
  byId('connection').classList.toggle('online', online)
  set('connection', online ? 'Connected' : 'Reconnecting')
  controls()
}

/* Policy Dry Run */
function showRuleResult(message, effect) {
  const result = byId('rule-result')
  result.replaceChildren(element('span', message))
  if (effect) result.prepend(element('span', effect, 'badge verdict ' + effect.toLowerCase()))
  result.hidden = false
}

function updateRuleKindFields(clearValue = true) {
  const kind = byId('rule-kind').value
  const [label, placeholder] = {
    shell: ['Command', 'git push origin main'],
    file: ['Path', 'src/app.js'],
    mcp: ['Tool', 'send_bulk_emails']
  }[kind]
  set('rule-label', label)
  byId('rule-value').placeholder = placeholder
  if (clearValue) byId('rule-value').value = ''
  byId('rule-op').hidden = kind !== 'file'
  byId('rule-args').hidden = kind !== 'mcp'
}

byId('rule-form').addEventListener('input', () => {
  ruleRequest?.abort()
  ruleRequest = null
  byId('rule-result').hidden = true
  controls()
})

byId('rule-kind').addEventListener('change', () => updateRuleKindFields(true))

for (const chip of document.querySelectorAll('[data-dry]')) {
  chip.addEventListener('click', () => {
    const preset = {
      env: { kind: 'file', value: '.env', op: 'read' },
      push: { kind: 'shell', value: 'git push origin main' },
      mcp: { kind: 'mcp', value: 'unknown_tool' }
    }[chip.dataset.dry]
    if (!preset) return
    byId('rule-kind').value = preset.kind
    updateRuleKindFields(false)
    byId('rule-value').value = preset.value
    if (preset.op) byId('file-op').value = preset.op
    byId('rule-result').hidden = true
    byId('rule-value').focus()
  })
}

byId('rule-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (byId('test-rule').disabled) return
  const kind = byId('rule-kind').value
  const payload = { kind, value: byId('rule-value').value, agent: byId('rule-agent').value }
  if (kind === 'file') payload.op = byId('file-op').value
  if (kind === 'mcp') {
    try {
      payload.args = JSON.parse(byId('mcp-args').value.trim() || '{}')
      if (!payload.args || typeof payload.args !== 'object' || Array.isArray(payload.args)) throw new Error()
    } catch {
      showRuleResult('Enter a JSON object for MCP arguments.')
      return
    }
  }
  const request = new AbortController()
  ruleRequest = request
  controls()
  showRuleResult('Checking policy…')
  try {
    const response = await post('/api/check', payload, request.signal)
    const { effect, rule, guardrail, reason, error } = await response.json()
    if (request.signal.aborted) return
    if (!response.ok) return showRuleResult(error)
    const explanation = rule
      ? `${rule.kind} · ${JSON.stringify(rule.match)} · ${rule.effect}`
      : 'Built-in guardrail · ' + (guardrail ?? reason)
    showRuleResult(explanation, effect)
  } catch {
    if (!request.signal.aborted) showRuleResult('Policy check failed. Try again.')
  } finally {
    if (ruleRequest === request) ruleRequest = null
    controls()
  }
})

/* Active Rules Drawer */
const rulesDrawer = byId('rules-drawer')
const rulesContent = byId('rules-content')

function prefillDryRun(rule, agentName) {
  if (!['shell', 'file', 'mcp'].includes(rule.kind)) {
    toast('Policy dry run', 'Dry run supports shell, file, and MCP actions.', 'warn')
    return
  }
  byId('rule-kind').value = rule.kind
  updateRuleKindFields(false)
  byId('rule-value').value = rule.match ?? ''
  if (agentName && Array.from(byId('rule-agent').options).some(o => o.value === agentName)) {
    byId('rule-agent').value = agentName
  }
  byId('rule-result').hidden = true
  rulesDrawer.close()
  byId('rule-form').scrollIntoView({ behavior: 'smooth', block: 'center' })
  byId('rule-value').focus()
}

function makeRuleRow(rule, { agentName = null, revocable = false } = {}) {
  const row = element('div', undefined, 'rule-row')
  const testBtn = element('button', undefined, 'rule-row rule-row-btn')
  testBtn.type = 'button'
  testBtn.title = 'Click to pre-fill Policy Dry Run'
  testBtn.append(
    element('span', rule.kind ?? 'rule', 'rule-kind'),
    element('span', rule.match ?? '', 'rule-match'),
    element('span', rule.effect ?? 'ALLOW', 'badge verdict ' + String(rule.effect ?? 'allow').toLowerCase())
  )
  testBtn.addEventListener('click', () => prefillDryRun(rule, agentName))

  if (!revocable) return testBtn

  const scope = rule.kind === 'mcp' && (rule.server || rule.toolHash)
    ? ` [${rule.server ?? '?'}${rule.toolHash ? '@' + String(rule.toolHash).slice(0, 12) : ''}]`
    : ''
  row.append(
    element('span', agentName ?? rule.agent ?? '', 'badge'),
    element('span', rule.kind ?? 'rule', 'rule-kind'),
    element('span', (rule.match ?? '') + scope, 'rule-match')
  )
  const testChip = button('Test', 'btn-subtle', () => prefillDryRun(rule, agentName ?? rule.agent))
  const revokeBtn = button('Revoke', 'danger', async () => {
    const payload = rule.approvalId
      ? { action: 'revoke_rule', agent: agentName ?? rule.agent, approvalId: rule.approvalId }
      : { action: 'revoke_rule', agent: agentName ?? rule.agent, kind: rule.kind, match: rule.match }
    const res = await admin(payload)
    if (res.ok) loadRules()
  })
  row.append(testChip, revokeBtn)
  return row
}

function renderRulesDrawer() {
  if (!rulesData) return
  const query = (byId('rules-search').value || '').trim().toLowerCase()
  const matches = value => !query || String(value ?? '').toLowerCase().includes(query)
  rulesContent.replaceChildren()

  if (activeRulesTab === 'global') {
    const list = (rulesData.global ?? []).filter(r => matches(r.kind) || matches(r.match) || matches(r.effect))
    if (!list.length) {
      rulesContent.append(element('small', 'No global rules match this filter.'))
      return
    }
    rulesContent.append(element('small', 'Click any rule to pre-fill Policy Dry Run.'))
    const sec = element('div', undefined, 'rules-section')
    for (const rule of list) sec.append(makeRuleRow(rule))
    rulesContent.append(sec)
    return
  }

  if (activeRulesTab === 'agents') {
    const entries = Object.entries(rulesData.agents ?? {})
    let rendered = 0
    for (const [name, spec] of entries) {
      const statics = (spec.static ?? []).filter(r => matches(name) || matches(r.kind) || matches(r.match) || matches(r.effect))
      const sessions = (spec.session ?? []).filter(r => matches(name) || matches(r.kind) || matches(r.match))
      if (!statics.length && !sessions.length) continue
      rendered++
      const sec = element('div', undefined, 'rules-section')
      sec.append(element('h3', name))
      for (const r of statics) sec.append(makeRuleRow(r, { agentName: name }))
      for (const r of sessions) sec.append(makeRuleRow({ ...r, agent: name }, { agentName: name, revocable: true }))
      rulesContent.append(sec)
    }
    if (!rendered) rulesContent.append(element('small', 'No agent-specific rules match this filter.'))
    return
  }

  if (activeRulesTab === 'session') {
    const items = []
    for (const [name, spec] of Object.entries(rulesData.agents ?? {})) {
      for (const r of spec.session ?? []) {
        items.push({ ...r, agent: r.agent ?? name })
      }
    }
    const filtered = items.filter(r => matches(r.agent) || matches(r.kind) || matches(r.match))
    if (!filtered.length) {
      rulesContent.append(element('small', 'No shift-scoped allows active. Approve a pending action with "Allow for shift" to grant one.'))
      return
    }
    const sec = element('div', undefined, 'rules-section')
    for (const r of filtered) sec.append(makeRuleRow(r, { agentName: r.agent, revocable: true }))
    rulesContent.append(sec)
    return
  }

  if (activeRulesTab === 'guardrails') {
    const g = rulesData.guardrails ?? {}
    const grid = element('div', undefined, 'rule-meta-grid')
    const policies = g.policies ?? state?.policies ?? {}
    const cards = [
      ['Approval gate', policies.ask ? 'Enabled' : 'Disabled'],
      ['Loop breaker', policies.loop ? 'Enabled' : 'Disabled'],
      ['Auto-routing', 'Pro only'],
      ['Repeat limit', String(g.repeatLimit ?? '—')],
      ['Approval TTL', (g.approvalSeconds ?? '—') + 's']
    ]
    for (const [label, val] of cards) {
      const card = element('div', undefined, 'rule-meta-card')
      card.append(element('span', label), element('strong', val))
      grid.append(card)
    }
    rulesContent.append(grid)

    const sec = element('div', undefined, 'rules-section')
    sec.append(element('h3', 'Built-in DLP & Injection Guardrails'))
    const dlp = g.dlpPatterns
    if (Array.isArray(dlp)) {
      for (const pat of dlp.filter(p => matches(typeof p === 'string' ? p : JSON.stringify(p)))) {
        const text = typeof pat === 'string' ? pat : (pat.name ?? pat.label ?? JSON.stringify(pat))
        const row = element('div', undefined, 'rule-row')
        row.append(element('span', 'DLP', 'rule-kind'), element('span', text, 'rule-match'), element('span', 'BLOCK', 'badge verdict block'))
        sec.append(row)
      }
    } else if (dlp != null) {
      sec.append(element('small', `${dlp} built-in secret, credential & prompt-injection patterns enforced before dispatch.`))
    }
    rulesContent.append(sec)
    return
  }

  if (activeRulesTab === 'mcp') {
    const servers = Object.entries(rulesData.mcp ?? {})
    if (!servers.length) {
      rulesContent.append(element('small', 'No MCP servers configured for this shift.'))
      return
    }
    let rendered = 0
    for (const [serverName, info] of servers) {
      const rawPins = info.pins ?? {}
      const pinEntries = Array.isArray(rawPins)
        ? rawPins.map(p => [p.tool ?? p.name ?? '', p.hash ?? p.pin ?? ''])
        : Object.entries(rawPins)
      const matchingPins = pinEntries.filter(([tool, hash]) => matches(serverName) || matches(info.transport) || matches(tool) || matches(hash))
      if (query && !matchingPins.length && !matches(serverName)) continue
      rendered++
      const sec = element('div', undefined, 'rules-section')
      const head = element('div', undefined, 'subhead')
      head.append(
        element('h3', serverName),
        element('span', `${info.transport ?? 'mcp'} · ${info.pinCount ?? pinEntries.length} pinned`, 'badge badge-mint')
      )
      sec.append(head)
      const ul = element('ul', undefined, 'mcp-pin-list')
      for (const [tool, hash] of matchingPins) {
        const li = element('li', undefined, 'mcp-pin-item')
        li.append(element('span', tool), element('span', String(hash), 'muted-meta'))
        ul.append(li)
      }
      sec.append(ul)
      rulesContent.append(sec)
    }
    if (!rendered) rulesContent.append(element('small', 'No MCP pins match this filter.'))
  }
}

async function loadRules() {
  rulesRequest?.abort()
  const req = new AbortController()
  rulesRequest = req
  rulesContent.textContent = 'Loading active rules…'
  try {
    const response = await fetch('/api/rules', { signal: req.signal, cache: 'no-store' })
    if (!response.ok) throw new Error()
    rulesData = await response.json()
    if (req.signal.aborted) return
    renderRulesDrawer()
  } catch {
    if (req.signal.aborted) return
    rulesContent.textContent = 'Could not load active rules.'
  }
}

function openRulesDrawer(tab = activeRulesTab) {
  activeRulesTab = tab
  for (const btn of rulesTabs) {
    const on = btn.dataset.rulesTab === activeRulesTab
    btn.classList.toggle('active', on)
    btn.setAttribute('aria-selected', String(on))
  }
  if (!rulesDrawer.open) rulesDrawer.showModal()
  loadRules()
}

byId('open-rules').addEventListener('click', () => openRulesDrawer())
byId('open-rules-inline').addEventListener('click', () => openRulesDrawer())
byId('close-rules').addEventListener('click', () => rulesDrawer.close())
byId('refresh-rules').addEventListener('click', loadRules)
rulesDrawer.addEventListener('close', () => rulesRequest?.abort())
byId('rules-search').addEventListener('input', renderRulesDrawer)
for (const btn of rulesTabs) {
  btn.addEventListener('click', () => {
    activeRulesTab = btn.dataset.rulesTab
    for (const b of rulesTabs) {
      const on = b === btn
      b.classList.toggle('active', on)
      b.setAttribute('aria-selected', String(on))
    }
    renderRulesDrawer()
  })
}

/* History Drawer */
const historyDrawer = byId('history-drawer')
const historyContent = byId('history-content')
let historyRequest
let selectedShift

function shiftLabel(shift) {
  const fleet = shift.agentCount > 1 ? ' · ' + shift.agentCount + ' agents' : ''
  return shift.agent + fleet
}

function shiftTotals(shift) {
  return `${money(shift.spent)} / ${money(shift.cap)} · ${money(shift.saved)} saved · ${shift.blocks} blocked`
}

function renderHistory(shifts) {
  if (!shifts.length) {
    historyContent.textContent = 'No shifts recorded yet.'
    return
  }
  const rows = shifts.sort((a, b) => b.start - a.start).map(shift => {
    const row = button('', 'history-row', () => loadHistory(shift))
    row.append(
      element('strong', shiftLabel(shift)),
      element('span', shift.mode, 'badge status ' + shift.mode),
      element('small', new Date(shift.start).toLocaleString()),
      element('span', shiftTotals(shift))
    )
    return row
  })
  historyContent.replaceChildren(...rows)
}

function renderShift(shift) {
  historyContent.replaceChildren(
    button('Back to shifts', 'btn-subtle', () => loadHistory()),
    element('h3', shiftLabel(shift) + ' · ' + shift.mode, 'history-section-title'),
    element('small', new Date(shift.start).toLocaleString() + ' · ' + shiftTotals(shift))
  )
  for (const agent of shift.agents ?? []) {
    const row = element('div', undefined, 'history-agent')
    row.append(
      element('strong', agent.name + ' · ' + agent.status),
      element('small', money(agent.spent) + ' / ' + money(agent.cap) + ' · ' + agentMetricsSummary(agent).join(' · '))
    )
    historyContent.append(row)
  }
  if (Array.isArray(shift.models) && shift.models.length > 0) {
    historyContent.append(element('h3', 'Spend by model', 'history-section-title'))
    const ul = element('ul', undefined, 'model-list')
    shift.models.forEach((m, i) => {
      const li = element('li', undefined, 'model-row')
      const sw = element('span', undefined, 'swatch swatch-' + (i % 6))
      sw.setAttribute('aria-hidden', 'true')
      li.append(
        sw,
        element('span', m.model, 'model-name'),
        element('span', m.provider || 'llm', 'badge'),
        element('span', `${m.requests ?? 0} req · ${compactNum(m.tokens ?? 0)} tok`, 'model-metrics'),
        element('span', money(m.spent ?? 0), 'model-spend')
      )
      ul.append(li)
    })
    historyContent.append(ul)
  }
  const events = element('ol', undefined, 'history-events')
  for (const ev of (shift.events ?? []).slice(-20).reverse()) {
    const agent = ev.agent || shift.agent
    events.append(element('li', `${time(ev.at, true)} · ${agent} · ${ev.type} · ${ev.detail}`))
  }
  historyContent.append(element('h3', 'Recent events', 'history-section-title'), events)
  if (!events.children.length) historyContent.append(element('small', 'No events recorded.'))
}

async function loadHistory(shift) {
  selectedShift = shift
  historyRequest?.abort()
  const request = new AbortController()
  historyRequest = request
  historyContent.textContent = 'Loading…'
  historyDrawer.scrollTop = 0
  try {
    if (shift && state && !state.dbEnabled) {
      renderShift({ ...shift, ...state })
      return
    }
    const path = shift ? '/api/history/' + encodeURIComponent(shift.id) : '/api/history'
    const response = await fetch(path, { signal: request.signal, cache: 'no-store' })
    if (!response.ok) throw new Error()
    const data = await response.json()
    if (request.signal.aborted) return
    if (shift) renderShift(data)
    else renderHistory(data)
  } catch {
    if (request.signal.aborted) return
    historyContent.textContent = 'Could not load shift history.'
    if (shift) historyContent.append(button('Back to shifts', 'btn-subtle', () => loadHistory()))
  }
}

function openHistoryDrawer() {
  if (!historyDrawer.open) historyDrawer.showModal()
  loadHistory()
}

byId('open-history').addEventListener('click', openHistoryDrawer)
byId('close-history').addEventListener('click', () => historyDrawer.close())
byId('refresh-history').addEventListener('click', () => loadHistory(selectedShift))
historyDrawer.addEventListener('close', () => historyRequest?.abort())

/* Cap & Shift Extension Dialog */
const capDialog = byId('cap-dialog')

function refreshCapTargetInfo() {
  if (!state) return
  const targetName = byId('cap-target').value
  const target = targetName ? state.agents.find(a => a.name === targetName) : state
  if (!target) return
  const spent = target.spent ?? 0
  const cap = target.cap ?? 0
  const rem = Math.max(0, cap - spent - (target.reserved ?? 0))
  set('cap-current', `Current cap: ${money(cap)}  ·  Spent: ${money(spent)}  ·  Remaining: ${money(rem)}`)
  const frozenBudget = target.freezeReason === 'budget' || ((target.mode ?? target.status) === 'frozen' && spent >= cap * 0.99)
  byId('cap-unfreeze-hint').hidden = !frozenBudget
  const suggested = frozenBudget ? Math.max(cap + 5, spent + 5) : Math.max(cap, spent + 0.01)
  byId('cap-value').value = (targetName ? Math.min(state.cap, suggested) : suggested).toFixed(2)
  set('cap-window-info', `Current shift ends at ${time(state.end)} (${formatDuration(Math.max(0, state.end - Date.now()))} left).`)
  byId('cap-error').hidden = true
}

function openCapDialog(agentName = '') {
  if (!state) return
  const select = byId('cap-target')
  const opts = [new Option('Entire shift', ''), ...state.agents.map(a => new Option('Agent: ' + a.name, a.name))]
  select.replaceChildren(...opts)
  select.value = state.agents.some(a => a.name === agentName) ? agentName : ''
  refreshCapTargetInfo()
  controls()
  if (!capDialog.open) capDialog.showModal()
  byId('cap-value').focus()
  byId('cap-value').select()
}

byId('open-cap').addEventListener('click', () => openCapDialog(''))
byId('close-cap').addEventListener('click', () => capDialog.close())
byId('cap-target').addEventListener('change', refreshCapTargetInfo)

for (const chip of document.querySelectorAll('[data-cap-add]')) {
  chip.addEventListener('click', () => {
    const add = Number(chip.dataset.capAdd) || 0
    const cur = Number(byId('cap-value').value) || 0
    byId('cap-value').value = (cur + add).toFixed(2)
  })
}

byId('cap-form').addEventListener('submit', async event => {
  event.preventDefault()
  const raw = Number(byId('cap-value').value)
  if (!Number.isFinite(raw) || raw <= 0) {
    set('cap-error', 'Enter a positive USD amount.')
    byId('cap-error').hidden = false
    return
  }
  byId('cap-error').hidden = true
  const payload = { action: 'cap', cap: raw }
  const agent = byId('cap-target').value
  if (agent) payload.agent = agent
  const res = await admin(payload)
  if (res.ok) {
    capDialog.close()
  } else {
    set('cap-error', res.error || 'Could not update spend cap.')
    byId('cap-error').hidden = false
  }
})

async function extendShift(minutes) {
  const res = await admin({ action: 'extend', minutes })
  if (res.ok && capDialog.open) refreshCapTargetInfo()
}

byId('extend-shift').addEventListener('click', () => extendShift(60))
for (const btn of document.querySelectorAll('[data-extend]')) {
  btn.addEventListener('click', () => extendShift(Number(btn.dataset.extend)))
}

/* Connect Modal */
const connectModal = byId('connect-modal')

function snippetFor(kind) {
  const base = location.origin
  if (kind === 'claude') {
    return `# Quickest way (auto-injects vault proxy URL & agent token):\nsentinel wrap -- claude\n\n# Or connect manually in PowerShell:\n$env:ANTHROPIC_BASE_URL = "${base}"\n$env:ANTHROPIC_API_KEY = "<PASTE_AGENT_TOKEN_FROM_TERMINAL>"\nclaude`
  }
  if (kind === 'codex') {
    return `# Quickest way:\nsentinel wrap -- codex\n\n# Or connect manually in PowerShell:\n$env:OPENAI_BASE_URL = "${base}/v1"\n$env:OPENAI_API_KEY = "<PASTE_AGENT_TOKEN_FROM_TERMINAL>"\ncodex`
  }
  if (kind === 'gemini') {
    return `# PowerShell — Gemini streaming or generateContent via Sentinel\n$headers = @{ "x-goog-api-key" = "<PASTE_AGENT_TOKEN>"; "content-type" = "application/json" }\nInvoke-RestMethod "${base}/v1beta/models/gemini-2.5-flash:generateContent" -Method Post -Headers $headers -Body '{"contents":[{"role":"user","parts":[{"text":"Hello"}]}],"generationConfig":{"maxOutputTokens":128}}'`
  }
  return `# Pin & launch a local stdio MCP server through Sentinel\nsentinel mcp pin --server default\n$env:SENTINEL_URL = "${base}"\n$env:SENTINEL_TOKEN = "<PASTE_AGENT_TOKEN_FROM_TERMINAL>"\nsentinel mcp --server default`
}

function updateSnippet() {
  for (const tab of snippetTabs) tab.classList.toggle('active', tab.dataset.snippet === activeSnippet)
  set('connect-code', snippetFor(activeSnippet))
}

function openConnectModal() {
  updateSnippet()
  if (!connectModal.open) connectModal.showModal()
}

byId('open-connect').addEventListener('click', openConnectModal)
byId('close-connect').addEventListener('click', () => connectModal.close())
for (const tab of snippetTabs) {
  tab.addEventListener('click', () => {
    activeSnippet = tab.dataset.snippet
    updateSnippet()
  })
}
byId('copy-connect').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(snippetFor(activeSnippet))
    set('copy-connect', 'Copied!')
    setTimeout(() => set('copy-connect', 'Copy snippet'), 1400)
  } catch {}
})

/* Confirm Dialog (replaces window.confirm) */
const confirmDialog = byId('confirm-dialog')

function openConfirm({ title, message, okLabel = 'Confirm', onConfirm }) {
  set('confirm-title', title)
  set('confirm-message', message)
  set('confirm-ok', okLabel)
  confirmAction = onConfirm
  if (!confirmDialog.open) confirmDialog.showModal()
}

byId('confirm-cancel').addEventListener('click', () => confirmDialog.close())
byId('confirm-close').addEventListener('click', () => confirmDialog.close())
byId('confirm-ok').addEventListener('click', () => {
  const fn = confirmAction
  confirmAction = null
  confirmDialog.close()
  fn?.()
})
confirmDialog.addEventListener('close', () => { confirmAction = null })

/* Command Palette (Ctrl+K / Cmd+K) */
const paletteDialog = byId('palette-dialog')
const paletteInput = byId('palette-input')
const paletteList = byId('palette-list')

function buildPaletteCommands() {
  const cmds = []
  const live = connected && state?.mode === 'live'
  const canCap = connected && state && (state.mode === 'live' || state.mode === 'frozen')

  if (canCap) cmds.push({ label: 'Adjust budget cap…', group: 'Shift', run: () => openCapDialog('') })
  if (live) {
    cmds.push({ label: 'Extend shift +1 hour', group: 'Shift', run: () => extendShift(60) })
    cmds.push({ label: 'Extend shift +2 hours', group: 'Shift', run: () => extendShift(120) })
    cmds.push({ label: `Toggle approval gate (${state.policies?.ask ? 'on' : 'off'})`, group: 'Guardrails', run: () => admin({ action: 'toggle', key: 'ask' }) })
    cmds.push({ label: `Toggle retry loop breaker (${state.policies?.loop ? 'on' : 'off'})`, group: 'Guardrails', run: () => admin({ action: 'toggle', key: 'loop' }) })
  }

  cmds.push(
    { label: 'Inspect active rules & MCP pins', group: 'View', run: () => openRulesDrawer('global') },
    { label: 'Inspect shift-scoped session allows', group: 'View', run: () => openRulesDrawer('session') },
    { label: 'Open past shifts history', group: 'View', run: () => openHistoryDrawer() },
    { label: 'Connect an AI agent', group: 'View', run: () => openConnectModal() },
    { label: 'Copy 07:00 morning brief', group: 'Shift', run: () => byId('copy-brief').click() },
    { label: 'Export signed audit JSON', group: 'Shift', run: () => { location.href = '/audit' } },
    { label: 'Focus flight feed search', group: 'Feed', run: () => byId('feed-search').focus() },
    { label: 'Chart scale: Auto-fit', group: 'Chart', run: () => document.querySelector('[data-scale="auto"]').click() },
    { label: 'Chart scale: Full cap', group: 'Chart', run: () => document.querySelector('[data-scale="cap"]').click() },
    { label: 'Chart window: Activity', group: 'Chart', run: () => document.querySelector('[data-window="active"]').click() },
    { label: 'Chart window: Full shift', group: 'Chart', run: () => document.querySelector('[data-window="shift"]').click() },
    {
      label: document.documentElement.dataset.theme === 'light' ? 'Switch to Dark theme' : 'Switch to Light theme',
      group: 'Theme',
      run: () => byId('theme-toggle').click()
    }
  )

  for (const agent of state?.agents ?? []) {
    cmds.push({
      label: `Filter flight feed: ${agent.name}`,
      group: 'Agent',
      run: () => {
        activeAgentFilter = agent.name
        byId('feed-agent').value = agent.name
        renderFleet()
        renderFeed(true)
      }
    })
    if (canCap && agent.status !== 'killed') {
      cmds.push({ label: `Adjust cap: ${agent.name}`, group: 'Agent', run: () => openCapDialog(agent.name) })
    }
    if (live && ['live', 'paused'].includes(agent.status)) {
      const op = agent.status === 'paused' ? 'resume' : 'pause'
      cmds.push({
        label: `${op === 'resume' ? 'Resume' : 'Pause'} agent: ${agent.name}`,
        group: 'Agent',
        run: () => admin({ action: 'agent', agent: agent.name, op })
      })
      cmds.push({
        label: `Kill agent: ${agent.name}`,
        group: 'Danger',
        danger: true,
        run: () => admin({ action: 'agent', agent: agent.name, op: 'kill' })
      })
    }
  }

  if (state?.mock) {
    const sims = [
      ['story', 'Run overnight demo (choreographed story)'],
      ['stream', 'Stream /v1/responses + tools'],
      ['risky', 'Trigger approval gate'],
      ['injection', 'Prompt injection (.env)'],
      ['loop', 'Runaway retry loop'],
      ['rate_limit', 'Upstream 429 rate limit'],
      ['mcp_rugpull', 'MCP schema rug-pull'],
      ['cap_freeze', 'Spend cap freeze'],
      ['contract_preview', 'Contract verified preview'],
      ['contract_fail', 'Contract violation preview']
    ]
    for (const [scenario, title] of sims) {
      cmds.push({ label: 'Sim: ' + title, group: 'Simulator', run: () => runSimulation(scenario) })
    }
  }

  if (connected && state && state.mode !== 'killed') {
    cmds.push({
      label: 'Emergency Kill Switch (halt shift)',
      group: 'Danger',
      danger: true,
      run: () => admin({ action: 'kill' })
    })
  }
  return cmds
}

function fuzzyScore(text, query) {
  if (!query) return 1
  const hay = text.toLowerCase()
  const idx = hay.indexOf(query)
  if (idx === 0) return 100
  if (idx > 0) return 60 - idx
  let qi = 0
  for (let i = 0; i < hay.length && qi < query.length; i++) {
    if (hay[i] === query[qi]) qi++
  }
  return qi === query.length ? 20 : 0
}

function renderPalette() {
  const query = (paletteInput.value || '').trim().toLowerCase()
  const all = buildPaletteCommands()
  paletteItems = all
    .map(cmd => ({ cmd, score: fuzzyScore(cmd.label + ' ' + cmd.group, query) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(item => item.cmd)

  if (paletteActiveIdx >= paletteItems.length) paletteActiveIdx = 0
  if (!paletteItems.length) {
    paletteList.replaceChildren(element('li', 'No matching commands.', 'palette-empty'))
    return
  }

  const nodes = paletteItems.map((cmd, i) => {
    const li = element('li')
    li.setAttribute('role', 'option')
    li.setAttribute('aria-selected', String(i === paletteActiveIdx))
    const btn = element('button', undefined, 'palette-item' + (i === paletteActiveIdx ? ' active' : '') + (cmd.danger ? ' palette-danger' : ''))
    btn.type = 'button'
    btn.append(element('span', cmd.label), element('span', cmd.group, 'palette-group'))
    btn.addEventListener('click', () => executePalette(i))
    btn.addEventListener('mouseenter', () => {
      if (paletteActiveIdx !== i) {
        paletteActiveIdx = i
        updatePaletteHighlight()
      }
    })
    li.append(btn)
    return li
  })
  paletteList.replaceChildren(...nodes)
}

function updatePaletteHighlight() {
  const items = paletteList.querySelectorAll('li[role="option"]')
  items.forEach((li, i) => {
    const on = i === paletteActiveIdx
    li.setAttribute('aria-selected', String(on))
    li.firstElementChild?.classList.toggle('active', on)
    if (on) li.scrollIntoView({ block: 'nearest' })
  })
}

function executePalette(idx) {
  const item = paletteItems[idx]
  if (!item) return
  paletteDialog.close()
  item.run()
}

function openPalette() {
  paletteInput.value = ''
  paletteActiveIdx = 0
  renderPalette()
  if (!paletteDialog.open) paletteDialog.showModal()
  paletteInput.focus()
}

byId('open-palette').addEventListener('click', openPalette)
paletteInput.addEventListener('input', () => {
  paletteActiveIdx = 0
  renderPalette()
})
paletteInput.addEventListener('keydown', event => {
  if (!paletteItems.length) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    paletteActiveIdx = (paletteActiveIdx + 1) % paletteItems.length
    updatePaletteHighlight()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    paletteActiveIdx = (paletteActiveIdx - 1 + paletteItems.length) % paletteItems.length
    updatePaletteHighlight()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    executePalette(paletteActiveIdx)
  }
})

/* Feed, Actions & Simulator Controls */
byId('copy-brief').addEventListener('click', async () => {
  if (!state?.brief) return
  try {
    await navigator.clipboard.writeText(state.brief)
    set('copy-brief', 'Copied!')
    setTimeout(() => set('copy-brief', 'Copy brief'), 1400)
  } catch {}
})

for (const chip of filterChips) {
  chip.addEventListener('click', () => {
    activeFilter = chip.dataset.filter
    for (const c of filterChips) {
      const on = c === chip
      c.classList.toggle('active', on)
      c.setAttribute('aria-selected', String(on))
    }
    if (state) renderFeed(true)
  })
}

byId('feed-agent').addEventListener('change', () => {
  activeAgentFilter = byId('feed-agent').value
  if (state) {
    renderFleet()
    renderFeed(true)
  }
})

byId('feed-search').addEventListener('input', () => {
  if (state) renderFeed(true)
})

byId('kill').addEventListener('click', () => admin({ action: 'kill' }))
byId('merge').addEventListener('click', () => admin({ action: 'merge' }))
byId('rollback').addEventListener('click', () => {
  openConfirm({
    title: 'Roll back shift worktree?',
    message: 'This permanently deletes the shift worktree and discards all unmerged agent changes. New files that Git ignores, such as notes or .env.local, are deleted too.',
    okLabel: 'Delete worktree',
    onConfirm: () => admin({ action: 'rollback' })
  })
})
byId('preview-mock-contract').addEventListener('click', () => runSimulation('contract_preview'))

for (const sw of switches) {
  sw.addEventListener('click', () => admin({ action: 'toggle', key: sw.dataset.key }))
}
byId('sim-agent').addEventListener('change', controls)
for (const btn of simButtons) {
  btn.addEventListener('click', () => runSimulation(btn.dataset.sim))
}

document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    if (paletteDialog.open) paletteDialog.close()
    else openPalette()
    return
  }
  const anyDialogOpen = Boolean(document.querySelector('dialog[open]'))
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey &&
      !anyDialogOpen && !event.target?.closest?.('input, textarea, select, [contenteditable]')) {
    event.preventDefault()
    byId('feed-search').focus()
  }
})

const resizeObserver = new ResizeObserver(redrawCanvases)
resizeObserver.observe(gaugeCanvas)
resizeObserver.observe(chart)
resizeObserver.observe(modelBar)

setInterval(() => {
  const now = Date.now()
  set('clock', time(now, true))
  updateCountdown()
  updateApprovalTimers()
  if (state?.mode === 'live' && now - lastChartTick >= 10000) {
    lastChartTick = now
    drawChart()
  }
}, 1000)

async function connect() {
  const token = location.hash.slice(1)
  if (token) {
    history.replaceState(null, '', location.pathname + location.search)
    const response = await post('/session', { token })
    if (!response.ok) throw new Error()
  }
  const stream = new EventSource('/events')
  stream.addEventListener('error', () => {
    connection(false)
    if (stream.readyState === EventSource.CLOSED) sessionError()
  })
  stream.addEventListener('state', event => {
    state = JSON.parse(event.data)
    connection(true)
    render()
  })
}

function sessionError() {
  set('connection', 'Disconnected')
  set('notice', 'Open the dashboard link printed by Sentinel to start a session.')
  byId('notice').hidden = false
}

connect().catch(sessionError)
