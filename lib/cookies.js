// lib/cookies.js
/**
 * 登录态探针（纯逻辑 + CDP 读取）：
 *   · cookie 名 web_session、域 xiaohongshu.com（含子域）存在 → login:true
 *   · 只判断存在与过期时间，绝不读取/回显 cookie 值
 *   · 记录 in→out 跳变（上次登录、这次未登录时写一条事件）
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { appendJsonl, readJsonl } from './runlog.js'
import { join } from 'node:path'

export const LOGIN_COOKIE = 'web_session'
export const LOGIN_DOMAIN = 'xiaohongshu.com'
export const LOGIN_STATE_FILE = 'login-state.json'
export const LOGIN_LOG_MAX = 100

/**
 * 纯函数：从一份 cookie 列表（CDP Storage.getCookies 形状）判断登录态。
 * 列表里只允许出现 name/domain/expires 等元信息，调用方不得塞值进来。
 */
export function judgeCookieList(cookies = [], { now = Date.now() } = {}) {
  const list = Array.isArray(cookies) ? cookies : []
  const hit = list.find(
    (c) =>
      c &&
      String(c.name) === LOGIN_COOKIE &&
      String(c.domain ?? '').endsWith(LOGIN_DOMAIN),
  )
  if (!hit) return { login: false, cookiePresent: false, reason: '未找到登录 cookie（web_session）' }
  const exp = Number(hit.expires)
  if (Number.isFinite(exp) && exp > 0 && exp <= now / 1000) {
    return { login: false, cookiePresent: true, reason: '登录 cookie 已过期' }
  }
  return { login: true, cookiePresent: true, reason: '' }
}

/** 从 CDP 读 cookie 列表（Storage.getCookies，只取元信息） */
export async function probeCookies(cdp, page) {
  await cdp.connect(page)
  const r = await cdp.send('Storage.getCookies', {})
  const all = Array.isArray(r?.cookies) ? r.cookies : []
  // 只保留元信息字段，cookie 值绝不外传
  return all.map((c) => ({
    name: String(c.name ?? ''),
    domain: String(c.domain ?? ''),
    expires: Number(c.expires) || -1,
  }))
}

/** 记录 in→out 跳变（上次 in、这次 out 时写一条；返回是否写了） */
export async function recordLoginTransition(dataDir, login) {
  const dir = String(dataDir ?? '')
  if (!dir) return false
  let prev = null
  try {
    const raw = await readFile(join(dir, LOGIN_STATE_FILE), 'utf8')
    const j = JSON.parse(raw)
    prev = j && typeof j === 'object' ? j : null
  } catch {
    prev = null
  }
  const prevLogin = prev ? prev.login === true : null
  const text = JSON.stringify({ login: !!login, at: new Date().toISOString() }, null, 2)
  JSON.parse(text)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOGIN_STATE_FILE), text, 'utf8')
  if (prevLogin === true && login === false) {
    await appendJsonl(join(dir, 'login-log.jsonl'), {
      ts: new Date().toISOString(),
      type: 'logout',
      note: '上次登录、这次未登录（cookie 失效或登出）',
    }, LOGIN_LOG_MAX)
    return true
  }
  return false
}

/** 读登录跳变日志（最新在前） */
export async function readLoginLog(dataDir, { limit = 10 } = {}) {
  return readJsonl(join(String(dataDir ?? ''), 'login-log.jsonl'), { limit })
}
