// lib/cdp.js
/**
 * CDP 底座：专用 Edge/Chromium 通道 + 页面操作原语。
 *   · 专用调试端口（默认 9347）+ 专用 profile（<dataDir>/edge-profile/）
 *   · 端口被其它浏览器占用时明确报错，不静默换端口
 *   · 发布页必须 fresh 标签页：同域旧页 SPA 会僵（实测记录），发布前先关同域旧页
 *   · 错误一律抛出，不吞；不碰密码/验证码/人脸
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { sleep } from './http.js'

export const PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish'
export const CREATOR_HOME = 'https://creator.xiaohongshu.com'
export const LOGIN_NOTE_URL = 'https://www.xiaohongshu.com'

export class CdpError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = 'CdpError'
    this.detail = detail
  }
}

export class Cdp {
  constructor({ port = 9347, timeout = 15000, fetchImpl = null, shotsDir = '' } = {}) {
    this.port = port
    this.timeout = timeout
    this.fetch = fetchImpl || fetch
    this.shotsDir = shotsDir ? resolve(String(shotsDir)) : ''
    this.ws = null
    this.page = null
    this._id = 0
    this._pending = new Map()
  }

  get base() {
    return `http://127.0.0.1:${this.port}`
  }

  async _http(path, init) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.timeout)
    try {
      const res = await this.fetch(this.base + path, { ...init, signal: ctrl.signal })
      if (!res.ok) throw new CdpError(`HTTP ${res.status} ${path}`)
      return await res.json()
    } finally {
      clearTimeout(timer)
    }
  }

  async version() {
    try {
      return await this._http('/json/version')
    } catch (e) {
      throw new CdpError(`CDP 通道不可达（端口 ${this.port}）：` + (e?.message ?? e))
    }
  }

  async pages() {
    return this._http('/json/list')
  }

  async findPage(match) {
    const list = await this.pages()
    const key = String(match || '')
    return (
      (list || []).find(
        (p) => p.type === 'page' && (String(p.url || '').includes(key) || String(p.title || '').includes(key)),
      ) || null
    )
  }

  async openPage(url) {
    // Chromium 新版 /json/new 需要 PUT
    const res = await this.fetch(`${this.base}/json/new?url=${encodeURIComponent(url)}`, { method: 'PUT' })
    if (!res.ok) throw new CdpError('开新页失败：HTTP ' + res.status)
    return await res.json()
  }

  async closePage(pageId) {
    try {
      await this.fetch(`${this.base}/json/close/${pageId}`)
      return true
    } catch {
      return false
    }
  }

  async navigate(page, url) {
    await this.connect(page)
    await this.send('Page.enable')
    await this.send('Page.navigate', { url })
    await sleep(1500)
    return await this.eval(page, 'location.href')
  }

  async connect(page) {
    if (this.ws && this.page && this.page.id === page.id) return this.ws
    await this.close()
    this.page = page
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new CdpError('CDP 连接超时')), this.timeout)
      ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new CdpError('CDP 连接失败'))
      }
    })
    this.ws = ws
    ws.onmessage = (ev) => {
      let m
      try {
        m = JSON.parse(ev.data)
      } catch {
        return
      }
      if (m.id && this._pending.has(m.id)) {
        const p = this._pending.get(m.id)
        this._pending.delete(m.id)
        if (m.error) p.reject(new CdpError(m.error.message || 'CDP error', m.error))
        else p.resolve(m.result)
      }
    }
    return ws
  }

  send(method, params = {}) {
    if (!this.ws) return Promise.reject(new CdpError('还没连接页面'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new CdpError('CDP 超时：' + method))
      }, this.timeout)
      this._pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(page, expression) {
    await this.connect(page)
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (r && r.exceptionDetails) throw new CdpError('页面脚本抛错', r.exceptionDetails)
    return r?.result?.value
  }

  async shot(page, outPath) {
    const root = this.shotsDir
    if (!root) throw new CdpError('截图目录未配置，拒绝写入')
    const target = resolve(root, String(outPath ?? ''))
    const rel = relative(root, target)
    if (rel === '' || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) {
      throw new CdpError('截图路径越界：只允许写入 dataDir/shots 目录内')
    }
    await this.connect(page)
    await this.send('Page.enable')
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    mkdirSync(root, { recursive: true })
    writeFileSync(target, Buffer.from(r.data, 'base64'))
    return target
  }

  async setFiles(page, selector, files) {
    await this.connect(page)
    await this.send('DOM.enable')
    const doc = await this.send('DOM.getDocument', { depth: -1 })
    const q = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector })
    if (!q || !q.nodeId) throw new CdpError('找不到文件输入框：' + selector)
    await this.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files })
    return true
  }

  async waitFor(page, expression, timeoutMs = 15000, intervalMs = 500) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const ok = await this.eval(page, expression)
      if (ok) return true
      await sleep(intervalMs)
    }
    return false
  }

  async close() {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        /* ignore */
      }
      this.ws = null
      this.page = null
    }
  }
}

// ── 通道管理 ─────────────────────────────────────────────

/** 探测通道是否已就绪（不拉起浏览器） */
export async function channelVersion(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** 找 Edge/Chromium 可执行文件（跨平台候选；可用 XHS_PERCH_BROWSER 覆盖） */
export function findBrowserExecutable() {
  const override = String(process.env.XHS_PERCH_BROWSER ?? '').trim()
  if (override) return override
  const win = process.platform === 'win32'
  const localAppData = process.env.LOCALAPPDATA || ''
  const candidates = win
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        localAppData ? join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ]
      : ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/google-chrome', '/usr/bin/chromium']
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return ''
}

/**
 * 确保专用通道已启动：端口通就直接用；不通就拉起专用 Edge（独立 profile + 调试端口）。
 * 端口被非目标浏览器占用（version 返回但没有 Browser 头）时明确报错。
 * @returns {{launched:boolean, port:number, version:object}}
 */
export async function ensureChannel({ port = 9347, profileDir = '', timeoutMs = 20000 } = {}) {
  let v = await channelVersion(port)
  if (v) {
    if (!String(v.Browser ?? '')) {
      throw new CdpError(`端口 ${port} 已被其它进程占用且不是浏览器调试通道，请换 cdpPort`)
    }
    return { launched: false, port, version: v }
  }
  const exe = findBrowserExecutable()
  if (!exe) throw new CdpError('找不到 Edge/Chromium 可执行文件（可用环境变量 XHS_PERCH_BROWSER 指定）')
  const args = [
    '--remote-debugging-port=' + port,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeSidebarV2',
  ]
  if (profileDir) args.push('--user-data-dir=' + profileDir)
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => {}) // 拉起失败由下面的探测如实报
  child.unref()
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    v = await channelVersion(port)
    if (v) return { launched: true, port, version: v }
    await sleep(500)
  }
  throw new CdpError(`浏览器调试通道起不来（端口 ${port} 不可达，进程已拉起但未就绪）`)
}

// ── 页面原语 ─────────────────────────────────────────────

// ── 视口内滚动（2026-12-20 r3：发布页内部滚动容器会把标题/编辑器滚到视口上方，window.scrollY 仍为 0） ──

function parseProbe(raw) {
  try {
    const o = JSON.parse(String(raw ?? ''))
    return o && typeof o === 'object' ? o : null
  } catch {
    return null
  }
}

/** 只读探针：元素是否存在/可见/在视口内，带 rect/scrollY */
function inViewReadExpr(selector) {
  return `/*xhs:in-view*/(() => {
  const sel = ${JSON.stringify(String(selector))};
  let el = null;
  try { el = document.querySelector(sel); } catch (e) { return JSON.stringify({ status: 'bad-selector', error: String(e && e.message || e) }); }
  if (!el) return JSON.stringify({ status: 'none' });
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  const rect = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
  const inViewport = visible && r.x >= 0 && r.y >= 0 && r.x + r.width <= vw + 1 && r.y + r.height <= vh + 1;
  return JSON.stringify({ status: 'ok', visible, inViewport, rect, viewport: [Math.round(vw), Math.round(vh)], scrollY: Math.round(window.scrollY || 0) });
})()`
}

/** 需要时 scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}) */
function scrollProbeExpr(selector) {
  return `/*xhs:scroll-into-view*/(() => {
  const sel = ${JSON.stringify(String(selector))};
  let el = null;
  try { el = document.querySelector(sel); } catch (e) { return JSON.stringify({ status: 'bad-selector', error: String(e && e.message || e) }); }
  if (!el) return JSON.stringify({ status: 'none' });
  const read = () => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    const rect = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
    const inViewport = visible && r.x >= 0 && r.y >= 0 && r.x + r.width <= vw + 1 && r.y + r.height <= vh + 1;
    return { status: 'ok', visible, inViewport, rect, viewport: [Math.round(vw), Math.round(vh)], scrollY: Math.round(window.scrollY || 0) };
  };
  const info = read();
  if (!info.visible || info.inViewport) return JSON.stringify({ ...info, scrolled: false });
  let scrollError = '';
  try { el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); }
  catch (e) {
    try { el.scrollIntoView(); } catch (e2) { scrollError = String(e2 && e2.message || e2); }
  }
  return JSON.stringify({ ...info, scrolled: true, scrollError });
})()`
}

/**
 * 确保目标元素在视口内：不在视口（如内部滚动容器把元素滚到 rect.y<0）时先 scrollIntoView，
 * 等 waitMs 后重读 rect/可见性。返回 { status, visible, inViewport, rect, viewport, scrollY, scrolled }。
 * status: 'ok' | 'none'（DOM 无此元素） | 'bad-selector' | 'unknown'（探针非 JSON，兼容旧 fake）
 */
export async function ensureInViewport(cdp, page, selector, { waitMs = 180 } = {}) {
  const sel = String(selector ?? '')
  if (!sel) {
    return { selector: sel, status: 'none', scrolled: false, visible: false, inViewport: false, rect: null, viewport: null, scrollY: null }
  }
  let info = parseProbe(await cdp.eval(page, scrollProbeExpr(sel)))
  if (!info) {
    return { selector: sel, status: 'unknown', scrolled: false, visible: null, inViewport: null, rect: null, viewport: null, scrollY: null }
  }
  if (info.status !== 'ok') return { ...info, selector: sel, scrolled: false }
  if (info.scrolled === true) {
    if (waitMs > 0) await sleep(waitMs)
    const again = parseProbe(await cdp.eval(page, inViewReadExpr(sel)))
    if (again && again.status === 'ok') info = { ...again, scrolled: true, scrollError: info.scrollError || '' }
    else if (again && again.status !== 'ok') return { ...again, selector: sel, scrolled: true, scrollError: info.scrollError || '' }
  }
  return { ...info, selector: sel }
}

/** 原生 setter 写 input（React 受控组件要靠原生 setter + input 事件）；写前先确保在视口内 */
export async function fillInput(cdp, page, selector, value) {
  const guard = await ensureInViewport(cdp, page, selector)
  if (guard.status === 'none') throw new Error('找不到输入框：' + selector)
  if (guard.status === 'bad-selector') throw new Error('输入框选择器非法：' + selector + ' → ' + String(guard.error || 'bad-selector'))
  if (guard.status === 'ok' && (guard.visible === false || guard.inViewport === false)) {
    const err = new Error(
      `输入框不在视口内（scrollIntoView 后仍不可用）：${selector}（rect=${JSON.stringify(guard.rect)}; viewport=${JSON.stringify(guard.viewport)}; scrollY=${guard.scrollY}; scrolled=${guard.scrolled === true}）`,
    )
    err.detail = { selector, rect: guard.rect, viewport: guard.viewport, scrollY: guard.scrollY, scrolled: guard.scrolled === true }
    throw err
  }
  const out = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'no-el';
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
    try { d.set.call(el, ${JSON.stringify(String(value))}); } catch { el.value = ${JSON.stringify(String(value))}; }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok:' + (el.value || '').slice(0, 16);
  })()`)
  if (String(out).startsWith('no-el')) throw new Error('找不到输入框：' + selector)
  return out
}

/** contenteditable / 富文本：先确保在视口内，全选旧内容再注入（替换而非追加） */
export async function insertRichText(cdp, page, selector, text) {
  const guard = await ensureInViewport(cdp, page, selector)
  if (guard.status === 'none') throw new Error('找不到编辑器：' + selector)
  if (guard.status === 'bad-selector') throw new Error('编辑器选择器非法：' + selector + ' → ' + String(guard.error || 'bad-selector'))
  if (guard.status === 'ok' && (guard.visible === false || guard.inViewport === false)) {
    const err = new Error(
      `编辑器不在视口内（scrollIntoView 后仍不可用）：${selector}（rect=${JSON.stringify(guard.rect)}; viewport=${JSON.stringify(guard.viewport)}; scrollY=${guard.scrollY}; scrolled=${guard.scrolled === true}）`,
    )
    err.detail = { selector, rect: guard.rect, viewport: guard.viewport, scrollY: guard.scrollY, scrolled: guard.scrolled === true }
    throw err
  }
  const focused = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'no-el';
    el.focus();
    const sel = getSelection(); const r = document.createRange();
    r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
    return document.activeElement === el || el.contains(document.activeElement) ? 'ok' : 'focus-miss';
  })()`)
  if (focused !== 'ok') throw new Error('编辑器聚焦失败：' + selector + ' → ' + focused)
  await cdp.connect(page)
  await cdp.send('Input.insertText', { text: String(text) })
  await sleep(600)
  const len = await cdp.eval(
    page,
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.innerText || '').length : -1 })()`,
  )
  const need = Math.min(20, String(text).length)
  if (!(len >= need)) throw new Error('正文没写进去（长度 ' + len + ' < ' + need + '）')
  return len
}

/** 自定义元素/普通按钮：按文本点（宽度上限防误点容器） */
export async function clickText(cdp, page, text, { maxWidth = 400 } = {}) {
  const out = await cdp.eval(page, `(() => {
    const T = ${JSON.stringify(text)};
    const els = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter(e => {
      const t = (e.innerText || '').trim();
      const r = e.getBoundingClientRect();
      return t === T && r.width > 8 && r.height > 8 && r.width < ${maxWidth};
    });
    const el = els[els.length - 1] || els[0];
    if (!el) return 'none';
    (el.tagName === 'BUTTON' ? el : (el.closest('button') || el)).click();
    return 'clicked';
  })()`)
  if (out !== 'clicked') throw new Error('找不到按钮：' + text)
  await sleep(500)
}

/** 按视口坐标发一次左键真鼠标点击（mouseMoved → mousePressed → mouseReleased） */
export async function mouseClick(cdp, page, x, y) {
  await cdp.connect(page)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
  await sleep(120)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await sleep(90)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  await sleep(400)
}

// ── 发布按钮点击（xhs-publish-btn 是自定义元素，内部 closed shadow 左「暂存离开」右红色「发布」） ──

/** 图文发布键 host 选择器；host 中心落在空白/非发布区，必须点右侧红色「发布」按钮 */
export const PUBLISH_HOST_SELECTOR = 'xhs-publish-btn'
/** 2026-12-20 真机校准：host 内红色「发布」按钮位于 rect 宽 62% / 高 66% 处（实测 rect [222,712,680,90] → 约 643,771） */
export const PUBLISH_HOST_POINT_RATIO = Object.freeze({ x: 0.62, y: 0.66 })

function publishButtonError(code, message, detail = null) {
  const err = new CdpError(message, detail)
  err.code = code
  return err
}

/**
 * 纯函数：计算发布按钮的点击坐标（视口坐标，四舍五入取整）。
 *   · xhs-publish-btn：右侧红色「发布」区域 rect.x + width*0.62, rect.y + height*0.66
 *   · 其他候选（.publishBtn / .publish-btn）：按中心点 0.5/0.5
 * rect 支持 [x,y,width,height] 或 {x,y,width,height}；矩形无效抛 ERR_PUBLISH_BUTTON_RECT。
 * @returns {{selector:string,x:number,y:number,fx:number,fy:number,strategy:string,rect:{x:number,y:number,width:number,height:number}}}
 */
export function publishButtonPoint(selector, rect) {
  const sel = String(selector ?? '')
  let x
  let y
  let width
  let height
  if (Array.isArray(rect)) {
    ;[x, y, width, height] = rect.map((v) => Number(v))
  } else if (rect && typeof rect === 'object') {
    x = Number(rect.x ?? rect.left)
    y = Number(rect.y ?? rect.top)
    width = Number(rect.width)
    height = Number(rect.height)
  }
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw publishButtonError(
      'ERR_PUBLISH_BUTTON_RECT',
      `发布按钮矩形无效（${sel || '?'}）：rect=${JSON.stringify(rect ?? null)}`,
      { selector: sel, rect: rect ?? null, point: null },
    )
  }
  const isHost = sel === PUBLISH_HOST_SELECTOR
  const fx = isHost ? PUBLISH_HOST_POINT_RATIO.x : 0.5
  const fy = isHost ? PUBLISH_HOST_POINT_RATIO.y : 0.5
  return {
    selector: sel,
    x: Math.round(x + width * fx),
    y: Math.round(y + height * fy),
    fx,
    fy,
    strategy: isHost ? 'host-right-lower' : 'center',
    rect: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) },
  }
}

const publishButtonProbeExpr = (selector) => String.raw`/*xhs:publish-button*/(() => {
  const sel = ${JSON.stringify(String(selector))};
  let el = null;
  try { el = document.querySelector(sel); } catch (e) { return JSON.stringify({ status: 'bad-selector', error: String(e && e.message || e) }); }
  if (!el) return JSON.stringify({ status: 'none' });
  const read = () => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled') || el.getAttribute('disabled') === 'true' || el.getAttribute('submit-disabled') === 'true' || el.getAttribute('submit-loading') === 'true' || !!el.querySelector('[disabled]');
    const visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    const rect = { x: r.x, y: r.y, width: r.width, height: r.height };
    const viewport = { width: window.innerWidth || document.documentElement.clientWidth || 0, height: window.innerHeight || document.documentElement.clientHeight || 0 };
    const inViewport = rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= viewport.width + 1 && rect.y + rect.height <= viewport.height + 1;
    return { status: 'ok', visible, disabled, rect, viewport, inViewport };
  };
  let info = read();
  if (!info.visible || info.inViewport) return JSON.stringify(info);
  try {
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
  } catch (e) {
    try { el.scrollIntoView(); } catch (e2) { return JSON.stringify({ ...info, scrolled: false, scrollError: String(e2 && e2.message || e2) }); }
  }
  info = read();
  return JSON.stringify({ ...info, scrolled: true });
})()`

/**
 * 真鼠标点发布按钮（滚动进视口 → 计算坐标 → 校验 → click）。
 *   · xhs-publish-btn：先 scrollIntoView({ behavior:'instant' })（若需要），再点右侧 0.62/0.66 红色「发布」区
 *   · 其他候选：按中心点
 * 找不到/不可见/disabled/不在视口/坐标越界都抛带 code（ERR_PUBLISH_BUTTON_*）与 rect/point 的诊断，不点错区域。
 * @returns {Promise<object>} 实际点击信息 { selector, x, y, fx, fy, strategy, rect, viewport, scrolled }
 */
export async function clickPublishButton(cdp, page, selector) {
  const sel = String(selector ?? '')
  if (!sel) {
    throw publishButtonError('ERR_PUBLISH_BUTTON_MISSING', '发布按钮选择器为空，拒绝点击', {
      selector: sel,
      rect: null,
      point: null,
      viewport: null,
    })
  }
  const parseProbe = (raw) => {
    try {
      return JSON.parse(String(raw ?? ''))
    } catch {
      return null
    }
  }
  let info = parseProbe(await cdp.eval(page, publishButtonProbeExpr(sel)))
  if (!info || info.status === 'none') {
    throw publishButtonError('ERR_PUBLISH_BUTTON_MISSING', `发布按钮不存在：${sel}（rect=null; point=null）`, {
      selector: sel,
      rect: null,
      point: null,
      viewport: null,
    })
  }
  if (info.status === 'bad-selector') {
    throw publishButtonError(
      'ERR_PUBLISH_BUTTON_MISSING',
      `发布按钮选择器非法：${sel}（${info.error || 'bad-selector'}；host rect=null; point=null）`,
      { selector: sel, rect: null, point: null, viewport: null },
    )
  }
  if (info.scrolled === true) {
    await sleep(80)
    const again = parseProbe(await cdp.eval(page, publishButtonProbeExpr(sel)))
    if (again && again.status === 'ok') info = { ...again, scrolled: true }
    else info = again
    if (!info || info.status !== 'ok') {
      throw publishButtonError('ERR_PUBLISH_BUTTON_MISSING', `发布按钮滚动后消失：${sel}（host rect=null; point=null）`, {
        selector: sel,
        rect: null,
        point: null,
        viewport: null,
      })
    }
  }
  const rect = info.rect || null
  const viewport = info.viewport || null
  const rectText = rect
    ? `[${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}]`
    : 'null'
  const vpText = viewport ? `${Math.round(viewport.width)}x${Math.round(viewport.height)}` : 'null'
  if (!info.visible) {
    throw publishButtonError(
      'ERR_PUBLISH_BUTTON_INVISIBLE',
      `发布按钮不可见：${sel}（host rect=${rectText}; point=null; viewport=${vpText}）`,
      { selector: sel, rect, point: null, viewport },
    )
  }
  if (info.disabled) {
    throw publishButtonError(
      'ERR_PUBLISH_BUTTON_DISABLED',
      `发布按钮不可点（disabled）：${sel}（host rect=${rectText}; point=null; viewport=${vpText}）`,
      { selector: sel, rect, point: null, viewport },
    )
  }
  const point = publishButtonPoint(sel, rect)
  const pt = { x: point.x, y: point.y }
  if (!viewport || !(Number(viewport.width) > 0) || !(Number(viewport.height) > 0)) {
    throw publishButtonError(
      'ERR_PUBLISH_BUTTON_OUT_OF_BOUNDS',
      `无法校验发布按钮坐标（视口尺寸无效）：${sel}（host rect=${rectText}; point=${JSON.stringify(pt)}; viewport=${vpText}）`,
      { selector: sel, rect, point: pt, viewport },
    )
  }
  if (!info.inViewport) {
    throw publishButtonError(
      'ERR_PUBLISH_BUTTON_OFFSCREEN',
      `发布按钮不在视口内（滚动后仍越出视口）：${sel}（host rect=${rectText}; point=${JSON.stringify(pt)}; viewport=${vpText}）`,
      { selector: sel, rect, point: pt, viewport },
    )
  }
  const vw = Number(viewport.width)
  const vh = Number(viewport.height)
  if (pt.x < 0 || pt.y < 0 || pt.x >= vw || pt.y >= vh) {
    throw publishButtonError(
      'ERR_PUBLISH_BUTTON_OUT_OF_BOUNDS',
      `发布按钮点击坐标越界：${sel}（host rect=${rectText}; point=${JSON.stringify(pt)}; viewport=${vpText}）`,
      { selector: sel, rect, point: pt, viewport },
    )
  }
  await mouseClick(cdp, page, pt.x, pt.y)
  return {
    selector: sel,
    x: pt.x,
    y: pt.y,
    fx: point.fx,
    fy: point.fy,
    strategy: point.strategy,
    rect: point.rect,
    viewport: { width: Math.round(vw), height: Math.round(vh) },
    scrolled: info.scrolled === true,
  }
}

/**
 * 真鼠标点：自定义元素（如发布键 XHS-PUBLISH-BTN）对 .click() 无反应，
 * 必须按 rect 走 Input.dispatchMouseEvent。（通用原语按中心点；发布键走 clickPublishButton）
 */
export async function realClick(cdp, page, selector) {
  const rect = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'none';
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return 'invisible';
    if (r.x < 0 || r.y < 0) return 'offscreen';
    return JSON.stringify([Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]);
  })()`)
  if (rect === 'none' || rect === 'invisible' || rect === 'offscreen') {
    throw new Error('点不到元素：' + selector + ' → ' + rect)
  }
  const [x, y] = JSON.parse(rect)
  await mouseClick(cdp, page, x, y)
}

/**
 * 按 selector + 精确文本找可见元素，按 rect 真鼠标点。
 * 用于创作者中心的 .creator-tab（页面上有隐藏的重复节点，必须过滤可见且在视口内）。
 * @returns {Promise<boolean>} 找到并点击返回 true；找不到返回 false（不抛错，由调用方决定报错）
 */
export async function clickVisibleText(cdp, page, selector, text) {
  const rect = await cdp.eval(page, `(() => {
    const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const el = els.find(e => {
      const t = ((e.innerText || e.textContent || '') + '').trim();
      if (t !== ${JSON.stringify(String(text))}) return false;
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    });
    if (!el) return 'none';
    const r = el.getBoundingClientRect();
    return JSON.stringify([Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]);
  })()`)
  if (rect === 'none') return false
  const [x, y] = JSON.parse(rect)
  await mouseClick(cdp, page, x, y)
  return true
}

/**
 * 挂附件：三条路自动降级
 *   0) 页面里已有 input[type=file] → DOM.setFileInputFiles 直接灌路径
 *   1) 触发上传入口 + Page.fileChooserOpened 拦截 → 按 backendNodeId 灌
 *   2) 兜底：再试一次 DOM input（系统对话框 UIA 路径不跨平台，不实现，失败如实报）
 * selector 可指定文件输入框范围；多个 input 时优先挑 accept 含图片类型的那个。
 */
export async function attachFiles(cdp, page, triggerExpr, files, { selector = 'input[type="file"]' } = {}) {
  await cdp.connect(page)
  await cdp.send('Page.enable')
  await cdp.send('DOM.enable')

  const setDomInput = async () => {
    const list = JSON.parse(
      (await cdp.eval(
        page,
        `JSON.stringify([...document.querySelectorAll(${JSON.stringify(selector)})].map(e => ({ accept: e.accept || '', multiple: e.multiple === true })))`,
      )) || '[]',
    )
    if (!list.length) return false
    const pick = list.findIndex((x) => /\.jpg|\.jpeg|\.png|image/i.test(String(x.accept || '')))
    const idx = pick >= 0 ? pick : 0
    const doc = await cdp.send('DOM.getDocument', { depth: -1 })
    const nodes = await cdp.send('DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector })
    const nodeId = (nodes.nodeIds || [])[idx]
    if (!nodeId) return false
    await cdp.send('DOM.setFileInputFiles', { nodeId, files })
    await sleep(800)
    return true
  }

  if (await setDomInput()) return files.length

  let chooser = null
  const prevOnMessage = cdp.ws.onmessage
  cdp.ws.onmessage = (ev2) => {
    try {
      const m = JSON.parse(ev2.data)
      if (m.method === 'Page.fileChooserOpened') chooser = m.params
    } catch {
      /* ignore */
    }
    prevOnMessage(ev2)
  }
  await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true })
  try {
    await cdp.eval(page, triggerExpr)
    const started = Date.now()
    while (!chooser && Date.now() - started < 5000) {
      if (await cdp.eval(page, `document.querySelectorAll(${JSON.stringify(selector)}).length > 0`)) break
      await sleep(300)
    }
    if (chooser?.backendNodeId) {
      await cdp.send('DOM.setFileInputFiles', { backendNodeId: chooser.backendNodeId, files })
      await sleep(1500)
      return files.length
    }
  } finally {
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
    cdp.ws.onmessage = prevOnMessage
  }
  if (await setDomInput()) return files.length

  throw new Error('挂附件失败：DOM 无 file input、文件选择框拦截也没触发')
}

/**
 * 打开发布页：必须 fresh 标签页——关掉同域旧页再开新页。
 * （实测记录：长期复用的标签页 setFiles 后上传不触发，SPA 会僵。）
 */
export async function gotoPublishFresh(cdp, url = PUBLISH_URL) {
  const host = new URL(url).host
  const pages = await cdp.pages()
  for (const p of (pages || []).filter((x) => x.type === 'page' && String(x.url || '').includes(host))) {
    await cdp.closePage(p.id)
  }
  await sleep(900)
  const page = await cdp.openPage(url)
  await sleep(1000)
  await cdp.connect(page)
  await cdp.send('Page.enable')
  await cdp.send('Page.navigate', { url })
  await sleep(1500)
  return page
}
