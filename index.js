// index.js
/**
 * dsh-xhs-perch —— 肥鱼刷小红书（DSH 插件）
 * ============================================================================
 * 设计红线：
 *   ① 懒加载：激活时不发任何网络请求、不拉浏览器；状态检查只探端口，不 ensureChannel
 *   ② 写操作默认关：真实写需 dry:false + confirm:true + allowWrites:true，
 *      再过风控冷却 / 单飞锁 / 每日额度；失败如实报错，不写假成功
 *   ③ 输出无损：工具输出全部经 losslessJson()，路由全部 JSON.stringify 往返
 *   ④ 失败可见：未实测接口一律标 unverified（面板接口台账 / README 同源）
 * ============================================================================
 */
import { join, dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'

import { loadSettings, saveSettings, normalize, SESSION_ID_RE } from './lib/settings.js'
import { toToolParameters, losslessJson } from './lib/tools.js'
import { createLocks } from './lib/lock.js'
import { currentRisk, clearRisk, readRiskState } from './lib/risk.js'
import { appendRunLog, readRunLog } from './lib/runlog.js'
import { readHistory, markHistory } from './lib/history.js'
import { readNotes, addNote, updateNote, deleteNote, filterNotes } from './lib/notes.js'
import { countVerifiedToday, appendReceipt, readReceipts } from './lib/receipts.js'
import { readMemory } from './lib/memory.js'
import { dayKey, readDiary, readArchive, listArchiveMonths, listDiaryDates } from './lib/diary.js'
import { readPosts, appendPostRecord } from './lib/posts.js'
import {
  readPending,
  markDelivered,
  enqueue,
  canWake,
  readWakeState,
  saveWakeState,
  recordWake,
  appendWakeLog,
  inQuietHours,
  buildWakeText,
} from './lib/inbox.js'
import { Cdp, ensureChannel, channelVersion, CREATOR_HOME } from './lib/cdp.js'
import { LOGIN_URL, captureLoginQr, openLoginPage, findLoginTarget } from './lib/loginqr.js'
import { judgeCookieList, probeCookies, recordLoginTransition } from './lib/cookies.js'
import { createReader, API_LEDGER } from './lib/read.js'
import {
  publishImageNote,
  checkWriteGate,
  countTodayPosts,
  validateNotePost,
  validateImageFiles,
  VIDEO_NOTE_STATUS,
  PUBLISH_IMAGE_CALIBRATED,
  PUBLISH_STATUS,
} from './lib/publish.js'
import { likeNote, favNote, commentNote } from './lib/interact.js'
import { validateVideoNote, validateVideoFile, publishVideoNote } from './lib/video.js'
import { listDms, readDms, dmMe, sendDm, validateDmText, validateDmRecipient, DmError } from './lib/dm.js'
import { runPatrol } from './lib/patrol.js'
import {
  keyStatus,
  routeStatus,
  testModel,
  setModelKey,
  clearModelKey,
  bindUnboundModelKey,
  resolveModel,
} from './lib/model.js'

export const inject = ['tools']

/** 包根目录（不用 URL().pathname —— 中文路径会被百分号编码） */
const PKG_DIR = dirname(fileURLToPath(import.meta.url))

/** 输出渲染：统一成一段文本，模型和人看同一份 */
const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [
    {
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    },
  ],
}

/**
 * 数据目录解析：
 *   ① config.dataDir 显式指定 → 直接用；
 *   ② 默认：$DSH_HOME/dsh-xhs-perch（DSH_HOME 未设则 ~/.dsh/dsh-xhs-perch）——
 *      放在用户目录而不是 npm 包目录里，升级/重装插件不会把设置、密钥冲掉。
 *   ③ 专用浏览器 profile：<dataDir>/edge-profile/，登录态只存在那里。
 */
function defaultDataDir() {
  const envHome = String(process.env.DSH_HOME ?? '').trim()
  const dshHome = envHome && isAbsolute(envHome) ? envHome : join(homedir(), '.dsh')
  return join(dshHome, 'dsh-xhs-perch')
}
function dataDirOf(config) {
  const raw = String(config?.dataDir ?? '').trim()
  if (raw) return raw
  return defaultDataDir()
}

const oneLine = (s, n = 120) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n)

export function apply(ctx, config) {
  if (!ctx?.tools?.register) {
    console.warn('[dsh-xhs-perch] ctx.tools 不可用，工具未注册')
    return
  }

  const dataDir = dataDirOf(config)
  const locks = createLocks()

  /** 通道实例（懒建；port 变更时重建） */
  let cdpInstance = null
  let cdpPortUsed = 0
  async function getCdp(settings) {
    const port = Number(settings.cdpPort) || 9347
    if (!cdpInstance || cdpPortUsed !== port) {
      if (cdpInstance) await cdpInstance.close().catch(() => {})
      cdpInstance = new Cdp({ port, shotsDir: join(dataDir, 'shots') })
      cdpPortUsed = port
    }
    return cdpInstance
  }

  /** 确保 CDP 通道就绪（登录/真写/主动操作才调用；状态检查绝不调用） */
  async function ensureCdp(settings) {
    const port = Number(settings.cdpPort) || 9347
    const profileDir = join(dataDir, 'edge-profile')
    const r = await ensureChannel({ port, profileDir })
    return getCdp(settings)
  }

  /** 当前登录态探针（需要通道已启动；通道没启动时返回 unknown，不拉浏览器） */
  async function loginState(settings, { launch = false } = {}) {
    const port = Number(settings.cdpPort) || 9347
    const ver = await channelVersion(port)
    if (!ver) {
      if (!launch) {
        return {
          login: false,
          unknown: true,
          channelUp: false,
          reason: `专用浏览器通道未启动（端口 ${port}）；打开登录页或点「刷新登录状态」后再查`,
        }
      }
      await ensureCdp(settings)
    }
    const cdp = await getCdp(settings)
    let page
    try {
      page = await cdp.findPage('xiaohongshu.com')
      if (!page) page = await cdp.openPage('https://www.xiaohongshu.com')
      await cdp.connect(page)
    } catch (e) {
      return { login: false, unknown: true, channelUp: true, reason: '通道已启动但读页面失败：' + String(e?.message ?? e) }
    }
    const cookies = await probeCookies(cdp, page)
    const judge = judgeCookieList(cookies)
    let login = judge.login
    let reason = judge.reason || ''
    // cookie 存在 ≠ 一定登录：旧/失效 web_session 也会命中探针。页面仍弹出登录框时按未登录处理。
    if (login) {
      try {
        const pg = await cdp.eval(page, `(() => {
          const t = String(document.body && document.body.innerText || '');
          const href = String(location.href || '');
          const prompt = /登录后推荐更懂你的笔记|手机号登录|请输入手机号|扫码登录/.test(t) || /\\/(login|signin)\\b/.test(href);
          return { href, prompt };
        })()`)
        if (pg && pg.prompt) {
          login = false
          reason = '检测到登录 cookie，但页面仍显示登录框（cookie 可能已失效；请扫面板二维码或打开登录页重新登录）'
        }
      } catch { /* 页面检查失败时保留 cookie 结论 */ }
    }
    await recordLoginTransition(dataDir, login).catch(() => {})
    return { login, unknown: false, channelUp: true, reason }
  }

  /** 只读读取器（懒建；不主动拉通道——签名服务可用时完全不需要浏览器） */
  function getReader(settings) {
    return createReader({
      settings,
      getCdp: async () => {
        const cdp = await ensureCdp(settings)
        let page = await cdp.findPage('www.xiaohongshu.com')
        if (!page) page = await cdp.openPage('https://www.xiaohongshu.com')
        await cdp.connect(page)
        await sleepShort(800)
        return { cdp, page }
      },
    })
  }

  const sleepShort = (ms) => new Promise((r) => setTimeout(r, ms))

  /** 写操作公共闸（发布/互动共用）：闸门判定 → 失败抛错；通过返回 { dry } */
  async function writeGate(settings, { dry, confirm, kind = 'post', dailyCap = 0 } = {}) {
    const riskState = readRiskState(dataDir)
    const posts = kind === 'post' ? await readPosts(dataDir) : []
    const postsToday = kind === 'post' ? countTodayPosts(posts) : 0
    const g = checkWriteGate({
      dry,
      confirm,
      allowWrites: settings.allowWrites === true,
      settings,
      riskState,
      postsToday,
      kind,
      dailyCap: dailyCap || (kind === 'post' ? settings.postPerDay : 0),
    })
    if (!g.ok) {
      const err = new Error(g.message)
      err.gate = g.why
      throw err
    }
    return { dry: g.dry }
  }

  /** 互动写（点赞/收藏/评论）公共路径：开关（真实写才查）+ 闸门 + CDP 操作 + 记账 */
  async function doInteract(settings, kind, { id, text, dry, confirm, xsecToken }) {
    const caps = { like: 'likeOn', fav: 'favOn', comment: 'commentOn' }
    const daily = { like: 'likePerDay', fav: 'favPerDay', comment: 'commentPerDay' }
    const switchKey = caps[kind]
    const capKey = daily[kind]
    const wantDry = dry === undefined || dry === null ? settings.dryRunDefault !== false : Boolean(dry)
    if (!wantDry && settings[switchKey] !== true) {
      const err = new Error(`${switchKey}=false（默认关）：请先在面板「设置 → 互动」打开对应开关`)
      err.gate = 'switch'
      throw err
    }
    const { dry: effDry } = await writeGate(settings, {
      dry: wantDry,
      confirm,
      kind: 'interact',
      dailyCap: capKey === 'likePerDay' ? settings.likePerDay : capKey === 'favPerDay' ? settings.favPerDay : settings.commentPerDay,
    })
    if (effDry) {
      return {
        ok: true,
        dry: true,
        kind,
        id: String(id ?? ''),
        note: '干跑：不执行任何页面操作；真实执行需 dry:false + confirm:true + allowWrites:true + 对应开关打开',
      }
    }
    if (!locks.tryAcquire('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
    try {
      const usedToday = await countVerifiedToday(dataDir, kind)
      const capToday = Number(settings[capKey]) || 0
      if (usedToday >= capToday) throw new Error(`今日${kind}额度已用完（${usedToday}/${capToday}，按北京时间）；未执行任何写操作`)
      const cdp = await ensureCdp(settings)
      let result
      if (kind === 'like') result = await likeNote({ cdp, id, action: 'like', xsecToken: String(xsecToken ?? '') })
      else if (kind === 'fav') result = await favNote({ cdp, id, action: 'fav', xsecToken: String(xsecToken ?? '') })
      else result = await commentNote({ cdp, id, text, xsecToken: String(xsecToken ?? '') })
      const verified = result?.verified === true
      const ok = result?.ok === true && verified
      const rid = String(result?.id ?? id ?? '')
      if (ok && kind === 'like') await markHistory(dataDir, rid, { liked: result.after?.liked === true }).catch(() => {})
      if (ok && kind === 'fav') await markHistory(dataDir, rid, { faved: result.after?.collected === true }).catch(() => {})
      if (ok && kind === 'comment') await markHistory(dataDir, rid, { commented: true }).catch(() => {})
      if (result?.ok === true || result?.sent === true) await appendReceipt(dataDir, { kind, status: ok ? (result.changed === true ? 'confirmed_changed' : 'confirmed_unchanged') : 'unknown', noteId: rid, changed: result?.changed === true, verified, before: result?.before ?? null, after: result?.after ?? null, note: result?.note || '' })
      await appendRunLog(dataDir, {
        ts: new Date().toISOString(),
        type: `interact-${kind}`,
        ok,
        id: String(id ?? ''),
        verified,
        unverified: !verified,
        changed: result?.changed === true,
        ...(kind === 'like' || kind === 'fav' ? { before: result?.before ?? null, after: result?.after ?? null } : {}),
        ...(result?.note ? { note: String(result.note).slice(0, 400) } : {}),
      }).catch(() => {})
      return losslessJson(result)
    } catch (e) {
      await appendRunLog(dataDir, {
        ts: new Date().toISOString(),
        type: `interact-${kind}`,
        ok: false,
        id: String(id ?? ''),
        error: String(e?.message ?? e).slice(0, 300),
      }).catch(() => {})
      throw e
    } finally {
      locks.release('write')
    }
  }

  const dmProof = (to, text) => `${to}:${createHash('sha256').update(String(text)).digest('hex').slice(0, 32)}`

  /** 私信写入：独立开关/额度，与赞藏评论共用单飞锁和风控冷却；未知结果留痕并阻止同文重发。 */
  async function runDmSend(settings, args = {}) {
    const toUserId = validateDmRecipient(args.toUserId)
    const text = validateDmText(args.text)
    const wantDry = args.dry === undefined || args.dry === null ? settings.dryRunDefault !== false : Boolean(args.dry)
    if (!wantDry && settings.dmOn !== true) {
      const err = new Error('dmOn=false（默认关）：请先在设置里打开私信发送开关'); err.gate = 'switch'; throw err
    }
    const used = await countVerifiedToday(dataDir, 'dm_send')
    const g = checkWriteGate({ dry: wantDry, confirm: args.confirm === true, allowWrites: settings.allowWrites === true, settings, riskState: readRiskState(dataDir), postsToday: used, kind: 'dm_send', dailyCap: settings.dmPerDay })
    if (!g.ok) { const err = new Error(g.message); err.gate = g.why; throw err }
    if (g.dry) return { ok: true, dry: true, kind: 'dm', toUserId, submitted: false, changed: false, note: '干跑：只校验收件人和内容，不打开聊天、不输入、不发送。真实发送需 dry:false + confirm:true + allowWrites + dmOn。' }
    if (locks.isHeld('write') || !locks.tryAcquire('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
    const proof = dmProof(toUserId, text)
    try {
      const receipts = await readReceipts(dataDir)
      const recentUnknown = receipts.some((r) => r.kind === 'dm_send' && r.status === 'unknown' && r.note === proof && Date.now() - Date.parse(r.ts) < 24 * 3600 * 1000)
      if (recentUnknown) throw new Error('24 小时内有同一收件人、同一内容的私信结果未知：请先到小红书消息页人工核对；系统不会自动重发')
      const cdp = await ensureCdp(settings)
      const result = await sendDm({ cdp, toUserId, text, expectedSelfId: String(args.expectedSelfId || ''), expectedName: String(args.toName || '') })
      const confirmed = result.status === 'confirmed_changed' && result.confirmed === true
      const receipt = await appendReceipt(dataDir, { kind: 'dm_send', status: confirmed ? 'confirmed_changed' : 'unknown', noteId: toUserId, changed: confirmed, verified: confirmed, before: { count: result.beforeCount ?? null }, after: { count: result.afterCount ?? null, messageId: result.message?.id ?? '' }, note: proof })
      await appendRunLog(dataDir, { ts: new Date().toISOString(), type: 'dm-send', ok: confirmed, verified: confirmed, toUserId, receiptId: receipt.receiptId, status: result.status }).catch(() => {})
      return { ...result, kind: 'dm', receiptId: receipt.receiptId }
    } finally { locks.release('write') }
  }

  /** 视频笔记：与图文分开的开关与流程，共用每日发布额度和写锁。 */
  async function runVideoPublish(settings, args = {}) {
    const base = validateVideoNote({ title: String(args?.title ?? ''), body: String(args?.body ?? ''), video: args?.video ?? '' })
    const file = await validateVideoFile(base.video, { dataDir, imageRoots: settings.imageRoots })
    const valid = { ...base, video: file.path, videoBytes: file.bytes }
    const wantDry = args?.dry === undefined || args?.dry === null ? settings.dryRunDefault !== false : Boolean(args.dry)
    if (!wantDry && settings.videoOn !== true) { const err = new Error('videoOn=false（默认关）：请先在设置里打开视频笔记开关'); err.gate = 'switch'; throw err }
    const posts = await readPosts(dataDir)
    const g = checkWriteGate({ dry: wantDry, confirm: args?.confirm === true, allowWrites: settings.allowWrites === true, settings, riskState: readRiskState(dataDir), postsToday: countTodayPosts(posts), kind: 'post_video', dailyCap: settings.postPerDay })
    if (!g.ok) { const err = new Error(g.message); err.gate = g.why; throw err }
    if (locks.isHeld('write') || !locks.tryAcquire('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
    try {
      if (g.dry) {
        const record = await appendPostRecord(dataDir, { dry: true, ok: true, verified: false, kind: 'video', stage: 'dry', title: valid.title, bodyLength: valid.body.length, images: 0, videos: 1, videoBytes: valid.videoBytes, note: '干跑：本地参数/文件校验通过，未打开页面、未上传视频、未发布' })
        stateCache = { at: 0, value: null }
        return losslessJson({ ok: true, dry: true, kind: 'video', verified: false, unverified: true, submitted: false, publicVisible: false, title: valid.title, bodyLength: valid.body.length, videos: 1, videoBytes: valid.videoBytes, note: '视频笔记干跑完成：真实上传/提交尚未发生。真实发布需 dry:false + confirm:true + allowWrites + videoOn。', recordId: record.id })
      }
      const cdp = await ensureCdp(settings)
      const result = await publishVideoNote({ cdp, post: valid, dry: false })
      const record = await appendPostRecord(dataDir, { dry: false, ok: result.ok === true, verified: result.verified === true, kind: 'video', stage: result.stage ?? '', title: valid.title, bodyLength: valid.body.length, images: 0, videos: 1, videoBytes: valid.videoBytes, url: result.successUrl ?? '', note: result.note ?? '' })
      await appendRunLog(dataDir, { ts: record.at, type: 'publish-video', dry: false, ok: record.ok, verified: record.verified, stage: record.stage }).catch(() => {})
      await enqueue(dataDir, [{ type: 'publish', id: record.id, title: valid.title, text: `视频发布已提交（待人工核对）：《${valid.title}》` }]).catch(() => {})
      stateCache = { at: 0, value: null }
      return losslessJson({ ...result, recordId: record.id })
    } catch (e) {
      await appendPostRecord(dataDir, { dry: false, ok: false, verified: false, kind: 'video', stage: e?.status === 'unknown' ? 'unknown' : 'failed', title: valid.title, bodyLength: valid.body.length, images: 0, videos: 1, videoBytes: valid.videoBytes, error: String(e?.message ?? e).slice(0, 600), note: e?.status === 'unknown' ? '结果未知：不要自动重发，请到创作中心笔记管理人工核对' : '发布前/发布中明确失败，现场摘要见 error' }).catch(() => {})
      stateCache = { at: 0, value: null }
      throw e
    } finally { locks.release('write') }
  }

  // ── 工具注册 ────────────────────────────────────────────
  const register = (spec) => {
    try {
      ctx.tools.register(spec)
      return true
    } catch (e) {
      console.warn(`[dsh-xhs-perch] 注册 ${spec.name} 失败：${e?.message ?? e}`)
      return false
    }
  }

  // ── 搜索 ────────────────────────────────────────────────
  register({
    name: 'xhs_perch_search',
    description:
      '在小红书搜笔记。返回标题、作者、赞数、笔记 id、xsecToken 与封面。优先走 Web API；失败/被风控（300011）时自动走专用 Edge 页面 DOM 兜底（已实测）；API 直连未验证（unverified）。失败会如实报错。',
    parameters: toToolParameters({
      q: { type: 'string', description: '搜索关键词', required: true },
      limit: { type: 'number', description: '返回前几条，默认 10，最大 30。', default: 10 },
    }),
    output: textOutput,
    async execute(args) {
      const q = String(args?.q ?? '').trim()
      if (!q) throw new Error('缺搜索词')
      const n = Math.min(Math.max(Number(args?.limit) || 10, 1), 30)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.search(q, { pageSize: n })
      if (r.items.length === 0) throw new Error('搜索返回 0 条（接口未验证，可能被风控/签名失败/结构变化）')
      return losslessJson({
        query: q,
        unverified: true,
        total: r.items.length,
        shown: Math.min(n, r.items.length),
        items: r.items.slice(0, n).map((it) => ({
          id: it.id,
          xsecToken: it.xsecToken || '',
          title: it.title,
          author: it.author,
          likes: it.likes,
          cover: oneLine(it.cover, 200),
        })),
      })
    },
  })

  // ── 笔记详情 ────────────────────────────────────────────
  register({
    name: 'xhs_perch_note',
    description:
      '读一条小红书笔记的详情：标题、正文、作者、互动数、图片/视频地址、发布时间。id 从 xhs_perch_search / xhs_perch_feed 拿。优先 Web API，失败走专用 Edge 页面 DOM 兜底（已实测）；API 直连未验证（unverified）。可选 xsecToken（不传用最近搜索/发现缓存）。',
    parameters: toToolParameters({
      id: { type: 'string', description: '笔记 id', required: true },
      xsecToken: { type: 'string', description: '可选：搜索/发现返回的 xsecToken（直接给 id 时建议带上；不传会查缓存）', default: '' },
      xsecToken: { type: 'string', description: '可选：搜索/发现条目返回的 xsecToken（不传会自动用最近搜索/发现缓存）', default: '' },
    }),
    output: textOutput,
    async execute(args) {
      const id = String(args?.id ?? '').trim()
      if (!id) throw new Error('缺笔记 id')
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.note(id, String(args?.xsecToken ?? ''))
      const n = r.note
      if (!n.id) throw new Error('笔记详情返回为空（接口未验证，可能未登录或结构变化）')
      return losslessJson({
        id: n.id,
        unverified: true,
        title: n.title,
        body: n.desc,
        author: n.author,
        likes: n.likes,
        collects: n.collects,
        comments: n.comments,
        images: n.images.slice(0, 18),
        ...(n.video ? { video: n.video } : {}),
        at: n.at,
      })
    },
  })

  // ── 评论 ────────────────────────────────────────────────
  register({
    name: 'xhs_perch_comments',
    description: '读一条小红书笔记的评论。返回用户、内容、赞数、时间。优先 Web API，失败走专用 Edge 页面 DOM 兜底（已实测）；API 直连未验证（unverified）。可选 xsecToken（不传用最近搜索/发现缓存）。',
    parameters: toToolParameters({
      id: { type: 'string', description: '笔记 id', required: true },
      xsecToken: { type: 'string', description: '可选：搜索/发现条目返回的 xsecToken（不传会自动用最近搜索/发现缓存）', default: '' },
      limit: { type: 'number', description: '返回前几条，默认 10，最大 50。', default: 10 },
    }),
    output: textOutput,
    async execute(args) {
      const id = String(args?.id ?? '').trim()
      if (!id) throw new Error('缺笔记 id')
      const n = Math.min(Math.max(Number(args?.limit) || 10, 1), 50)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.comments(id, { xsecToken: String(args?.xsecToken ?? '') })
      if (r.items.length === 0) throw new Error('评论返回 0 条（接口未验证，可能未登录或结构变化）')
      return losslessJson({
        id,
        unverified: true,
        total: r.items.length,
        shown: Math.min(n, r.items.length),
        items: r.items.slice(0, n).map((c) => ({
          id: c.id,
          user: c.user,
          text: oneLine(c.text, 160),
          likes: c.likes,
          at: c.at,
          ...(c.ipLocation ? { ip: c.ipLocation } : {}),
        })),
        ...(r.hasMore ? { hasMore: true } : {}),
      })
    },
  })

  // ── 博主 ────────────────────────────────────────────────
  register({
    name: 'xhs_perch_user',
    description: '读一个博主的资料与最近笔记列表。userId 从 xhs_perch_search 结果条目里拿。优先 Web API，失败走专用 Edge 页面 DOM 兜底（已实测昵称/简介/关注/粉丝/最近笔记）；API 直连未验证（unverified）。',
    parameters: toToolParameters({
      userId: { type: 'string', description: '博主 user id', required: true },
      limit: { type: 'number', description: '最近笔记返回几条，默认 5，最大 20。', default: 5 },
    }),
    output: textOutput,
    async execute(args) {
      const uid = String(args?.userId ?? '').trim()
      if (!uid) throw new Error('缺博主 id')
      const n = Math.min(Math.max(Number(args?.limit) || 5, 1), 20)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.user(uid, { num: n })
      return losslessJson({
        userId: r.user.id || uid,
        unverified: true,
        nickname: r.user.nickname,
        desc: r.user.desc,
        fans: r.user.fans,
        follows: r.user.follows,
        notes: r.user.notes,
        recent: r.notes.slice(0, n).map((it) => ({
          id: it.id,
          title: it.title,
          likes: it.likes,
        })),
      })
    },
  })

  // ── 发现流 ──────────────────────────────────────────────
  register({
    name: 'xhs_perch_feed',
    description:
      '读小红书发现/推荐流。优先 Web API，失败走专用 Edge 页面 DOM 兜底（已实测）；API 直连未验证（unverified）。失败会如实报错。',
    parameters: toToolParameters({
      limit: { type: 'number', description: '返回前几条，默认 8，最大 30。', default: 8 },
    }),
    output: textOutput,
    async execute(args) {
      const n = Math.min(Math.max(Number(args?.limit) || 8, 1), 30)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.feed({ num: n })
      if (r.items.length === 0) throw new Error('发现流返回 0 条（接口未验证，可能未登录或被风控）')
      return losslessJson({
        unverified: true,
        total: r.items.length,
        shown: Math.min(n, r.items.length),
        items: r.items.slice(0, n).map((it) => ({
          id: it.id,
          xsecToken: it.xsecToken || '',
          title: it.title,
          author: it.author,
          likes: it.likes,
        })),
      })
    },
  })

  // ── 登录态 ──────────────────────────────────────────────
  register({
    name: 'xhs_perch_me',
    description:
      '看当前小红书登录态（cookie 探针 web_session）。只报登录与否，绝不回显 cookie 值。通道未启动时返回 unknown（不会拉起浏览器）。',
    parameters: toToolParameters({}),
    output: textOutput,
    async execute() {
      const settings = await loadSettings(dataDir)
      const st = await loginState(settings)
      return losslessJson({
        login: st.login,
        unknown: st.unknown === true,
        channelUp: st.channelUp === true,
        ...(st.reason ? { reason: st.reason } : {}),
        cookieName: 'web_session',
        domain: 'xiaohongshu.com',
        note: '登录方式：面板「设置 → 账号」打开登录页，扫码/短信由使用者手动完成；登录态只存在专用浏览器 profile',
      })
    },
  })

  // ── 图文发布 ────────────────────────────────────────────
  register({
    name: 'xhs_perch_post_image',
    description:
      '发一条小红书图文笔记。默认干跑（dry=true，只做本地校验不发布、不开页面）；真实发布需 dry:false + confirm:true，且面板「写闸门」已打开（allowWrites），并过风控冷却/单飞锁/每日额度。标题 ≤20 字超长报错不静默截断；正文必填 ≤1000 字；图 1–18 张（本地路径，必须是 dataDir 或 settings.imageRoots 下的普通文件，拒绝符号链接/目录，校验图片魔数，单张 ≤20MB；平台上传入口 accept 仅 .jpg/.jpeg/.png/.webp）。流程：fresh 页 → 真鼠标点「上传图文」tab → 图片上传入口 input.upload-input[type=file] → 上传 1–18 张 → 等编辑器（标题 input / tiptap 编辑器；DOM 已渲染但被内部滚动容器滚出视口也算已出现）→ 填标题前若标题不在视口先 scrollIntoView(block:center,inline:nearest,behavior:instant) 并等约 180ms 重读 rect 校验 → 填标题并回读核对 → 重新读取诊断，正文编辑器不在视口先 scrollIntoView 再填正文（滚动无效报 ERR_TITLE_OFFSCREEN / ERR_BODY_EDITOR_OFFSCREEN，带 rect/scroll 诊断）→ 发布键可见且非 disabled → 滚动进视口后真鼠标点 xhs-publish-btn 右侧红色「发布」区（rect.x+width*0.62、rect.y+height*0.66；其他候选 .publishBtn/.publish-btn 按中心）→ 等成功判据（/publish/success、published=true 或成功文案）；登录拦截/风控验证/入口缺失/按钮禁用/坐标越界/超时都会带诊断明确抛错。2026-12-20 真机已走通到提交成功：返回 ok:true、submitted:true、calibrated:true、unverified:false、stage:"submitted-review"，但成功页只是审核中，公开可见仍保守 verified:false，需人工核对。',
    parameters: toToolParameters({
      title: { type: 'string', description: '笔记标题，≤20 字（超长直接报错）' },
      body: { type: 'string', description: '笔记正文，≤1000 字' },
      images: {
        type: 'array',
        description: '本地图片路径列表，1–18 张；须位于 dataDir 或 settings.imageRoots 内（普通文件，非符号链接，单张 ≤20MB）',
        required: true,
      },
      dry: { type: 'boolean', description: '干跑（默认 true：只做本地校验，不打开页面、不上传图片、不点发布）', default: true },
      confirm: { type: 'boolean', description: '真实发布确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const images = Array.isArray(args?.images) ? args.images.map(String) : []
      const settings = await loadSettings(dataDir)
      const dry = args?.dry === undefined || args?.dry === null ? settings.dryRunDefault !== false : Boolean(args.dry)
      // 先做无副作用的参数校验（不联网不开页面）
      const baseValid = validateNotePost({ title: String(args?.title ?? ''), body: String(args?.body ?? ''), images })
      const checkedImages = await validateImageFiles(baseValid.images, { dataDir, imageRoots: settings.imageRoots })
      const valid = { ...baseValid, images: checkedImages }
      const { dry: effDry } = await writeGate(settings, { dry, confirm: args?.confirm === true, kind: 'post' })
      if (locks.isHeld('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
      if (!locks.tryAcquire('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
      try {
        if (effDry) {
          // 干跑：只做本地校验，不联网、不打开页面（任务书口径：干跑校验不联网/不开页面）
          const record = await appendPostRecord(dataDir, {
            dry: true,
            ok: true,
            verified: false,
            title: valid.title,
            bodyLength: valid.body.length,
            images: valid.images.length,
            note: '干跑：本地校验通过，未联网、未打开页面、未发布',
          })
          await appendRunLog(dataDir, { ts: record.at, type: 'publish', dry: true, ok: true }).catch(() => {})
          return losslessJson({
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
            note: '干跑完成：本地校验通过。真实发布需 dry:false + confirm:true + 面板写闸门打开',
          })
        }
        const cdp = await ensureCdp(settings)
        const result = await publishImageNote({ cdp, post: valid, dry: false })
        const record = await appendPostRecord(dataDir, {
          dry: false,
          ok: result.ok === true,
          verified: result.verified === true,
          stage: result.stage ?? '',
          title: valid.title,
          bodyLength: valid.body.length,
          images: valid.images.length,
          url: result.url ?? '',
          note: result.note ?? '',
        })
        await appendRunLog(dataDir, { ts: record.at, type: 'publish', dry: false, ok: record.ok, verified: record.verified }).catch(() => {})
        // 唤醒队列：发布结果入队（wakeTypes=publish）
        await enqueue(dataDir, [{
          type: 'publish',
          id: record.id,
          title: valid.title,
          text: record.ok ? `发布已提交（审核中）：《${valid.title}》` : `发布失败：《${valid.title}》`,
        }]).catch(() => {})
        return losslessJson(result)
      } catch (e) {
        // 失败也记（不丢现场摘要），但不写假成功
        await appendPostRecord(dataDir, {
          dry: effDry,
          ok: false,
          verified: false,
          title: valid.title,
          bodyLength: valid.body.length,
          images: valid.images.length,
          error: String(e?.message ?? e).slice(0, 600),
          note: '发布失败，现场摘要见 error',
        }).catch(() => {})
        throw e
      } finally {
        locks.release('write')
      }
    },
  })

  // ── 视频笔记（独立流程与开关；真实路径待本机验收） ───────
  register({
    name: 'xhs_perch_post_video',
    description:
      '发一条小红书视频笔记（每次恰好 1 个本地视频，≤1GB，位于 dataDir 或 imageRoots 的普通文件，校验扩展名与魔数）。默认干跑，只做本地校验；真实发布需 dry:false + confirm:true + allowWrites:true + videoOn:true，受风控冷却、单飞锁与每日发布额度约束。真实流程只操作用带唯一 marker 的新建创作页：等页面就绪→CDP 上传视频→等编辑器→回读标题/正文→确认真实发布按钮可见且非 disabled→点击→等待 URL 级成功判据或明确失败。点击后的超时/断线一律 unknown，绝不自动重试；提交成功也仅表示进入审核，不等于公开可见。',
    parameters: toToolParameters({
      title: { type: 'string', description: '标题（可选，≤20 字）' },
      body: { type: 'string', description: '正文（可选，≤1000 字；标题和正文不能都为空）' },
      video: { type: 'string', description: '本地视频绝对/相对路径；仅 1 个，支持 mp4/mov/m4v/webm/avi/mkv（≤1GB）', required: true },
      dry: { type: 'boolean', description: '试跑，默认 true：仅本地校验，不开页面、不上传、不发布', default: true },
      confirm: { type: 'boolean', description: '明确确认真实提交（dry:false 时必须 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      return losslessJson(await runVideoPublish(settings, args || {}))
    },
  })

  // ── 私信：读取只读，发送默认关且需确认与回执 ───────────
  register({
    name: 'xhs_perch_dms',
    description:
      '读取当前登录账号的小红书私信会话列表（action=list）或与某个 userId 的历史消息（action=history + userId），可带 limit。只读，不需要发送开关；通过运行中专用 Edge 的页面 cookie 请求小红书自身接口并解析。返回消息 id、文本、发/收件人、时间；这是网页私有接口，平台改版时可能失效，不保证全量，发送确认只认历史接口新增出站消息。',
    parameters: toToolParameters({
      action: { type: 'string', enum: ['list', 'history'], description: 'list=会话列表；history=指定 userId 的历史消息', required: true },
      userId: { type: 'string', description: 'history 必填：对方的小红书 user_id' },
      limit: { type: 'number', description: 'list 默认 20；history 默认 30', default: 30 },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      const cdp = await ensureCdp(settings)
      const action = String(args?.action || '')
      if (action === 'list') return losslessJson(await listDms(cdp, { limit: Number(args?.limit) || 20 }))
      if (action === 'history') return losslessJson(await readDms(cdp, { userId: String(args?.userId ?? ''), limit: Number(args?.limit) || 30 }))
      throw new Error('action 只能是 list 或 history')
    },
  })

  register({
    name: 'xhs_perch_dm_send',
    description:
      '给小红书上的某个 userId 发送文本私信。默认干跑；真实发送需 dry:false + confirm:true + allowWrites:true + dmOn:true，并受每日额度、风控冷却、单飞锁。必须在真实网页打开目标会话（openUid=toUserId），核对当前登录账号、会话标题、输入框无草稿，输入后再次复核并回读文字，再派发 Enter。发送后只通过历史接口确认新增出站消息：找到才报 confirmed_changed 并计成功额度；未确认则报 unknown、留回执、24 小时内拒绝同收件人同内容重试，请人工核对。建议先用发给自己验证；不要用于私信骚扰。',
    parameters: toToolParameters({
      toUserId: { type: 'string', description: '收件人的小红书 user_id（不是昵称）', required: true },
      toName: { type: 'string', description: '可选：期望的收件人昵称，用于和页面会话标题再次核对' },
      text: { type: 'string', description: '私信文本，1–500 字，不截断', required: true },
      expectedSelfId: { type: 'string', description: '可选：期望发件账号的 user_id；不一致则拒绝' },
      dry: { type: 'boolean', description: '试跑，默认 true：仅校验，不打开会话不发送', default: true },
      confirm: { type: 'boolean', description: '真实发送确认（dry:false 时必须 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      return losslessJson(await runDmSend(settings, args || {}))
    },
  })

  // ── 互动（默认关） ──────────────────────────────────────
  register({
    name: 'xhs_perch_like',
    description:
      '给一条笔记点赞（真实鼠标点击并读取页面 interactInfo.liked 前后状态；状态变成 true 才算成功并计入额度）。默认关（likeOn=false）；真实执行需打开点赞开关且 dry:false + confirm:true + allowWrites:true。',
    parameters: toToolParameters({
      id: { type: 'string', description: '笔记 id', required: true },
      xsecToken: { type: 'string', description: '可选：搜索/发现返回的 xsecToken（直接给 id 时建议带上；不传会查缓存）', default: '' },
      dry: { type: 'boolean', description: '干跑（默认 true）', default: true },
      confirm: { type: 'boolean', description: '真实执行确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      return doInteract(settings, 'like', { id: String(args?.id ?? ''), dry: args?.dry, confirm: args?.confirm === true, xsecToken: args?.xsecToken })
    },
  })

  register({
    name: 'xhs_perch_fav',
    description:
      '收藏一条笔记（真实鼠标点击并读取页面 interactInfo.collected 前后状态；状态变成 true 才算成功并计入额度）。默认关（favOn=false）；真实执行需打开收藏开关且 dry:false + confirm:true + allowWrites:true。',
    parameters: toToolParameters({
      id: { type: 'string', description: '笔记 id', required: true },
      xsecToken: { type: 'string', description: '可选：搜索/发现返回的 xsecToken（直接给 id 时建议带上；不传会查缓存）', default: '' },
      dry: { type: 'boolean', description: '干跑（默认 true）', default: true },
      confirm: { type: 'boolean', description: '真实执行确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      return doInteract(settings, 'fav', { id: String(args?.id ?? ''), dry: args?.dry, confirm: args?.confirm === true, xsecToken: args?.xsecToken })
    },
  })

  register({
    name: 'xhs_perch_comment',
    description:
      '在一条笔记下发表评论。默认关（commentOn=false）；真实执行需面板打开评论开关且 dry:false + confirm:true + allowWrites:true。CDP 页面操作（2026-12-20 登录态真机校准：评论框 #content-textarea、发送 .engage-bar button.btn.submit；成功以评论区出现原文校验；平台可能弹安全验证拼图，失败如实报错）。',
    parameters: toToolParameters({
      id: { type: 'string', description: '笔记 id', required: true },
      xsecToken: { type: 'string', description: '可选：搜索/发现返回的 xsecToken（直接给 id 时建议带上；不传会查缓存）', default: '' },
      text: { type: 'string', description: '评论内容（≤500 字）', required: true },
      dry: { type: 'boolean', description: '干跑（默认 true）', default: true },
      confirm: { type: 'boolean', description: '真实执行确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      return doInteract(settings, 'comment', { id: String(args?.id ?? ''), text: String(args?.text ?? ''), dry: args?.dry, confirm: args?.confirm === true, xsecToken: args?.xsecToken })
    },
  })

  // ── 肥鱼的阅读笔记（自己的 notes.json） ──────────────────
  register({
    name: 'xhs_perch_notes',
    description:
      '肥鱼自己的小红书阅读笔记（本地 dataDir/notes.json，独立于任何宿主记忆库）。action=list 查/搜；add 新建（可关联来源笔记 sourceId/sourceTitle/sourceUrl/quote，kind=thought|excerpt|summary|todo，tags 标签）；update 改标题/正文/标签等；delete 删除（须 confirm:true）。',
    parameters: toToolParameters({
      action: { type: 'string', description: 'list / add / update / delete', required: true },
      id: { type: 'string', description: '笔记 id（update/delete 必填）', default: '' },
      query: { type: 'string', description: 'list 时按关键词过滤', default: '' },
      tag: { type: 'string', description: 'list 时按标签过滤（# 可带可不带）', default: '' },
      sourceId: { type: 'string', description: 'add 时/ list 过滤：来源小红书笔记 id', default: '' },
      limit: { type: 'number', description: 'list 最多返回条数，默认 50，最大 500', default: 50 },
      title: { type: 'string', description: '标题 ≤120 字', default: '' },
      content: { type: 'string', description: '正文 ≤8000 字', default: '' },
      kind: { type: 'string', description: 'thought（想法）/ excerpt（摘录）/ summary（总结）/ todo（待办）', default: 'thought' },
      tags: { type: 'array', description: '标签数组（也接受逗号/空格分隔的字符串）', default: [] },
      sourceTitle: { type: 'string', description: '来源笔记标题', default: '' },
      sourceAuthor: { type: 'string', description: '来源作者', default: '' },
      sourceUrl: { type: 'string', description: '来源链接（只接受 https://xiaohongshu.com 或 www.xiaohongshu.com）', default: '' },
      quote: { type: 'string', description: '摘录原句 ≤800 字', default: '' },
      confirm: { type: 'boolean', description: 'delete 时须为 true', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const action = String(args?.action ?? '').trim().toLowerCase()
      if (action === 'list') {
        const all = await readNotes(dataDir)
        const items = filterNotes(all, { query: args?.query ?? '', tag: args?.tag ?? '', sourceId: args?.sourceId ?? '', limit: args?.limit })
        return losslessJson({ ok: true, total: all.length, shown: items.length, items })
      }
      if (action === 'add') {
        const fields = ['title', 'content', 'kind', 'tags', 'sourceId', 'sourceTitle', 'sourceAuthor', 'sourceUrl', 'quote']
        const note = await addNote(dataDir, Object.fromEntries(fields.filter((k) => args?.[k] !== undefined).map((k) => [k, args[k]])))
        return losslessJson({ ok: true, note, note_: '已写入肥鱼自己的本地阅读笔记（notes.json），不影响宿主记忆库' })
      }
      if (action === 'update') {
        if (!args?.id) throw new Error('update 需要笔记 id')
        const fields = ['title', 'content', 'kind', 'tags', 'sourceId', 'sourceTitle', 'sourceAuthor', 'sourceUrl', 'quote']
        const patch = Object.fromEntries(fields.filter((k) => args?.[k] !== undefined).map((k) => [k, args[k]]))
        return losslessJson({ ok: true, note: await updateNote(dataDir, args.id, patch) })
      }
      if (action === 'delete') {
        if (args?.confirm !== true) throw new Error('删除本地笔记需显式 confirm:true')
        return losslessJson({ ok: true, ...(await deleteNote(dataDir, args?.id)) })
      }
      throw new Error('未知 action：' + action + '（可用 list/add/update/delete）')
    },
  })

  // ── 唤醒队列 ────────────────────────────────────────────
  register({
    name: 'xhs_perch_inbox_pending',
    description:
      '查看唤醒通道收集的待处理事件（发布结果 / 巡检新发现）。mark=true 时把返回条目标记为已投递；处理完用 xhs_perch_inbox_ack 确认。',
    parameters: toToolParameters({
      limit: { type: 'number', description: '最多返回几条，默认 20，1..50。', default: 20 },
      mark: { type: 'boolean', description: '是否把返回条目标记为已投递，默认 false。', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const n = Math.min(Math.max(Math.floor(Number(args?.limit)) || 20, 1), 50)
      const pending = await readPending(dataDir)
      const slice = pending.items.slice(0, n)
      const items = slice.map((it) => ({
        seq: Number(it.seq) || 0,
        id: String(it.id ?? ''),
        type: it.type,
        at: String(it.at ?? ''),
        ...(it.title ? { title: String(it.title) } : {}),
        text: String(it.text ?? ''),
      }))
      const doMark = args?.mark === true || args?.mark === 'true'
      if (doMark && items.length) await markDelivered(dataDir, items.map((it) => it.id))
      return losslessJson({ total: pending.items.length, shown: items.length, items })
    },
  })

  register({
    name: 'xhs_perch_inbox_ack',
    description: '确认处理完某些待处理事件，把它们从队列移除。ids 来自 xhs_perch_inbox_pending。',
    parameters: toToolParameters({
      ids: { type: 'array', description: '要确认的 pending id 列表（必填，不能为空数组）', required: true },
    }),
    output: textOutput,
    async execute(args) {
      const raw = args?.ids
      if (!Array.isArray(raw) || raw.length === 0) throw new Error('ids 必填且不能为空数组')
      const ids = raw.map((x) => String(x ?? '').trim()).filter(Boolean)
      if (!ids.length) throw new Error('ids 必填且不能为空数组')
      const r = await markDelivered(dataDir, ids)
      return losslessJson({ ok: true, acked: r.removed, pending: r.pending })
    },
  })

  // ── 面板路由 ────────────────────────────────────────────
  ctx.effect(() => {
    let dispose = null
    const mount = (server) => {
      try {
        dispose = mountRoutes(server, { dataDir, ctx, locks, ensureCdp, loginState, getReader })
      } catch (e) {
        console.warn('[dsh-xhs-perch] 挂路由失败：' + (e?.message ?? e))
      }
    }
    try {
      const early = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
      if (early && typeof early.register === 'function') mount(early)
      else if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (webCtx) => {
          const late = webCtx.get('webServer')
          if (late && typeof late.register === 'function') mount(late)
        })
      } else {
        console.warn('[dsh-xhs-perch] 没有 webServer 也无法 inject，面板数据路由未挂')
      }
    } catch (e) {
      console.warn('[dsh-xhs-perch] webServer 挂载异常：' + (e?.message ?? e))
    }
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })

  // ── 自动巡检定时器（每分钟自判该不该跑） ────────────────
  ctx.effect(() => {
    const tick = async () => {
      let settings
      try {
        settings = await loadSettings(dataDir)
      } catch (e) {
        console.warn('[dsh-xhs-perch] 读设置失败：' + (e?.message ?? e))
        return
      }
      if (settings.autoPaused || inQuietHours(settings.quietHours, new Date(), settings.timezone || 'Asia/Shanghai')) return
      if (settings.autoRun && !locks.isHeld('patrol')) {
        try {
          const due = await patrolDue(dataDir, settings)
          if (due && locks.tryAcquire('patrol')) {
            try {
              const reader = getReader(settings)
              let model = null
              if (settings.modelOn && (settings.smartPick || settings.valueNote || settings.smartDiary)) {
                try {
                  model = resolveModel(settings, undefined, dataDir)
                } catch {
                  model = null // 模型不可用回退模板，巡检照跑
                }
              }
              const r = await runPatrol({ reader, dataDir, settings, manual: false, model })
              console.log(`[dsh-xhs-perch] 巡检完成：${r.lastResult}`)
            } finally {
              locks.release('patrol')
            }
          }
        } catch (e) {
          console.warn('[dsh-xhs-perch] 巡检失败：' + (e?.message ?? e))
        }
      }
    }
    const timer = setInterval(tick, 60_000)
    const boot = setTimeout(tick, 20_000)
    return () => {
      clearInterval(timer)
      clearTimeout(boot)
    }
  })

  // ── 唤醒通道（独立递归 setTimeout，间隔每轮重读） ────────
  ctx.effect(() => {
    let stopped = false
    let timer = null
    let inFlight = false
    let fails = 0
    let nextAllowedAt = 0

    const schedule = (ms) => {
      if (stopped) return
      timer = setTimeout(tick, Math.max(1000, ms))
      if (timer && typeof timer.unref === 'function') timer.unref()
    }

    const tick = async () => {
      if (stopped || inFlight) return
      inFlight = true
      let baseIntervalMs = 45_000
      try {
        const settings = await loadSettings(dataDir)
        const sec = Math.max(20, Math.min(300, Number(settings.wakeIntervalSec) || 45))
        baseIntervalMs = sec * 1000

        if (!settings.wakeOn) {
          fails = 0
          return
        }
        // wakePaused 只暂停投递，不停轮询入队（队列采集在入队侧，无需网络）
        if (settings.autoPaused || inQuietHours(settings.quietHours, new Date(), settings.timezone || 'Asia/Shanghai')) return
        if (settings.wakePaused === true) return
        if (!SESSION_ID_RE.test(String(settings.wakeSessionId || ''))) return
        if (Date.now() < nextAllowedAt) return

        // 上一轮 prompt 成功但 mark 失败：先补记账
        let wst = await readWakeState(dataDir)
        if (wst.pendingMark && Array.isArray(wst.pendingMark.ids) && wst.pendingMark.ids.length) {
          try {
            await markDelivered(dataDir, wst.pendingMark.ids)
            wst.pendingMark = null
            await saveWakeState(dataDir, wst)
          } catch (e) {
            await appendWakeLog(dataDir, {
              type: 'error',
              sessionId: settings.wakeSessionId,
              why: '补记 pending 标记失败：' + String(e?.message ?? e),
            }).catch(() => {})
            return
          }
        }

        const pend = await readPending(dataDir)
        const types = Array.isArray(settings.wakeTypes) ? settings.wakeTypes : ['publish', 'patrol']
        const items = pend.items.filter((it) => types.includes(it?.type))
        const gate = canWake({ settings, state: wst, now: new Date(), pendingCount: items.length })
        if (!gate.ok) {
          if (items.length > 0 && (gate.why === 'gap' || gate.why === 'hourly')) {
            await appendWakeLog(dataDir, {
              type: 'skip',
              sessionId: settings.wakeSessionId,
              count: items.length,
              why: gate.why,
            }).catch(() => {})
          }
          return
        }

        const sc = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
        if (!sc || typeof sc.prompt !== 'function') {
          // 无 sessionController：按任务书口径记 409 明确错误，不假装投递
          wst.lastResult = '无 sessionController（409）'
          await saveWakeState(dataDir, wst).catch(() => {})
          await appendWakeLog(dataDir, {
            type: 'skip',
            sessionId: settings.wakeSessionId,
            count: items.length,
            why: 'no-sessionController',
          }).catch(() => {})
          fails += 1
          nextAllowedAt = Date.now() + Math.min(15 * 60_000, baseIntervalMs * 2 ** Math.min(fails, 6))
          return
        }

        // 目标会话正在跑 → 跳过本轮，事件留在队列里
        if (typeof sc.state === 'function') {
          try {
            const st = await sc.state({ sessionId: settings.wakeSessionId }, AbortSignal.timeout(8000))
            if (st && st.running === true) {
              await appendWakeLog(dataDir, {
                type: 'skip',
                sessionId: settings.wakeSessionId,
                count: items.length,
                why: 'running',
              }).catch(() => {})
              return
            }
          } catch {
            /* 读不到状态也继续，prompt 失败会留痕 */
          }
        }

        const shown = items.slice(0, Math.max(1, Math.min(10, Number(settings.wakeMaxItems) || 3)))
        const text = buildWakeText({ count: items.length, items: shown, maxItems: settings.wakeMaxItems })
        const ids = items.map((it) => String(it.id))
        const now = new Date()
        const requestId = 'dsh-xhs-perch-wake-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
        try {
          await sc.prompt(
            {
              requestId,
              sessionId: settings.wakeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text }],
            },
            AbortSignal.timeout(20000),
          )
        } catch (e) {
          fails += 1
          const msg = String(e?.message ?? e)
          wst.lastError = '唤醒失败：' + msg
          wst.lastResult = '唤醒失败'
          await saveWakeState(dataDir, wst).catch(() => {})
          await appendWakeLog(dataDir, {
            type: 'error',
            sessionId: settings.wakeSessionId,
            count: items.length,
            why: msg,
          }).catch(() => {})
          nextAllowedAt = Date.now() + Math.min(15 * 60_000, baseIntervalMs * 2 ** Math.min(fails, 6))
          return
        }

        // 投递成功才记账 + 标已投递；mark 失败留 pendingMark 下轮补
        wst = await recordWake(dataDir, wst, { at: now, count: items.length })
        try {
          await markDelivered(dataDir, ids)
        } catch (e) {
          wst.pendingMark = { ids, at: now.toISOString() }
          await saveWakeState(dataDir, wst).catch(() => {})
        }
        await appendWakeLog(dataDir, {
          type: 'wake',
          sessionId: settings.wakeSessionId,
          count: items.length,
          text,
        }).catch(() => {})
        fails = 0
        nextAllowedAt = 0
      } catch (e) {
        fails += 1
        nextAllowedAt = Date.now() + Math.min(15 * 60_000, 120_000 * 2 ** Math.min(fails, 6))
        console.warn('[dsh-xhs-perch] 唤醒轮次异常：' + (e?.message ?? e))
      } finally {
        inFlight = false
        const delay = Date.now() < nextAllowedAt ? nextAllowedAt - Date.now() : baseIntervalMs
        schedule(delay)
      }
    }

    schedule(20_000)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  })
}

/** 巡检是否到期（间隔 + 每天轮数，从运行日志推断） */
async function patrolDue(dataDir, settings) {
  const runs = await readRunLog(dataDir, { limit: 48 })
  const patrolRuns = runs.filter((r) => r && r.type === 'patrol')
  const gapMin = Math.max(5, Number(settings.autoEveryMinutes) || 120)
  const last = patrolRuns[0]?.ts ? new Date(patrolRuns[0].ts).getTime() : 0
  if (last && Date.now() - last < gapMin * 60_000) return false
  const runsMax = Number(settings.runsPerDay) || 0
  if (runsMax > 0) {
    const p = (n) => String(n).padStart(2, '0')
    const today = `${new Date().getFullYear()}-${p(new Date().getMonth() + 1)}-${p(new Date().getDate())}`
    const todayRuns = patrolRuns.filter((r) => String(r.ts ?? '').startsWith(today)).length
    if (todayRuns >= runsMax) return false
  }
  return true
}

// ── 面板数据 ──────────────────────────────────────────────
let stateCache = { at: 0, value: null }

async function buildState(deps) {
  const { dataDir, ensureCdp, loginState, getReader } = deps
  const settings = await loadSettings(dataDir)
  const port = Number(settings.cdpPort) || 9347
  const ver = await channelVersion(port) // 只探端口，绝不拉浏览器
  const channelUp = Boolean(ver)

  let account = { login: false, unknown: true, channelUp }
  if (channelUp) {
    try {
      account = await loginState(settings)
    } catch (e) {
      account = { login: false, unknown: true, channelUp: true, reason: String(e?.message ?? e).slice(0, 200) }
    }
  } else {
    account.reason = `专用浏览器通道未启动（端口 ${port}）；面板首屏不拉起浏览器`
  }

  const rk = currentRisk(dataDir)
  const settings2 = settings
  const history = await readHistory(dataDir)
  const posts = await readPosts(dataDir)
  const memory = await readMemory(dataDir, { limit: 60 })
  const displayTz = settings.timezone || 'Asia/Shanghai'
  const today = dayKey(new Date(), displayTz)
  const diary = await readDiary(dataDir, today)
  const months = await listArchiveMonths(dataDir)
  const dates = await listDiaryDates(dataDir)
  const runlog = await readRunLog(dataDir, { limit: 20 })
  const pend = await readPending(dataDir)
  const wst = await readWakeState(dataDir)

  const totalItems = history.length
  const pickedCount = history.filter((e) => e.picked === true).length
  const days = new Set(history.map((e) => e.date).filter(Boolean)).size
  const okPosts = posts.filter((r) => r.ok === true && r.dry !== true).length
  const dryPosts = posts.filter((r) => r.dry === true).length
  const STEP = 200
  const xp = totalItems * 10 + okPosts * 15 + days * 20

  const kw = new Map()
  for (const e of history) {
    const k = String(e.keyword ?? '').trim() || '未标'
    kw.set(k, (kw.get(k) || 0) + 1)
  }
  const keywords = [...kw.entries()].map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n)

  const now = new Date()
  const week = []
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(now.getTime())
    dt.setHours(12, 0, 0, 0)
    dt.setDate(dt.getDate() - i)
    const key = dayKey(dt, displayTz)
    week.push({ date: key, n: history.filter((e) => e.date === key).length })
  }

  const items = history.slice(-120).reverse().map((e) => ({
    id: e.id,
    date: e.date,
    at: e.at,
    title: e.title,
    author: e.author,
    likes: e.likes,
    cover: e.cover,
    url: e.url,
    keyword: e.keyword,
    picked: e.picked,
    liked: e.liked,
    faved: e.faved,
    commented: e.commented,
    valueNote: e.valueNote,
  }))

  return {
    ok: true,
    version: await pkgVersion(),
    account,
    channel: {
      up: channelUp,
      port,
      profileDir: 'edge-profile（dataDir 下）',
      hint: channelUp ? '' : '打开登录页或真实发布时会自动拉起专用浏览器；首屏不拉',
    },
    config: settings2,
    stats: {
      xp,
      step: STEP,
      level: Math.floor(xp / STEP) + 1,
      xpIn: xp % STEP,
      days,
      items: totalItems,
      picked: pickedCount,
      posts: okPosts,
      dryPosts,
      keywords,
      week,
    },
    risk: {
      cooling: Boolean(rk.cooling),
      until: rk.until || '',
      reason: rk.reason || '',
      remainingMs: Number(rk.remainingMs) || 0,
      cooldownMinutes: Number(settings.riskCooldownMinutes) || 30,
    },
    items,
    memory,
    diary: { date: today, text: diary.content, exists: diary.exists, dates, months },
    posts: posts.slice(-40).reverse(),
    runlog,
    wake: {
      on: !!settings.wakeOn,
      sessionId: settings.wakeSessionId || '',
      pending: pend.items.length,
      lastWakeAt: wst.lastWakeAt || '',
      lastResult: wst.lastResult || '',
      lastError: wst.lastError || '',
      paused: !!settings.wakePaused,
      autoPaused: !!settings.autoPaused,
      quietHours: settings.quietHours || '', timezone: settings.timezone || 'Asia/Shanghai',
    },
    modelStatus: keyStatus(settings, { dataDir, profile: settings.modelProfile }),
    ledger: API_LEDGER,
    notImplemented: {
      videoNote: VIDEO_NOTE_STATUS,
      wakeTypesAvailable: ['publish', 'patrol'],
    },
    publishCalibration: {
      imageNote: {
        status: PUBLISH_STATUS,
        calibrated: PUBLISH_IMAGE_CALIBRATED,
        submitted: true,
        publicVisible: false,
        click: { selector: 'xhs-publish-btn', ratioX: 0.62, ratioY: 0.66 },
        evidence:
          '2026-12-20 真机：点 xhs-publish-btn 右侧 0.62/0.66 坐标（rect [222,712,680,90] → 约 643,771）→ 跳转 /publish/success「发布成功」；真实提交 1 条图文（1 张图）成功进入审核中',
        note: 'PUBLISH_STATUS=verified 指真实提交成功已真机校准；成功页只是审核中，公开可见仍保守 verified:false，需人工核对',
      },
    },
    at: new Date().toISOString(),
  }
}

let pkgVersionPromise = null
function pkgVersion() {
  if (!pkgVersionPromise) {
    pkgVersionPromise = readFile(join(PKG_DIR, 'package.json'), 'utf8')
      .then((t) => String(JSON.parse(t).version ?? ''))
      .catch(() => '0.0.0')
  }
  return pkgVersionPromise
}

/** 列出可见会话（负责会话下拉用）；拿不到返回 null，不假装成功 */
async function listSessionBriefs(ctx) {
  try {
    const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
    if (!sc || typeof sc.list !== 'function') return null
    const value = await sc.list({}, AbortSignal.timeout(8000))
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .map((s) => ({
        sessionId: String(s?.sessionId || ''),
        title: String(s?.projections?.values?.title ?? ''),
        running: s?.running === true,
        updatedAt: Number(s?.updatedAt) || 0,
      }))
      .filter((s) => s.sessionId)
  } catch (e) {
    console.warn('[dsh-xhs-perch] 列会话失败：' + (e?.message ?? e))
    return null
  }
}

/** 唤醒状态对外形状 */
function wakeStateOf(settings, wst, pendingCount) {
  const s = settings && typeof settings === 'object' ? settings : {}
  const st = wst && typeof wst === 'object' ? wst : {}
  return {
    wakeOn: !!s.wakeOn,
    wakeSessionId: s.wakeSessionId || '',
    wakeIntervalSec: Number(s.wakeIntervalSec) || 45,
    wakeTypes: Array.isArray(s.wakeTypes) ? s.wakeTypes : ['publish', 'patrol'],
    wakeMaxItems: Number(s.wakeMaxItems) || 3,
    wakeMinGapSec: Number(s.wakeMinGapSec ?? 60) || 0,
    wakeMaxPerHour: Number(s.wakeMaxPerHour ?? 20) || 0,
    wakePaused: !!s.wakePaused,
    autoPaused: !!s.autoPaused,
    quietHours: s.quietHours || '', timezone: s.timezone || 'Asia/Shanghai',
    pending: Number(pendingCount) || 0,
    lastWakeAt: st.lastWakeAt || '',
    lastResult: st.lastResult || '',
    lastError: st.lastError || '',
    source: 'settings',
  }
}

const WAKE_PATCH_KEYS = [
  'wakeOn',
  'wakeSessionId',
  'wakeIntervalSec',
  'wakeTypes',
  'wakeMaxItems',
  'wakeMinGapSec',
  'wakeMaxPerHour',
  'wakePaused',
]

/**
 * 挂路由。DSH webServer 契约：register({ kind:'exact', path, handler })，
 * handler 是 Node 风格 (req,res) => void；GET/HEAD 之外也走 handler。
 */
function mountRoutes(server, deps) {
  const { dataDir, ctx, locks, ensureCdp, loginState, getReader } = deps

  const send = (res, data, status = 200) => {
    const payload = JSON.stringify(data)
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }
    if (res && typeof res.writeHead === 'function' && typeof res.end === 'function') {
      res.writeHead(status, headers)
      res.end(payload)
      return
    }
    if (res && typeof res.setHeader === 'function' && typeof res.end === 'function') {
      res.statusCode = status
      res.setHeader('content-type', headers['content-type'])
      res.setHeader('cache-control', headers['cache-control'])
      res.end(payload)
      return
    }
    throw new Error('webServer handler 收到的 res 不是 Node ServerResponse')
  }

  const route = (fn) => async (req, res) => {
    try {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const raw = Buffer.concat(chunks).toString('utf8')
      let body = {}
      if (raw.trim()) {
        try {
          body = JSON.parse(raw)
        } catch {
          return send(res, { error: 'body 不是合法 JSON' }, 400)
        }
      }
      const url = new URL(req?.url ?? '/', 'http://127.0.0.1')
      const out = await fn({ body, req, url, method: (req?.method || 'GET').toUpperCase() })
      send(res, out?.body ?? out, out?.status ?? 200)
    } catch (e) {
      const body = { error: String(e?.message ?? e).slice(0, 1200) }
      if (e?.code) body.code = String(e.code)
      if (e?.status) body.status = String(e.status)
      if (e?.submitted === true) body.submitted = true
      send(res, body, 500)
    }
  }

  const routes = {
    // ── 面板整包（首屏不拉浏览器） ──
    '/__xhs-perch/state': route(async () => {
      const now = Date.now()
      if (stateCache.value && now - stateCache.at < 30000) return { body: stateCache.value }
      const value = await buildState(deps)
      stateCache = { at: now, value }
      return { body: value }
    }),

    // ── 设置（GET 读 / POST 写；模型密钥只写不回显） ──
    '/__xhs-perch/settings': route(async ({ body, method }) => {
      if (method === 'GET' || method === 'HEAD') return { body: await loadSettings(dataDir) }
      const b = body && typeof body === 'object' ? body : {}
      const { modelApiKey, clearModelKey: clearKey, ...rest } = b
      let keySaved = false
      const cur = await loadSettings(dataDir)
      if (clearKey === true) await clearModelKey(dataDir)
      if (typeof modelApiKey === 'string' && modelApiKey.trim()) {
        // 密钥必须绑定到明确的非 auto 线路；auto 下手填直接拒绝（防未绑定密钥被任意 provider 误用）
        const requested = rest.modelProvider !== undefined ? rest.modelProvider : cur.modelProvider
        if (!['qwen', 'zhipu', 'custom'].includes(requested)) {
          return {
            status: 400,
            body: {
              error:
                '自动线路（auto）使用 DSH profile 与 ~/.dsh/.env 的密钥；要手填密钥请先把模型线路选为 Qwen / 智谱 / 自定义',
            },
          }
        }
        setModelKey(dataDir, modelApiKey.trim(), requested)
        keySaved = true
      }
      if (rest.modelProvider === 'auto' && ['qwen', 'zhipu', 'custom'].includes(cur.modelProvider)) {
        try {
          bindUnboundModelKey(dataDir, cur.modelProvider)
        } catch {
          /* 迁移失败不阻塞设置保存 */
        }
      }
      const next = await saveSettings(dataDir, rest)
      stateCache = { at: 0, value: null }
      return { body: { ...next, keySaved } }
    }),

    // ── 登录 ──
    '/__xhs-perch/login/status': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9347
      const ver = await channelVersion(port)
      if (!ver) {
        return {
          body: {
            ok: true,
            channelUp: false,
            port,
            login: false,
            unknown: true,
            reason: `通道未启动（端口 ${port}）；面板首屏不拉起浏览器，点「扫码登录」或「打开登录页」后再查`,
          },
        }
      }
      const st = await loginState(settings)
      return { body: { ok: true, channelUp: true, port, ...st } }
    }),

    // 面板扫码：确保专用 Edge 登录页 → 截二维码 PNG（只读，不扫码不登录）
    '/__xhs-perch/login/start': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9347
      try {
        await ensureCdp(settings)
        const r = await captureLoginQr({ port })
        if (!r || !r.ok) {
          return { body: { ok: false, error: String((r && r.error) || '截取登录二维码失败'), port } }
        }
        stateCache = { at: 0, value: null }
        return {
          body: {
            ok: true,
            qr: r.qr,
            qrHash: r.qrHash || '',
            width: r.width || 0,
            height: r.height || 0,
            hint: r.hint || '',
            port,
            reused: !!r.reused,
            url: LOGIN_URL,
          },
        }
      } catch (e) {
        return { body: { ok: false, error: String(e?.message ?? e).slice(0, 200), port } }
      }
    }),

    // 面板每 2 秒轮询：只查登录态 + 登录页是否还在（不截图，避免窗口最小化/缩放时反复超时）；二维码由 start 刷新
    '/__xhs-perch/login/poll': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9347
      const channelUp = Boolean(await channelVersion(port).catch(() => null))
      if (!channelUp) {
        return {
          body: {
            ok: true,
            state: 'need_open',
            port,
            login: false,
            cookiePresent: false,
            verified: false,
            error: `专用 Edge 通道未启动（端口 ${port}）：请重新点「扫码登录」`,
          },
        }
      }
      let st
      try {
        st = await loginState(settings)
      } catch (e) {
        return {
          body: {
            ok: true,
            state: 'need_open',
            port,
            login: false,
            cookiePresent: false,
            verified: false,
            error: String(e?.message ?? e).slice(0, 160),
          },
        }
      }
      const common = {
        login: !!st.login,
        cookiePresent: !!st.login,
        verified: false,
        user: null,
        ...(st.reason ? { error: String(st.reason).slice(0, 160) } : {}),
      }
      if (st.login) {
        stateCache = { at: 0, value: null }
        return { body: { ...common, ok: true, state: 'ok', port, message: '扫码登录成功' } }
      }
      let targets
      try {
        const cdp = new Cdp({ port })
        targets = await cdp.pages()
      } catch (e) {
        return { body: { ...common, ok: true, state: 'need_open', port, error: String(e?.message ?? e).slice(0, 160) } }
      }
      const target = findLoginTarget(targets)
      if (!target) {
        return {
          body: {
            ...common,
            ok: true,
            state: 'need_open',
            port,
            error: '登录页已不在（可能被关闭）；请重新点「扫码登录」或「打开登录页」',
          },
        }
      }
      // 只报等待：不在这里截图。截图在 /login/start（首次出码/定时刷新）里做，轮询永远快
      return { body: { ...common, ok: true, state: 'waiting', port, hint: '' } }
    }),

    '/__xhs-perch/login/open': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9347
      try {
        await ensureCdp(settings)
        const r = await openLoginPage({ port })
        if (!r || !r.ok) {
          return { body: { ok: false, error: String((r && r.error) || '打开小红书登录页失败'), port } }
        }
        return {
          body: {
            ok: true,
            opened: true,
            reused: !!r.reused,
            port,
            url: LOGIN_URL,
            note: r.reused
              ? '登录页已打开：可回面板点「扫码登录」直接扫面板里的二维码，或在这个专用 Edge 窗口里自行登录'
              : '已用专用 Edge profile 打开小红书登录页；可回面板点「扫码登录」扫面板里的二维码，或在这个窗口里自行登录（本插件不会读取你的密码，也不会替你点登录）',
          },
        }
      } catch (e) {
        return { body: { ok: false, error: String(e?.message ?? e).slice(0, 200), port } }
      }
    }),

    '/__xhs-perch/login/check': route(async () => {
      const settings = await loadSettings(dataDir)
      const st = await loginState(settings, { launch: true })
      return { body: { ok: true, ...st } }
    }),

    // ── 发布 ──
    '/__xhs-perch/publish': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      const images = Array.isArray(body?.images) ? body.images.map(String) : []
      const dry = body?.dry === undefined ? settings.dryRunDefault !== false : Boolean(body.dry)
      const baseValid = validateNotePost({ title: String(body?.title ?? ''), body: String(body?.body ?? ''), images })
      const checkedImages = await validateImageFiles(baseValid.images, { dataDir, imageRoots: settings.imageRoots })
      const valid = { ...baseValid, images: checkedImages }
      const riskState = readRiskState(dataDir)
      const posts = await readPosts(dataDir)
      const g = checkWriteGate({
        dry,
        confirm: body?.confirm === true,
        allowWrites: settings.allowWrites === true,
        settings,
        riskState,
        postsToday: countTodayPosts(posts),
        kind: 'post',
        dailyCap: settings.postPerDay,
      })
      if (!g.ok) return { status: 400, body: { ok: false, why: g.why, error: g.message } }
      if (!locks.tryAcquire('write')) return { status: 409, body: { ok: false, error: '有写操作正在进行（单飞锁占用中），稍后再试' } }
      try {
        if (g.dry) {
          // 干跑：本地校验 + 记录，不联网不开页面
          const record = await appendPostRecord(dataDir, {
            dry: true,
            ok: true,
            verified: false,
            title: valid.title,
            bodyLength: valid.body.length,
            images: valid.images.length,
            note: '干跑：本地校验通过，未联网、未打开页面、未发布',
          })
          stateCache = { at: 0, value: null }
          return {
            body: {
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
              note: '试跑完成。真实发布需关掉「先试跑」、勾上「我确认」并打开写闸门',
            },
          }
        }
        const cdp = await ensureCdp(settings)
        const result = await publishImageNote({ cdp, post: valid, dry: false })
        const record = await appendPostRecord(dataDir, {
          dry: false,
          ok: result.ok === true,
          verified: result.verified === true,
          stage: result.stage ?? '',
          title: valid.title,
          bodyLength: valid.body.length,
          images: valid.images.length,
          url: result.url ?? '',
          note: result.note ?? '',
        })
        await enqueue(dataDir, [{
          type: 'publish',
          id: record.id,
          title: valid.title,
          text: record.ok ? `发布已提交（审核中）：《${valid.title}》` : `发布失败：《${valid.title}》`,
        }]).catch(() => {})
        stateCache = { at: 0, value: null }
        return { body: result }
      } catch (e) {
        await appendPostRecord(dataDir, {
          dry: g.dry,
          ok: false,
          verified: false,
          title: valid.title,
          bodyLength: valid.body.length,
          images: valid.images.length,
          error: String(e?.message ?? e).slice(0, 600),
          note: '发布失败，现场摘要见 error',
        }).catch(() => {})
        stateCache = { at: 0, value: null }
        throw e
      } finally {
        locks.release('write')
      }
    }),

    // ── 视频笔记与私信 ──
    '/__xhs-perch/publish/video': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      const result = await runVideoPublish(settings, body || {})
      try { return { body: typeof result === 'string' ? JSON.parse(result) : result } } catch { return { body: result } }
    }),

    '/__xhs-perch/dms/list': route(async ({ url }) => {
      const settings = await loadSettings(dataDir)
      const cdp = await ensureCdp(settings)
      const r = await listDms(cdp, { limit: Number(url.searchParams.get('limit')) || 20 })
      return { body: r }
    }),

    '/__xhs-perch/dms/history': route(async ({ url }) => {
      const userId = String(url.searchParams.get('userId') ?? '').trim()
      if (!userId) return { status: 400, body: { ok: false, error: 'userId 必填' } }
      const settings = await loadSettings(dataDir)
      const cdp = await ensureCdp(settings)
      const r = await readDms(cdp, { userId, limit: Number(url.searchParams.get('limit')) || 30 })
      return { body: r }
    }),

    '/__xhs-perch/dms/send': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      const result = await runDmSend(settings, body || {})
      stateCache = { at: 0, value: null }
      return { body: result }
    }),

    '/__xhs-perch/posts': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 40)
      const n = Math.max(1, Math.min(200, Number.isFinite(nRaw) ? Math.floor(nRaw) : 40))
      const posts = await readPosts(dataDir)
      return { body: { ok: true, total: posts.length, items: posts.slice(-n).reverse() } }
    }),

    // ── 只读接口（unverified，失败如实报） ──
    '/__xhs-perch/search': route(async ({ url }) => {
      const q = String(url.searchParams.get('q') ?? '').trim()
      if (!q) return { status: 400, body: { error: 'q 必填' } }
      const nRaw = Number(url.searchParams.get('n') || 10)
      const n = Math.max(1, Math.min(30, Number.isFinite(nRaw) ? Math.floor(nRaw) : 10))
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.search(q, { pageSize: n })
      return { body: { ok: true, unverified: true, query: q, items: r.items.slice(0, n) } }
    }),

    '/__xhs-perch/note': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.note(id, String(url.searchParams.get('token') ?? ''))
      return { body: { ok: true, unverified: true, note: r.note } }
    }),

    '/__xhs-perch/comments': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.comments(id)
      return { body: { ok: true, unverified: true, items: r.items.slice(0, 30), cursor: r.cursor, hasMore: r.hasMore } }
    }),

    '/__xhs-perch/user': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.user(id, { num: 10 })
      return { body: { ok: true, unverified: true, user: r.user, notes: r.notes } }
    }),

    '/__xhs-perch/feed': route(async ({ url }) => {
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.feed({ num: 12 })
      return { body: { ok: true, unverified: true, items: r.items.slice(0, 12) } }
    }),

    // ── 历史 / 记忆 / 日记 ──
    '/__xhs-perch/history': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 120)
      const n = Math.max(1, Math.min(1000, Number.isFinite(nRaw) ? Math.floor(nRaw) : 120))
      const items = await readHistory(dataDir)
      return { body: { ok: true, total: items.length, items: items.slice(-n).reverse() } }
    }),

    '/__xhs-perch/memory': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 60)
      const n = Math.max(1, Math.min(500, Number.isFinite(nRaw) ? Math.floor(nRaw) : 60))
      const items = await readMemory(dataDir, { limit: n })
      return { body: { ok: true, items } }
    }),

    // ── 肥鱼的阅读笔记（本地独立存储） ──
    '/__xhs-perch/notes': route(async ({ url, method, body }) => {
      if (method === 'GET' || method === 'HEAD') {
        const all = await readNotes(dataDir)
        const items = filterNotes(all, { query: url.searchParams.get('q') || '', tag: url.searchParams.get('tag') || '', sourceId: url.searchParams.get('sourceId') || '', limit: Number(url.searchParams.get('limit')) || 200 })
        return { body: { ok: true, total: all.length, items } }
      }
      const b = body && typeof body === 'object' ? body : {}
      const action = String(b.action || 'add').toLowerCase()
      if (action === 'add') {
        const fields = ['title', 'content', 'kind', 'tags', 'sourceId', 'sourceTitle', 'sourceAuthor', 'sourceUrl', 'quote']
        const note = await addNote(dataDir, Object.fromEntries(fields.filter((k) => b[k] !== undefined).map((k) => [k, b[k]])))
        return { body: { ok: true, note } }
      }
      if (action === 'update') {
        const fields = ['title', 'content', 'kind', 'tags', 'sourceId', 'sourceTitle', 'sourceAuthor', 'sourceUrl', 'quote']
        const patch = Object.fromEntries(fields.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]))
        return { body: { ok: true, note: await updateNote(dataDir, b.id, patch) } }
      }
      if (action === 'delete') {
        if (b.confirm !== true) return { status: 400, body: { error: '删除本地笔记需 confirm:true' } }
        return { body: { ok: true, ...(await deleteNote(dataDir, b.id)) } }
      }
      return { status: 400, body: { error: '未知 action：' + action } }
    }),

    '/__xhs-perch/diary': route(async ({ url }) => {
      const date = String(url.searchParams.get('date') ?? '').trim()
      const r = await readDiary(dataDir, date)
      const dates = await listDiaryDates(dataDir)
      return { body: { ok: true, ...r, dates } }
    }),

    '/__xhs-perch/diary/archive': route(async ({ url }) => {
      const month = String(url.searchParams.get('month') ?? '').trim()
      const months = await listArchiveMonths(dataDir)
      if (month) {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
          return { status: 400, body: { error: 'month 格式应为 YYYY-MM' } }
        }
        const r = await readArchive(dataDir, month)
        return { body: { ok: true, months, month, content: r.content, exists: r.exists } }
      }
      const latest = months[0] || ''
      const r = latest ? await readArchive(dataDir, latest) : { content: '', exists: false }
      return { body: { ok: true, months, month: latest, content: r.content, exists: Boolean(latest && r.exists) } }
    }),

    // ── 运行日志 / 风控 ──
    '/__xhs-perch/runlog': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 20)
      const n = Math.max(1, Math.min(100, Number.isFinite(nRaw) ? Math.floor(nRaw) : 20))
      const entries = await readRunLog(dataDir, { limit: n })
      return { body: { ok: true, entries } }
    }),

    '/__xhs-perch/risk': route(async () => {
      const settings = await loadSettings(dataDir)
      const r = currentRisk(dataDir)
      return {
        body: {
          ok: true,
          cooling: Boolean(r.cooling),
          until: r.until || '',
          reason: r.reason || '',
          remainingMs: Number(r.remainingMs) || 0,
          cooldownMinutes: Number(settings.riskCooldownMinutes) || 30,
        },
      }
    }),

    '/__xhs-perch/risk/clear': route(async () => {
      clearRisk(dataDir, { by: 'manual' })
      const r = currentRisk(dataDir)
      stateCache = { at: 0, value: null }
      return { body: { ok: true, risk: r } }
    }),

    // ── 巡检（手动） ──
    '/__xhs-perch/patrol': route(async () => {
      if (!locks.tryAcquire('patrol')) return { status: 409, body: { error: '巡检正在进行中，稍后再试' } }
      try {
        const settings = await loadSettings(dataDir)
        if (settings.autoPaused) return { status: 400, body: { error: '总闸（autoPaused）开启中，自动与手动巡检都已暂停' } }
        if (inQuietHours(settings.quietHours, new Date(), settings.timezone || 'Asia/Shanghai')) return { status: 400, body: { error: '静默时段中，巡检暂停' } }
        if (!(settings.keywords ?? []).length && settings.autoRun !== true) {
          // 没有关键词也没开自动时仍允许手动跑（用发现流），但要说明
        }
        const reader = getReader(settings)
        let model = null
        if (settings.modelOn && (settings.smartPick || settings.valueNote)) {
          try {
            model = resolveModel(settings, undefined, dataDir)
          } catch {
            model = null
          }
        }
        const r = await runPatrol({ reader, dataDir, settings, manual: true, model })
        stateCache = { at: 0, value: null }
        return {
          body: {
            ok: r.ok === true,
            diaryOk: r.diaryOk === true,
            digestOk: r.digestOk === true,
            message: r.lastResult,
            pool: r.pool,
            fresh: r.fresh,
            picked: r.picked,
            errors: r.errors,
          },
        }
      } finally {
        locks.release('patrol')
      }
    }),

    // ── 唤醒 ──
    '/__xhs-perch/wake': route(async ({ body, method }) => {
      if (method === 'GET' || method === 'HEAD') {
        const settings = await loadSettings(dataDir)
        const wst = await readWakeState(dataDir)
        const pend = await readPending(dataDir)
        const sessions = await listSessionBriefs(ctx)
        const out = {
          ok: true,
          state: wakeStateOf(settings, wst, pend.items.length),
          sessions,
        }
        if (sessions === null) out.sessionsError = '读不到会话列表（sessionController 不可用或列出失败）'
        return { body: out }
      }
      const cur = await loadSettings(dataDir)
      const patch = {}
      for (const k of WAKE_PATCH_KEYS) {
        if (body && typeof body === 'object' && k in body) patch[k] = body[k]
      }
      const next = normalize(patch, cur)
      if (next.wakeOn === true) {
        if (!SESSION_ID_RE.test(next.wakeSessionId)) {
          return { status: 400, body: { error: '开启唤醒前需要绑定合法的负责会话（session-... 格式）' } }
        }
        const sessions = await listSessionBriefs(ctx)
        if (sessions !== null && !sessions.some((s) => s.sessionId === next.wakeSessionId)) {
          return { status: 400, body: { error: '负责会话不存在：' + next.wakeSessionId } }
        }
      }
      const saved = await saveSettings(dataDir, patch)
      stateCache = { at: 0, value: null }
      const wst = await readWakeState(dataDir)
      const pend = await readPending(dataDir)
      return { body: { ok: true, state: wakeStateOf(saved, wst, pend.items.length) } }
    }),

    '/__xhs-perch/wake/test': route(async () => {
      const settings = await loadSettings(dataDir)
      const sid = String(settings.wakeSessionId || '').trim()
      if (!sid) return { status: 400, body: { error: '还没绑定负责会话（wakeSessionId）' } }
      if (!SESSION_ID_RE.test(sid)) {
        return { status: 400, body: { error: '负责会话 id 不合法（需要 session-... 格式）' } }
      }
      const sessions = await listSessionBriefs(ctx)
      if (sessions !== null && !sessions.some((s) => s.sessionId === sid)) {
        return { status: 400, body: { error: '负责会话不存在：' + sid } }
      }
      const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
      if (!sc || typeof sc.prompt !== 'function') {
        return { status: 409, body: { error: 'sessionController 不可用，无法发送测试唤醒' } }
      }
      if (typeof sc.state === 'function') {
        try {
          const st = await sc.state({ sessionId: sid }, AbortSignal.timeout(8000))
          if (st && st.running === true) {
            return { status: 409, body: { error: '负责会话正在运行，稍后再试' } }
          }
        } catch {
          /* 读不到状态不拦测试 */
        }
      }
      const requestId =
        'dsh-xhs-perch-test-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
      await sc.prompt(
        {
          requestId,
          sessionId: sid,
          mode: 'queue',
          content: [{ type: 'text', text: '肥鱼刷小红书：唤醒通道测试（来自面板）' }],
        },
        AbortSignal.timeout(20000),
      )
      return { body: { ok: true, sent: true, sessionId: sid } }
    }),

    // ── 模型 ──
    '/__xhs-perch/model/status': route(async () => {
      const settings = await loadSettings(dataDir)
      const ks = keyStatus(settings, { dataDir, profile: settings.modelProfile })
      return { body: { ok: true, ...ks } }
    }),

    '/__xhs-perch/model/routes': route(async () => {
      const settings = await loadSettings(dataDir)
      return { body: routeStatus(settings, { dataDir, profile: settings.modelProfile }) }
    }),

    '/__xhs-perch/model/test': route(async () => {
      const settings = await loadSettings(dataDir)
      const r = await testModel(settings, { dataDir, profile: settings.modelProfile })
      return {
        body: {
          ok: r.ok === true,
          ...(r.ok ? { reply: r.reply, provider: r.provider, model: r.model, routeSource: r.routeSource, ms: r.ms } : {}),
          ...(r.error ? { error: r.error } : {}),
          ms: r.ms,
        },
      }
    }),

    // ── 互动（面板手动按钮；开关默认关） ──
    '/__xhs-perch/like': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return {
        body: await doInteractPublic(settings, locks, deps, 'like', {
          id: String(body?.id ?? ''),
          xsecToken: String(body?.xsecToken ?? ''),
          dry: body?.dry,
          confirm: body?.confirm === true,
        }),
      }
    }),

    '/__xhs-perch/fav': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return {
        body: await doInteractPublic(settings, locks, deps, 'fav', {
          id: String(body?.id ?? ''),
          xsecToken: String(body?.xsecToken ?? ''),
          dry: body?.dry,
          confirm: body?.confirm === true,
        }),
      }
    }),

    '/__xhs-perch/comment': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return {
        body: await doInteractPublic(settings, locks, deps, 'comment', {
          id: String(body?.id ?? ''),
          text: String(body?.text ?? ''),
          xsecToken: String(body?.xsecToken ?? ''),
          dry: body?.dry,
          confirm: body?.confirm === true,
        }),
      }
    }),
  }

  const disposers = []
  for (const [path, handler] of Object.entries(routes)) {
    try {
      const d = server.register({ kind: 'exact', path, handler })
      if (typeof d === 'function') disposers.push(d)
    } catch (e) {
      console.warn(`[dsh-xhs-perch] 注册路由 ${path} 失败：${e?.message ?? e}`)
    }
  }
  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* 卸载失败不影响主流程 */
      }
    }
  }
}

/** 面板互动入口（与工具同一条闸门链；dry/confirm 从面板显式传） */
async function doInteractPublic(settings, locks, deps, kind, { id, text, dry, confirm, xsecToken }) {
  if (!id) throw new Error('缺笔记 id')
  const caps = { like: 'likeOn', fav: 'favOn', comment: 'commentOn' }
  const daily = { like: 'likePerDay', fav: 'favPerDay', comment: 'commentPerDay' }
  const switchKey = caps[kind]
  const capKey = daily[kind]
  if (settings[switchKey] !== true) {
    const err = new Error(`${switchKey}=false（默认关）：请先在面板「设置 → 互动」打开对应开关`)
    err.gate = 'switch'
    throw err
  }
  const wantDry = dry === undefined || dry === null ? true : Boolean(dry)
  if (!wantDry) {
    if (confirm !== true) throw new Error('真实互动需要 confirm:true（面板上对应「我确认」勾选）')
    if (settings.allowWrites !== true) throw new Error('写总闸未打开（allowWrites=false）')
    const riskState = readRiskState(deps.dataDir)
    const untilMs = riskState ? Date.parse(String(riskState.until ?? '')) : NaN
    if (Number.isFinite(untilMs) && untilMs > Date.now()) {
      throw new Error(`风控冷却中（至 ${riskState.until}），拒绝写操作且不联网`)
    }
  }
  if (wantDry) {
    return {
      ok: true,
      dry: true,
      kind,
      id,
      note: '干跑：未执行任何页面操作',
    }
  }
  if (locks.isHeld('write') || !locks.tryAcquire('write')) {
    throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
  }
  try {
    const usedToday = await countVerifiedToday(deps.dataDir, kind)
    const capToday = Number(settings[capKey]) || 0
    if (usedToday >= capToday) throw new Error(`今日${kind}额度已用完（${usedToday}/${capToday}，按北京时间）；未执行任何写操作`)
    const cdp = await deps.ensureCdp(settings)
    let result
    if (kind === 'like') result = await likeNote({ cdp, id, action: 'like', xsecToken: String(xsecToken ?? '') })
    else if (kind === 'fav') result = await favNote({ cdp, id, action: 'fav', xsecToken: String(xsecToken ?? '') })
    else result = await commentNote({ cdp, id, text, xsecToken: String(xsecToken ?? '') })
    const verified = result?.verified === true
    const ok = result?.ok === true && verified
    const rid = String(result?.id ?? id ?? '')
    if (ok && kind === 'like') await markHistory(deps.dataDir, rid, { liked: result.after?.liked === true }).catch(() => {})
    if (ok && kind === 'fav') await markHistory(deps.dataDir, rid, { faved: result.after?.collected === true }).catch(() => {})
    if (ok && kind === 'comment') await markHistory(deps.dataDir, rid, { commented: true }).catch(() => {})
    if (result?.ok === true || result?.sent === true) await appendReceipt(deps.dataDir, { kind, status: ok ? (result.changed === true ? 'confirmed_changed' : 'confirmed_unchanged') : 'unknown', noteId: rid, changed: result?.changed === true, verified, before: result?.before ?? null, after: result?.after ?? null, note: result?.note || '' })
    await appendRunLog(deps.dataDir, { ts: new Date().toISOString(), type: `interact-${kind}`, ok, verified, id, unverified: !verified, changed: result?.changed === true, ...(result?.note ? { note: String(result.note).slice(0, 400) } : {}) }).catch(() => {})
    return result
  } finally {
    locks.release('write')
  }
}
