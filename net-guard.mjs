import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'

function parseIpv4(ip) {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

function inIpv4Cidr(ipNum, base, prefix) {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return (ipNum & mask) === (base & mask)
}

const BLOCKED_V4 = [
  [parseIpv4('0.0.0.0'), 8],
  [parseIpv4('10.0.0.0'), 8],
  [parseIpv4('100.64.0.0'), 10],
  [parseIpv4('127.0.0.0'), 8],
  [parseIpv4('169.254.0.0'), 16],
  [parseIpv4('172.16.0.0'), 12],
  [parseIpv4('192.0.0.0'), 24],
  [parseIpv4('192.0.2.0'), 24],
  [parseIpv4('192.168.0.0'), 16],
  [parseIpv4('198.18.0.0'), 15],
  [parseIpv4('198.51.100.0'), 24],
  [parseIpv4('203.0.113.0'), 24],
  [parseIpv4('224.0.0.0'), 4],
  [parseIpv4('240.0.0.0'), 4]
]

function expandIpv6(ip) {
  const clean = ip.split('%')[0].toLowerCase()
  const halves = clean.split('::')
  if (halves.length > 2) return null
  const parsePart = part => {
    if (!part) return []
    const tokens = part.split(':')
    const out = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = parseIpv4(tok)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(parseInt(tok, 16))
      }
    }
    return out
  }
  const left = parsePart(halves[0])
  if (left === null) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parsePart(halves[1])
  if (right === null) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array(missing).fill(0), ...right]
}

export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const clean = address.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  if (isIP(clean) === 4) {
    const v4 = parseIpv4(clean)
    return v4 !== null && inIpv4Cidr(v4, parseIpv4('127.0.0.0'), 8)
  }
  if (isIP(clean) === 6) {
    const groups = expandIpv6(clean)
    if (!groups) return false
    if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) return true
    if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff) {
      const v4 = ((groups[6] << 16) | groups[7]) >>> 0
      return inIpv4Cidr(v4, parseIpv4('127.0.0.0'), 8)
    }
  }
  return false
}

export function isBlockedIp(address, { allowLoopback = false } = {}) {
  if (typeof address !== 'string' || !address) return true
  const clean = address.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  const family = isIP(clean)
  if (family === 4) {
    const v4 = parseIpv4(clean)
    if (v4 === null) return true
    if (allowLoopback && inIpv4Cidr(v4, parseIpv4('127.0.0.0'), 8)) return false
    return BLOCKED_V4.some(([base, prefix]) => inIpv4Cidr(v4, base, prefix))
  }
  if (family === 6) {
    const groups = expandIpv6(clean)
    if (!groups) return true
    // Unspecified ::
    if (groups.every(g => g === 0)) return true
    // Loopback ::1
    if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) return !allowLoopback
    // IPv4-mapped ::ffff:a.b.c.d or IPv4-compatible ::a.b.c.d
    const isMapped = groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff
    const isCompat = groups.slice(0, 6).every(g => g === 0)
    if (isMapped || isCompat) {
      const v4 = ((groups[6] << 16) | groups[7]) >>> 0
      if (allowLoopback && inIpv4Cidr(v4, parseIpv4('127.0.0.0'), 8)) return false
      return BLOCKED_V4.some(([base, prefix]) => inIpv4Cidr(v4, base, prefix))
    }
    // 64:ff9b::/96 NAT64 well-known prefix
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every(g => g === 0)) return true
    // Unique local fc00::/7
    if ((groups[0] & 0xfe00) === 0xfc00) return true
    // Link-local fe80::/10
    if ((groups[0] & 0xffc0) === 0xfe80) return true
    // Multicast ff00::/8
    if ((groups[0] & 0xff00) === 0xff00) return true
    // Documentation 2001:db8::/32
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true
    return false
  }
  return true
}

function isNonCanonicalIpv4Host(hostname) {
  // Reject integer (2130706433), hex (0x7f000001), octal (0177.0.0.1), or short IPv4 forms (127.1)
  if (/^0x[0-9a-f]+$/i.test(hostname) || /^\d+$/.test(hostname)) return true
  const parts = hostname.split('.')
  if (parts.length >= 2 && parts.length <= 4 && parts.every(p => /^(?:0x[0-9a-f]+|\d+)$/i.test(p))) {
    if (parts.length !== 4) return true
    if (parts.some(p => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))) return true
  }
  return false
}

export function validateOutboundUrlSync(rawUrl, { allowLoopback = false, requireHttps = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('Invalid outbound URL')
  // Check the raw authority host BEFORE new URL() canonicalizes integer/octal/hex/short IPv4 forms.
  const rawMatch = /^https?:\/\/(?:[^/@?#]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(rawUrl.trim())
  if (rawMatch) {
    const rawHost = rawMatch[1].replace(/^\[|\]$/g, '').toLowerCase()
    if (isNonCanonicalIpv4Host(rawHost)) throw new Error('Non-canonical IP host blocked')
  }
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('Invalid outbound URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Outbound URL must use http or https')
  if (requireHttps && url.protocol !== 'https:' && !(allowLoopback && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname.toLowerCase()))) {
    throw new Error('Outbound URL must use https')
  }
  if (url.username || url.password) throw new Error('Outbound URL must not include credentials')
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) throw new Error('Outbound URL missing hostname')
  if (isNonCanonicalIpv4Host(host)) throw new Error('Non-canonical IP host blocked')
  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!allowLoopback) throw new Error('Loopback host blocked')
    return url
  }
  if (isIP(host)) {
    if (isBlockedIp(host, { allowLoopback })) throw new Error('Blocked destination IP')
    return url
  }
  return url
}

export async function assertSafeOutboundUrl(rawUrl, {
  allowLoopback = false,
  requireHttps = false,
  lookup = dnsLookup
} = {}) {
  const url = validateOutboundUrlSync(rawUrl, { allowLoopback, requireHttps })
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(host)) {
    return { url, addresses: [{ address: host, family: isIP(host) }] }
  }
  const records = await lookup(host, { all: true, verbatim: true })
  if (!Array.isArray(records) || !records.length) {
    throw new Error('Outbound host failed DNS resolution')
  }
  for (const record of records) {
    if (isBlockedIp(record.address, { allowLoopback })) {
      throw new Error('Blocked destination IP')
    }
  }
  return { url, addresses: records }
}

export function isExplicitLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl))
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1'
  } catch {
    return false
  }
}

// Connection-pinned fetch: validates DNS once, connects directly to the pinned IP, preserves TLS SNI & Host, refuses redirects.
export async function safeFetch(rawUrl, init = {}, {
  allowLoopback = false,
  requireHttps = false,
  lookup = dnsLookup,
  stream = false
} = {}) {
  if (init?.redirect && init.redirect !== 'error') throw new Error('Redirects are not allowed')
  const { url, addresses } = await assertSafeOutboundUrl(String(rawUrl), { allowLoopback, requireHttps, lookup })
  const pinned = addresses[0]
  const isHttps = url.protocol === 'https:'
  const requester = isHttps ? httpsRequest : httpRequest
  const hostHeader = url.hostname
  const port = url.port ? Number(url.port) : (isHttps ? 443 : 80)
  const headers = {}
  if (init.headers) {
    if (typeof init.headers.forEach === 'function') {
      init.headers.forEach((v, k) => { headers[k] = v })
    } else {
      Object.assign(headers, init.headers)
    }
  }
  if (!Object.keys(headers).some(k => k.toLowerCase() === 'host')) {
    headers.host = url.port ? `${hostHeader}:${port}` : hostHeader
  }
  const bodyBuf = init.body === undefined || init.body === null
    ? null
    : (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body)))
  if (bodyBuf && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
    headers['content-length'] = String(bodyBuf.length)
  }

  return new Promise((resolve, reject) => {
    const req = requester({
      hostname: hostHeader,
      port,
      path: url.pathname + url.search,
      method: init.method ?? 'GET',
      headers,
      agent: false,
      servername: isHttps ? hostHeader.replace(/^\[|\]$/g, '') : undefined,
      lookup: (_host, opts, cb) => {
        if (opts?.all) cb(null, [{ address: pinned.address, family: pinned.family }])
        else cb(null, pinned.address, pinned.family)
      },
      signal: init.signal
    }, res => {
      const status = res.statusCode ?? 0
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        res.destroy()
        reject(new Error('Invalid HTTP status'))
        return
      }
      if (status >= 300 && status < 400) {
        res.resume()
        reject(new Error('Redirect refused'))
        return
      }
      const resHeaders = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue
        if (Array.isArray(v)) v.forEach(item => resHeaders.append(k, item))
        else resHeaders.set(k, String(v))
      }
      const noBody = status === 204 || status === 205 || status === 304
      if (stream) {
        try {
          resolve(new Response(noBody ? null : Readable.toWeb(res), { status, headers: resHeaders }))
        } catch (err) {
          res.destroy()
          reject(err)
        }
        return
      }
      const chunks = []
      let total = 0
      const maxResp = 4 * 1024 * 1024
      res.on('data', chunk => {
        total += chunk.length
        if (total > maxResp) {
          res.destroy()
          reject(new Error('Response too large'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          const buf = Buffer.concat(chunks)
          resolve(new Response(noBody ? null : buf, { status, headers: resHeaders }))
        } catch (err) {
          reject(err)
        }
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    if (bodyBuf) req.write(bodyBuf)
    req.end()
  })
}
