import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:os'
import { failure } from './policy.mjs'
import { serve } from './server.mjs'
import { killOnStop } from './kill-tree.mjs'

const runtime = /^(PATH|SystemRoot|WINDIR|TEMP|TMP|PATHEXT|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i

function childEnv({ origin, agent }) {
  const safe = Object.entries(process.env).filter(([name]) => runtime.test(name))
  return {
    ...Object.fromEntries(safe),
    SENTINEL_URL: origin,
    SENTINEL_TOKEN: agent,
    OPENAI_BASE_URL: origin + '/v1',
    OPENAI_API_KEY: agent,
    ANTHROPIC_BASE_URL: origin,
    ANTHROPIC_API_KEY: agent,
    GEMINI_API_BASE: origin
  }
}

function runChild(app, [command, ...args], name) {
  const child = spawn(command, args, {
    cwd: app.vault.config.root,
    env: childEnv({ origin: app.origin, agent: app.tokens[name] }),
    stdio: 'inherit'
  })
  const member = app.vault.agents.get(name)
  const stopping = killOnStop(child, member.signal, { vault: app.vault, member })
  return new Promise(resolve => {
    child.once('error', error => console.error('Child failed · ' + (error.code ?? 'Spawn error')))
    child.once('close', async (code, exitSignal) => {
      const stopped = stopping()
      await stopped
      // Windows reports a program that was stopped as an ordinary exit with code 1.
      if (stopped) return resolve(128 + constants.signals.SIGKILL)
      resolve(code !== null && code >= 0 ? code : exitSignal ? 128 + constants.signals[exitSignal] : 1)
    })
  })
}

export async function wrap(config, options, worker, name = config.agent) {
  // The explicit command replaces any configured background worker.
  delete config.launch
  config.port = 0
  const app = await serve(config, { ...options, wrapping: true })
  const { vault } = app
  let interrupted
  let flushController = null
  const interrupt = signal => {
    if (flushController) {
      flushController.abort()
      return
    }
    interrupted = 128 + constants.signals[signal]
    vault.interrupted = signal === 'SIGINT'
    vault.stop('killed', signal)
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    const agent = vault.agents.get(name)
    if (!agent) throw failure(400, 'Unknown agent')
    vault.active(agent)
    const command = worker.map(arg => {
      if (vault.secrets.some(value => arg.includes(value))) return '[redacted]'
      return /[\s\x00-\x1f]/.test(arg) || !arg ? JSON.stringify(arg) : arg
    }).join(' ')
    console.log('Mission Control ' + app.origin + '/#' + app.admin)
    console.log('Spend cap $' + config.cap.toFixed(2) + (options.mock ? ' · mock' : ' · live'))
    console.log('Child ' + command)

    const code = await runChild(app, worker, name)
    if (agent.controller.signal.aborted && vault.agents.size > 1) {
      // The wrapped worker ended, but peers still rely on this server.
      if (!vault.signal.aborted) await once(vault.signal, 'abort')
    } else if (agent.status === 'killed') {
      // The contract's tests are not to start after a kill.
      vault.stop('killed', 'Child exited')
    } else {
      vault.finish(code === 0 ? 'closed' : 'killed', 'Child exited')
    }
    await vault.stopped()
    const { mode, requests, tokens, spent, saved, blocks } = vault.state()
    console.log(`Sentinel Guard ${mode} · ${requests} requests · ${tokens} tokens · spent $${spent.toFixed(6)} · saved $${saved.toFixed(6)} · ${blocks} blocks`)
    process.exitCode = interrupted ?? (code !== 0 ? code : 0)
  } finally {
    if (app.cloudRelay) {
      flushController = new AbortController()
      try { await app.cloudRelay.flushAndStop({ signal: flushController.signal }) } catch {}
      flushController = null
    }
    app.close()
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    if (app.cloudRelay) {
      const exitCode = Number.isInteger(process.exitCode) ? process.exitCode : (interrupted ?? 0)
      const finish = () => process.exit(exitCode)
      const guard = setTimeout(finish, 100)
      guard.unref()
      process.stdout.write('', () => process.stderr.write('', finish))
    }
  }
}
