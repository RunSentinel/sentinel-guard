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
const script = await read('docs/site.js')

// Use the IDs and button values from the page. A zero-width canvas skips drawing.
function element() {
  const handlers = new Map()
  return {
    children: [], dataset: {}, attributes: {}, clientWidth: 0,
    addEventListener(type, fn) { handlers.set(type, fn) },
    fire(type) { return handlers.get(type)() },
    setAttribute(key, value) { this.attributes[key] = value },
    append(...items) { this.children.push(...items) },
    prepend(item) { this.children.unshift(item) },
    replaceChildren(...items) { this.children = items }
  }
}

function page({ endpoint = '', savedTheme, storageBlocked = false } = {}) {
  const document = element()
  const root = document.documentElement = element()
  const localStorage = {
    getItem() {
      if (storageBlocked) throw Error('Unavailable')
      return savedTheme
    },
    setItem(key, value) { savedTheme = value }
  }
  const context = createContext({ URL, document, localStorage, ResizeObserver: class { observe() {} } })
  runInContext(script, context)
  const earlyTheme = root.dataset.theme
  const ids = new Map()
  for (const [tag, id] of html.matchAll(/<[^>]*\sid="([^"]+)"[^>]*>/g)) {
    const node = element()
    node.hidden = /\shidden\b/.test(tag)
    node.min = /\bmin="(\d+)"/.exec(tag)?.[1]
    node.value = /\bvalue="(\d+)"/.exec(tag)?.[1]
    ids.set(id, node)
  }
  const buttons = { demo: [], spend: [] }
  for (const [, key, value] of html.matchAll(/<button\b[^>]*data-(demo|spend)="([^"]+)"/g)) {
    const button = element()
    button.dataset[key] = value
    buttons[key].push(button)
  }
  const video = { ...element(), querySelector: element, networkState: 1, NETWORK_NO_SOURCE: 3 }
  document.createElement = element
  document.getElementById = id => ids.get(id)
  document.querySelector = selector => selector === '.demo-video' ? video : { content: endpoint }
  document.querySelectorAll = selector => buttons[selector.slice(6, -1)]
  document.fire('DOMContentLoaded')
  return {
    earlyTheme, root, buttons, get: document.getElementById,
    click: name => buttons.demo.find(btn => btn.dataset.demo === name).fire('click'),
    snapshot: () => structuredClone(runInContext('shift', context)),
    scenarios: () => Array.from(runInContext('Object.keys(scenarios)', context))
  }
}

test('theme is set before body initialization and defaults to dark without storage', () => {
  assert.match(html, /<script src="site\.js"><\/script>\s*<link rel="stylesheet"/)
  const light = page({ savedTheme: 'light' })
  assert.equal(light.earlyTheme, 'light')
  assert.equal(light.get('site-theme-toggle').textContent, 'Light')
  light.get('site-theme-toggle').fire('click')
  assert.equal(light.root.dataset.theme, 'dark')
  for (const options of [{}, { savedTheme: 'dark' }, { storageBlocked: true }]) {
    assert.equal(page(options).earlyTheme, 'dark')
  }
})

test('waitlist accepts HTTPS and explicit local HTTP, rejecting credentials, whitespace and other origins', () => {
  const valid = ['https://example.org/signup', 'http://127.0.0.1:8080/api', 'http://localhost/signup']
  const invalid = [
    '', 'https://', 'https:///example.org', '//example.org', 'ftp://example.org',
    'https://user:pass@example.org', 'https://@example.org', 'http://user@127.0.0.1',
    ' https://example.org', 'https://example.org ', 'https://example.org/a b',
    'https://exam\tple.org', 'https://example.org\\path', 'http://example.org',
    'http://127.0.0.1.example.org', 'http://127.1', 'http://localhost:90000'
  ]
  for (const endpoint of [...valid, ...invalid]) {
    const { get } = page({ endpoint })
    assert.equal(get('waitlist-form').hidden, !valid.includes(endpoint), endpoint)
    assert.equal(Boolean(get('waitlist-actions').hidden), valid.includes(endpoint), endpoint)
  }
})

test('all eight simulator buttons update the receipt and log, and reset restores every counter and chart point', () => {
  const { get, buttons, click, snapshot, scenarios } = page()
  const cases = {
    route: ['ROUTED', 'ok', 21, { saved: 14 }],
    stuck: ['PAUSED', 'warn', 210, { avoided: 1800 }],
    pass: ['PASS', 'ok', 2, { passLeft: 4 }],
    safeout: ['FILTERED', 'ok', 1, {}],
    injection: ['BLOCKED', 'red', 0, { blocked: 1 }],
    mcp: ['MCP BLOCK', 'red', 0, { blocked: 1 }],
    ask: ['HOLDING', 'warn', 2, { held: 1 }],
    kill: ['KILLED', 'red', 0, { killed: true }]
  }
  assert.deepEqual(buttons.demo.map(btn => btn.dataset.demo).sort(), Object.keys(cases).sort())
  assert.deepEqual(scenarios().sort(), Object.keys(cases).sort())
  const initial = {
    spend: 2, saved: 0, avoided: 0, blocked: 0, held: 0, passLeft: 0, killed: false,
    points: [{ spend: 0, tone: 'ok' }, { spend: 2, tone: 'ok' }]
  }
  assert.deepEqual(snapshot(), initial)
  for (const [name, [level, tone, cost, changes]] of Object.entries(cases)) {
    click(name)
    const spend = 2 + cost
    assert.deepEqual(snapshot(), { ...initial, ...changes, spend, points: [...initial.points, { spend, tone }] }, name)
    assert.equal(get('demo-log').children[0].children[0].textContent, '[' + level + ']')
    assert.equal(get('receipt-spend').textContent, '$' + (spend / 100).toFixed(2))
    get('demo-reset').fire('click')
    assert.deepEqual(snapshot(), initial)
    assert.equal(get('demo-log').children.length, 1)
    assert.equal(get('demo-log').children[0].children[0].textContent, '[READY]')
    assert.equal(get('receipt-pass').textContent, '0/5')
    assert.equal(get('receipt-blocked').textContent, '0 / 0')
    assert.equal(get('receipt-routing').textContent, '$0.00')
    assert.equal(get('receipt-stuck').textContent, 'est. $0.00')
    assert.match(get('demo-status').textContent, /ACTIVE .* \$0\.02 \/ \$15\.00/)
  }
})

test('simulator enforces the cap and kill clears holds and passes until reset', () => {
  const { click, snapshot, get } = page()
  for (let i = 0; i < 7; i++) click('stuck')
  click('stuck')
  assert.equal(snapshot().spend, 1472)
  assert.equal(snapshot().blocked, 1)
  click('ask')
  click('pass')
  click('kill')
  const killed = snapshot()
  assert.equal(killed.held, 0)
  assert.equal(killed.passLeft, 0)
  click('route')
  assert.deepEqual(snapshot(), killed)
  get('demo-reset').fire('click')
  click('route')
  assert.equal(snapshot().spend, 23)
})

test('monthly presets show break-even percentages for $29 Pro and $15 Founding', () => {
  const { buttons, get } = page()
  const expected = { 100: [29, 15], 300: [9.7, 5], 500: [5.8, 3], 1000: [2.9, 1.5] }
  assert.deepEqual(buttons.spend.map(btn => btn.dataset.spend), Object.keys(expected))
  for (const button of buttons.spend) {
    button.fire('click')
    const amount = button.dataset.spend
    assert.equal(get('calc-spend-out').textContent, '$' + Number(amount).toLocaleString('en-US'))
    for (const [index, tier] of ['pro', 'founding'].entries()) {
      const pct = expected[amount][index]
      assert.equal(get('calc-' + tier + '-pct').textContent, pct.toFixed(1) + '%')
      assert.equal(get('calc-' + tier + '-bar').value, pct)
    }
  }
})

test('pricing assigns each shipped feature and price to the correct tier', () => {
  const [free, pro, team] = html.split('<div class="tier').slice(1, 4)
    .map(card => card.split('<div id="waitlist"')[0].replace(/<[^>]+>/g, '').toLowerCase())
  for (const text of ['$29', 'founding $15/mo · first 10 spots', 'savings receipt', 'stuck agent stopper',
    'timed permission passes', 'safe tool results', 'context spend guard', 'opt-in pay once cache',
    'multi-agent caps', 'auto-routing', '14-pattern dlp', 'mcp pinning', 'remote approvals',
    'git worktree contracts', 'ed25519 audit archive']) {
    assert.ok(pro.includes(text) && !free.includes(text), text)
  }
  for (const text of ['$99', 'everything in pro', 'policy proof', 'private data lock', 'private cloud mode',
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
  // The shorter name also matches the longer form. Keep literals out of this source.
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
