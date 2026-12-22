// lib/interact.js
/**
 * 互动层（L2）：点赞 / 收藏 / 评论。
 * 全部走 CDP 页面操作，全部未实测（unverified）：
 *   · 在笔记页（www.xiaohongshu.com/explore/<id>）找互动按钮后真鼠标点
 *   · 选择器与按钮位置未校准，找不到时如实报错，绝不假装成功
 *   · 开关（likeOn/favOn/commentOn）默认关；真实写同发布走三重闸门 + 冷却 + 额度
 * ============================================================================
 */
import { sleep } from './http.js'
import { cachedXsecToken, normNoteId } from './read.js'

export const NOTE_PAGE_URL = 'https://www.xiaohongshu.com/explore/'

/** 候选选择器：按优先级试，全部找不到就报「未找到（选择器未验证）」 */
const SELECTORS = {
  // 2026-12-22 真机：详情页底部 `.interactions.engage-bar` 才是主笔记操作条；
  // 页面底层仍保留几十张发现流卡片，它们也有 `.like-wrapper`（且在视口外）。
  // 必须先限定到主操作条，不能点到别人的卡片。
  like: [
    // 真机：wrapper 中心上方叠着 40×40 的 .like-lottie 动画层，点中心会落在它上面不触发点赞；
    // 真正可点的是左侧 24×24 的心形图标本体（点后 interactInfo.liked 992→993）。
    '.interactions.engage-bar .like-wrapper .like-icon',
  ],
  fav: [
    '.interactions.engage-bar .collect-wrapper .collect-icon',
  ],
  // 2026-12-20 真机：评论输入是 <p id="content-textarea" contenteditable="true" class="content-input">
  commentInput: [
    '#content-textarea',
    '.engage-bar p.content-input',
    '.engage-bar .content-input[contenteditable="true"]',
    '.engage-bar [contenteditable="true"]',
  ],
  // 2026-12-20 真机：评论发送是 engage-bar 里的 <button class="btn submit">发送</button>；
  // .bottom-box-right-submit-button 是页面顶部搜索框的提交图标，不能点（之前点了它，评论没发出去）
  commentSubmit: [
    '.engage-bar button.btn.submit',
    '.engage-bar .btn.submit',
    '.engage-bar button[class*="submit"]',
    '.engage-bar .submit-btn',
  ],
}

/** 部分笔记直接按 /explore/<id> 打开会 404；用搜索/发现缓存里的 xsec_token 拼出可读链接 */
function noteUrl(id) {
  const nid = normNoteId(id)
  const token = cachedXsecToken(nid)
  return NOTE_PAGE_URL + encodeURIComponent(nid) + (token ? `?xsec_token=${encodeURIComponent(token)}&xsec_source=pc_feed` : '')
}

async function clickFirstMatch(cdp, page, selectors, label, { domOnly = false } = {}) {
  const attempts = []
  for (const sel of selectors) {
    try {
      const rect = await cdp.eval(page, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return 'none';
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return 'invisible';
        const vw = window.innerWidth || document.documentElement.clientWidth || 0;
        const vh = window.innerHeight || document.documentElement.clientHeight || 0;
        const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
        if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) return 'offscreen';
        return JSON.stringify([cx, cy]);
      })()`)
      if (typeof rect === 'string' && rect.startsWith('[')) {
        const [x, y] = JSON.parse(rect)
        await cdp.connect(page)
        // 2026-12-22 真机：收藏图标在 350ms 悬停后由站点浮层接管真实指针，CDP 鼠标序列未改变状态；
        // 对已核实的同一条收藏 wrapper 调 DOM click 则稳定触发真实请求（collected 84→85→84）。
        // 只用于收藏图标；结果仍必须由 interactInfo 变为 collected:true 才能确认。
        if (domOnly) {
          await cdp.eval(page, `(() => { const icon = document.querySelector(${JSON.stringify(sel)}); if (!icon) throw new Error('button gone'); const target = icon.closest('.collect-wrapper') || icon; if (typeof target.click !== 'function') throw new Error('click unavailable'); target.click(); return true })()`)
          await sleep(500)
          return sel
        }
        // 2026-12-22 真机成功序列：悬停 350ms → 按下（buttons=1）120ms → 松开（buttons=0）。
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 })
        await sleep(350)
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
        await sleep(120)
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
        await sleep(500)
        return sel
      }
      attempts.push(`${sel}: ${typeof rect === 'string' ? rect : typeof rect}`)
    } catch (e) {
      attempts.push(`${sel}: ${e?.message || e}`)
      /* 换下一个候选 */
    }
  }
  throw new Error(`${label}失败：页面上没找到可点击的互动按钮（选择器未验证或页面改版），未做任何写操作。诊断：${attempts.slice(0, 4).join(' | ') || '无候选'}`)
}

/** 打开/复用笔记页，不关闭其他标签页 */
async function openNotePage(cdp, id, xsecToken = '') {
  const nid = normNoteId(id) || String(id || '')
  const token = String(xsecToken || '').trim() || cachedXsecToken(nid)
  const url = NOTE_PAGE_URL + encodeURIComponent(nid) + (token ? `?xsec_token=${encodeURIComponent(token)}&xsec_source=pc_feed` : '')
  const pages = await cdp.pages().catch(() => [])
  let page = (pages || []).find((p) => p.type === 'page' && String(p.url || '').includes(nid))
  if (!page) {
    page = await cdp.openPage(url)
    await sleep(800)
  }
  await cdp.connect(page)
  // 写前必须取新快照：旧快照可能在别处取消点赞后仍是 liked:true，不能拿它判 already。
  // 一次性查询标记还能区分旧文档（已可读却尚未被新页面替换）与新 DOM，避免重载竞态。
  const marker = `_xhsp_r=${Date.now()}`
  const freshUrl = url + (url.includes('?') ? '&' : '?') + marker
  // 站点加载后会把未知查询参数从地址栏清掉，所以不能用 URL 是否仍带 marker 判重载完成；
  // 在旧 document 上放一个哨兵，新 document 不继承它。哨兵消失才说明真的换了页面。
  await cdp.eval(page, `window.__xhspReloadMarker = ${JSON.stringify(marker)}`).catch(() => {})
  await cdp.send('Page.enable')
  await cdp.send('Page.navigate', { url: freshUrl })
  let loaded = false
  for (let i = 0; i < 18; i++) {
    await sleep(500)
    const ready = await cdp.eval(page, INTERACT_PROBE(nid)).catch(() => '')
    const domReady = await cdp.eval(page, `(() => window.__xhspReloadMarker !== ${JSON.stringify(marker)} && document.readyState !== 'loading' && !!document.querySelector('.interactions.engage-bar .like-wrapper .like-icon'))()`).catch(() => false)
    try { if (JSON.parse(String(ready || '{}')).ready && domReady) { loaded = true; break } } catch { /* wait */ }
  }
  if (!loaded) throw new Error(`笔记 ${nid} 刷新超时：未取得新页面的互动状态，未做任何写操作`)
  await sleep(600)
  return page
}

/** 读取页面的真实互动状态：优先 window.__INITIAL_STATE__ 的 interactInfo（含布尔状态与计数） */
function INTERACT_PROBE(nid) {
  return `(() => {
    const s = window.__INITIAL_STATE__ || {};
    const map = (s.note && s.note.noteDetailMap) || {};
    const keys = Object.keys(map);
    let key = keys.find(k => k === ${JSON.stringify(nid)} || k.startsWith(${JSON.stringify(nid)}) || ${JSON.stringify(nid)}.startsWith(k));
    const note = key && map[key] && map[key].note;
    const info = note && note.interactInfo;
    const body = String(document.body ? document.body.innerText : '');
    if (!info) return JSON.stringify({ ready: false, url: location.href, loggedOutHint: /手机号登录|扫码登录/.test(body) });
    const lt = document.querySelector('.interactions.engage-bar .like-wrapper .count');
    const ft = document.querySelector('.interactions.engage-bar .collect-wrapper .count');
    return JSON.stringify({
      ready: true,
      id: key,
      liked: info.liked === true,
      collected: info.collected === true,
      likedCount: String(info.likedCount ?? ''),
      collectedCount: String(info.collectedCount ?? ''),
      commentCount: String(info.commentCount ?? ''),
      likeCountDom: lt ? String(lt.innerText || lt.textContent || '').trim() : '',
      collectCountDom: ft ? String(ft.innerText || ft.textContent || '').trim() : '',
      loggedOutHint: /手机号登录|扫码登录/.test(body),
      url: location.href
    });
  })()`
}
async function readInteractState(cdp, page, nid) {
  const raw = await cdp.eval(page, INTERACT_PROBE(nid)).catch(() => '')
  try { return JSON.parse(String(raw || '{}')) } catch { return { ready: false } }
}

async function toggleVerified(cdp, id, action, kind, xsecToken = '') {
  const nid = normNoteId(id) || String(id || '')
  if (!nid) throw new Error('缺笔记 id')
  const on = kind === 'like' ? action === 'like' : action === 'fav'
  const key = kind === 'like' ? 'liked' : 'collected'
  const label = kind === 'like' ? '点赞' : '收藏'
  const page = await openNotePage(cdp, nid, xsecToken)
  const before = await readInteractState(cdp, page, nid)
  if (!before.ready) throw new Error(`未能读取笔记 ${nid} 的互动状态（可能未打开、未登录或页面改版）；未做任何写操作`)
  if (before[key] === on) {
    return { ok: true, changed: false, already: true, verified: true, unverified: false, id: nid, action, selector: '', before, after: before, note: `远端状态已是「${on ? '已' : '未'}${label}」，没有重复点击` }
  }
  const sel = await clickFirstMatch(cdp, page, kind === 'like' ? SELECTORS.like : SELECTORS.fav, on ? label : '取消' + label, { domOnly: kind === 'fav' })
  let after = before
  for (let i = 0; i < 12; i++) {
    await sleep(500)
    after = await readInteractState(cdp, page, nid)
    if (after.ready && after[key] === on) break
  }
  if (after.ready && after[key] === on) {
    return {
      ok: true, changed: true, verified: true, unverified: false, id: nid, action, selector: sel,
      before: { [key]: before[key], count: before[key + 'Count'] },
      after: { [key]: after[key], count: after[key + 'Count'] },
      note: `已核对页面 interactInfo：${label}状态 ${before[key]} → ${after[key]}，计数 ${before[key + 'Count']} → ${after[key + 'Count']}`,
    }
  }
  return {
    ok: false, changed: false, verified: false, unverified: true, id: nid, action, selector: sel,
    before: { [key]: before[key], count: before[key + 'Count'] },
    after: { [key]: after?.[key], count: after?.[key + 'Count'] },
    note: `已点击${label}按钮，但页面状态没有变成目标值（可能未登录、被风控/弹验证或页面改版）。没有当作成功，请人工查看专用浏览器`,
  }
}

/**
 * 点赞 / 取消点赞（action=like|unlike）。未验证：只保证找不到按钮时如实报错。
 */
export async function likeNote({ cdp, id, action = 'like', xsecToken = '' } = {}) {
  return toggleVerified(cdp, id, action, 'like', xsecToken)
}

/**
 * 收藏 / 取消收藏（action=fav|unfav）。未验证，语义同点赞。
 */
export async function favNote({ cdp, id, action = 'fav', xsecToken = '' } = {}) {
  return toggleVerified(cdp, id, action, 'fav', xsecToken)
}

/** 数评论区里含目标文字前缀的节点数量；提交前先记基线，提交后必须增加，防止旧评论冒充当次成功。 */
async function countCommentHits(cdp, page, probe) {
  try {
    const n = await cdp.eval(page, `(() => { const els = [...document.querySelectorAll('.comment-item, .parent-comment, .comment-inner-container')]; let count = 0; for (const e of els) { const c = e.cloneNode(true); c.querySelectorAll('#content-textarea, .content-input, [contenteditable="true"]').forEach(x => x.remove()); const s = String(c.innerText || '').replace(/\\s+/g, ' '); if (s.includes(${JSON.stringify(probe)})) count++; } return count; })()`)
    return Number(n) || 0
  } catch { return 0 }
}

/**
 * 评论笔记。未验证；正文 ≤500 字（保守上限），评论框找不到就如实报错。
 */
export async function commentNote({ cdp, id, text, xsecToken = '' } = {}) {
  const nid = normNoteId(id)
  const t = String(text ?? '').trim()
  if (!nid) throw new Error('缺笔记 id')
  if (!t) throw new Error('评论内容为空')
  if (t.length > 500) throw new Error(`评论超长：${t.length} 字，本插件保守上限 500 字`)
  const page = await openNotePage(cdp, nid, xsecToken)
  const href = String((await cdp.eval(page, 'location.href')) ?? '')
  if (href.includes('/login') || href.includes('signin')) {
    throw new Error('未登录：浏览器被重定向到登录页，请先在面板「设置 → 账号」完成登录')
  }
  // 404/缺 token 时页面是「页面不见了」，先明确报出来，不再甩锅给选择器
  let pageOk = false
  try {
    pageOk = (await cdp.eval(page, `(() => { const t = String(document.title || ''); const body = String(document.body ? document.body.innerText : ''); return !/页面不见了|404/i.test(t) && !/当前笔记暂时无法浏览/.test(body) && !!(document.querySelector('#detail-title') || document.querySelector('.note-content') || document.querySelector('#content-textarea')); })()`)) === true
  } catch { /* 下面按未打开处理 */ }
  if (!pageOk) throw new Error('笔记页没打开：可能缺少 xsec_token（缓存里没有）、笔记已删或受限；请先用 xhs_perch_search / xhs_perch_feed 找到该笔记再互动')
  // 按字符切避免拆 emoji 代理对；提交前先记下评论区里已有多少条命中该前缀。
  const probe = Array.from(t).slice(0, 16).join('').replace(/\s+/g, ' ').trim()
  const beforeHits = await countCommentHits(cdp, page, probe)
  // 聚焦评论框并注入文本。2026-12-22 真机复验：自动化 Edge 在后台时 CDP 鼠标可能只移动不聚焦，
  // 直接对 contenteditable 调 focus() 后 Input.insertText 可写入文字并点亮发送键；发前仍回读文字与按钮状态。
  let focused = false
  for (const sel of SELECTORS.commentInput) {
    try {
      const r = await cdp.eval(page, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return 'no-el';
        const b = el.getBoundingClientRect();
        if (!b.width || !b.height) return 'invisible';
        try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
        const rc = el.getBoundingClientRect();
        el.focus();
        return document.activeElement === el ? 'focused' : 'not-focused';
      })()`)
      if (r === 'focused') {
        await sleep(350)
        focused = true
        break
      }
    } catch {
      /* 换下一个 */
    }
  }
  if (!focused) throw new Error('评论失败：没找到可聚焦的评论输入框（页面可能改版），未做任何写操作')
  await cdp.connect(page)
  await cdp.send('Input.insertText', { text: t })
  await sleep(900)
  // 发前核对编辑器确有文字且发送键已可用；文字没进去就停手，绝不盲点发送后假装尝试过。
  const draft = await cdp.eval(page, `(() => { const e = document.querySelector('.engage-bar #content-textarea'); const b = document.querySelector('.engage-bar button.btn.submit'); return JSON.stringify({ text: e ? String(e.innerText || '').replace(/\\u00a0/g, ' ').trim() : '', disabled: b ? !!b.disabled : true }) })()`)
  const typed = JSON.parse(String(draft || '{}'))
  if (!typed.text || !typed.text.includes(t.slice(0, Math.min(12, t.length)))) throw new Error('评论失败：文字没有进入评论框，未点击发送（未做写操作）')
  if (typed.disabled) throw new Error('评论失败：评论框已有文字但发送键不可用，未点击发送（未做写操作）')
  // 点发送
  // 按钮通过 DOM click 触发站点自己的提交处理器（后台窗口的真实指针事件不可靠）；是否发出只认评论区前后差异。
  const sel = await clickFirstMatch(cdp, page, SELECTORS.commentSubmit, '发送评论', { domOnly: true })
  await sleep(2400)
  // 平台可能弹滑块/拼图安全验证：识别到可见验证层就明确返回「被验证拦下」，不绕
  let blocked = ''
  try {
    blocked = String((await cdp.eval(page, `(() => { const body = String(document.body ? document.body.innerText : ''); const els = [...document.querySelectorAll('[class*="captcha"],[class*="slide-verify"],[class*="slider-verify"],[class*="verify-slider"],[class*="security-verify"]')]; const vis = els.some(e => { const r = e.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return false; const cls = String(e.className || ''); return /captcha/i.test(cls) || /安全验证|拖动箭头|请完成验证|拼图/.test(body); }); return vis ? 'captcha' : ''; })()`)) ?? '')
  } catch { /* ignore */ }
  if (blocked) {
    return {
      ok: false,
      attempted: true,
      sent: false,
      verified: false,
      unverified: true,
      changed: false,
      blocked: 'captcha',
      id: nid,
      text: t.slice(0, 120),
      selector: sel,
      note: '平台弹出安全验证（滑块/拼图/verify 组件），评论未确认发出；已停手不绕，请稍后人工处理后再试',
    }
  }
  // 显式剔除编辑器文字，并只认比提交前基线新增的评论节点；派发完成本身不算发送成功。
  let afterHits = beforeHits
  for (let i = 0; i < 8; i++) {
    afterHits = await countCommentHits(cdp, page, probe)
    if (afterHits > beforeHits) break
    await sleep(500)
  }
  const seen = afterHits > beforeHits
  return {
    ok: seen,
    attempted: true,
    sent: seen,
    verified: seen,
    unverified: !seen,
    changed: seen,
    id: nid,
    text: t.slice(0, 120),
    selector: sel,
    beforeHits,
    afterHits,
    before: { hits: beforeHits },
    after: { hits: afterHits },
    note: seen ? 'CDP 评论已提交，评论区已出现原文' : 'CDP 已点发送，但当前评论区没看到原文（可能审核延迟/加载慢/页面改版）；请用 xhs_perch_comments 或笔记页人工核对，不要盲目重复发',
  }
}
