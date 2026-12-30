import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { coverage, status } from './history.mjs'
import { serve } from './server.mjs'
import { createDemoConfig } from './presets.mjs'
import { Vault } from './vault.mjs'
import { savingsPreview, shiftEvidence } from './coverage.mjs'
import { PRO_UPGRADE_URL } from './policy.mjs'

const read = path => readFile(join(import.meta.dirname, path), 'utf8')
const html = await read('docs/index.html')
const themeInit = await read('docs/theme-init.js')
const script = await read('docs/site.js')

function element() {
  const handlers = new Map()
  return {
    children: [], dataset: {}, attributes: {}, clientWidth: 0,
    addEventListener(type, fn) { handlers.set(type, fn) },
    fire(type, event) { return handlers.get(type)?.(event) },
    setAttribute(key, value) { this.attributes[key] = value },
    append(...items) { this.children.push(...items) },
    prepend(item) { this.children.unshift(item) },
    replaceChildren(...items) { this.children = items },
    get lastElementChild() { return this.children.at(-1) ?? null }
  }
}

function page({ endpoint = '', savedTheme, storageBlocked = false, prefersLight = false, hostname = '127.0.0.1', hasResizeObserver = true, nowMs = 1_700_000_000_000 } = {}) {
  const document = element()
  const root = document.documentElement = element()
  const localStorage = {
    getItem() {
      if (storageBlocked) throw Error('Unavailable')
      return savedTheme
    },
    setItem(key, value) { savedTheme = value }
  }
  const fakeDate = class extends Date {}
  fakeDate.now = () => nowMs
  const windowObj = {
    matchMedia: query => ({ matches: prefersLight && query.includes('light') }),
    addEventListener() {}
  }
  const globals = {
    URL, document, localStorage, window: windowObj, location: { hostname },
    Date: fakeDate, setTimeout, clearTimeout,
    ...(hasResizeObserver ? { ResizeObserver: class { observe() {} } } : {})
  }
  const context = createContext(globals)
  runInContext(themeInit, context)
  const earlyTheme = root.dataset.theme
  runInContext(script, context)

  const ids = new Map()
  for (const [tag, id] of html.matchAll(/<[^>]*\sid="([^"]+)"[^>]*>/g)) {
    const node = element()
    node.hidden = /\shidden\b/.test(tag)
    node.disabled = /\sdisabled\b/.test(tag)
    node.min = /\bmin="(\d+)"/.exec(tag)?.[1]
    node.value = /\bvalue="(\d+)"/.exec(tag)?.[1]
    ids.set(id, node)
  }
  const buttons = { demo: [], spend: [], plan: [] }
  for (const [, key, value] of html.matchAll(/<(?:button|a)\b[^>]*data-(demo|spend|plan)="([^"]+)"/g)) {
    const node = element()
    node.dataset[key] = value
    buttons[key].push(node)
  }
  const video = { ...element(), querySelector: element, networkState: 1, NETWORK_NO_SOURCE: 3 }
  document.createElement = element
  document.getElementById = id => ids.get(id)
  document.querySelector = selector => selector === '.demo-video' ? video : { content: endpoint }
  document.querySelectorAll = selector => buttons[selector.slice(6, -1)] ?? []
  document.fire('DOMContentLoaded')
  return {
    earlyTheme, root, buttons, get: document.getElementById,
    setNow: value => { nowMs = value },
    click: name => buttons.demo.find(btn => btn.dataset.demo === name).fire('click'),
    snapshot: () => structuredClone(runInContext('shift', context)),
    scenarios: () => Array.from(runInContext('Object.keys(scenarios)', context))
  }
}

test('theme bootstrap sets dark/light before CSS without inline script and keeps accessible toggle label', () => {
  assert.match(html, /<script src="theme-init\.js"><\/script>\s*<link rel="stylesheet" href="site\.css">\s*<script src="site\.js" defer><\/script>/)
  const light = page({ savedTheme: 'light' })
  assert.equal(light.earlyTheme, 'light')
  assert.equal(light.get('site-theme-toggle').hidden, false)
  assert.equal(light.get('site-theme-toggle').textContent, 'Dark mode')
  assert.equal(light.get('site-theme-toggle').attributes['aria-pressed'], 'false')
  light.get('site-theme-toggle').fire('click')
  assert.equal(light.root.dataset.theme, 'dark')
  assert.equal(light.get('site-theme-toggle').attributes['aria-pressed'], 'true')
  assert.equal(page({ prefersLight: true }).earlyTheme, 'light')
  for (const options of [{}, { savedTheme: 'dark' }, { storageBlocked: true }]) {
    assert.equal(page(options).earlyTheme, 'dark')
  }
})

test('waitlist validates canonical /api/waitlist endpoints strictly and rejects unsafe URLs', () => {
  const validProd = ['https://cloud.runsentinel.dev/api/waitlist']
  const validLocal = ['http://127.0.0.1:8080/api/waitlist', 'http://localhost/api/waitlist']
  const invalid = [
    '', 'https://', 'https:///example.org/api/waitlist', '//example.org/api/waitlist',
    'https://example.org/signup', 'https://example.org/api/waitlist#bad', 'https://example.org/api/waitlist?x=1',
    'https://example.org:25/api/waitlist', 'https://127.0.0.1/api/waitlist',
    'https://user:pass@example.org/api/waitlist', 'https://@example.org/api/waitlist',
    ' https://example.org/api/waitlist', 'https://example.org/api/waitlist ',
    'https://example.org/api/wait list', 'https://example.org\\api/waitlist',
    'http://example.org/api/waitlist', 'http://127.0.0.1.example.org/api/waitlist'
  ]
  for (const endpoint of [...validProd, ...invalid]) {
    const { get } = page({ endpoint, hostname: 'runsentinel.github.io' })
    assert.equal(get('waitlist-form').hidden, !validProd.includes(endpoint), endpoint)
    assert.equal(Boolean(get('waitlist-actions').hidden), validProd.includes(endpoint), endpoint)
  }
  for (const endpoint of validLocal) {
    assert.equal(page({ endpoint, hostname: '127.0.0.1' }).get('waitlist-form').hidden, false, endpoint)
    assert.equal(page({ endpoint, hostname: 'runsentinel.github.io' }).get('waitlist-form').hidden, true, endpoint)
  }
})

test('walkthrough scenarios enforce realistic math, single stuck pause, hold approve/deny, pass expiry, and freeze at cap', () => {
  const { get, buttons, click, snapshot, scenarios, setNow } = page({ hasResizeObserver: false })
  const expectedKeys = ['cap', 'route', 'stuck', 'ask', 'pass', 'safeout', 'injection', 'mcp', 'kill']
  assert.deepEqual(buttons.demo.map(btn => btn.dataset.demo).sort(), expectedKeys.sort())
  assert.deepEqual(scenarios().sort(), expectedKeys.sort())

  // Controls become enabled after JS attaches (no-JS safe).
  assert.equal(get('calc-spend').disabled, false)
  assert.equal(get('demo-reset').disabled, false)
  assert.equal(get('copy-qs').hidden, false)

  // Realistic Opus -> Sonnet routing math (5 cents settled, 3 cents saved).
  click('route')
  assert.equal(snapshot().spend, 5)
  assert.equal(snapshot().saved, 3)

  // Stuck loop pauses agent once; clicking again does NOT fabricate extra spend or savings.
  click('stuck')
  assert.equal(snapshot().agentPaused, true)
  assert.equal(snapshot().spend, 215)
  click('stuck')
  assert.equal(snapshot().spend, 215)

  // Hold destructive command requires explicit Approve or Deny.
  click('ask')
  assert.equal(snapshot().pendingHold, true)
  assert.equal(get('demo-hold-actions').hidden, false)
  get('demo-deny').fire('click')
  assert.equal(snapshot().pendingHold, false)
  assert.equal(snapshot().blocked, 1)

  // Timed permission pass expires after 30 minutes instead of silently continuing.
  click('pass')
  assert.equal(snapshot().passLeft, 4)
  setNow(1_700_000_000_000 + 31 * 60 * 1000)
  click('pass')
  assert.equal(snapshot().passLeft, 4)
  assert.match(get('demo-log').children[0].children[1].textContent, /expired/i)

  // Cap scenario freezes the shift and blocks subsequent paid calls until reset.
  click('cap')
  assert.equal(snapshot().mode, 'frozen')
  const frozenSpend = snapshot().spend
  click('route')
  assert.equal(snapshot().spend, frozenSpend)
  assert.match(get('demo-status').textContent, /FROZEN/)

  // Kill clears holds and passes; reset restores everything cleanly.
  click('kill')
  assert.equal(snapshot().mode, 'killed')
  assert.equal(snapshot().passLeft, 0)
  get('demo-reset').fire('click')
  assert.equal(snapshot().mode, 'live')
  assert.equal(snapshot().spend, 0)
  assert.equal(snapshot().agentPaused, false)
  assert.equal(get('demo-log').children.length, 1)
  assert.equal(get('demo-log').children[0].children[0].textContent, '[READY]')
})

test('walkthrough log is capped at 100 DOM entries', () => {
  const { click, get } = page()
  for (let i = 0; i < 150; i++) click('injection')
  assert.equal(get('demo-log').children.length, 100)
})

test('monthly presets round break-even percentages UP for $29 Pro and $15 Founding', () => {
  const { buttons, get } = page()
  // $450 * 6.4% = $28.80 (< $29), so Math.ceil gives 6.5%.
  assert.deepEqual(buttons.spend.map(btn => btn.dataset.spend), ['100', '300', '500', '1000'])
  const expected = { 100: [29.0, 15.0], 300: [9.7, 5.0], 500: [5.8, 3.0], 1000: [2.9, 1.5] }
  for (const button of buttons.spend) {
    button.fire('click')
    const amount = button.dataset.spend
    assert.equal(get('calc-spend-out').textContent, '$' + Number(amount).toLocaleString('en-US'))
    assert.equal(get('calc-pro-pct').textContent, expected[amount][0].toFixed(1) + '%')
    assert.equal(get('calc-founding-pct').textContent, expected[amount][1].toFixed(1) + '%')
  }
  get('calc-spend').value = '450'
  get('calc-spend').fire('change')
  assert.equal(get('calc-pro-pct').textContent, '6.5%')
})

test('pricing assigns each shipped feature and price to the correct tier', () => {
  const [free, pro, team] = html.split('<article class="tier').slice(1, 4)
    .map(card => card.split('<div id="break-even"')[0].replace(/<[^>]+>/g, '').toLowerCase())
  for (const text of ['$29', '$290/year', 'founding $15/mo · first 10 spots', 'savings receipt', 'stuck agent stopper',
    'timed permission passes', 'safe tool results', 'context spend guard', 'opt-in pay once cache',
    'multi-agent caps', 'auto-routing', '14-pattern dlp', 'mcp pinning', 'remote approvals',
    'git worktree contracts', 'ed25519 audit archive']) {
    assert.ok(pro.includes(text) && !free.includes(text), text)
  }
  for (const text of ['$99', '$990/year', 'everything in pro', 'policy proof', 'private data lock', 'private cloud mode',
    'client budget envelopes shared across machines', '25 machines', '25 seats with rbac',
    '365-day signed archive', '100 policy templates']) {
    assert.ok(team.includes(text) && !pro.includes(text) && !free.includes(text), text)
  }
})

test('docs and updated Free Core sources contain no forbidden copy', async () => {
  const files = ['README.md', 'sentinel.mjs', 'vault.mjs', 'history.mjs', 'coverage.mjs',
    'index.html', 'dashboard.js', 'dashboard.css', 'docs-site.test.mjs']
  for (const entry of await readdir(join(import.meta.dirname, 'docs'), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files.push(join(entry.parentPath, entry.name))
  }
  for (const file of files) {
    const content = await readFile(resolve(import.meta.dirname, file), 'latin1')
    assert.equal(/a[x]el|b[r]oker/i.test(content), false, file)
  }
})

test('preview excludes retained charges and has no dollar estimate without eligible usage', () => {
  const events = [
    { type: 'start', detail: 'Shift started', spent: 0 },
    { type: 'usage', spent: 1 }, { type: 'provider_error', spent: 1 },
    { type: 'uncertain', spent: 11 }, { type: 'usage', spent: 14 }
  ]
  assert.equal(savingsPreview(shiftEvidence([])).estimatedUsd, null)
  const mixed = [...events, { type: 'start', detail: 'Resumed · mock · proxy', spent: 14 }]
  assert.equal(savingsPreview(shiftEvidence(mixed)).estimatedUsd, null)
  const preview = savingsPreview(shiftEvidence(events))
  assert.equal(preview.requests, 2)
  assert.equal(preview.spend, 4)
  assert.equal(preview.estimatedUsd, 0.6)
  assert.match(preview.message, /10%.*5%.*\$0\.60/)
})

test('coverage and status report recorded wrap and hook evidence, distinguishing simulation from actual savings', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.guard-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const db = join(dir, 'shift.db')
  async function outputOf(command, json = false) {
    const lines = []
    const log = t.mock.method(console, 'log', line => lines.push(line))
    try {
      await command({ db, json })
      return json ? JSON.parse(lines.join('\n')) : lines.join('\n')
    } finally {
      log.mock.restore()
    }
  }
  const empty = await outputOf(coverage)
  assert.match(empty, /activity unknown/)
  assert.match(empty, /Direct filesystem, shell and network calls bypass/)
  const vault = new Vault({
    agent: 'coder', cap: 10, hours: 1, repeatLimit: 5, db,
    rules: [{ kind: 'shell', match: 'git status', effect: 'ALLOW' }]
  }, { mock: true, wrapping: true })
  let state
  try {
    assert.deepEqual(vault.state().coverage, { wrapping: true, hookObserved: false })
    assert.throws(() => vault.admin({ action: 'toggle', key: 'routing' }),
      error => error.status === 402 && error.message.includes(PRO_UPGRADE_URL))
    await vault.hookGuard({ action: { kind: 'shell', command: 'git status' }, callId: 'check-1' })
    await vault.llm('/v1/chat/completions', {
      model: 'gpt-4.1-mini', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }]
    })
    state = vault.state()
    assert.equal(state.coverage.hookObserved, true)
    assert.equal(state.saved, 0)
    assert.ok(state.savingsPreview.estimatedUsd > 0)
    assert.match(state.savingsPreview.message, /simulated/)
  } finally {
    vault.close()
  }
  const report = await outputOf(coverage, true)
  assert.deepEqual(report.lastShift, { launch: 'wrap', source: 'mock', mode: 'killed', requests: 1, hookObserved: true })
  const stored = await outputOf(status, true)
  assert.deepEqual(stored.savingsPreview, state.savingsPreview)
  assert.equal(stored.saved, 0)
  const output = await outputOf(status)
  assert.match(output, /Potential Pro Savings Preview/)
  assert.match(output, /Illustrative estimate — Free Core keeps your hard spend cap and kill switch unlocked forever\./)
})

test('Mission Control serves the coverage and preview under strict CSP and rejects paid routes', async t => {
  const app = await serve(createDemoConfig({ port: 0, db: null }), { mock: true })
  t.after(app.close)
  const dashboard = await fetch(app.origin)
  assert.equal(dashboard.status, 200)
  const csp = dashboard.headers.get('content-security-policy')
  assert.ok(csp && !/unsafe-inline|unsafe-eval/i.test(csp))
  const markup = await dashboard.text()
  assert.match(markup, /id="coverage-pill"/)
  assert.match(markup, /Potential Pro Savings Preview/)
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + app.agent }
  for (const path of ['/mcp/demo', '/api/contract/merge']) {
    const response = await fetch(app.origin + path, { method: 'POST', headers, body: '{}' })
    assert.equal(response.status, 402)
    assert.ok((await response.json()).error.includes(PRO_UPGRADE_URL))
  }
  const operatorHeaders = { 'content-type': 'application/json', 'x-sentinel': '1' }
  const post = (path, body) => fetch(app.origin + path, {
    method: 'POST', headers: operatorHeaders, body: JSON.stringify(body)
  })
  const login = await post('/session', { token: app.admin })
  assert.equal(login.status, 200)
  operatorHeaders.cookie = login.headers.get('set-cookie').split(';')[0]
  assert.equal((await post('/admin', { action: 'toggle', key: 'routing' })).status, 402)
  assert.equal((await post('/simulate', { scenario: 'story' })).status, 200)
  const state = app.vault.state()
  assert.equal(state.rateLimits, 1)
  assert.equal(state.savingsPreview.requests, 1)
  assert.equal(state.savingsPreview.spend, state.spent)
  assert.equal(state.savingsPreview.source, 'mock')
  assert.equal((await post('/admin', { action: 'kill' })).status, 200)
  assert.equal(app.vault.mode, 'killed')
  assert.equal(app.vault.pending.size, 0)
})
