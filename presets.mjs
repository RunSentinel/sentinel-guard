import { stringify } from 'yaml'
import { check, loadConfig } from './policy.mjs'

export const PRESET_NAMES = Object.freeze(['default', 'claude', 'codex', 'strict'])

const PRESETS = Object.freeze({
  default: `# Sentinel Guard Free Core Configuration
agent: coder
cap: 15
hours: 8
port: 4317
approvalSeconds: 300
repeatLimit: 5
# db: sentinel.db
rules:
  - { kind: file, match: "src/**", effect: ALLOW }
  - { kind: file, match: "tests/**", effect: ALLOW }
  - { kind: shell, match: "git status", effect: ALLOW }
  - { kind: shell, match: "git diff*", effect: ALLOW }
  - { kind: shell, match: "git push *", effect: ASK }
`,

  claude: `# Sentinel Guard Free Core Preset — Claude Code (sentinel wrap -- claude)
agent: claude-code
cap: 20
hours: 8
port: 4317
approvalSeconds: 300
repeatLimit: 5
db: sentinel.db
rules:
  - { kind: file, match: "src/**", effect: ALLOW }
  - { kind: file, match: "tests/**", effect: ALLOW }
  - { kind: file, match: "docs/**", effect: ALLOW }
  - { kind: file, match: "package.json", effect: ALLOW }
  - { kind: file, match: ".github/workflows/**", effect: BLOCK }
  - { kind: file, match: "package-lock.json", effect: BLOCK }
  - { kind: shell, match: "git status", effect: ALLOW }
  - { kind: shell, match: "git diff*", effect: ALLOW }
  - { kind: shell, match: "git log*", effect: ALLOW }
  - { kind: shell, match: "npm test*", effect: ALLOW }
  - { kind: shell, match: "node --test*", effect: ALLOW }
  - { kind: shell, match: "git commit*", effect: ASK }
  - { kind: shell, match: "git push *", effect: ASK }
  - { kind: shell, match: "npm install*", effect: ASK }
  - { kind: shell, match: "curl *", effect: BLOCK }
  - { kind: shell, match: "wget *", effect: BLOCK }
`,

  codex: `# Sentinel Guard Free Core Preset — Codex CLI (sentinel wrap -- codex)
agent: codex-worker
cap: 15
hours: 8
port: 4317
approvalSeconds: 300
repeatLimit: 5
db: sentinel.db
rules:
  - { kind: file, match: "src/**", effect: ALLOW }
  - { kind: file, match: "tests/**", effect: ALLOW }
  - { kind: file, match: "lib/**", effect: ALLOW }
  - { kind: file, match: "docs/**", effect: ALLOW }
  - { kind: file, match: ".github/workflows/**", effect: BLOCK }
  - { kind: shell, match: "git status", effect: ALLOW }
  - { kind: shell, match: "git diff*", effect: ALLOW }
  - { kind: shell, match: "git log*", effect: ALLOW }
  - { kind: shell, match: "node --test*", effect: ALLOW }
  - { kind: shell, match: "npm test*", effect: ALLOW }
  - { kind: shell, match: "pytest*", effect: ALLOW }
  - { kind: shell, match: "git commit*", effect: ASK }
  - { kind: shell, match: "git push *", effect: ASK }
  - { kind: shell, match: "curl *", effect: BLOCK }
  - { kind: shell, match: "wget *", effect: BLOCK }
`,

  strict: `# Sentinel Guard Free Core Preset — Strict High-Security Lockdown
agent: locked-worker
cap: 5
hours: 4
port: 4317
approvalSeconds: 120
repeatLimit: 3
db: sentinel.db
rules:
  - { kind: file, match: "src/**", effect: ALLOW }
  - { kind: file, match: "tests/**", effect: ALLOW }
  - { kind: file, match: "package-lock.json", effect: BLOCK }
  - { kind: file, match: "pnpm-lock.yaml", effect: BLOCK }
  - { kind: file, match: "yarn.lock", effect: BLOCK }
  - { kind: file, match: "*.lock", effect: BLOCK }
  - { kind: file, match: ".github/workflows/**", effect: BLOCK }
  - { kind: shell, match: "git status", effect: ALLOW }
  - { kind: shell, match: "git diff*", effect: ALLOW }
  - { kind: shell, match: "node --test*", effect: ASK }
  - { kind: shell, match: "npm test*", effect: ASK }
  - { kind: shell, match: "pytest*", effect: ASK }
  - { kind: shell, match: "git push *", effect: BLOCK }
  - { kind: shell, match: "curl *", effect: BLOCK }
  - { kind: shell, match: "wget *", effect: BLOCK }
`
})

export function getPreset(name = 'default') {
  check(typeof name === 'string' && Object.hasOwn(PRESETS, name),
    'Unknown preset. Available presets: ' + PRESET_NAMES.join(', '))
  return PRESETS[name]
}

export function createDemoConfig({ port = 4317, db = 'sentinel-demo.db' } = {}) {
  const raw = {
    agent: 'coder',
    cap: 15,
    hours: 8,
    port,
    approvalSeconds: 300,
    repeatLimit: 5,
    ...(db ? { db } : {}),
    rules: [
      { kind: 'file', match: 'src/**', effect: 'ALLOW' },
      { kind: 'file', match: 'tests/**', effect: 'ALLOW' },
      { kind: 'file', match: 'docs/**', effect: 'ALLOW' },
      { kind: 'file', match: '.github/workflows/**', effect: 'BLOCK' },
      { kind: 'shell', match: 'git status', effect: 'ALLOW' },
      { kind: 'shell', match: 'git diff*', effect: 'ALLOW' },
      { kind: 'shell', match: 'git push *', effect: 'ASK' }
    ]
  }
  return loadConfig(stringify(raw))
}
