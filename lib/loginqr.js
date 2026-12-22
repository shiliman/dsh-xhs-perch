/**
 * 面板内扫码登录（二维码截取）——对照 zhihu-tide 的做法：
 * 连接专用 Edge 里的小红书登录页（www.xiaohongshu.com/login），用 CDP
 * Page.captureScreenshot 按二维码 img/.qrcode 的位置裁剪出 PNG，交给面板显示。
 *
 * 纪律：
 *   · 只读截图；不扫码、不代填、不替用户确认登录、不写任何小红书数据；
 *   · 不读取/不回显 cookie 值，错误消息脱敏；
 *   · 找不到二维码 / 页面没加载 / 截图失败一律明确返回 { ok:false, error }，不用空图冒充成功；
 *   · deps 可注入（测试用假 Cdp / 假 sleep），不联网也能单测。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { Cdp } from './cdp.js'
import { sleep } from './http.js'

export const LOGIN_URL = 'https://www.xiaohongshu.com/login'
export const DEFAULT_WAIT_MS = 15_000
export const DEFAULT_POLL_MS = 400
/** 二维码截图四周留白（CSS px）：包含静区，别把码边缘裁掉 */
export const QR_PAD = 12
/** 截图超时参考值（ms）；窗口最小化时 fromSurface 会卡住，恢复窗口后通常 <200ms */
export const CAPTURE_TIMEOUT_MS = 8_000
/** 固定截图用的布局视口：不依赖用户把 Edge 窗口拖多大/页面缩放多少 */
export const CAPTURE_VIEWPORT = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }

const TEXT_LIMIT = 900

/**
 * 页面内探测二维码元素的脚本（只读 DOM）。
 * 小红书 www 登录页默认显示扫码登录：img.qrcode-img（128×128）包在 .qrcode 容器里。
 * 返回 { found, x, y, width, height, text, url, ready }，坐标是当前视口 CSS 像素。
 */
const QR_PROBE_EXPR = `(() => {
  const state = { ready: document.readyState, url: String(location.href) };
  const pageText = () => (document.body ? String(document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, ${TEXT_LIMIT}) : '');
  const txt = pageText();
  // 小红书登录页二维码过期时会盖一层 .status-desc.refresh（「点击刷新」），此时截图会截到过期遮罩，绝不能当新码返回
  const expired = /二维码已?过期|二维码已?失效/.test(txt) || !!document.querySelector('.qrcode .status-desc.refresh');
  if (expired) return { ...state, found: false, expired: true, text: txt };
  let el = document.querySelector('img.qrcode-img') || document.querySelector('.qrcode img') || document.querySelector('.qrcode canvas');
  if (!el) el = document.querySelector('.qrcode');
  if (!el) return { ...state, found: false, text: txt };
  if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth < 24)) {
    return { ...state, found: false, loading: true, text: txt };
  }
  let b = el.getBoundingClientRect();
  if (b.width < 24 || b.height < 24) return { ...state, found: false, tiny: true, text: txt };
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
  b = el.getBoundingClientRect();
  if (b.width < 24 || b.height < 24) return { ...state, found: false, tiny: true, text: txt };
  // 小红书 www 登录页的二维码是 data:image/png;base64 的 img：优先直接取图，绕开截屏超时与遮罩
  const rawSrc = el.tagName === 'IMG' ? String(el.currentSrc || el.src || '') : '';
  const imgSrc = /^data:image\\/png;base64,/i.test(rawSrc) ? rawSrc : '';
  return { ...state, found: true, x: b.left, y: b.top, width: b.width, height: b.height, imgSrc, text: txt };
})()`

/** 二维码过期时点击页面上的「点击刷新」（只读操作之外的唯一动作：触发平台自己的刷新，不代填不登录） */
const CLICK_QR_REFRESH_EXPR = `(() => {
  const txt = String(document.body && document.body.innerText || '');
  const hasOverlay = /二维码已?过期|二维码已?失效/.test(txt) || !!document.querySelector('.qrcode .status-desc.refresh');
  if (!hasOverlay) return false;
  const el = document.querySelector('.qrcode .status-desc.refresh')
    || [...document.querySelectorAll('div,span,button,a')].find((e) => /点击刷新/.test(String(e.innerText || '')));
  if (!el) return false;
  try { el.click(); } catch (e) {
    try { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); } catch (e2) { /* ignore */ }
  }
  return true;
})()`

/** 脱敏错误消息（不泄露 cookie / token） */
function scrub(e) {
  let m = e && e.message ? String(e.message) : String(e || '未知错误')
  m = m.replace(/(web_session|a1|webId|gid|cookie|token)\s*[=:]\s*[^;\s,]+/gi, '$1=***')
  m = m.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
  m = m.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
  return m.slice(0, 240)
}

/** 目标是不是小红书登录页（只认 www.xiaohongshu.com/login，避免把创作者中心短信页误当扫码页） */
export function isLoginTarget(target) {
  const u = String((target && target.url) || '')
  try {
    const x = new URL(u)
    const h = x.hostname.toLowerCase()
    return (h === 'www.xiaohongshu.com' || h === 'xiaohongshu.com') && /^\/(login|signin)\b/i.test(x.pathname)
  } catch {
    return false
  }
}

/** 从目标列表里找登录页（优先已打开的 www 登录页） */
export function findLoginTarget(targets) {
  if (!Array.isArray(targets)) return null
  return targets.find((t) => t && isLoginTarget(t)) || null
}

/** 校验 PNG magic（89 50 4E 47 0D 0A 1A 0A） */
export function isPngBuffer(buf) {
  if (!buf || buf.length < 8) return false
  return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
}

/** 从页面文字里识别扫码状态提示；识别不到返回空串（不编造） */
export function detectPageHint(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const m = s.match(/已扫码[^。；;]{0,24}|请在手机上?确认[^。；;]{0,16}|扫码成功[^。；;]{0,16}|登录成功[^。；;]{0,12}|二维码已?(?:失效|过期)[^。；;]{0,12}|二维码已?被扫[^。；;]{0,12}/)
  return m ? m[0].trim().slice(0, 48) : ''
}

/**
 * 轮询页面直到二维码出现（或超时）。
 * 返回探测结果（found:true 带坐标与文字；超时 found:false + error）。
 */
export async function waitQrRect(cdp, page, opts = {}) {
  if (!cdp || typeof cdp.eval !== 'function') {
    return { found: false, error: 'CDP 会话不可用' }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_MS
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const sleepImpl = opts.sleepImpl || sleep
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
  let last = null
  let lastErr = ''
  let lastRefreshAt = 0
  let lastReloadAt = 0
  for (;;) {
    try {
      const r = await cdp.eval(page, QR_PROBE_EXPR)
      last = r && typeof r === 'object' ? r : null
      if (last && last.found) return last
      // 过期遮罩出现时自动点页面上的「点击刷新」；点不到/多次无效则重载登录页，保证面板拿到的是新码
      if (last && last.expired && Date.now() - lastRefreshAt > 2500) {
        lastRefreshAt = Date.now()
        let clicked = false
        try { clicked = await cdp.eval(page, CLICK_QR_REFRESH_EXPR) } catch { /* ignore */ }
        if (!clicked && typeof cdp.send === 'function' && Date.now() - lastReloadAt > 5000) {
          lastReloadAt = Date.now()
          try { await cdp.send('Page.reload') } catch { /* ignore */ }
        }
      }
    } catch (e) {
      lastErr = scrub(e)
    }
    if (Date.now() >= deadline) break
    await sleepImpl(pollMs)
  }
  if (last) return { ...last, found: false, ...(lastErr ? { error: lastErr } : {}) }
  return { found: false, ...(lastErr ? { error: lastErr } : {}) }
}

/**
 * 从一条已连接的 CDP 会话截取二维码。
 * @returns {Promise<{ok:true, qr:string, qrHash:string, width:number, height:number, hint:string}|{ok:false, error:string}>}
 */
export async function captureQrFromCdp(cdp, page, opts = {}) {
  if (!cdp || typeof cdp.eval !== 'function' || typeof cdp.send !== 'function') {
    return { ok: false, error: 'CDP 会话不可用' }
  }
  const sleepImpl = opts.sleepImpl || sleep
  const state = { override: false, wasMinimized: false, windowId: null }

  // 最小化/被拖得很小/页面缩放都不该影响截图：
  //   - 最小化时 fromSurface 截图会卡住 → 先恢复到 normal
  //   - 固定一个 1280×900 的布局视口，二维码就总在可截范围内
  const targetId = opts.targetId || (page && page.id) || null
  if (targetId != null && typeof cdp.send === 'function') {
    try {
      const w = await cdp.send('Browser.getWindowForTarget', { targetId })
      if (w && w.windowId != null) {
        state.windowId = w.windowId
        if (w.bounds && w.bounds.windowState === 'minimized') {
          state.wasMinimized = true
          await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } })
          await sleepImpl(350)
        }
      }
    } catch { /* 非浏览器目标或不支持 Browser 域：继续试 */ }
  }
  // 后台标签页/未激活窗口截图可能超时：先置前再截（只影响专用 Edge 登录窗口）
  try {
    await cdp.send('Page.bringToFront')
    await sleepImpl(150)
  } catch { /* 不支持/失败则继续，后面如实报错 */ }
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...CAPTURE_VIEWPORT })
    state.override = true
    await sleepImpl(200)
  } catch { /* 不支持模拟视口：继续用现有视口 */ }

  try {
    // 0) 二维码已过期（页面有「点击刷新」遮罩）时先点刷新；点不到再重载登录页，避免把过期遮罩当新码截走
    let first = null
    try {
      first = await cdp.eval(page, QR_PROBE_EXPR)
    } catch { /* 首次探测失败交给 waitQrRect 重试 */ }
    if (first && first.expired) {
      let clicked = false
      try {
        clicked = await cdp.eval(page, CLICK_QR_REFRESH_EXPR)
      } catch { /* ignore */ }
      if (clicked) {
        await sleepImpl(1500)
      } else {
        try { await cdp.send('Page.reload') } catch { /* ignore */ }
        await sleepImpl(3000)
      }
    }
    const rect = await waitQrRect(cdp, page, opts)
    if (!rect || !rect.found) {
      if (rect && rect.error) return { ok: false, error: '读取登录页失败：' + scrub({ message: rect.error }) }
      if (rect && rect.expired) return { ok: false, error: '登录二维码已过期，页面「点击刷新」未生效（请重新点扫码登录）' }
      return { ok: false, error: '没等到登录二维码（页面未加载完成或已改版）' }
    }
    // 1) 优先直接使用页面 img 的 data:image/png;base64 二维码（不截屏，最少干扰；测试里没有 imgSrc 时走截图）
    if (typeof rect.imgSrc === 'string' && /^data:image\/png;base64,/i.test(rect.imgSrc)) {
      const b64 = rect.imgSrc.slice(rect.imgSrc.indexOf(',') + 1)
      let buf = null
      try { buf = Buffer.from(b64, 'base64') } catch { buf = null }
      if (buf && isPngBuffer(buf)) {
        return {
          ok: true,
          qr: rect.imgSrc,
          qrHash: createHash('sha1').update(buf).digest('hex').slice(0, 16),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          hint: detectPageHint(rect.text),
        }
      }
    }
    const pad = Number.isFinite(Number(opts.padding)) ? Math.max(0, Number(opts.padding)) : QR_PAD
    const clip = {
      x: Math.max(0, Math.round(rect.x - pad)),
      y: Math.max(0, Math.round(rect.y - pad)),
      width: Math.round(rect.width + pad * 2),
      height: Math.round(rect.height + pad * 2),
      scale: 2,
    }
    let shot
    try {
      shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip, fromSurface: true })
    } catch (e) {
      return { ok: false, error: '截取登录二维码失败：' + scrub(e) }
    }
    const data = shot && typeof shot.data === 'string' ? shot.data : ''
    if (!data) return { ok: false, error: '截取登录二维码失败：截图返回为空' }
    const buf = Buffer.from(data, 'base64')
    if (!isPngBuffer(buf)) return { ok: false, error: '截取登录二维码失败：截图不是合法 PNG' }
    return {
      ok: true,
      qr: 'data:image/png;base64,' + data,
      qrHash: createHash('sha1').update(buf).digest('hex').slice(0, 16),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      hint: detectPageHint(rect.text),
    }
  } finally {
    if (state.override) {
      try { await cdp.send('Emulation.clearDeviceMetricsOverride', {}) } catch { /* ignore */ }
    }
    if (state.wasMinimized && state.windowId != null) {
      try { await cdp.send('Browser.setWindowBounds', { windowId: state.windowId, bounds: { windowState: 'minimized' } }) } catch { /* ignore */ }
    }
  }
}

/** 新建一个 Cdp 实例（测试可注入 deps.cdpFactory） */
function makeCdp(port, deps = {}) {
  const factory = deps.cdpFactory || ((o) => new Cdp(o))
  return factory({ port, timeout: deps.cdpTimeoutMs || 12_000 })
}

/**
 * 确保小红书登录页已打开，并等到二维码出现。
 * - 复用已打开的 www.xiaohongshu.com/login 标签页；没有才开新页并导航；
 * - 不在这里拉起 Edge 通道（调用方先 ensureChannel / ensureCdp）；
 * - 等待加载/二维码超时明确返回 ok:false。
 */
export async function ensureLoginPage({ port = 9347, deps = {} } = {}) {
  const sleepImpl = deps.sleepImpl || sleep
  const timeoutMs = deps.timeoutMs ?? DEFAULT_WAIT_MS
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS
  let cdp
  try {
    cdp = makeCdp(port, deps)
    let targets
    try {
      targets = await cdp.pages()
    } catch (e) {
      return { ok: false, error: '读取专用 Edge 页面失败：' + scrub(e), port }
    }
    let target = findLoginTarget(targets)
    const reused = Boolean(target)
    if (!target) {
      try {
        target = await cdp.openPage(LOGIN_URL)
      } catch (e) {
        return { ok: false, error: '打开小红书登录页失败：' + scrub(e), port }
      }
      if (!target || !target.webSocketDebuggerUrl) {
        return { ok: false, error: '打开小红书登录页失败：没拿到页面目标', port }
      }
      try {
        await cdp.connect(target)
        await cdp.send('Page.enable')
        await cdp.send('Page.navigate', { url: LOGIN_URL })
      } catch (e) {
        return { ok: false, error: '打开小红书登录页失败：' + scrub(e), port, target, reused }
      }
    } else {
      try {
        await cdp.connect(target)
      } catch (e) {
        return { ok: false, error: '连接小红书登录页失败：' + scrub(e), port, target, reused }
      }
    }
    const r = await waitQrRect(cdp, target, { timeoutMs, pollMs, sleepImpl })
    if (!r || !r.found) {
      const why = r && r.error ? ('：' + scrub({ message: r.error })) : ''
      const why2 = r && r.loading ? '（二维码图片还在加载）' : ''
      return {
        ok: false,
        error: '登录页已打开但没等到二维码（页面可能未加载完成或已改版）' + why2 + why,
        port,
        target,
        reused,
      }
    }
    return { ok: true, port, target, reused }
  } catch (e) {
    return { ok: false, error: '打开或读取小红书登录页失败：' + scrub(e), port }
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      try { await cdp.close() } catch { /* ignore */ }
    }
  }
}

/**
 * 确保登录页并截取当前二维码。
 * 传入已有 target 时只连它截图（轮询/刷新路径用，不新开标签页也不拉起 Edge）。
 * @returns {Promise<{ok:true, qr:string, qrHash:string, width:number, height:number, hint:string, port:number, reused:boolean}|{ok:false, error:string}>}
 */
export async function captureLoginQr({ port = 9347, deps = {}, target = null } = {}) {
  let t = target
  let reused = Boolean(target)
  if (!t) {
    const ensured = await ensureLoginPage({ port, deps })
    if (!ensured.ok) return ensured
    t = ensured.target
    reused = ensured.reused
  }
  let cdp
  try {
    cdp = makeCdp(port, deps)
    await cdp.connect(t)
    const cap = await captureQrFromCdp(cdp, t, {
      timeoutMs: deps.timeoutMs,
      pollMs: deps.pollMs,
      sleepImpl: deps.sleepImpl,
      targetId: t && t.id,
    })
    if (!cap.ok) return { ...cap, port }
    return { ...cap, port, reused }
  } catch (e) {
    return { ok: false, error: '连接小红书登录页失败：' + scrub(e), port }
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      try { await cdp.close() } catch { /* ignore */ }
    }
  }
}

/**
 * 打开（或复用）小红书登录页，不等待二维码。
 * 给面板「打开登录页」兜底入口用；扫码请用 captureLoginQr / 面板「扫码登录」。
 */
export async function openLoginPage({ port = 9347, deps = {} } = {}) {
  let cdp
  try {
    cdp = makeCdp(port, deps)
    const targets = await cdp.pages()
    let target = findLoginTarget(targets)
    const reused = Boolean(target)
    if (!target) {
      target = await cdp.openPage(LOGIN_URL)
      if (!target || !target.webSocketDebuggerUrl) return { ok: false, error: '打开小红书登录页失败：没拿到页面目标', port }
      await cdp.connect(target)
      await cdp.send('Page.enable')
      await cdp.send('Page.navigate', { url: LOGIN_URL })
    }
    return {
      ok: true,
      opened: true,
      reused,
      port,
      url: LOGIN_URL,
      targetId: target && target.id ? target.id : '',
    }
  } catch (e) {
    return { ok: false, error: '打开小红书登录页失败：' + scrub(e), port }
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      try { await cdp.close() } catch { /* ignore */ }
    }
  }
}
