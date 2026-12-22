// lib/publish.js
/**
 * 图文笔记发布（L3）：
 *   · 校验：标题 ≤20 字（超长报错，绝不静默截断）、正文必填 ≤1000 字、图 1–18 张
 *   · 三重闸门：dry 默认 true；真实写需 dry:false + confirm:true + allowWrites:true
 *     再过风控冷却（不联网）、单飞锁（调用方）、每日额度
 *   · 流程（CDP）：
 *       fresh 标签页打开发布页（默认落在「上传视频」tab）→ 真鼠标点可见的「上传图文」tab
 *       → 等图片上传入口（input.upload-input[type=file][accept*=".jpg"] / 「上传图片」按钮）
 *       → 挂图（≤18 张，DOM.setFileInputFiles 三路降级）→ 等编辑器（60s，标题 input / tiptap 编辑器）
 *       → 关引导弹窗 → 填标题前若标题不在视口先 scrollIntoView(center/nearest/instant) 等 180ms 重读
 *         并回读核对 → 重新读诊断，编辑器不在视口先 scrollIntoView 再填正文 → 检查风控/登录/上传失败
 *       → 等发布键可见且非 disabled → 按 rect 真鼠标点发布 → 等成功判据（/publish/success、
 *         published=true、页面文案「发布成功」等）
 *   · 发布键点击（2026-12-20 真机校准）：xhs-publish-btn 是自定义元素（closed shadow 内左侧
 *     「暂存离开」、右侧红色「发布」），host 中心落在空白/非发布区；必须滚动进视口后按
 *     rect.x + width*0.62、rect.y + height*0.66 真鼠标点右侧红色「发布」（实测 rect
 *     [222,712,680,90] → 约 643,771，立即跳转 /publish/success「发布成功」）。
 *     其他候选 .publishBtn / .publish-btn 仍按中心点。
 *   · 状态语义：PUBLISH_STATUS='verified' / PUBLISH_IMAGE_CALIBRATED=true 指「真实提交成功已
 *     真机校准」；成功页只是审核中，不等于公开可见，故成功返回 verified:false（公开可见保守）、
 *     unverified:false、calibrated:true、submitted:true、stage:'submitted-review'，需人工核对。
 *   · 真机证据（2026-12-20，专用 Edge 9347，已登录）：
 *       ① 发布页 tabs：.creator-tab ×4（上传视频/上传图文/写长文/发播客），默认激活「上传视频」；
 *         切到「上传图文」后存在 input.upload-input[type=file][multiple][accept=".jpg,.jpeg,.png,.webp"]、
 *         「上传图片」按钮（button.upload-button），提示图片 ≤32MB（插件仍限 ≤20MB）。
 *       ② 真实发布一条图文（标题「夜里的风有点凉」，正文 48 字，1 张图）：点 xhs-publish-btn
 *         右侧 0.62/0.66 坐标 → 跳转 /publish/success?source&bind_status=not_bind…，
 *         页面文案「发布成功 3 秒后将返回发布页 立即返回」。
 * ============================================================================
 */
import {
  gotoPublishFresh,
  fillInput,
  insertRichText,
  clickVisibleText,
  attachFiles,
  clickPublishButton,
  publishButtonPoint,
  ensureInViewport,
} from './cdp.js'

export { publishButtonPoint }

import { sleep } from './http.js'
import { lstat, realpath, open } from 'node:fs/promises'
import { resolve, relative, isAbsolute, sep, extname } from 'node:path'

export const TITLE_MAX = 20
export const BODY_MAX = 1000
export const IMAGES_MIN = 1
export const IMAGES_MAX = 18
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const VIDEO_NOTE_STATUS = 'not-implemented'

/** 2026-12-20 只读真机 DOM 校准：上传入口 accept 仅 .jpg/.jpeg/.png/.webp（平台提示不支持 gif/live） */
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']
const VIDEO_EXT = ['.mp4', '.mov', '.m4v', '.avi', '.webm']
export const PLATFORM_IMAGE_EXT = Object.freeze(['.jpg', '.jpeg', '.png', '.webp'])
/**
 * 2026-12-20 真机校准：真实图文发布已走通到提交成功（审核中）。
 * PUBLISH_STATUS='verified' 指「真实提交成功」已真机验证；仍不代表公开可见（返回 verified:false）。
 */
export const PUBLISH_IMAGE_CALIBRATED = true
export const PUBLISH_STATUS = 'verified'

/** 选择器清单（真机证据：上传入口 + 发布键 xhs-publish-btn 右侧 0.62/0.66 点击） */
export const PUBLISH_SELECTORS = Object.freeze({
  tab: '.creator-tab',
  imageTabText: '上传图文',
  fileInput: 'input[type="file"]',
  uploadBtnText: '上传图片',
  title: [
    'input[placeholder*="填写标题"]',
    'textarea[placeholder*="填写标题"]',
    'input[placeholder*="标题"]',
    'textarea[placeholder*="标题"]',
  ],
  editor: ['.tiptap.ProseMirror', '.ProseMirror[contenteditable="true"]', '[contenteditable="true"]'],
  publish: ['xhs-publish-btn', '.publishBtn', '.publish-btn'],
})

export class PublishError extends Error {
  constructor(message, code = 'ERR_PUBLISH', detail = null) {
    super(message)
    this.name = 'PublishError'
    this.code = code
    if (detail !== null) this.detail = detail
  }
}

const UPLOAD_TRIGGER_EXPR = `/*xhs:upload-trigger*/(() => {
  const btn = [...document.querySelectorAll('button, [role="button"]')].find(e => {
    const t = ((e.innerText || e.textContent || '') + '').trim();
    const r = e.getBoundingClientRect();
    return t === '上传图片' && r.width > 0 && r.height > 0;
  });
  if (btn) btn.click();
  return btn ? 'ok' : 'none';
})()`

const DIAG_EXPR = String.raw`/*xhs:diag*/(() => {
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const textOf = (el) => ((el.innerText || el.textContent || '') + '').trim().replace(/\s+/g, ' ');
  const bodyText = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').trim();
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  // 2026-12-20 r3：区分「DOM 不存在」与「DOM 存在但被内部滚动容器滚出视口（rect.y<0）」
  const probeTarget = (sels) => {
    const items = [];
    for (const s of sels) {
      let el = null;
      try { el = document.querySelector(s); } catch (e) { el = null; }
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      const legacyVis = visible && r.x >= 0 && r.y >= 0; // 旧语义：左上角在视口内
      const inViewport = visible && r.x >= 0 && r.y >= 0 && r.x + r.width <= vw + 1 && r.y + r.height <= vh + 1;
      items.push({ selector: s, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], visible, legacyVis, inViewport });
    }
    if (!items.length) return { found: false, sel: '', candidate: '', rect: null, visible: false, inViewport: false };
    const pick = items.find(x => x.inViewport) || items.find(x => x.legacyVis) || items.find(x => x.visible) || items[0];
    const legacy = items.find(x => x.legacyVis);
    return { found: true, sel: legacy ? legacy.selector : '', candidate: pick.selector, rect: pick.rect, visible: pick.visible, inViewport: pick.inViewport };
  };
  const TITLE_SELS = ['input[placeholder*="填写标题"]', 'textarea[placeholder*="填写标题"]', 'input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'];
  const EDITOR_SELS = ['.tiptap.ProseMirror', '.ProseMirror[contenteditable="true"]', '[contenteditable="true"]'];
  const titleProbe = probeTarget(TITLE_SELS);
  const editorProbe = probeTarget(EDITOR_SELS);
  const flags = {
    login: /扫码登录|登录后|请先登录|验证码登录|手机号登录|登录已过期|重新登录/.test(bodyText),
    risk: /安全验证|滑动验证|拖动滑块|请完成验证|操作频繁|操作过于频繁|账号异常|访问异常|发布频繁|内容违规|涉嫌违规/.test(bodyText),
    uploadFailed: /上传失败|图片格式不支持|图片大小超过|上传出错|不支持.*格式/.test(bodyText),
    publishFailed: /发布失败|提交失败|标题不能为空|正文不能为空|请填写标题|请填写正文|内容不能为空/.test(bodyText),
    success: /发布成功|笔记已发布|发布完成|提交成功|笔记发布成功/.test(bodyText),
    review: /审核中|正在审核/.test(bodyText),
  };
  const loginSignals = [];
  if (/login\.xiaohongshu\.com|\/login(?:[?#]|$)/i.test(location.href)) loginSignals.push('url-login');
  if (document.querySelector('input[type="password"]')) loginSignals.push('password-input');
  if (document.querySelector('.login-container, .qrcode-login, [class*="login-qrcode"], img[class*="qrcode"]')) loginSignals.push('login-dom');
  if (flags.login) loginSignals.push('text-login');
  const riskSignals = [];
  if (document.querySelector('iframe[src*="captcha"], [class*="captcha"], [class*="verify-slider"], .geetest_panel, [class*="geetest"]')) riskSignals.push('risk-dom');
  if (flags.risk) riskSignals.push('text-risk');
  const tabs = [...document.querySelectorAll('.creator-tab')].filter(vis).map(e => textOf(e).slice(0, 20));
  const fileInputEls = [...document.querySelectorAll('input[type="file"]')];
  const fileInputs = fileInputEls.map((e, i) => ({
    index: i,
    accept: String(e.getAttribute('accept') || ''),
    multiple: e.hasAttribute('multiple'),
    visible: vis(e),
    cls: String(e.className || '').slice(0, 80),
  }));
  const fileInputIndex = fileInputs.findIndex(x => /\.jpg|\.jpeg|\.png|image/i.test(x.accept));
  const videoFileInputIndex = fileInputs.findIndex(x => /\.mp4|\.mov|video/i.test(x.accept));
  const titleSel = titleProbe.sel;
  const editorSel = editorProbe.sel;
  const uploadBtn = [...document.querySelectorAll('button, [role="button"]')].some(e => vis(e) && textOf(e) === '上传图片');
  let publishSel = '';
  let publish = null;
  for (const s of ['xhs-publish-btn', '.publishBtn', '.publish-btn']) {
    const el = document.querySelector(s);
    if (!el) continue;
    publishSel = s;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled') || el.getAttribute('disabled') === 'true' || el.getAttribute('submit-disabled') === 'true' || el.getAttribute('submit-loading') === 'true' || !!el.querySelector('[disabled]');
    const styleVisible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    const inViewport = r.x >= 0 && r.y >= 0 && r.x + r.width <= vw + 1 && r.y + r.height <= vh + 1;
    publish = { selector: s, visible: styleVisible, inViewport, disabled, text: textOf(el).slice(0, 40), rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], viewport: [Math.round(vw), Math.round(vh)] };
    break;
  }
  return JSON.stringify({
    url: location.href,
    title: document.title || '',
    readyState: document.readyState || '',
    hasTabs: tabs.length > 0,
    tabs,
    hasImageTab: tabs.some(t => t === '上传图文'),
    hasVideoTab: tabs.some(t => t === '上传视频'),
    uploadBtn,
    fileInputs,
    fileInputIndex,
    imageFileInput: fileInputIndex >= 0,
    videoFileInputIndex,
    videoFileInput: videoFileInputIndex >= 0,
    titleSel,
    titleFound: titleProbe.found,
    titleCandidate: titleProbe.candidate,
    titleVisible: titleProbe.visible,
    titleInViewport: titleProbe.inViewport,
    titleRect: titleProbe.rect,
    editorSel,
    editorFound: editorProbe.found,
    editorCandidate: editorProbe.candidate,
    editorVisible: editorProbe.visible,
    editorInViewport: editorProbe.inViewport,
    editorRect: editorProbe.rect,
    editorReady: !!(titleProbe.sel || editorProbe.sel || (titleProbe.found && titleProbe.visible) || (editorProbe.found && editorProbe.visible)),
    scrollY: Math.round(window.scrollY || 0),
    publishSel,
    publish,
    loginWall: loginSignals.length > 0,
    loginSignals,
    riskWall: riskSignals.length > 0,
    riskSignals,
    flags,
    bodyText: bodyText.slice(0, 1200),
  });
})()`

/** 读取发布页只读诊断快照（单次 eval；不点击、不填写、不上传） */
export async function readPublishDiagnostics(cdp, page) {
  const raw = await cdp.eval(page, DIAG_EXPR)
  try {
    return JSON.parse(raw)
  } catch {
    throw new PublishError('读取发布页诊断失败：页面未返回有效 DOM 快照', 'ERR_DIAG', {
      raw: String(raw ?? '').slice(0, 200),
    })
  }
}

/** 从诊断快照判断是否出现发布成功判据（URL 成功页 / published=true / 成功文案） */
export function detectPublishSuccess(diag = {}) {
  const url = String(diag.url || '')
  if (url.includes('/publish/success')) return { ok: true, via: 'url-success' }
  if (url.includes('published=true')) return { ok: true, via: 'url-published' }
  if (diag.flags && diag.flags.success === true) return { ok: true, via: 'text-success' }
  return { ok: false, via: '' }
}

function diagSummary(d = {}) {
  const flags = d.flags
    ? Object.entries(d.flags)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(',')
    : ''
  const parts = [
    `url=${String(d.url || '').slice(0, 160)}`,
    `tabs=[${(d.tabs || []).join('/')}]`,
    d.fileInputIndex >= 0
      ? `fileInput=${JSON.stringify(d.fileInputs?.[d.fileInputIndex] || {})}`
      : `fileInputs=${JSON.stringify(d.fileInputs || [])}`,
    `titleSel=${d.titleSel || '-'}`,
    d.titleFound !== undefined
      ? `titleFound=${d.titleFound === true}${d.titleVisible === false ? ',titleVisible=false' : ''}${d.titleInViewport === false ? ',titleInViewport=false' : ''}${Array.isArray(d.titleRect) ? `,titleRect=${d.titleRect.join(',')}` : ''}`
      : '',
    `editorSel=${d.editorSel || '-'}`,
    d.editorFound !== undefined
      ? `editorFound=${d.editorFound === true}${d.editorVisible === false ? ',editorVisible=false' : ''}${d.editorInViewport === false ? ',editorInViewport=false' : ''}${Array.isArray(d.editorRect) ? `,editorRect=${d.editorRect.join(',')}` : ''}`
      : '',
    d.scrollY !== undefined ? `scrollY=${d.scrollY}` : '',
    d.publish
      ? `publish=${d.publishSel}(${d.publish.visible ? 'visible' : 'hidden'}${d.publish.disabled ? ',disabled' : ''}${
          Array.isArray(d.publish.rect) ? `,rect=${d.publish.rect.join(',')}` : ''
        }${d.publish.inViewport === false ? ',offscreen' : ''})`
      : 'publish=none',
    d.uploadBtn ? 'uploadBtn=true' : '',
    flags ? `flags=${flags}` : '',
    d.bodyText ? `text="${String(d.bodyText).slice(0, 160)}"` : '',
  ].filter(Boolean)
  return parts.join('; ')
}

function imageMagicKind(buf) {
  if (!buf || buf.length < 2) return ''
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png'
  }
  const head6 = buf.length >= 6 ? buf.toString('ascii', 0, 6) : ''
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif'
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp'
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12)
    if (['avif', 'avis', 'heif', 'heic', 'mif1', 'msf1'].includes(brand)) return 'avif'
  }
  return ''
}

function isWithin(root, target) {
  const win = process.platform === 'win32'
  const a = win ? root.toLowerCase() : root
  const b = win ? target.toLowerCase() : target
  const rel = relative(a, b)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

/**
 * 异步校验发布图片（在打开页面/上传前调用，工具与面板共用）：
 *   · lstat 必须是普通文件（拒绝符号链接/目录）
 *   · realpath 后必须位于 dataDir 或 settings.imageRoots 内
 *   · 魔数校验（JPEG/PNG/GIF/WEBP/BMP/AVIF 等）
 *   · 单张 ≤ IMAGE_MAX_BYTES（20MB）
 * 通过时返回 realpath 列表；错误不携带完整路径。
 */
export async function validateImageFiles(
  images = [],
  { dataDir = '', imageRoots = [], maxBytes = IMAGE_MAX_BYTES } = {},
) {
  const list = Array.isArray(images) ? images : [images]
  const rawRoots = []
  if (dataDir) rawRoots.push(dataDir)
  if (Array.isArray(imageRoots)) rawRoots.push(...imageRoots)
  const roots = []
  for (const raw of rawRoots) {
    const s = String(raw ?? '').trim()
    if (!s) continue
    try {
      const rp = await realpath(resolve(s))
      if (!roots.includes(rp)) roots.push(rp)
    } catch {
      /* 不存在的根目录忽略 */
    }
  }
  if (!roots.length) throw new Error('未配置允许的图片目录（dataDir / imageRoots），拒绝发布')
  const limit = Math.max(1, Number(maxBytes) || IMAGE_MAX_BYTES)
  const out = []
  for (let i = 0; i < list.length; i++) {
    const raw = String(list[i] ?? '').trim()
    const n = i + 1
    if (!raw || raw.includes('\0')) throw new Error(`第 ${n} 张图片路径无效`)
    const abs = resolve(raw)
    let st
    try {
      st = await lstat(abs)
    } catch {
      throw new Error(`第 ${n} 张图片不存在或无法访问`)
    }
    if (st.isSymbolicLink()) throw new Error(`第 ${n} 张图片是符号链接，已拒绝`)
    if (!st.isFile()) throw new Error(`第 ${n} 张图片不是普通文件，已拒绝`)
    let rp
    try {
      rp = await realpath(abs)
    } catch {
      throw new Error(`第 ${n} 张图片无法解析真实路径`)
    }
    if (!roots.some((root) => isWithin(root, rp))) {
      throw new Error(`第 ${n} 张图片不在允许的图片目录内（dataDir / imageRoots）`)
    }
    if (st.size > limit) {
      throw new Error(`第 ${n} 张图片超过大小上限（${Math.round(limit / 1024 / 1024)}MB）`)
    }
    if (st.size === 0) throw new Error(`第 ${n} 张图片为空文件`)
    let head
    let fh = null
    try {
      fh = await open(rp, 'r')
      const buf = Buffer.alloc(32)
      const { bytesRead } = await fh.read(buf, 0, 32, 0)
      head = buf.subarray(0, bytesRead)
    } catch {
      throw new Error(`第 ${n} 张图片读取失败`)
    } finally {
      if (fh) await fh.close().catch(() => {})
    }
    if (!imageMagicKind(head)) throw new Error(`第 ${n} 张图片不是受支持的图片文件（魔数校验失败）`)
    out.push(rp)
  }
  return out
}

export function isImageFile(f) {
  const ext = String(f).toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || ''
  return IMAGE_EXT.includes(ext)
}
export function isVideoFile(f) {
  const ext = String(f).toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || ''
  return VIDEO_EXT.includes(ext)
}

/**
 * 发布内容纯文本校验（不碰文件系统）。超限抛错（含具体超了多少），绝不静默截断。
 * 注意：这里只按扩展名粗筛图片；真正发布前必须再经 validateImageFiles()
 * 做 lstat/realpath 目录白名单/魔数/大小校验（工具与 /__xhs-perch/publish 两条路径共用）。
 * @returns {{title:string, body:string, images:string[]}}
 */
export function validateNotePost({ title = '', body = '', images = [] } = {}) {
  const t = String(title ?? '').trim()
  const b = String(body ?? '').trim()
  const imgs = (Array.isArray(images) ? images : [images]).map((f) => String(f ?? '').trim()).filter(Boolean)

  if (!t && !b) throw new Error('标题和正文不能都为空')
  if (!b) throw new Error('正文不能为空（图文笔记需要正文/描述；已拒绝发布）')
  if (t.length > TITLE_MAX) {
    throw new Error(`标题超长：${t.length} 字，上限 ${TITLE_MAX} 字（超 ${t.length - TITLE_MAX}）。已拒绝发布，不做静默截断`)
  }
  if (b.length > BODY_MAX) {
    throw new Error(`正文超长：${b.length} 字，上限 ${BODY_MAX} 字（超 ${b.length - BODY_MAX}）。已拒绝发布，不做静默截断`)
  }
  if (imgs.length < IMAGES_MIN) throw new Error('图文笔记至少需要 1 张图片')
  if (imgs.length > IMAGES_MAX) {
    throw new Error(`图片过多：${imgs.length} 张，上限 ${IMAGES_MAX} 张`)
  }
  const bad = imgs.filter((f) => !isImageFile(f))
  if (bad.length) throw new Error('存在不是图片的文件：' + bad.join(', '))
  const dup = imgs.filter((f, i) => imgs.indexOf(f) !== i)
  if (dup.length) throw new Error('存在重复图片：' + [...new Set(dup)].join(', '))
  return { title: t, body: b, images: imgs }
}

/** 今日已发布条数（从 posts.json 数今天的真实发布） */
export function countTodayPosts(posts = [], { now = new Date() } = {}) {
  const p = (n) => String(n).padStart(2, '0')
  const today = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
  return (Array.isArray(posts) ? posts : []).filter(
    (r) => r && r.dry !== true && String(r.date ?? '').startsWith(today),
  ).length
}

/**
 * 写闸门（纯函数，可单测）。返回 { ok:true, dry } 或 { ok:false, why, message }。
 * 真实写要同时满足：dry===false、confirm===true、allowWrites===true、
 * 不在风控冷却中、每日额度未超、不在静默时段（由调用方传）。
 */
export function checkWriteGate({
  dry,
  confirm,
  allowWrites,
  settings = {},
  riskState = null,
  postsToday = 0,
  kind = 'post',
  dailyCap = 0,
  now = Date.now(),
} = {}) {
  const wantDry = dry === undefined || dry === null ? settings.dryRunDefault !== false : Boolean(dry)
  if (wantDry) return { ok: true, dry: true }
  if (confirm !== true) {
    return { ok: false, why: 'confirm', message: '真实写需要 confirm:true（防误发；面板上对应「我确认」勾选）' }
  }
  if (allowWrites !== true) {
    return {
      ok: false,
      why: 'allowWrites',
      message: '写总闸未打开（settings.allowWrites=false）。请先在面板「设置 → 写闸门」明确打开，再执行真实写',
    }
  }
  // 冷却判断：调用方传入 riskState（读取 dataDir/risk-state.json 的结果）
  const untilMs = riskState ? Date.parse(String(riskState.until ?? '')) : NaN
  const cooling = Number.isFinite(untilMs) && untilMs > now
  if (cooling) {
    return {
      ok: false,
      why: 'risk',
      message: `风控冷却中（至 ${riskState?.until ?? '?'}），拒绝写操作且不联网`,
    }
  }
  const cap = Number(dailyCap ?? settings.postPerDay ?? 0) || 0
  if (cap > 0 && Number(postsToday) >= cap) {
    return {
      ok: false,
      why: 'quota',
      message: `已达今日额度：${kind} 每天上限 ${cap} 条，今天已 ${Number(postsToday)} 条`,
    }
  }
  return { ok: true, dry: false }
}

/**
 * 图文笔记发布主流程。
 * @param {object} o
 *   cdp          Cdp 实例
 *   post         { title, body, images }
 *   dry          干跑（默认 true）
 *   shotsDir     截图目录（可选，保留参数）
 *   log          async (entry) => void  运行日志
 *   deps         可注入依赖（fake CDP 测试用）：
 *                openPage(cdp) / diagnose(cdp, page) / clickTab(cdp, page) /
 *                attach(cdp, page, files) / fillTitle(cdp, page, sel, val) /
 *                fillBody(cdp, page, sel, val) / clickPublish(cdp, page, sel) /
 *                scrollIntoView(cdp, page, sel) / readTitle(cdp, page, sel) /
 *                sleep(ms) / now()
 *   timeouts     { pageMs, tabMs, editorMs, enableMs, successMs, pollMs }
 */
export async function publishImageNote({
  cdp,
  post,
  dry = true,
  log = async () => {},
  shotsDir = '',
  deps = {},
  timeouts = {},
} = {}) {
  const valid = validateNotePost(post)
  if (dry) {
    return {
      ok: true,
      dry: true,
      verified: false,
      unverified: true,
      calibrated: PUBLISH_IMAGE_CALIBRATED,
      submitted: false,
      publicVisible: false,
      title: valid.title,
      bodyLength: valid.body.length,
      images: valid.images.length,
      note: '干跑完成：仅本地校验，未打开页面、未上传图片、未点发布、未真实发布',
    }
  }

  // 平台上传入口 accept 仅 .jpg/.jpeg/.png/.webp（2026-12-20 真机只读 DOM）；在开页面前拒绝
  const badFmt = valid.images
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => !PLATFORM_IMAGE_EXT.includes(extname(String(f)).toLowerCase()))
  if (badFmt.length) {
    throw new PublishError(
      `图片格式不受平台上传入口支持（accept 仅 ${PLATFORM_IMAGE_EXT.join('/')}）：第 ${badFmt
        .map((x) => x.i + 1)
        .join('、')} 张。已拒绝发布`,
      'ERR_UNSUPPORTED_IMAGE_FORMAT',
    )
  }

  const opt = {
    pageMs: 15000,
    tabMs: 10000,
    editorMs: 60000,
    enableMs: 10000,
    successMs: 25000,
    pollMs: 1000,
    ...timeouts,
  }
  const nowFn = deps.now || (() => Date.now())
  const sleepFn = deps.sleep || sleep
  const d = {
    openPage: deps.openPage || ((c) => gotoPublishFresh(c)),
    diagnose: deps.diagnose || ((c, p) => readPublishDiagnostics(c, p)),
    clickTab: deps.clickTab || ((c, p) => clickVisibleText(c, p, PUBLISH_SELECTORS.tab, PUBLISH_SELECTORS.imageTabText)),
    attach: deps.attach || ((c, p, files) => attachFiles(c, p, UPLOAD_TRIGGER_EXPR, files)),
    fillTitle: deps.fillTitle || ((c, p, sel, val) => fillInput(c, p, sel, val)),
    fillBody: deps.fillBody || ((c, p, sel, val) => insertRichText(c, p, sel, val)),
    clickPublish: deps.clickPublish || ((c, p, sel) => clickPublishButton(c, p, sel)),
    scrollIntoView: deps.scrollIntoView || ((c, p, sel) => ensureInViewport(c, p, sel)),
    readTitle:
      deps.readTitle ||
      ((c, p, sel) =>
        c.eval(
          p,
          `/*xhs:title-value*/(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? String(el.value ?? '') : 'no-el' })()`,
        )),
  }

  const waitUntil = async (fn, timeoutMs, intervalMs) => {
    const started = nowFn()
    let last
    for (;;) {
      last = await fn()
      if (last?.done) return last
      if (nowFn() - started >= timeoutMs) return last
      await sleepFn(Math.max(1, intervalMs))
    }
  }

  const failLogin = (diag) =>
    new PublishError(
      `发布页被登录拦截（${(diag.loginSignals || []).join(',') || 'login'}）：登录态无效或已过期。请到面板「设置 → 账号」扫码登录后重试。诊断：${diagSummary(diag)}`,
      'ERR_LOGIN_WALL',
      diag,
    )
  const failRisk = (diag, phase) =>
    new PublishError(
      `发布页${phase || ''}触发平台风控/安全验证（${(diag.riskSignals || []).join(',') || 'risk'}）：已停手，未确认发布成功，请人工处理。诊断：${diagSummary(diag)}`,
      'ERR_RISK_WALL',
      diag,
    )
  const failUploadFailed = (diag) =>
    new PublishError(
      `图片上传失败：页面提示「${String(diag.bodyText || '').slice(0, 120)}」。诊断：${diagSummary(diag)}`,
      'ERR_UPLOAD_FAILED',
      diag,
    )

  // ── 1) fresh 页面 ──────────────────────────────────────
  const page = await d.openPage(cdp)
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'page-open', dry: false, url: 'creator publish page' })

  const ready = await waitUntil(async () => {
    const diag = await d.diagnose(cdp, page)
    if (diag.loginWall) return { done: true, diag, stop: 'login' }
    if (diag.riskWall) return { done: true, diag, stop: 'risk' }
    if (diag.hasTabs || diag.editorReady) return { done: true, diag, stop: 'ok' }
    return { done: false, diag }
  }, opt.pageMs, opt.pollMs)
  let diag = ready.diag
  if (ready.stop === 'login') throw failLogin(diag)
  if (ready.stop === 'risk') throw failRisk(diag, '加载时')
  if (ready.stop !== 'ok' || !diag) {
    throw new PublishError(
      `发布页没有就绪（${Math.round(opt.pageMs / 1000)} 秒内既没有「上传图文」tab 也没有编辑器）。可能未登录、被风控或页面改版。诊断：${diagSummary(diag || {})}`,
      'ERR_PAGE_NOT_READY',
      diag || null,
    )
  }

  // ── 2) 切到「上传图文」tab（默认落在「上传视频」） ──────
  if (!diag.imageFileInput && !diag.editorReady) {
    if (!diag.hasImageTab) {
      throw new PublishError(
        `找不到「上传图文」标签（.creator-tab 可见项：${(diag.tabs || []).join('/') || '无'}）。无法切换到图文发布页。诊断：${diagSummary(diag)}`,
        'ERR_TAB_NOT_FOUND',
        diag,
      )
    }
    const clicked = await d.clickTab(cdp, page)
    if (clicked === false) {
      throw new PublishError(
        `「上传图文」标签点击失败（未找到可见元素）。诊断：${diagSummary(diag)}`,
        'ERR_TAB_NOT_FOUND',
        diag,
      )
    }
    await log({ at: new Date().toISOString(), type: 'publish', stage: 'tab-image', dry: false })
    const tabRes = await waitUntil(async () => {
      const dg = await d.diagnose(cdp, page)
      if (dg.loginWall) return { done: true, diag: dg, stop: 'login' }
      if (dg.riskWall) return { done: true, diag: dg, stop: 'risk' }
      if (dg.imageFileInput || dg.uploadBtn || dg.editorReady) return { done: true, diag: dg, stop: 'ok' }
      return { done: false, diag: dg }
    }, opt.tabMs, opt.pollMs)
    diag = tabRes.diag
    if (tabRes.stop === 'login') throw failLogin(diag)
    if (tabRes.stop === 'risk') throw failRisk(diag, '切换图文 tab 时')
    if (tabRes.stop !== 'ok') {
      throw new PublishError(
        `切换到「上传图文」后没有出现图片上传入口（${Math.round(opt.tabMs / 1000)} 秒内既无 accept 含图片的 input[type=file]，也无「上传图片」按钮）。诊断：${diagSummary(diag || {})}`,
        'ERR_UPLOAD_ENTRY_MISSING',
        diag || null,
      )
    }
  }

  // ── 3) 上传入口与挂图（不点发布） ──────────────────────
  if (!diag.imageFileInput && !diag.uploadBtn) {
    throw new PublishError(
      `找不到图片上传入口（input[type=file] 接受图片 / 「上传图片」按钮均缺失）。诊断：${diagSummary(diag)}`,
      'ERR_UPLOAD_ENTRY_MISSING',
      diag,
    )
  }
  if (diag.imageFileInput && valid.images.length > 1) {
    const fi = diag.fileInputs?.[diag.fileInputIndex] || {}
    if (fi.multiple === false) {
      throw new PublishError(
        `图片上传入口不支持多选（input[type=file] 缺少 multiple），无法上传 ${valid.images.length} 张图片。诊断：${diagSummary(diag)}`,
        'ERR_UPLOAD_ENTRY_MISSING',
        diag,
      )
    }
  }
  try {
    const attached = await d.attach(cdp, page, valid.images)
    if (attached === false || attached === 0) {
      throw new Error('挂图返回 false/0（未灌入文件）')
    }
  } catch (e) {
    throw new PublishError(
      `挂图片失败：${String(e?.message ?? e)}。诊断：${diagSummary(diag)}`,
      'ERR_UPLOAD_FAILED',
      diag,
    )
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'files-attached', dry: false, images: valid.images.length })

  // ── 4) 等编辑器出现（默认 60 秒上限） ──────────────────
  // 2026-12-20 r3：标题/编辑器可能在 DOM 中但被内部滚动容器滚出视口（rect.y<0，window.scrollY 仍 0），
  // 所以「可见」与「已渲染（titleVisible/editorVisible）」都算编辑器已出现，后面再自动滚动进视口。
  const edWait = await waitUntil(async () => {
    const dg = await d.diagnose(cdp, page)
    if (dg.loginWall) return { done: true, diag: dg, stop: 'login' }
    if (dg.riskWall) return { done: true, diag: dg, stop: 'risk' }
    if (dg.flags?.uploadFailed) return { done: true, diag: dg, stop: 'upload-failed' }
    if (dg.titleSel || dg.editorSel || dg.titleVisible === true || dg.editorVisible === true) return { done: true, diag: dg, stop: 'ok' }
    return { done: false, diag: dg }
  }, opt.editorMs, opt.pollMs)
  diag = edWait.diag
  if (edWait.stop === 'login') throw failLogin(diag)
  if (edWait.stop === 'risk') throw failRisk(diag, '上传后')
  if (edWait.stop === 'upload-failed') throw failUploadFailed(diag)
  if (edWait.stop !== 'ok') {
    throw new PublishError(
      `图片上传后编辑器没出现（${Math.round(opt.editorMs / 1000)} 秒内）。可能未登录、页面改版或上传失败。诊断：${diagSummary(diag || {})}`,
      'ERR_EDITOR_TIMEOUT',
      diag || null,
    )
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'editor-up', dry: false })

  // 关新手引导弹窗（只点已知引导按钮，不点未知弹窗）
  await cdp
    .eval(page, `(() => { [...document.querySelectorAll('.feature-guide__btn, .guide-btn')].forEach(e => e.click()); return 'ok'; })()`)
    .catch(() => {})
  await sleepFn(300)

  // 目标是否可直接操作：存在可见选择器且未被判定在视口外；旧诊断无 inViewport 字段时按可见处理
  const inViewTarget = (dg, kind) =>
    !!(kind === 'title' ? dg.titleSel : dg.editorSel) && (kind === 'title' ? dg.titleInViewport : dg.editorInViewport) !== false

  // 自动滚动目标进视口（block center / inline nearest / behavior instant）→ 等 180ms → 重新读取诊断
  const bringIntoView = async (targetSel, stage) => {
    let scroll = null
    try {
      scroll = await d.scrollIntoView(cdp, page, targetSel)
    } catch (e) {
      scroll = { status: 'error', error: String(e?.message ?? e), selector: targetSel }
    }
    await log({ at: new Date().toISOString(), type: 'publish', stage, dry: false, selector: targetSel, scroll })
    await sleepFn(180)
    const nextDiag = await d.diagnose(cdp, page)
    return { diag: nextDiag, scroll }
  }

  // ── 5) 填标题（≤20，回读核对）；DOM 存在但在视口外先 scrollIntoView 再重读 ──
  if (valid.title) {
    if (!inViewTarget(diag, 'title') && diag.titleFound !== true) {
      throw new PublishError(
        `找不到标题输入框（候选：${PUBLISH_SELECTORS.title.join(' | ')} 均不在 DOM 中）。诊断：${diagSummary(diag)}`,
        'ERR_TITLE_INPUT_MISSING',
        diag,
      )
    }
    let titleScroll = null
    if (!inViewTarget(diag, 'title')) {
      const titleTarget = diag.titleSel || diag.titleCandidate || ''
      if (!titleTarget) {
        throw new PublishError(
          `找不到标题输入框（候选：${PUBLISH_SELECTORS.title.join(' | ')} 均不在 DOM 中）。诊断：${diagSummary(diag)}`,
          'ERR_TITLE_INPUT_MISSING',
          diag,
        )
      }
      const brought = await bringIntoView(titleTarget, 'scroll-title')
      diag = brought.diag
      titleScroll = brought.scroll
      if (!inViewTarget(diag, 'title')) {
        throw new PublishError(
          `标题输入框在 DOM 中但不在视口内（自动 scrollIntoView 后仍不可见/不可操作；titleRect=${JSON.stringify(diag.titleRect ?? null)}；titleVisible=${diag.titleVisible !== false}；scroll=${JSON.stringify(titleScroll)}）。诊断：${diagSummary(diag)}`,
          'ERR_TITLE_OFFSCREEN',
          { ...diag, titleScroll },
        )
      }
    }
    try {
      await d.fillTitle(cdp, page, diag.titleSel, valid.title)
    } catch (e) {
      throw new PublishError(
        `标题填写失败：${String(e?.message ?? e)}。诊断：${diagSummary(diag)}`,
        'ERR_TITLE_NOT_FILLED',
        { ...diag, ...(titleScroll ? { titleScroll } : {}) },
      )
    }
    const got = String((await d.readTitle(cdp, page, diag.titleSel)) ?? '')
    if (got !== valid.title) {
      throw new PublishError(
        `标题没写进去或内容不一致（期望 ${valid.title.length} 字，实际 ${got.length} 字）。诊断：${diagSummary(diag)}`,
        'ERR_TITLE_NOT_FILLED',
        { ...diag, ...(titleScroll ? { titleScroll } : {}) },
      )
    }
    await log({ at: new Date().toISOString(), type: 'publish', stage: 'title-filled', dry: false, length: valid.title.length })
  }

  // ── 6) 填正文（必填，回读长度）；滚动标题后编辑器位置会变，先重新读取诊断并按需滚动 ──
  diag = await d.diagnose(cdp, page)
  if (!inViewTarget(diag, 'editor') && diag.editorFound !== true) {
    throw new PublishError(
      `找不到正文编辑器（候选：${PUBLISH_SELECTORS.editor.join(' | ')} 均不在 DOM 中）。诊断：${diagSummary(diag)}`,
      'ERR_BODY_EDITOR_MISSING',
      diag,
    )
  }
  let editorScroll = null
  if (!inViewTarget(diag, 'editor')) {
    const editorTarget = diag.editorSel || diag.editorCandidate || ''
    if (!editorTarget) {
      throw new PublishError(
        `找不到正文编辑器（候选：${PUBLISH_SELECTORS.editor.join(' | ')} 均不在 DOM 中）。诊断：${diagSummary(diag)}`,
        'ERR_BODY_EDITOR_MISSING',
        diag,
      )
    }
    const brought = await bringIntoView(editorTarget, 'scroll-editor')
    diag = brought.diag
    editorScroll = brought.scroll
    if (!inViewTarget(diag, 'editor')) {
      throw new PublishError(
        `正文编辑器在 DOM 中但不在视口内（自动 scrollIntoView 后仍不可见/不可操作；editorRect=${JSON.stringify(diag.editorRect ?? null)}；editorVisible=${diag.editorVisible !== false}；scroll=${JSON.stringify(editorScroll)}）。诊断：${diagSummary(diag)}`,
        'ERR_BODY_EDITOR_OFFSCREEN',
        { ...diag, editorScroll },
      )
    }
  }
  try {
    await d.fillBody(cdp, page, diag.editorSel, valid.body)
  } catch (e) {
    throw new PublishError(
      `正文没写进去：${String(e?.message ?? e)}。诊断：${diagSummary(diag)}`,
      'ERR_BODY_NOT_FILLED',
      { ...diag, ...(editorScroll ? { editorScroll } : {}) },
    )
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'body-filled', dry: false, length: valid.body.length })

  // ── 7) 点发布前：等发布键可见且非 disabled；再查风控/登录 ─
  const btnWait = await waitUntil(async () => {
    const dg = await d.diagnose(cdp, page)
    if (dg.loginWall) return { done: true, diag: dg, stop: 'login' }
    if (dg.riskWall) return { done: true, diag: dg, stop: 'risk' }
    if (dg.flags?.uploadFailed) return { done: true, diag: dg, stop: 'upload-failed' }
    if (dg.flags?.publishFailed) return { done: true, diag: dg, stop: 'publish-failed' }
    if (dg.publish && dg.publish.visible && !dg.publish.disabled) return { done: true, diag: dg, stop: 'ok' }
    return { done: false, diag: dg }
  }, opt.enableMs, opt.pollMs)
  diag = btnWait.diag
  if (btnWait.stop === 'login') throw failLogin(diag)
  if (btnWait.stop === 'risk') throw failRisk(diag, '发布前')
  if (btnWait.stop === 'upload-failed') throw failUploadFailed(diag)
  if (btnWait.stop === 'publish-failed') {
    throw new PublishError(
      `页面提示无法发布（${String(diag.bodyText || '').slice(0, 120)}），未点击发布。诊断：${diagSummary(diag)}`,
      'ERR_PUBLISH_FAILED_TEXT',
      diag,
    )
  }
  if (btnWait.stop !== 'ok') {
    if (!diag.publish) {
      throw new PublishError(
        `找不到发布按钮（候选：${PUBLISH_SELECTORS.publish.join(' | ')}）。可能页面改版或上传未完成。诊断：${diagSummary(diag || {})}`,
        'ERR_PUBLISH_BUTTON_MISSING',
        diag || null,
      )
    }
    if (!diag.publish.visible) {
      throw new PublishError(
        `发布按钮不可见（${diag.publishSel}）。诊断：${diagSummary(diag)}`,
        'ERR_PUBLISH_BUTTON_MISSING',
        diag,
      )
    }
    throw new PublishError(
      `发布按钮不可点（disabled）：可能图片仍在上传或必填项缺失。诊断：${diagSummary(diag)}`,
      'ERR_PUBLISH_BUTTON_DISABLED',
      diag,
    )
  }

  // ── 8) 点发布（xhs-publish-btn 滚动进视口后点右侧 0.62/0.66 红色「发布」区；其他候选中心点） ──
  let clickInfo = null
  try {
    const res = await d.clickPublish(cdp, page, diag.publishSel)
    if (res && typeof res === 'object') clickInfo = res
  } catch (e) {
    const code =
      typeof e?.code === 'string' && e.code.startsWith('ERR_PUBLISH_BUTTON_') ? e.code : 'ERR_PUBLISH_CLICK_FAILED'
    const failRect = e?.detail?.rect ?? diag?.publish?.rect ?? null
    const failPoint = e?.detail?.point ?? null
    const failViewport = e?.detail?.viewport ?? diag?.publish?.viewport ?? null
    const extraParts = [
      failRect ? `hostRect=${JSON.stringify(failRect)}` : '',
      failPoint ? `clickPoint=${JSON.stringify(failPoint)}` : '',
      failViewport ? `viewport=${JSON.stringify(failViewport)}` : '',
    ].filter(Boolean)
    throw new PublishError(
      `点击发布按钮失败：${String(e?.message ?? e)}${extraParts.length ? `（${extraParts.join('; ')}）` : ''}。诊断：${diagSummary(diag)}`,
      code,
      {
        ...diag,
        publishClick: { code, rect: failRect, point: failPoint, viewport: failViewport, message: String(e?.message ?? e) },
      },
    )
  }
  if (!clickInfo && diag?.publish?.rect) {
    try {
      const pp = publishButtonPoint(diag.publishSel, diag.publish.rect)
      clickInfo = {
        selector: diag.publishSel,
        x: pp.x,
        y: pp.y,
        fx: pp.fx,
        fy: pp.fy,
        strategy: pp.strategy,
        rect: pp.rect,
        viewport: diag.publish.viewport || null,
        scrolled: false,
      }
    } catch {
      clickInfo = null
    }
  }
  const clickPoint = clickInfo ? { x: clickInfo.x, y: clickInfo.y } : null
  const publishRect = clickInfo?.rect ?? diag?.publish?.rect ?? null
  await log({
    at: new Date().toISOString(),
    type: 'publish',
    stage: 'publish-click',
    dry: false,
    selector: diag.publishSel,
    clickPoint,
    rect: publishRect,
    strategy: clickInfo?.strategy ?? '',
    scrolled: clickInfo?.scrolled === true,
  })

  // ── 9) 等成功判据（URL / 成功文案），同时识别风控/失败提示 ─
  const resWait = await waitUntil(async () => {
    const dg = await d.diagnose(cdp, page)
    const success = detectPublishSuccess(dg)
    if (success.ok) return { done: true, diag: dg, success, stop: 'ok' }
    if (dg.loginWall) return { done: true, diag: dg, stop: 'login' }
    if (dg.riskWall) return { done: true, diag: dg, stop: 'risk' }
    if (dg.flags?.publishFailed) return { done: true, diag: dg, stop: 'publish-failed' }
    return { done: false, diag: dg }
  }, opt.successMs, opt.pollMs)
  diag = resWait.diag
  if (resWait.stop === 'login') throw failLogin(diag)
  if (resWait.stop === 'risk') throw failRisk(diag, '点击发布后')
  if (resWait.stop === 'publish-failed') {
    throw new PublishError(
      `点击发布后平台提示失败（${String(diag.bodyText || '').slice(0, 140)}）：未确认发布成功。诊断：${diagSummary(diag)}`,
      'ERR_PUBLISH_FAILED_TEXT',
      diag,
    )
  }
  if (resWait.stop !== 'ok' || !resWait.success?.ok) {
    throw new PublishError(
      `点了发布但没有出现发布成功判据（${Math.round(opt.successMs / 1000)} 秒内）：可能风控拦截、必填项缺失、平台要求安全验证或页面改版。请人工核对发布页当前状态。诊断：${diagSummary(diag || {})}`,
      'ERR_SUCCESS_TIMEOUT',
      diag || null,
    )
  }

  await log({ at: new Date().toISOString(), type: 'publish', stage: 'submitted-review', dry: false, via: resWait.success.via })

  // 语义：真实提交成功（已真机校准）＝审核中；公开可见仍保守 verified:false
  return {
    ok: true,
    dry: false,
    verified: false,
    unverified: false,
    calibrated: PUBLISH_IMAGE_CALIBRATED,
    submitted: true,
    publicVisible: false,
    status: PUBLISH_STATUS,
    stage: 'submitted-review',
    successVia: resWait.success.via,
    title: valid.title,
    images: valid.images.length,
    url: 'https://creator.xiaohongshu.com/new/note-manager',
    successUrl: String(diag?.url || ''),
    publishSelector: diag.publishSel,
    publishRect,
    clickPoint,
    note:
      '笔记已真实提交成功，进入审核中（成功判据：' +
      resWait.success.via +
      '；2026-12-20 真机校准：真鼠标点 xhs-publish-btn 右侧 0.62/0.66 坐标 → 跳转 /publish/success「发布成功」）。提交成功/审核中不等于公开可见（verified:false），请到笔记管理页或账号主页人工核对。',
  }
}
