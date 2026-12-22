// lib/video.js — 视频笔记发布适配层。与已验证的图文流程分开，避免改动图文回归。
import { lstat, realpath, open } from 'node:fs/promises'
import { resolve, relative, isAbsolute, sep } from 'node:path'
import { gotoPublishFresh, fillInput, insertRichText, clickPublishButton, ensureInViewport } from './cdp.js'
import { sleep } from './http.js'
import { PublishError, TITLE_MAX, BODY_MAX, readPublishDiagnostics, detectPublishSuccess, publishButtonPoint } from './publish.js'

export const VIDEO_MAX_BYTES = 1024 * 1024 * 1024
export const VIDEO_UPLOAD_EXT = Object.freeze(['.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv'])
export const VIDEO_PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish'

export function videoMagicKind(head) {
  const b = Buffer.from(head || [])
  const ascii = (a, z) => b.length >= z ? b.toString('ascii', a, z) : ''
  if (b.length >= 12 && ascii(4, 8) === 'ftyp') return 'isobmff'
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'ebml'
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ') return 'avi'
  return ''
}

export function validateVideoNote({ title = '', body = '', video = '' } = {}) {
  const t = String(title ?? '').trim()
  const b = String(body ?? '').trim()
  const list = (Array.isArray(video) ? video : [video]).map((f) => String(f ?? '').trim()).filter(Boolean)
  if (!t && !b) throw new Error('标题和正文不能都为空')
  if (t.length > TITLE_MAX) throw new Error(`标题超长：${t.length} 字，上限 ${TITLE_MAX} 字（超 ${t.length - TITLE_MAX}）。已拒绝发布，不做静默截断`)
  if (b.length > BODY_MAX) throw new Error(`正文超长：${b.length} 字，上限 ${BODY_MAX} 字（超 ${b.length - BODY_MAX}）。已拒绝发布，不做静默截断`)
  if (list.length !== 1) throw new Error(`视频笔记需要且只需要 1 个视频文件，收到 ${list.length} 个`)
  const ext = (list[0].toLowerCase().match(/\.[a-z0-9]+$/) || [''])[0]
  if (!VIDEO_UPLOAD_EXT.includes(ext)) throw new Error(`不支持的视频扩展名 ${ext || '（无）'}；可用：${VIDEO_UPLOAD_EXT.join('/')}`)
  return { title: t, body: b, video: list[0] }
}

function isWithin(root, target) {
  const win = process.platform === 'win32'
  const rel = relative(win ? root.toLowerCase() : root, win ? target.toLowerCase() : target)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

export async function validateVideoFile(video, { dataDir = '', imageRoots = [], maxBytes = VIDEO_MAX_BYTES } = {}) {
  const raw = String(video ?? '').trim()
  if (!raw || raw.includes('\0')) throw new Error('视频路径无效')
  const roots = []
  for (const s of [dataDir, ...(Array.isArray(imageRoots) ? imageRoots : [])]) {
    if (!String(s ?? '').trim()) continue
    try { const r = await realpath(resolve(String(s))); if (!roots.includes(r)) roots.push(r) } catch { /* 不存在 */ }
  }
  if (!roots.length) throw new Error('未配置允许的媒体目录（dataDir / imageRoots）')
  const abs = resolve(raw)
  let st
  try { st = await lstat(abs) } catch { throw new Error('视频文件不存在或无法访问') }
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('视频必须是普通文件，拒绝符号链接/目录')
  const rp = await realpath(abs)
  if (!roots.some((r) => isWithin(r, rp))) throw new Error('视频不在允许的媒体目录内（dataDir / imageRoots）')
  if (st.size <= 0) throw new Error('视频为空文件')
  const limit = Math.max(1, Number(maxBytes) || VIDEO_MAX_BYTES)
  if (st.size > limit) throw new Error(`视频超过大小上限（${Math.round(limit / 1024 / 1024)}MB）`)
  let head; let fh = null
  try { fh = await open(rp, 'r'); const buf = Buffer.alloc(16); const r = await fh.read(buf, 0, 16, 0); head = buf.subarray(0, r.bytesRead) } finally { if (fh) await fh.close().catch(() => {}) }
  const kind = videoMagicKind(head)
  if (!kind) throw new Error('视频文件魔数校验失败（支持 MP4/MOV/M4V/WebM/MKV/AVI）')
  return { path: rp, bytes: st.size, kind }
}

async function openOwnVideoPage(cdp) {
  // 只清理本工具上一次创建的、带唯一 marker 的页；不碰用户手头的创作草稿。
  try {
    const pages = await cdp.pages()
    for (const p of (pages || []).filter((x) => x.type === 'page' && String(x.url || '').includes('__xhs_perch_video='))) await cdp.closePage(p.id)
  } catch { /* 忽略清理失败 */ }
  const token = `__xhs_perch_video=${Date.now()}`
  const url = `${VIDEO_PUBLISH_URL}?${token}`
  let page
  try { page = await cdp.openPage(url); await sleep(900); await cdp.connect(page); await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }); await cdp.send('Page.enable'); await cdp.send('Page.navigate', { url }); await sleep(1400) } catch {
    page = await gotoPublishFresh(cdp, url)
  }
  return page
}

export async function publishVideoNote({ cdp, post, dry = true, deps = {}, timeouts = {} } = {}) {
  const valid = validateVideoNote(post)
  if (dry) return { ok: true, dry: true, kind: 'video', submitted: false, verified: false, unverified: true, title: valid.title, bodyLength: valid.body.length, videoBytes: 0, note: '干跑完成：仅本地校验，未打开页面、未上传视频、未点击发布' }
  const opt = { pageMs: 65000, editorMs: 150000, enableMs: 120000, successMs: 35000, pollMs: 1000, ...timeouts }
  const sleepFn = deps.sleep || sleep
  const diagnose = deps.diagnose || readPublishDiagnostics
  const open = deps.openPage || openOwnVideoPage
  const now = Date.now()
  const until = async (fn, ms) => { const st = Date.now(); let last; for (;;) { last = await fn(); if (last?.done) return last; if (Date.now() - st >= ms) return last; await sleepFn(opt.pollMs) } }
  const fmt = (d = {}) => `url=${d.url || ''}; title=${d.title || ''}; tabs=${(d.tabs || []).join('/') || '-'}; fileInputs=${(d.fileInputs || []).map((x) => x.accept).join('|') || '-'}; editorReady=${!!d.editorReady}; publish=${JSON.stringify(d.publish || null)}; flags=${JSON.stringify(d.flags || {})}; text=${String(d.bodyText || '').slice(0, 140)}`
  let page
  try { page = await open(cdp) } catch (e) { throw new PublishError('打开发布页失败：' + String(e?.message ?? e), 'ERR_PAGE_OPEN', { raw: String(e?.message ?? e) }) }
  let diag = null
  const first = await until(async () => { diag = await diagnose(cdp, page); if (diag.loginWall) return { done: true, stop: 'login' }; if (diag.riskWall) return { done: true, stop: 'risk' }; if (diag.hasTabs || diag.editorReady || diag.videoFileInput) return { done: true, stop: 'ok' }; return { done: false } }, opt.pageMs)
  if (first.stop === 'login') throw new PublishError('发布页被登录拦截：请本人重新登录。' + fmt(diag), 'ERR_LOGIN_WALL', diag)
  if (first.stop === 'risk') throw new PublishError('发布页要求安全验证：已停手。' + fmt(diag), 'ERR_RISK_WALL', diag)
  if (first.stop !== 'ok') throw new PublishError(`发布页未就绪（${opt.pageMs / 1000}秒）。${fmt(diag || {})}`, 'ERR_PAGE_NOT_READY', diag)
  if (!diag.videoFileInput) throw new PublishError('找不到视频上传入口 input[type=file][accept*=".mp4"]。' + fmt(diag), 'ERR_UPLOAD_ENTRY_MISSING', diag)
  try { const ok = await cdp.setFiles(page, 'input.upload-input[type="file"][accept*=".mp4"], input[type="file"][accept*=".mp4"]', [valid.video]); if (!ok) throw new Error('setFiles 返回 false') } catch (e) { throw new PublishError('挂载视频失败：' + String(e?.message ?? e) + '。' + fmt(diag), 'ERR_UPLOAD_FAILED', diag) }
  const up = await until(async () => { diag = await diagnose(cdp, page); if (diag.loginWall) return { done: true, stop: 'login' }; if (diag.riskWall) return { done: true, stop: 'risk' }; if (diag.flags?.uploadFailed) return { done: true, stop: 'upload-failed' }; if (diag.titleFound || diag.editorFound) return { done: true, stop: 'ok' }; return { done: false } }, opt.editorMs)
  if (up.stop === 'login') throw new PublishError('上传时登录态失效。' + fmt(diag), 'ERR_LOGIN_WALL', diag)
  if (up.stop === 'risk') throw new PublishError('上传后触发安全验证：已停手。' + fmt(diag), 'ERR_RISK_WALL', diag)
  if (up.stop === 'upload-failed') throw new PublishError('视频上传失败：' + fmt(diag), 'ERR_UPLOAD_FAILED', diag)
  if (up.stop !== 'ok') throw new PublishError(`视频上传后编辑器未出现（${opt.editorMs / 1000}秒）。${fmt(diag || {})}`, 'ERR_EDITOR_TIMEOUT', diag)
  // 仅关闭已知封面PK引导；找不到不算失败。
  await cdp.eval(page, `(()=>{const e=document.querySelector('.pk-cover-guide-confirm');if(e){e.click();return 'clicked'}return 'none'})()`).catch(() => {})
  await sleepFn(350)
  if (valid.title) {
    diag = await diagnose(cdp, page)
    if (!diag.titleSel && !diag.titleFound) throw new PublishError('找不到视频标题输入框。' + fmt(diag), 'ERR_TITLE_INPUT_MISSING', diag)
    try { await ensureInViewport(cdp, page, diag.titleSel || 'input[placeholder*="填写标题"]'); await fillInput(cdp, page, diag.titleSel || 'input[placeholder*="填写标题"]', valid.title) } catch (e) { throw new PublishError('标题填写失败：' + String(e?.message ?? e), 'ERR_TITLE_NOT_FILLED', diag) }
    const got = await cdp.eval(page, `(()=>{const e=document.querySelector(${JSON.stringify(diag.titleSel || 'input[placeholder*="填写标题"]')});return e?String(e.value||''):''})()`)
    if (got !== valid.title) throw new PublishError(`标题回读不一致（期望${valid.title.length}字，实际${String(got).length}字）。` + fmt(diag), 'ERR_TITLE_NOT_FILLED', diag)
  }
  if (valid.body) {
    diag = await diagnose(cdp, page)
    const esel = diag.editorSel || '.tiptap.ProseMirror'
    if (!diag.editorSel && !diag.editorFound) throw new PublishError('找不到视频正文编辑器。' + fmt(diag), 'ERR_BODY_EDITOR_MISSING', diag)
    try { await ensureInViewport(cdp, page, esel); await insertRichText(cdp, page, esel, valid.body) } catch (e) { throw new PublishError('正文填写失败：' + String(e?.message ?? e), 'ERR_BODY_NOT_FILLED', diag) }
    const gotBody = String(await cdp.eval(page, `(()=>{const e=document.querySelector(${JSON.stringify(esel)});return e?String(e.innerText||'').trim():''})()`))
    if (!gotBody) throw new PublishError('正文回读为空。' + fmt(diag), 'ERR_BODY_NOT_FILLED', diag)
  }
  const ready = await until(async () => { diag = await diagnose(cdp, page); if (diag.loginWall) return { done: true, stop: 'login' }; if (diag.riskWall) return { done: true, stop: 'risk' }; if (diag.flags?.publishFailed) return { done: true, stop: 'failed' }; if (diag.publish?.visible && !diag.publish.disabled) return { done: true, stop: 'ok' }; return { done: false } }, opt.enableMs)
  if (ready.stop === 'login') throw new PublishError('发布前登录态失效。' + fmt(diag), 'ERR_LOGIN_WALL', diag)
  if (ready.stop === 'risk') throw new PublishError('发布前要求安全验证：已停手。' + fmt(diag), 'ERR_RISK_WALL', diag)
  if (ready.stop === 'failed') throw new PublishError('页面提示不能发布。' + fmt(diag), 'ERR_PUBLISH_FAILED_TEXT', diag)
  if (ready.stop !== 'ok') throw new PublishError(`发布按钮不可用（提交中/转码中/必填缺失）。${fmt(diag || {})}`, 'ERR_PUBLISH_BUTTON_DISABLED', diag)
  let clickInfo = null
  try { clickInfo = await clickPublishButton(cdp, page, diag.publishSel) } catch (e) { throw new PublishError('点击发布失败：' + String(e?.message ?? e) + '。' + fmt(diag), e?.code || 'ERR_PUBLISH_CLICK_FAILED', { ...diag, publishClick: e?.detail || null }) }
  // 从这里起动作可能已经送达平台；超时/断线只能是 unknown，绝不能自动重发。
  let res
  try { res = await until(async () => { diag = await diagnose(cdp, page); const s = detectPublishSuccess(diag); if (s.ok && String(s.via).startsWith('url-')) return { done: true, stop: 'ok', success: s }; if (diag.loginWall) return { done: true, stop: 'login' }; if (diag.riskWall) return { done: true, stop: 'risk' }; if (diag.flags?.publishFailed) return { done: true, stop: 'failed' }; return { done: false } }, opt.successMs) } catch (e) { const err = new PublishError('已点击发布，但读取结果失败，状态未知，请到创作中心人工核对；不要盲目重发。' + String(e?.message ?? e), 'ERR_RESULT_UNKNOWN', { raw: String(e?.message ?? e), click: clickInfo }); err.status = 'unknown'; err.submitted = true; throw err }
  if (res.stop === 'ok' && res.success) return { ok: true, dry: false, kind: 'video', submitted: true, verified: false, unverified: false, publicVisible: false, calibrated: true, status: 'submitted-review', stage: 'submitted-review', successVia: res.success.via, title: valid.title, bodyLength: valid.body.length, videos: 1, successUrl: String(diag?.url || ''), clickPoint: clickInfo ? { x: clickInfo.x, y: clickInfo.y } : null, note: '视频笔记已真实提交，进入平台审核；不等于公开可见或已通过审核，请到笔记管理页人工核对。' }
  const err = new PublishError(`已点击发布但未确认成功（${res.stop}，${opt.successMs / 1000}秒）：状态未知，请到创作中心人工核对，不要自动重发。${fmt(diag || {})}`, 'ERR_RESULT_UNKNOWN', diag || null)
  err.status = 'unknown'; err.submitted = true; throw err
}

export { publishButtonPoint }
