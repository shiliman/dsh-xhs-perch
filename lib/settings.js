// lib/settings.js
/**
 * 设置层：dataDir/settings.json 是真配置，宿主 Config 只当缺省。
 * 面板上改完立刻生效，不用重启插件。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export const DEFAULTS = {
  // ── 写闸门（发布/互动共用的三重闸） ──────────────────────
  /** 写总闸：真实写必须 allowWrites===true，默认 false */
  allowWrites: false,
  /** 发布/互动默认干跑（不点发布键、不联网写） */
  dryRunDefault: true,
  /** 每天最多真实发布几条；0 = 不限 */
  postPerDay: 3,
  /** 视频笔记开关（默认关；还受写总闸与试跑默认值约束） */
  videoOn: false,
  /** 私信发送开关（默认关；读取不需要） */
  dmOn: false,
  /** 每天最多确认真实私信几条；0 = 不限 */
  dmPerDay: 3,
  /** 点赞开关（默认关） */
  likeOn: false,
  /** 每天最多点赞几条；0 = 不限 */
  likePerDay: 3,
  /** 收藏开关（默认关） */
  favOn: false,
  /** 每天最多收藏几条；0 = 不限 */
  favPerDay: 3,
  /** 评论开关（默认关） */
  commentOn: false,
  /** 每天最多评论几条；0 = 不限 */
  commentPerDay: 3,
  /** 触发风控后冷却分钟数（1..1440） */
  riskCooldownMinutes: 30,

  // ── 通道 ─────────────────────────────────────────────────
  /** 专用 Edge/Chromium CDP 调试端口（默认 9347，避开其它插件的端口） */
  cdpPort: 9347,
  /** 只读限速（每分钟请求数，1..120）；默认 20，按使用者自己的节奏 */
  readPerMinute: 20,
  /** 写限速（每分钟请求数，1..30） */
  writePerMinute: 3,
  /** 可选外部签名服务地址（xhs-api 兼容 POST /sign，仅 https）；空 = 只走 CDP 页内签名 */
  signServiceUrl: '',
  /** 允许发布图片的额外根目录（dataDir 之外；普通文件 + 魔数 + ≤20MB） */
  imageRoots: [],

  // ── 巡检 ─────────────────────────────────────────────────
  /** 自动巡检总开关（默认关） */
  autoRun: false,
  /** 每轮间隔（分钟），5..1440 */
  autoEveryMinutes: 120,
  /** 每天最多跑几轮；0 = 不限 */
  runsPerDay: 3,
  /** 每轮最多挑几条，1..10 */
  pickPerRound: 2,
  /** 关注的关键词；空 = 不巡检 */
  keywords: [],
  /** 记忆落盘：file 写 memory.jsonl / none 不写 */
  rememberTo: 'file',

  // ── 模型智能 ─────────────────────────────────────────────
  /** 模型智能总开关（默认关） */
  modelOn: false,
  /** 模型线路：auto（跟随宿主默认 / 自动发现）/ qwen / zhipu / custom */
  modelProvider: 'auto',
  /** 可选 DSH profile 名；空 = 自动探测 */
  modelProfile: '',
  /** 模型名，空 = 预设/线路默认 */
  modelName: '',
  /** 自定义线路：接口地址 */
  modelBaseUrl: '',
  /** 自定义线路：密钥环境变量名 */
  modelKeyEnv: '',
  /** 口味 / 关注方向，空 = 内置默认 */
  modelTaste: '',
  /** 模型请求超时（秒），5..120 */
  modelTimeoutSec: 30,
  /** 巡检时让模型按口味挑笔记 */
  smartPick: false,
  /** 让模型用第一人称写日记 */
  smartDiary: false,
  /** 给挑中的笔记附一句价值判断 */
  valueNote: false,

  // ── 通道闸门 ─────────────────────────────────────────────
  /** 总闸：暂停所有自动动作（巡检/唤醒投递）；手动操作不受限 */
  autoPaused: false,
  /** 静默时段 HH:MM-HH:MM（空 = 不限；支持跨午夜）。默认 09:00–12:00 自动收工，12:00 恢复 */
  quietHours: '09:00-12:00',
  /** 静默时段所用时区（IANA 名）；默认北京时间 */
  timezone: 'Asia/Shanghai',

  // ── 负责会话唤醒 ─────────────────────────────────────────
  /** 唤醒通道开关（默认关） */
  wakeOn: false,
  /** 负责会话 id（必须 session-... 格式） */
  wakeSessionId: '',
  /** 唤醒轮询间隔（秒），20..300 */
  wakeIntervalSec: 45,
  /** 唤醒类型：publish 发布结果 / patrol 巡检新发现（评论/通知源不可达，未接） */
  wakeTypes: ['publish', 'patrol'],
  /** 每次唤醒消息里最多列几条摘要，1..10 */
  wakeMaxItems: 3,
  /** 两次唤醒最小间隔（秒），0..3600，0 = 不限 */
  wakeMinGapSec: 60,
  /** 每小时最多唤醒几次，0..999，0 = 不限 */
  wakeMaxPerHour: 20,
  /** 只暂停唤醒投递，不停轮询入队 */
  wakePaused: false,
}

/** 静默时段格式：HH:MM-HH:MM（00:00..23:59） */
export const QUIET_HOURS_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/
/** 负责会话 id 格式 */
export const SESSION_ID_RE = /^session-[A-Za-z0-9._-]+$/

const FILE = 'settings.json'

function clampNum(v, min, max, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(Math.max(Math.floor(n), min), max)
}

/** 额度类数字：0 = 不限；非法值回落当前值 */
function nonNegNum(v, cur, max = 9999) {
  if (typeof v === 'string' && !v.trim()) return cur
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return cur
  return Math.min(Math.floor(n), max)
}

function boolOf(v, cur) {
  if (typeof v === 'boolean') return v
  if (v === 0 || v === 1) return Boolean(v)
  if (v === 'true') return true
  if (v === 'false') return false
  return cur
}

function strOf(v, cur, maxLen = 0) {
  if (typeof v !== 'string' && typeof v !== 'number') return cur
  const s = String(v).trim()
  return maxLen > 0 ? s.slice(0, maxLen) : s
}

function strList(v, cur, maxItems = 20) {
  if (v === null || v === undefined) return cur
  if (!Array.isArray(v) && typeof v !== 'string') return cur
  const list = Array.isArray(v) ? v : String(v).split(/[,，\n]/)
  return list.map((s) => String(s).trim()).filter(Boolean).slice(0, maxItems)
}

/** 把外部传进来的 patch 规整成合法设置；非法值回落到当前值 */
export function normalize(patch = {}, current = DEFAULTS) {
  const out = { ...current }
  const p = patch && typeof patch === 'object' ? patch : {}

  // 写闸门
  if ('allowWrites' in p) out.allowWrites = boolOf(p.allowWrites, current.allowWrites)
  if ('dryRunDefault' in p) out.dryRunDefault = boolOf(p.dryRunDefault, current.dryRunDefault)
  if ('postPerDay' in p) out.postPerDay = nonNegNum(p.postPerDay, current.postPerDay)
  if ('videoOn' in p) out.videoOn = boolOf(p.videoOn, current.videoOn)
  if ('dmOn' in p) out.dmOn = boolOf(p.dmOn, current.dmOn)
  if ('dmPerDay' in p) out.dmPerDay = nonNegNum(p.dmPerDay, current.dmPerDay)
  if ('likeOn' in p) out.likeOn = boolOf(p.likeOn, current.likeOn)
  if ('likePerDay' in p) out.likePerDay = nonNegNum(p.likePerDay, current.likePerDay)
  if ('favOn' in p) out.favOn = boolOf(p.favOn, current.favOn)
  if ('favPerDay' in p) out.favPerDay = nonNegNum(p.favPerDay, current.favPerDay)
  if ('commentOn' in p) out.commentOn = boolOf(p.commentOn, current.commentOn)
  if ('commentPerDay' in p) out.commentPerDay = nonNegNum(p.commentPerDay, current.commentPerDay)
  if ('riskCooldownMinutes' in p) {
    out.riskCooldownMinutes = clampNum(p.riskCooldownMinutes, 1, 1440, current.riskCooldownMinutes)
  }

  // 通道
  if ('cdpPort' in p) {
    const n = Number(p.cdpPort)
    out.cdpPort = Number.isFinite(n) && n >= 1024 && n <= 65535 ? Math.floor(n) : current.cdpPort
  }
  if ('readPerMinute' in p) out.readPerMinute = clampNum(p.readPerMinute, 1, 120, current.readPerMinute)
  if ('writePerMinute' in p) out.writePerMinute = clampNum(p.writePerMinute, 1, 30, current.writePerMinute)
  if ('signServiceUrl' in p) out.signServiceUrl = strOf(p.signServiceUrl, current.signServiceUrl, 300)
  if ('imageRoots' in p) out.imageRoots = strList(p.imageRoots, current.imageRoots, 20)

  // 巡检
  if ('autoRun' in p) out.autoRun = boolOf(p.autoRun, current.autoRun)
  if ('autoEveryMinutes' in p) out.autoEveryMinutes = clampNum(p.autoEveryMinutes, 5, 1440, current.autoEveryMinutes)
  if ('runsPerDay' in p) out.runsPerDay = clampNum(p.runsPerDay, 0, 48, current.runsPerDay)
  if ('pickPerRound' in p) out.pickPerRound = clampNum(p.pickPerRound, 1, 10, current.pickPerRound)
  if ('keywords' in p) out.keywords = strList(p.keywords, current.keywords)
  if ('rememberTo' in p) out.rememberTo = p.rememberTo === 'none' ? 'none' : 'file'

  // 模型
  if ('modelOn' in p) out.modelOn = boolOf(p.modelOn, current.modelOn)
  if ('modelProvider' in p) {
    out.modelProvider = ['auto', 'qwen', 'zhipu', 'custom'].includes(p.modelProvider)
      ? p.modelProvider
      : current.modelProvider
  }
  if ('modelProfile' in p) out.modelProfile = strOf(p.modelProfile, current.modelProfile, 60)
  if ('modelName' in p) out.modelName = strOf(p.modelName, current.modelName, 80)
  if ('modelBaseUrl' in p) out.modelBaseUrl = strOf(p.modelBaseUrl, current.modelBaseUrl, 300)
  if ('modelKeyEnv' in p) out.modelKeyEnv = strOf(p.modelKeyEnv, current.modelKeyEnv, 80)
  if ('modelTaste' in p) out.modelTaste = strOf(p.modelTaste, current.modelTaste, 500)
  if ('modelTimeoutSec' in p) out.modelTimeoutSec = clampNum(p.modelTimeoutSec, 5, 120, current.modelTimeoutSec)
  if ('smartPick' in p) out.smartPick = boolOf(p.smartPick, current.smartPick)
  if ('smartDiary' in p) out.smartDiary = boolOf(p.smartDiary, current.smartDiary)
  if ('valueNote' in p) out.valueNote = boolOf(p.valueNote, current.valueNote)

  // 通道闸门
  if ('autoPaused' in p) out.autoPaused = boolOf(p.autoPaused, current.autoPaused)
  if ('quietHours' in p) {
    if (typeof p.quietHours === 'string') {
      const q = p.quietHours.trim()
      if (q === '') out.quietHours = ''
      else if (QUIET_HOURS_RE.test(q)) out.quietHours = q
      else out.quietHours = current.quietHours
    } else {
      out.quietHours = current.quietHours
    }
  }
  if ('timezone' in p) {
    if (typeof p.timezone === 'string' && p.timezone.trim()) {
      try {
        const tz = p.timezone.trim()
        new Intl.DateTimeFormat('en-GB', { timeZone: tz }).format(new Date())
        out.timezone = tz
      } catch { out.timezone = current.timezone }
    } else if (typeof p.timezone === 'string' && p.timezone.trim() === '') {
      out.timezone = 'Asia/Shanghai'
    }
  }

  // 唤醒
  if ('wakeOn' in p) out.wakeOn = boolOf(p.wakeOn, current.wakeOn)
  if ('wakeSessionId' in p) {
    if (typeof p.wakeSessionId === 'string') {
      const sid = p.wakeSessionId.trim()
      if (sid === '') out.wakeSessionId = ''
      else if (SESSION_ID_RE.test(sid)) out.wakeSessionId = sid
      else out.wakeSessionId = current.wakeSessionId
    } else {
      out.wakeSessionId = current.wakeSessionId
    }
  }
  if ('wakeIntervalSec' in p) out.wakeIntervalSec = clampNum(p.wakeIntervalSec, 20, 300, current.wakeIntervalSec)
  if ('wakeTypes' in p) {
    if (Array.isArray(p.wakeTypes) || typeof p.wakeTypes === 'string') {
      const list = Array.isArray(p.wakeTypes) ? p.wakeTypes : p.wakeTypes.split(/[,，\s]+/)
      const seen = new Set()
      const kept = []
      for (const t of list) {
        const s = String(t).trim().toLowerCase()
        if ((s === 'publish' || s === 'patrol') && !seen.has(s)) {
          seen.add(s)
          kept.push(s)
        }
      }
      out.wakeTypes = kept
    } else {
      out.wakeTypes = current.wakeTypes
    }
  }
  if ('wakeMaxItems' in p) out.wakeMaxItems = clampNum(p.wakeMaxItems, 1, 10, current.wakeMaxItems)
  if ('wakeMinGapSec' in p) out.wakeMinGapSec = clampNum(p.wakeMinGapSec, 0, 3600, current.wakeMinGapSec)
  if ('wakeMaxPerHour' in p) out.wakeMaxPerHour = clampNum(p.wakeMaxPerHour, 0, 999, current.wakeMaxPerHour)
  if ('wakePaused' in p) out.wakePaused = boolOf(p.wakePaused, current.wakePaused)

  return out
}

export async function loadSettings(dataDir) {
  const path = join(String(dataDir ?? ''), FILE)
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw)
    return normalize(parsed, DEFAULTS)
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ...DEFAULTS }
    // 文件坏了：报出来，但别让面板整体打不开
    return { ...DEFAULTS, _error: `settings.json 读取失败：${e.message}` }
  }
}

export async function saveSettings(dataDir, patch) {
  const loaded = await loadSettings(dataDir)
  // _error 只是读失败时的提示，不是配置项；千万别跟着写回磁盘
  const { _error, ...current } = loaded
  const next = normalize(patch, current)
  const text = JSON.stringify(next, null, 2)
  JSON.parse(text) // 写盘前复验，别把坏 JSON 写进配置
  await mkdir(String(dataDir ?? ''), { recursive: true })
  await writeFile(join(String(dataDir ?? ''), FILE), text, 'utf8')
  return next
}
