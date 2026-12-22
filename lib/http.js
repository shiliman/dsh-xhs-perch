// lib/http.js
/**
 * HTTP 底座：限速（滑动窗口）、超时、错误脱敏。
 * 只给读接口与签名服务用；发布走 CDP，不经过这里。
 * ============================================================================
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { detectRisk } from './risk.js'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

function isPrivateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const p = m.slice(1).map((x) => Number(x))
  if (p.some((n) => n < 0 || n > 255)) return true
  const [a, b] = p
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

function isPrivateIPv6(raw) {
  const host = String(raw ?? '').toLowerCase()
  if (host === '::' || host === '::1') return true
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
  if (mappedDotted) return isPrivateIPv4(mappedDotted[1])
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16)
    const lo = parseInt(mappedHex[2], 16)
    return isPrivateIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
  }
  const first = host.includes(':') ? host.slice(0, host.indexOf(':')) : host
  const n = parseInt(first || '0', 16)
  if (Number.isFinite(n)) {
    if ((n & 0xfe00) === 0xfc00) return true // fc00::/7
    if ((n & 0xffc0) === 0xfe80) return true // fe80::/10
    if ((n & 0xff00) === 0xff00) return true // ff00::/8
  }
  return false
}

/**
 * 出站 URL 安全校验（防 SSRF / 密钥外送）：
 * 只允许 https，拒绝带凭据、本机/内网主机名、回环/私网/链路本地字面 IP。
 * 返回规范化后的 href；校验失败抛出明确错误。
 */
export function validateOutboundUrl(raw, { label = '接口地址' } = {}) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error(`${label}为空`)
  let u
  try {
    u = new URL(s)
  } catch {
    throw new Error(`${label}不是合法 URL`)
  }
  if (u.protocol !== 'https:') throw new Error(`${label}只允许 https://（当前 ${u.protocol}）`)
  if (u.username || u.password) throw new Error(`${label}不能包含用户名或密码`)
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) throw new Error(`${label}缺少主机名`)
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`${label}不允许指向本机或内网主机（${host}）`)
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (bare.includes(':')) {
    if (isPrivateIPv6(bare)) throw new Error(`${label}不允许指向回环/私网/链路本地 IPv6 地址`)
  } else if (/^\d+(?:\.\d+){3}$/.test(bare)) {
    if (isPrivateIPv4(bare)) throw new Error(`${label}不允许指向回环/私网/链路本地 IPv4 地址`)
  }
  return u.href
}

/** 地址字面值是否属于本机/内网/链路本地等不可出站范围（IPv4 与 IPv6） */
export function isPrivateAddress(addr) {
  const bare = String(addr ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!bare) return true
  if (bare.includes(':')) return isPrivateIPv6(bare)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)) return isPrivateIPv4(bare)
  return false
}

function isIpLiteralHost(host) {
  const bare = String(host ?? '').replace(/^\[|\]$/g, '')
  return bare.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)
}

/**
 * DNS 解析层出站校验：在 validateOutboundUrl 的字面检查之后，
 * 把所有解析出的 A/AAAA 地址逐一检查，任一命中本机/内网/链路本地/组播等即拒绝。
 * 注意：校验与实际 fetch 的 DNS 解析之间仍有极小的重绑定窗口（fetch 内部会再解析一次），
 * 需要出站防火墙/代理兜底；此处为纵深防御的一层。
 */
export async function assertOutboundUrlAllowed(raw, { label = '接口地址', dnsLookupImpl = null } = {}) {
  const href = validateOutboundUrl(raw, { label })
  const u = new URL(href)
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (isIpLiteralHost(host)) return href
  const lookupFn = typeof dnsLookupImpl === 'function' ? dnsLookupImpl : dnsLookup
  let addrs
  try {
    addrs = await lookupFn(host, { all: true, verbatim: true })
  } catch (e) {
    const code = e && (e.code || e.message) ? String(e.code || e.message).slice(0, 60) : 'lookup-failed'
    throw new Error(`${label}域名解析失败（${host}，${code}）`)
  }
  const list = Array.isArray(addrs) ? addrs : addrs ? [addrs] : []
  if (!list.length) throw new Error(`${label}域名没有解析结果（${host}）`)
  for (const a of list) {
    const ip = String(a && typeof a === 'object' ? a.address ?? '' : a ?? '').trim().replace(/^\[|\]$/g, '')
    if (!ip) continue
    if (isPrivateAddress(ip)) {
      throw new Error(`${label}域名解析到本机/内网地址（${host} → ${ip}），已拒绝`)
    }
  }
  return href
}

/** 有上限地读取响应文本，避免无界 res.text() 吃光内存 */
export async function readTextLimited(res, maxBytes = MAX_RESPONSE_BYTES) {
  const limit = Math.max(1, Number(maxBytes) || MAX_RESPONSE_BYTES)
  const lenHeader =
    res?.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN
  if (Number.isFinite(lenHeader) && lenHeader > limit) {
    throw new Error(`响应体超过上限（${limit} 字节）`)
  }
  const body = res?.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value))
        total += buf.byteLength
        if (total > limit) {
          try {
            await reader.cancel()
          } catch {
            /* ignore */
          }
          throw new Error(`响应体超过上限（${limit} 字节）`)
        }
        chunks.push(buf)
      }
    } finally {
      try {
        reader.releaseLock?.()
      } catch {
        /* ignore */
      }
    }
    const out = new Uint8Array(total)
    let off = 0
    for (const c of chunks) {
      out.set(c, off)
      off += c.byteLength
    }
    return new TextDecoder().decode(out)
  }
  const text = String((await res.text()) ?? '')
  if (Buffer.byteLength(text, 'utf8') > limit) throw new Error(`响应体超过上限（${limit} 字节）`)
  return text
}

/** 从错误文本里抹掉常见敏感串（key/cookie/token） */
export function scrubError(text) {
  let s = String(text ?? '')
  s = s.replace(/(sk-[A-Za-z0-9_-]{4,})/g, 'sk-***')
  s = s.replace(/(api[_-]?key=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(x-xsrftoken[=:]\s*)[^&\s"']+/gi, '$1***')
  s = s.replace(/(web_session=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
  s = s.replace(/(a1=)[^&\s"']+/gi, '$1***')
  return s
}

/**
 * 滑动窗口限速器。
 * const lim = rateLimiter({ perMinute: 20 })
 * await lim.take()   // 超速时等待
 */
export function rateLimiter({ perMinute = 20, minGapMs = 0, jitterMs = 0 } = {}) {
  const max = Math.max(1, Math.min(600, Math.floor(Number(perMinute) || 20)))
  const gapBase = Math.max(0, Number(minGapMs) || 0)
  const gapJitter = Math.max(0, Number(jitterMs) || 0)
  const hits = []
  let lastAt = 0
  return {
    max,
    async take() {
      // 拟人节奏：两次请求之间至少留出 gapBase + 随机抖动，避免机械连发
      const gap = gapBase + Math.random() * gapJitter
      if (lastAt && gap > 0) {
        const waitGap = lastAt + gap - Date.now()
        if (waitGap > 0) await sleep(waitGap)
      }
      const now = Date.now()
      while (hits.length && now - hits[0] >= 60_000) hits.shift()
      if (hits.length >= max) {
        const waitMs = 60_000 - (now - hits[0]) + 50
        await sleep(Math.max(50, waitMs))
        return this.take()
      }
      lastAt = Date.now()
      hits.push(lastAt)
      return hits.length
    },
  }
}

/**
 * 带超时与限速的 GET JSON。
 * 返回 { status, json, text }；HTTP 非 2xx 不抛错（调用方决定怎么处理），
 * 网络异常抛错但已脱敏；命中风控信号时抛带 risk 标记的错误。
 */
export async function getJson(url, { rate = null, timeoutMs = 15000, headers = {}, fetchImpl = null, dnsLookupImpl = null } = {}) {
  const f = fetchImpl || fetch
  const safeUrl = await assertOutboundUrlAllowed(url, { label: '请求地址', dnsLookupImpl })
  if (rate && typeof rate.take === 'function') await rate.take()
  let res
  try {
    res = await f(safeUrl, {
      method: 'GET',
      headers: { ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）：${scrubError(url)}`)
    }
    throw new Error('网络请求失败：' + scrubError(e?.message ?? e))
  }
  let text = ''
  try {
    text = await readTextLimited(res, MAX_RESPONSE_BYTES)
  } catch (e) {
    throw new Error('响应读取失败：' + scrubError(e?.message ?? e))
  }
  const risk = detectRisk({ status: res.status, body: text })
  if (risk) {
    const err = new Error(`风控信号 ${risk}（HTTP ${res.status}）`)
    err.risk = risk
    err.status = res.status
    throw err
  }
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: res.status, ok: res.ok, json, text: text.slice(0, 4000) }
}

/** POST JSON（给签名服务用）；语义同 getJson */
export async function postJson(url, body, { timeoutMs = 15000, headers = {}, fetchImpl = null, dnsLookupImpl = null } = {}) {
  const f = fetchImpl || fetch
  const safeUrl = await assertOutboundUrlAllowed(url, { label: '请求地址', dnsLookupImpl })
  let res
  try {
    res = await f(safeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body ?? {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`)
    }
    throw new Error('网络请求失败：' + scrubError(e?.message ?? e))
  }
  let text = ''
  try {
    text = await readTextLimited(res, MAX_RESPONSE_BYTES)
  } catch (e) {
    throw new Error('响应读取失败：' + scrubError(e?.message ?? e))
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}：${scrubError(text.slice(0, 200))}`)
  }
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('返回不是合法 JSON：' + scrubError(text.slice(0, 200)))
  }
  return json
}
