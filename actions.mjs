import { lstat, open, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { runProgram } from './kill-tree.mjs'
import { check, failure, fields, fingerprint } from './policy.mjs'

async function fileAction(root, action) {
  const parts = action.path.split('/')
  let path = root
  for (const part of parts.slice(0,-1)) {
    path = join(path,part)
    const stat = await lstat(path)
    check(stat.isDirectory() && !stat.isSymbolicLink())
  }
  path = join(path,parts.at(-1))
  if (action.op === 'write') {
    // Exclusive create prevents following an existing link or replacing a hard link.
    const handle = await open(path,'wx',0o600)
    try { await handle.writeFile(action.content) }
    finally { await handle.close() }
    return {written:true}
  }
  const stat = await lstat(path)
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 256 * 1024)
  const handle = await open(path,'r')
  try { return {content:await handle.readFile('utf8')} }
  finally { await handle.close() }
}

export function broker(vault, runtime) {
  const running = new Map()
  const {root,commands} = vault.config

  async function perform(action, executeAction, member) {
    await vault.guard(action, member.signal, member)
    if (!executeAction) return {allowed:true}
    if (!root) throw failure(403,'Execution root unavailable')
    const cwd = await realpath(resolve(root))
    vault.active(member)
    let result
    try {
      if (action.kind === 'file') result = await fileAction(cwd,action)
      else {
        const [program,...args] = commands[action.command]
        check(!/\.(?:cmd|bat)$/i.test(program))
        const {stdout} = await runProgram(program,args,{cwd,env:runtime,signal:member.signal,
          timeout:30000,maxBuffer:256 * 1024},{vault,member})
        result = {stdout}
      }
    } catch {
      vault.active(member)
      vault.event('block','Action failed', {}, member)
      throw failure(403,'Action failed')
    }
    vault.active(member)
    vault.event('action',action.kind + ' completed', {}, member)
    return result
  }

  return async (action, executeAction, member = vault.primary) => {
    if (action?.kind === 'file') {
      fields(action,['kind','path','op','content'])
      check(action.op === 'read' && action.content === undefined ||
        action.op === 'write' && typeof action.content === 'string')
    } else {
      fields(action,['kind','command'])
      check(action.kind === 'shell')
      if (executeAction && !Object.hasOwn(commands ?? {},action.command)) throw failure(403,'Command unavailable')
    }
    const key = fingerprint({action,executeAction,agent:member.name})
    if (!running.has(key)) running.set(key,perform(action,executeAction,member).finally(() => running.delete(key)))
    return running.get(key)
  }
}
