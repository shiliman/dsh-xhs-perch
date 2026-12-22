// lib/read.js
/**
 * 只读层（L1）：搜索 / 笔记详情 / 评论 / 博主 / 发现流。
 * 小红书 Web API 需要 x-s / x-t 签名，两条路径，全部未实测（unverified）：
 *   A) 外部签名服务（settings.signServiceUrl，xhs-api 兼容 POST /sign）
 *   B) CDP 页内签名兜底（在 www.xiaohongshu.com 页面里调 window._webmsxyw）
 * 接口路径与参数整理自 MIT 许可的 xhs Python 库公开源码，仅作参考，未在本机验证。
 * ============================================================================
 */
import { getJson, postJson, rateLimiter, validateOutboundUrl, sleep } from './http.js'

export const WEB_HOST = 'https://edith.xiaohongshu.com'
export const PAGE_HOST = 'https://www.xiaohongshu.com'
// 模块级缓存：插件进程内跨工具调用共享（搜索/发现拿到的 xsec_token 与标题，xhs_perch_note / xhs_perch_comments 可直接复用）
const xsecCache = new Map()
const titleCache = new Map()
const CACHE_LIMIT = 400
/** 笔记 id 归一化：去首尾空白、去 # 后缀、统一小写（缓存 key 与 noteUrl 都走它） */
export function normNoteId(id) {
  return String(id ?? '').trim().replace(/#.*/, '').toLowerCase()
}
function mapSet(map, key, val) {
  if (!key || !val) return
  if (map.has(key)) map.delete(key)
  map.set(key, val)
  while (map.size > CACHE_LIMIT) map.delete(map.keys().next().value)
}

/** 供互动层复用：搜索/发现/详情拿到的 xsec_token（按 id 缓存；没有就返回空串） */
export function cachedXsecToken(id) {
  const key = normNoteId(id)
  return key ? String(xsecCache.get(key) || '') : ''
}


/**
 * 接口台账（面板与 README 同源）。
 * verified  : 本机实测可用（本插件 API 直连暂无 verified；DOM 兜底见 README）
 * unverified: 路径/参数整理自公开资料，未实测
 * cdp       : 依赖专用浏览器通道（登录态）
 * sign      : 依赖外部签名服务
 */
export const API_LEDGER = [
  { id: 'search/notes', name: '搜索笔记', api: 'POST /api/sns/web/v1/search/notes', access: 'sign 或 cdp', status: 'unverified' },
  { id: 'feed/note', name: '笔记详情', api: 'POST /api/sns/web/v1/feed', access: 'sign 或 cdp', status: 'unverified' },
  { id: 'comment/page', name: '笔记评论', api: 'GET /api/sns/web/v2/comment/page', access: 'sign 或 cdp', status: 'unverified' },
  { id: 'user/otherinfo', name: '博主资料', api: 'GET /api/sns/web/v1/user/otherinfo', access: 'sign 或 cdp', status: 'unverified' },
  { id: 'user/posted', name: '博主笔记列表', api: 'GET /api/sns/web/v1/user_posted', access: 'sign 或 cdp', status: 'unverified' },
  { id: 'homefeed', name: '发现/推荐流', api: 'POST /api/sns/web/v1/homefeed', access: 'sign 或 cdp', status: 'unverified' },
  {
    id: 'publish/cdp',
    name: '图文笔记发布（CDP）',
    api: 'creator.xiaohongshu.com/publish/publish',
    access: 'cdp',
    status: 'verified',
    evidence: '2026-12-20 真机：点 xhs-publish-btn 右侧坐标 rect.x+width*0.62、rect.y+height*0.66（实测 643,771）→ 立即跳转 /publish/success「发布成功 3 秒后将返回发布页」；真机真实提交 1 条图文（标题「夜里的风有点凉」，正文 48 字，1 张图）',
    note: '提交成功=审核中，不等于公开可见：成功返回 verified=false（公开可见保守）、submitted=true、stage=submitted-review；需人工核对；写闸门仍需 dry:false + confirm:true + allowWrites',
  },
  { id: 'cookie/web_session', name: '登录态探针', api: 'CDP Storage.getCookies', access: 'cdp', status: 'unverified' },
]

// ── 结果规整（纯函数，可直接单测） ─────────────────────────

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 搜索结果条目 → 统一形状 */
export function parseSearchItem(raw = {}) {
  const card = raw.noteCard ?? raw.note_card ?? {}
  const user = card.user ?? {}
  const interact = card.interact_info ?? card.interactInfo ?? {}
  return {
    id: String(raw.id ?? card.note_id ?? ''),
    xsecToken: String(raw.xsec_token ?? raw.xsecToken ?? ''),
    title: String(card.display_title ?? card.title ?? '').slice(0, 200),
    author: String(user.nickname ?? user.nick_name ?? ''),
    userId: String(user.user_id ?? user.userid ?? ''),
    likes: num(String(interact.liked_count ?? '0').replace(/\D/g, '')),
    cover: String(card.cover?.url_default ?? card.cover?.url ?? ''),
    type: String(card.type ?? ''),
  }
}

/** 笔记详情 → 统一形状 */
export function parseNoteDetail(raw = {}) {
  const items = raw?.data?.items ?? raw?.items ?? []
  const it = Array.isArray(items) ? items[0] : null
  const note = it?.note_card ?? it?.noteCard ?? raw?.note ?? {}
  const user = note.user ?? {}
  const interact = note.interact_info ?? note.interactInfo ?? {}
  const imageList = (note.image_list ?? note.imageList ?? []).map((im) => String(im?.url ?? '')).filter(Boolean)
  const video = note.video?.media?.stream?.h264?.[0]?.master_url ?? ''
  const time = Number(note.time)
  return {
    id: String(it?.id ?? note.note_id ?? raw?.id ?? ''),
    title: String(note.title ?? '').slice(0, 200),
    desc: String(note.desc ?? '').slice(0, 2000),
    author: String(user.nickname ?? ''),
    userId: String(user.user_id ?? ''),
    likes: num(String(interact.liked_count ?? '0').replace(/\D/g, '')),
    collects: num(String(interact.collected_count ?? '0').replace(/\D/g, '')),
    comments: num(String(interact.comment_count ?? '0').replace(/\D/g, '')),
    share: num(String(interact.share_count ?? '0').replace(/\D/g, '')),
    images: imageList,
    video,
    at: Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : '',
    xsecToken: String(raw?.data?.xsec_token ?? it?.xsec_token ?? ''),
  }
}

/** 评论条目 → 统一形状 */
export function parseComment(raw = {}) {
  const user = raw.user_info ?? raw.userInfo ?? {}
  return {
    id: String(raw.id ?? ''),
    noteId: String(raw.note_id ?? ''),
    user: String(user.nickname ?? ''),
    userId: String(user.user_id ?? ''),
    text: String(raw.content ?? '').slice(0, 600),
    likes: num(String(raw.like_count ?? '0').replace(/\D/g, '')),
    at: Number(raw.create_time) > 0 ? new Date(Number(raw.create_time)).toISOString() : '',
    ipLocation: String(raw.ip_location ?? ''),
    subComments: num(raw.sub_comment_count),
  }
}

/** 博主资料 → 统一形状 */
export function parseUserInfo(raw = {}) {
  const base = raw?.data?.basic_info ?? raw?.basic_info ?? {}
  const interact = raw?.data?.interactions ?? raw?.interactions ?? []
  const stats = {}
  for (const it of Array.isArray(interact) ? interact : []) {
    const t = String(it.type ?? '')
    const c = num(String(it.count ?? '0').match(/\d+/)?.[0] ?? '0') || num(it.count)
    if (t === 'fans') stats.fans = c
    if (t === 'follows') stats.follows = c
    if (t === 'interaction') stats.notes = c
  }
  return {
    id: String(base.user_id ?? raw?.data?.user_id ?? ''),
    nickname: String(base.nickname ?? ''),
    desc: String(base.desc ?? '').slice(0, 300),
    gender: String(base.gender ?? ''),
    ipLocation: String(base.ip_location ?? ''),
    fans: stats.fans ?? 0,
    follows: stats.follows ?? 0,
    notes: stats.notes ?? 0,
  }
}

/** 发现流条目 → 统一形状（复用搜索条目形状） */
export function parseFeedItem(raw = {}) {
  return parseSearchItem(raw)
}

// ── 读取器 ────────────────────────────────────────────────

/**
 * 创建只读读取器。
 * @param {object} deps
 *   settings   规整后的设置（signServiceUrl / readPerMinute）
 *   getCdp     可选：async () => 已连接的 { cdp, page }（CDP 页内签名模式）
 *   fetchImpl  测试注入
 */
export function createReader(deps = {}) {
  const settings = deps.settings && typeof deps.settings === 'object' ? deps.settings : {}
  // 按使用者自己的节奏来：只保留每分钟上限（默认 20），不额外加拟人抖动/间隔
  const rate = rateLimiter({ perMinute: settings.readPerMinute ?? 20 })
  const fetchImpl = deps.fetchImpl || null
  const dnsLookupImpl = typeof deps.dnsLookupImpl === 'function' ? deps.dnsLookupImpl : null
  const getCdp = typeof deps.getCdp === 'function' ? deps.getCdp : null
  // 搜索/发现卡片里带 xsec_token；部分笔记直接按 id 打开会 404，缓存已移到模块级（跨工具调用共享）

  /** 拿 x-s / x-t 头：先签名服务，失败且有 CDP 再页内签名；都没有如实抛错 */
  async function signHeaders(uri, data) {
    const base = String(settings.signServiceUrl ?? '').trim().replace(/\/+$/, '')
    if (base) {
      validateOutboundUrl(base, { label: '签名服务地址' })
      const r = await postJson(`${base}/sign`, { uri, data: JSON.stringify(data ?? {}), a1: '', web_session: '' }, { timeoutMs: 15000, fetchImpl, dnsLookupImpl })
      if (r && r['x-s']) return { 'x-s': String(r['x-s']), 'x-t': String(r['x-t'] ?? ''), via: 'sign-service' }
    }
    if (getCdp) {
      const { cdp, page } = await getCdp()
      const raw = await cdp.eval(page, `(async () => {
        try {
          const s = await window._webmsxyw(${JSON.stringify(uri)}, ${JSON.stringify(data ?? {})});
          if (!s) return 'no-sign';
          return JSON.stringify({ 'x-s': s['X-s'] ?? s['x-s'] ?? '', 'x-t': String(s['X-t'] ?? s['x-t'] ?? '') });
        } catch (e) { return 'sign-error:' + e.message; }
      })()`)
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const h = JSON.parse(raw)
        if (h['x-s']) return { 'x-s': h['x-s'], 'x-t': h['x-t'], via: 'cdp-page' }
      }
    }
    throw new Error('拿不到签名（x-s/x-t）：未配置可用的签名服务，专用浏览器通道也不可用。配置 signServiceUrl 或先打开登录页。')
  }

  /** 直连 API（带签名头）；HTTP 非 2xx / 结构异常如实抛错 */
  async function apiGet(uri, headers = {}) {
    const h = await signHeaders(uri, {})
    const r = await getJson(WEB_HOST + uri, {
      rate,
      fetchImpl,
      dnsLookupImpl,
      headers: {
        ...h,
        origin: PAGE_HOST,
        referer: PAGE_HOST + '/',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-xhs-perch/0.1.2',
        ...headers,
      },
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}：${String(r.text ?? '').slice(0, 160)}`)
    if (!r.json || typeof r.json !== 'object') throw new Error('返回不是合法 JSON')
    if (r.json.code !== undefined && Number(r.json.code) !== 0 && Number(r.json.code) !== 200) {
      throw new Error(`接口 code ${r.json.code}：${String(r.json.msg ?? r.json.message ?? '')}`)
    }
    return r.json
  }

  /** 直连 POST（搜索/发现流/笔记详情这类需要 JSON body 的接口）；错误码如实抛错 */
  async function apiPost(uri, data) {
    const h = await signHeaders(uri, data)
    const r = await postJson(WEB_HOST + uri, data, {
      timeoutMs: 15000,
      fetchImpl,
      dnsLookupImpl,
      headers: {
        ...h,
        origin: PAGE_HOST,
        referer: PAGE_HOST + '/',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-xhs-perch/0.1.2',
      },
    })
    if (r && typeof r === 'object' && r.code !== undefined && Number(r.code) !== 0 && Number(r.code) !== 200) {
      throw new Error(`接口 code ${r.code}：${String(r.msg ?? r.message ?? '')}`)
    }
    return r
  }

  /** CDP 页内 fetch 兜底（带签名的完整请求在页面上下文里发；支持 GET 与 JSON POST） */
  async function pageFetch(uri, data) {
    if (!getCdp) throw new Error('CDP 通道不可用，页内兜底失败')
    const { cdp, page } = await getCdp()
    const h = await signHeaders(uri, data)
    const isPost = data !== null && data !== undefined
    const headers = { 'x-s': h['x-s'], 'x-t': h['x-t'] }
    if (isPost) headers['content-type'] = 'application/json;charset=UTF-8'
    const init = {
      method: isPost ? 'POST' : 'GET',
      headers,
      credentials: 'include',
      ...(isPost ? { body: JSON.stringify(data ?? {}) } : {}),
    }
    const raw = await cdp.eval(page, `(async () => {
      try {
        const resp = await fetch(${JSON.stringify(WEB_HOST + uri)}, ${JSON.stringify(init)});
        return JSON.stringify({ status: resp.status, body: await resp.text() });
      } catch (e) {
        return JSON.stringify({ status: 0, error: String(e && e.message || e) });
      }
    })()`)
    let parsed = null
    try {
      parsed = JSON.parse(String(raw))
    } catch {
      throw new Error('页内兜底返回不可解析')
    }
    if (parsed.error) throw new Error('页内兜底失败：' + parsed.error)
    if (Number(parsed.status) !== 200) throw new Error(`页内兜底 HTTP ${parsed.status}`)
    let j
    try {
      j = JSON.parse(parsed.body)
    } catch {
      throw new Error('页内兜底返回不是 JSON：' + String(parsed.body).slice(0, 120))
    }
    if (j && typeof j === 'object' && j.code !== undefined && Number(j.code) !== 0 && Number(j.code) !== 200) {
      throw new Error(`接口 code ${j.code}：${String(j.msg ?? j.message ?? '')}`)
    }
    return j
  }

  async function read(uri, data = null) {
    try {
      return data === null ? await apiGet(uri) : await apiPost(uri, data)
    } catch (e) {
      // 直连失败且不是签名缺失/签名服务地址非法时，才尝试页内兜底
      const msg = String(e?.message ?? '')
      if (msg.includes('拿不到签名') || msg.includes('签名服务地址')) throw e
      try {
        return await pageFetch(uri, data)
      } catch (e2) {
        // 页内兜底（带登录 cookie）拿到的接口错误码最可信，优先报它；
        // 只有兜底本身不可用/网络失败时才回退到直连错误（避免把 -101 这类“没带 cookie”的假原因当结论）
        const m2 = String(e2?.message ?? '')
        if (m2.includes('接口 code ')) throw e2
        if (msg.includes('接口 code ')) throw e
        throw e2
      }
    }
  }

  // ── DOM 兜底（API 被风控 300011 / 签名不完整时，直接用专用 Edge 页面读） ──
  async function domOpen(url, waitExpr, timeoutMs = 9000) {
    if (!getCdp) throw new Error('CDP 通道不可用，页面读取失败')
    const { cdp, page } = await getCdp()
    try { await cdp.send('Page.enable') } catch { /* ignore */ }
    await cdp.send('Page.navigate', { url })
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await sleep(450)
      const ok = await cdp.eval(page, waitExpr).catch(() => false)
      if (ok) break
    }
    await sleep(700)
    return { cdp, page }
  }

  const parseCount = (s) => {
    const m = String(s || '').replace(/,/g, '').match(/[0-9.]+(?:万|w|W)?/)
    if (!m) return 0
    const n = parseFloat(m[0])
    return Math.round(/万|w|W/.test(m[0]) ? n * 10000 : n)
  }

  async function domCards(url, limit = 20) {
    const lim = Math.max(1, Math.min(50, Number(limit) || 20))
    const { cdp, page } = await domOpen(url, `document.querySelectorAll('section.note-item, .note-item').length > 0`)
    const raw = await cdp.eval(page, `(() => {
      const out = [];
      for (const e of [...document.querySelectorAll('section.note-item, .note-item')].slice(0, ${lim})) {
        const a = e.querySelector('a.cover') || e.querySelector('a[href*="/search_result/"]') || e.querySelector('a[href*="/explore/"]');
        const href = a ? String(a.getAttribute('href') || '') : '';
        const m = href.match(/(?:explore|search_result)\\/([0-9a-fA-F]{24})/);
        const id = (m && m[1]) || String(e.getAttribute('data-note-id') || '');
        if (!id) continue;
        const tok = href.match(/[?&]xsec_token=([^&]+)/);
        const titleEl = e.querySelector('a.title, .footer .title, .title');
        const footer = e.querySelector('.footer');
        const footerLines = footer ? String(footer.innerText || '').split(/\\n+/).map((s) => s.trim()).filter(Boolean) : [];
        const title = (titleEl ? String(titleEl.innerText || '') : (footerLines[0] || String(e.innerText || ''))).replace(/\\s+/g, ' ').trim();
        const img = e.querySelector('img');
        const authorEl = e.querySelector('.name, .author-wrapper .name, .author .name, .user-name, .author-name');
        const likeEl = e.querySelector('.count, .like-wrapper .count, .like .count');
        out.push({
          id,
          xsecToken: tok ? decodeURIComponent(tok[1]) : '',
          title: title.slice(0, 200),
          author: authorEl ? String(authorEl.innerText || '').trim() : '',
          likes: likeEl ? String(likeEl.innerText || '').trim() : '',
          cover: img ? String(img.src || '') : '',
          type: e.querySelector('.play-icon, .video-icon') ? 'video' : 'normal',
        });
      }
      return out;
    })()`)
    const items = (Array.isArray(raw) ? raw : []).map((x) => ({
      id: String(x.id || ''),
      xsecToken: String(x.xsecToken || ''),
      title: String(x.title || '').slice(0, 200),
      author: String(x.author || ''),
      userId: '',
      likes: parseCount(x.likes),
      cover: String(x.cover || ''),
      type: String(x.type || ''),
    })).filter((x) => x.id)
    for (const it of items) {
      if (it.xsecToken) mapSet(xsecCache, normNoteId(it.id), it.xsecToken)
      if (it.title) mapSet(titleCache, it.id, it.title)
    }
    return { raw: { source: 'dom', count: items.length }, items }
  }

  async function domSearch(keyword, pageNum, pageSize) {
    const lim = Math.max(1, Math.min(50, Number(pageSize) || 20))
    const url = `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(keyword)}&source=web_explore_feed&type=51`
    const r = await domCards(url, Math.max(lim * 2, 12))
    return { raw: { ...r.raw, keyword, page: pageNum }, items: r.items.slice(0, lim) }
  }

  async function domFeed(num) {
    return await domCards('https://www.xiaohongshu.com/explore', num)
  }

  async function domNote(id, xsecToken = '') {
    const url = `https://www.xiaohongshu.com/explore/${encodeURIComponent(id)}` +
      (xsecToken ? `?xsec_token=${encodeURIComponent(xsecToken)}&xsec_source=pc_feed` : '')
    let { cdp, page } = await domOpen(url, `!!(document.querySelector('#detail-title') || document.querySelector('.note-content'))`, 6000)
    // 没有 token 时直接按 /explore/<id> 常被「页面不见了」；回发现页点该卡片，让站点自己带 token 打开
    const opened = await cdp.eval(page, `!!document.querySelector('#detail-title') && !/页面不见了/.test(String(document.title || ''))`).catch(() => false)
    if (!opened) {
      try {
        await cdp.send('Page.navigate', { url: 'https://www.xiaohongshu.com/explore' })
        const deadline = Date.now() + 8000
        while (Date.now() < deadline) {
          await sleep(450)
          const ok = await cdp.eval(page, `document.querySelectorAll('section.note-item, .note-item').length > 0`).catch(() => false)
          if (ok) break
        }
        await sleep(1200)
        const clicked = await cdp.eval(page, `(() => {
          const c = document.querySelector('[data-note-id="${String(id).replace(/[^0-9a-fA-F]/g, '')}"]');
          if (!c) return false;
          const a = c.querySelector('a.cover, a[href*="/explore/"]') || c;
          try { a.click(); } catch (e) { c.click(); }
          return true;
        })()`).catch(() => false)
        if (clicked) {
          const d2 = Date.now() + 8000
          while (Date.now() < d2) {
            await sleep(450)
            const ok = await cdp.eval(page, `!!document.querySelector('#detail-title')`).catch(() => false)
            if (ok) break
          }
          await sleep(1000)
        }
        // 发现页卡片刷新后可能换了顺序；用缓存的标题去搜索页找同一张卡片再点开
        const readyNow = await cdp.eval(page, `!!document.querySelector('#detail-title')`).catch(() => false)
        if (!readyNow) {
          const title = titleCache.get(String(id))
          if (title) {
            const safeId = String(id).replace(/[^0-9a-fA-F]/g, '')
            await cdp.send('Page.navigate', { url: `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(title)}&source=web_explore_feed&type=51` })
            const ds = Date.now() + 8000
            while (Date.now() < ds) {
              await sleep(450)
              const ok = await cdp.eval(page, `document.querySelectorAll('section.note-item, .note-item').length > 0`).catch(() => false)
              if (ok) break
            }
            await sleep(1000)
            const clicked2 = await cdp.eval(page, `(() => {
              const c = document.querySelector('[data-note-id="${safeId}"]');
              if (!c) return false;
              const a = c.querySelector('a.cover, a[href*="/search_result/"], a[href*="/explore/"]') || c;
              try { a.click(); } catch (e) { c.click(); }
              return true;
            })()`).catch(() => false)
            if (clicked2) {
              const d4 = Date.now() + 8000
              while (Date.now() < d4) {
                await sleep(450)
                const ok = await cdp.eval(page, `!!document.querySelector('#detail-title')`).catch(() => false)
                if (ok) break
              }
              await sleep(1000)
            }
          }
        }
      } catch { /* 保持原页面结果 */ }
    }
    // 等详情与互动数渲染（点卡片打开后是 SPA 渲染，不能立刻取）
    const d3 = Date.now() + 6000
    while (Date.now() < d3) {
      await sleep(400)
      const ok = await cdp.eval(page, `!!document.querySelector('#detail-title') && document.querySelectorAll('.interact-container .count').length >= 2`).catch(() => false)
      if (ok) break
    }
    await sleep(800)
    // 没打开详情页（缺 xsec_token / 笔记已删）时如实报错，不能把 explore 首页标题冒充成笔记
    const ready = await cdp.eval(page, `!!document.querySelector('#detail-title')`).catch(() => false)
    if (!ready) {
      throw new Error('笔记详情页没打开（可能缺少 xsec_token 或笔记已删除/被限制）；请从 xhs_perch_search 的结果拿带 xsecToken 的条目再试')
    }
    const raw = await cdp.eval(page, `(() => {
      const q = (s) => document.querySelector(s);
      const title = String(q('#detail-title')?.innerText || document.title || '').replace(/ - 小红书$/, '').trim();
      const desc = String(q('#detail-desc')?.innerText || '').replace(/\\s+/g, ' ').trim();
      const author = String(q('.author-wrapper .username')?.innerText || q('.author-container .name')?.innerText || q('.username')?.innerText || '').trim();
      const hrefUser = String(q('.author-wrapper a[href*="/user/profile/"]')?.getAttribute('href') || '');
      const um = hrefUser.match(/\\/user\\/profile\\/([0-9a-fA-F]{24})/);
      const counts = [...document.querySelectorAll('.interact-container .count')].map(e => String(e.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
      const imgs = [...document.querySelectorAll('.swiper-slide img, .note-image img, .media-container img, .img-container img')].map(i => String(i.src || '')).filter(s => s && !s.startsWith('data:'));
      const metaImg = String(q('meta[property="og:image"]')?.getAttribute('content') || '');
      const metaVid = String(q('meta[property="og:video"]')?.getAttribute('content') || q('meta[property="og:video:url"]')?.getAttribute('content') || '');
      const vEl = q('video');
      const videoSrc = vEl ? String(vEl.currentSrc || vEl.src || '') : metaVid;
      return { href: location.href, title, desc, author, userId: um ? um[1] : '', counts, images: [...new Set(imgs)].slice(0, 20), metaImg, videoSrc };
    })()`)
    const numOf = (s) => {
      const m = String(s || '').replace(/,/g, '').match(/[0-9.]+(?:万|w|W)?/)
      if (!m) return 0
      const n = parseFloat(m[0])
      return Math.round(/万|w|W/.test(m[0]) ? n * 10000 : n)
    }
    const c = Array.isArray(raw.counts) ? raw.counts : []
    const imageList = Array.isArray(raw.images) ? raw.images.slice(0, 20) : []
    // 视频笔记没有图集时，用 og:image 当封面/首图（只作封面展示，不冒充视频本身）
    if (!imageList.length && raw.metaImg && !/picasso-static|fe-platform/.test(String(raw.metaImg))) imageList.push(String(raw.metaImg))
    const note = {
      id,
      title: String(raw.title || '').slice(0, 200),
      desc: String(raw.desc || '').slice(0, 2000),
      author: String(raw.author || ''),
      userId: String(raw.userId || ''),
      likes: numOf(c[0]),
      collects: numOf(c[1]),
      comments: numOf(c[2]),
      share: numOf(c[3]),
      images: imageList,
      video: String(raw.videoSrc || ''),
      at: '',
      xsecToken: String(xsecToken || ''),
    }
    return { raw: { source: 'dom', href: raw.href || url }, note }
  }

  async function domComments(id, xsecToken = '', limit = 20) {
    const lim = Math.max(1, Math.min(50, Number(limit) || 20))
    const tok = String(xsecToken || cachedXsecToken(id) || '')
    const url = `https://www.xiaohongshu.com/explore/${encodeURIComponent(id)}` +
      (tok ? `?xsec_token=${encodeURIComponent(tok)}&xsec_source=pc_feed` : '')
    const { cdp, page } = await domOpen(url, `document.querySelectorAll('.comment-inner-container, .comment-item').length > 0`)
    await sleep(1000)
    const raw = await cdp.eval(page, `(() => {
      const out = []; const seen = new Set();
      for (const e of [...document.querySelectorAll('.comment-inner-container, .comment-item')].slice(0, 60)) {
        const user = String(e.querySelector('.name, .user-name, .username')?.innerText || '').trim();
        const textEl = e.querySelector('.note-text, .content, .comment-content');
        const text = String(textEl ? textEl.innerText : e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 600);
        const key = user + '|' + text;
        if (!text || seen.has(key)) continue;
        seen.add(key);
        const likeEl = e.querySelector('.like .count, .like-count, .like-wrapper .count');
        const info = String(e.querySelector('.info, .date')?.innerText || '').replace(/\\s+/g, ' ').trim();
        out.push({ user, text, likes: likeEl ? String(likeEl.innerText || '').trim() : '', info });
      }
      return out.slice(0, ${lim});
    })()`)
    const items = (Array.isArray(raw) ? raw : []).map((x) => ({
      id: '',
      noteId: id,
      user: String(x.user || ''),
      userId: '',
      text: String(x.text || ''),
      likes: parseCount(x.likes),
      at: String(x.info || ''),
      ipLocation: '',
      subComments: 0,
    }))
    return { raw: { source: 'dom', count: items.length }, items, cursor: '', hasMore: false }
  }

  async function domUser(userId, num = 10) {
    const n = Math.min(30, Math.max(1, Number(num) || 10))
    const url = `https://www.xiaohongshu.com/user/profile/${encodeURIComponent(userId)}`
    const { cdp, page } = await domOpen(url, `!!(document.querySelector('.user-name, .user-info, .info-part, section.note-item, .note-item'))`)
    await sleep(1000)
    const raw = await cdp.eval(page, `(() => {
      const t = (s) => String(document.querySelector(s)?.innerText || '').replace(/\\s+/g, ' ').trim();
      const cards = [];
      for (const e of [...document.querySelectorAll('section.note-item, .note-item')].slice(0, ${n})) {
        const a = e.querySelector('a.cover') || e.querySelector('a[href*="/search_result/"]') || e.querySelector('a[href*="/explore/"]');
        const href = a ? String(a.getAttribute('href') || '') : '';
        const m = href.match(/(?:explore|search_result)\\/([0-9a-fA-F]{24})/);
        const id = (m && m[1]) || String(e.getAttribute('data-note-id') || '');
        if (!id) continue;
        const tokEl = e.querySelector('a[href*="xsec_token="]');
        const tok = (href.match(/[?&]xsec_token=([^&]+)/) || String(tokEl ? tokEl.getAttribute('href') || '' : '').match(/[?&]xsec_token=([^&]+)/));
        const titleEl = e.querySelector('a.title, .footer .title, .title');
        const footer = e.querySelector('.footer');
        const footerLines = footer ? String(footer.innerText || '').split(/\\n+/).map((s) => s.trim()).filter(Boolean) : [];
        const title = (titleEl ? String(titleEl.innerText || '') : (footerLines[0] || String(e.innerText || ''))).replace(/\\s+/g, ' ').trim();
        const img = e.querySelector('img');
        const authorEl = e.querySelector('.name, .author-wrapper .name, .author .name, .user-name');
        const likeEl = e.querySelector('.count, .like-wrapper .count, .like .count');
        cards.push({ id, xsecToken: tok ? decodeURIComponent(tok[1]) : '', title: title.slice(0, 200), author: authorEl ? String(authorEl.innerText || '').trim() : '', likes: likeEl ? String(likeEl.innerText || '').trim() : '', cover: img ? String(img.src || '') : '' });
      }
      const counts = [...document.querySelectorAll('.user-interactions .count')].map((e) => String(e.innerText || '').trim()).filter(Boolean);
      return { href: location.href, nickname: t('.user-name, .name'), desc: t('.user-desc, .desc'), cards, counts };
    })()`)
    const notes = (Array.isArray(raw.cards) ? raw.cards : []).map((x) => ({
      id: String(x.id || ''),
      xsecToken: String(x.xsecToken || ''),
      title: String(x.title || '').slice(0, 200),
      author: String(x.author || ''),
      userId: '',
      likes: parseCount(x.likes),
      cover: String(x.cover || ''),
      type: '',
    })).filter((x) => x.id)
    for (const it of notes) {
      if (it.xsecToken) mapSet(xsecCache, normNoteId(it.id), it.xsecToken)
      if (it.title) mapSet(titleCache, it.id, it.title)
    }
    const ucounts = Array.isArray(raw.counts) ? raw.counts : []
    return {
      raw: { source: 'dom', href: raw.href || url },
      user: {
        id: userId,
        nickname: String(raw.nickname || ''),
        desc: String(raw.desc || '').slice(0, 300),
        gender: '',
        ipLocation: '',
        follows: parseCount(ucounts[0]),
        fans: parseCount(ucounts[1]),
        notes: notes.length,
      },
      notes,
    }
  }

  async function withDom(fn, fallback, label) {
    try {
      return await fn()
    } catch (e) {
      if (!getCdp) throw e
      try {
        return await fallback()
      } catch (e2) {
        throw new Error(`${label}接口失败：${String(e?.message ?? e)}；页面读取也失败：${String(e2?.message ?? e2)}`)
      }
    }
  }

  return {
    rate,
    /** 搜笔记（keyword 必填） */
    async search(keyword, { page = 1, pageSize = 20 } = {}) {
      const kw = String(keyword ?? '').trim()
      if (!kw) throw new Error('缺搜索词')
      const data = {
        keyword: kw,
        page: Math.max(1, page),
        page_size: Math.min(50, Math.max(1, pageSize)),
        search_id: '',
        sort: 'general',
        note_type: 0,
      }
      return withDom(async () => {
        const j = await read('/api/sns/web/v1/search/notes', data)
        const items = j?.data?.items ?? []
        return { raw: j, items: (Array.isArray(items) ? items : []).map(parseSearchItem).filter((x) => x.id) }
      }, () => domSearch(kw, page, pageSize), '搜索')
    },
    /** 笔记详情（id + xsecToken 可选） */
    async note(id, xsecToken = '') {
      const nid = normNoteId(id)
      if (!nid) throw new Error('缺笔记 id')
      // 显式 token 优先；否则用最近搜索/发现缓存的 token（部分笔记没 token 会「页面不见」）
      const tok = String(xsecToken || cachedXsecToken(nid) || '')
      // 显式传进来的 token 也回写缓存：这样互动层（xhs_perch_comment/like/fav）用 id 就能打开同一条笔记
      if (tok && String(xsecToken || '').trim()) mapSet(xsecCache, normNoteId(nid), tok)
      const body = { source_note_id: nid, image_formats: ['jpg', 'webp', 'avif'], extra: { xsec_source: 'pc_feed', xsec_token: tok } }
      return withDom(async () => {
        const j = await read('/api/sns/web/v1/feed', body)
        const note = parseNoteDetail(j)
        if (note.xsecToken) mapSet(xsecCache, normNoteId(note.id), note.xsecToken)
        return { raw: j, note }
      }, () => domNote(nid, tok), '笔记详情')
    },
    /** 笔记评论 */
    async comments(id, { cursor = '', xsecToken = '' } = {}) {
      const nid = normNoteId(id)
      if (!nid) throw new Error('缺笔记 id')
      const uri = `/api/sns/web/v2/comment/page?note_id=${encodeURIComponent(nid)}&cursor=${encodeURIComponent(String(cursor))}&top_comment_id=&image_formats=jpg,webp,avif`
      return withDom(async () => {
        const j = await read(uri)
        const items = j?.data?.comments ?? []
        return {
          raw: j,
          items: (Array.isArray(items) ? items : []).map(parseComment).filter((x) => x.id),
          cursor: String(j?.data?.cursor ?? ''),
          hasMore: j?.data?.has_more === true,
        }
      }, () => domComments(nid, xsecToken), '评论')
    },
    /** 博主资料 + 最近笔记 */
    async user(userId, { num = 10 } = {}) {
      const uid = String(userId ?? '').trim()
      if (!uid) throw new Error('缺博主 id')
      return withDom(async () => {
        const info = await read(`/api/sns/web/v1/user/otherinfo?target_user_id=${encodeURIComponent(uid)}`)
        const posted = await read(`/api/sns/web/v1/user_posted?num=${Math.min(30, Math.max(1, num))}&cursor=&user_id=${encodeURIComponent(uid)}&image_formats=jpg,webp,avif`)
        const notes = (posted?.data?.notes ?? []).map(parseSearchItem).filter((x) => x.id)
        return { raw: info, user: parseUserInfo(info), notes }
      }, () => domUser(uid, num), '博主')
    },
    /** 发现/推荐流 */
    async feed({ num = 20 } = {}) {
      const n = Math.min(50, Math.max(1, num))
      const data = {
        cursor_score: '',
        num: n,
        refresh_type: 1,
        note_index: 0,
        unread_begin_note_id: '',
        unread_end_note_id: '',
        unread_note_count: 0,
        category: 'homefeed_recommend',
        search_key: '',
        need_num: n,
        image_scenes: ['FD_PRV_WEBP', 'FD_WM_WEBP'],
      }
      return withDom(async () => {
        const j = await read('/api/sns/web/v1/homefeed', data)
        const items = j?.data?.items ?? []
        return { raw: j, items: (Array.isArray(items) ? items : []).map(parseFeedItem).filter((x) => x.id) }
      }, () => domFeed(n), '发现流')
    },
  }
}
