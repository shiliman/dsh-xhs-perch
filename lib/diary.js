// lib/diary.js
/**
 * 日记与月报归档：
 *   out/<YYYY-MM-DD>.md      当天日记（每轮巡检追加一则，旧内容保留）
 *   digest/<YYYY-MM>.md      月报归档（按「## YYYY-MM-DD」分节，同日替换为完整日记）
 * ============================================================================
 */
import { readFile, writeFile, mkdir, readdir, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const diaryQueues = new Map()

export function dayKey(date = new Date(), timeZone = '') {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: String(timeZone), year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(d)
      const get = (t) => parts.find((x) => x.type === t)?.value
      const y = get('year'), m = get('month'), day = get('day')
      if (y && m && day) return `${y}-${m}-${day}`
    } catch { /* 设置里的时区写错时退回主机日期，不让巡检因此中断 */ }
  }
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

/**
 * 写当天日记（整篇覆盖，幂等）。
 * @param {{date?:string, body:string, say?:string}} o
 */
export async function writeDiary(dataDir, { date = '', body = '', say = '' } = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写日记')
  const key = DATE_RE.test(String(date)) ? date : dayKey()
  const outDir = join(dir, 'out')
  await mkdir(outDir, { recursive: true })
  const parts = [`# ${key}`, '', String(body ?? '').trim(), '']
  if (String(say ?? '').trim()) {
    parts.push('---', '', String(say).trim(), '')
  }
  const text = parts.join('\n')
  await writeFile(join(outDir, `${key}.md`), text, 'utf8')
  return { date: key, path: join('out', `${key}.md`) }
}

export async function readDiary(dataDir, date = '') {
  const key = DATE_RE.test(String(date)) ? date : dayKey()
  try {
    const text = await readFile(join(String(dataDir ?? ''), 'out', `${key}.md`), 'utf8')
    return { date: key, content: text, exists: true }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { date: key, content: '', exists: false }
    throw e
  }
}

/** 北京时间的 HH:MM；timeZone 不合法时退回本机时间，不让一条日记因时区写不进去。 */
export function entryTime(at = new Date(), timeZone = 'Asia/Shanghai') {
  const d = at instanceof Date ? at : new Date(at)
  if (Number.isNaN(d.getTime())) return '00:00'
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: String(timeZone || 'Asia/Shanghai'),
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(d)
  } catch {
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getHours())}:${p(d.getMinutes())}`
  }
}

/** 去掉日记文件第一行的日期标题，得到可以放进月报的正文。 */
export function diaryBodyOf(text = '') {
  return String(text ?? '').replace(/^\s*#\s+\d{4}-\d{2}-\d{2}[^\n]*\n?/, '').trim()
}

/**
 * 给当天日记追加一轮记录：先读旧文，保留旧内容，再写回。
 * 新格式用「## HH:MM · 巡检（手动）」分则；旧版整篇覆盖留下的日记会原样
 * 成为第一篇（可能没有时间标题），后面用分隔线接上新记录。
 * 调用方负责串行（index.js 的 patrol 锁）；返回写后的完整正文给月报同步。
 */
export function appendDiary(dataDir, { date = '', title = '巡检', body = '', at = new Date(), timeZone = 'Asia/Shanghai' } = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) return Promise.reject(new Error('缺 dataDir，无法写日记'))
  const when = at instanceof Date ? at : new Date(at)
  const key = DATE_RE.test(String(date)) ? date : dayKey(when, timeZone)
  const outDir = join(dir, 'out')
  const file = join(outDir, `${key}.md`)
  // 同一进程内同一日期排队读改写；写临时文件再原子替换，失败时旧文保持完整。
  const job = async () => {
    await mkdir(outDir, { recursive: true })
    let old = ''
    try {
      old = await readFile(file, 'utf8')
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e
    }
    const head = `# ${key}`
    const previous = diaryBodyOf(old.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'))
    const cleanTitle = String(title ?? '').replace(/[\r\n]+/g, ' ').trim() || '巡检'
    const cleanBody = String(body ?? '').replace(/\r\n/g, '\n').trim()
    const entry = `## ${entryTime(when, timeZone)} · ${cleanTitle}\n\n${cleanBody}\n`
    const text = `${head}\n\n${previous ? `${previous}\n\n---\n\n` : ''}${entry}`
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    try {
      await writeFile(tmp, text, 'utf8')
      await rename(tmp, file)
    } catch (e) {
      await unlink(tmp).catch(() => {})
      throw e
    }
    return { date: key, path: join('out', `${key}.md`), content: text, body: diaryBodyOf(text) }
  }
  const previousJob = diaryQueues.get(file) || Promise.resolve()
  const currentJob = previousJob.catch(() => {}).then(job)
  diaryQueues.set(file, currentJob)
  currentJob.finally(() => { if (diaryQueues.get(file) === currentJob) diaryQueues.delete(file) }).catch(() => {})
  return currentJob
}

/** 列出已有日记日期（新→旧） */
export async function listDiaryDates(dataDir) {
  try {
    const names = await readdir(join(String(dataDir ?? ''), 'out'))
    return names
      .filter((n) => DATE_RE.test(n.replace(/\.md$/, '')))
      .map((n) => n.replace(/\.md$/, ''))
      .sort()
      .reverse()
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
}

/**
 * 写月报归档：digest/<YYYY-MM>.md 里按「## <date>」分节；
 * 同一天重复写只替换那一节（幂等），其它天的内容不动。
 */
export async function writeDigest(dataDir, { date = '', body = '' } = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写月报归档')
  const key = DATE_RE.test(String(date)) ? date : dayKey()
  const month = key.slice(0, 7)
  if (!MONTH_RE.test(month)) throw new Error('日期不合法：' + key)
  const digestDir = join(dir, 'digest')
  await mkdir(digestDir, { recursive: true })
  const file = join(digestDir, `${month}.md`)
  const section = `## ${key}\n\n${String(body ?? '').trim()}\n`

  let content = ''
  try {
    content = await readFile(file, 'utf8')
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e
  }
  // 按「## 」分节替换/插入
  const sections = []
  const lines = content.split('\n')
  let cur = null
  for (const ln of lines) {
    const m = /^## (\d{4}-\d{2}-\d{2})\s*$/.exec(ln)
    if (m) {
      if (cur) sections.push(cur)
      cur = { date: m[1], lines: [ln] }
    } else if (cur) {
      cur.lines.push(ln)
    }
  }
  if (cur) sections.push(cur)
  const idx = sections.findIndex((s) => s.date === key)
  const entry = { date: key, lines: section.trimEnd().split('\n') }
  if (idx >= 0) sections[idx] = entry
  else sections.push(entry)
  sections.sort((a, b) => b.date.localeCompare(a.date)) // 新日期在前
  const header = `# ${month} 月报\n`
  const text =
    header +
    '\n' +
    sections
      .map((s) => s.lines.join('\n').trimEnd())
      .join('\n\n')
      .trimEnd() +
    '\n'
  await writeFile(file, text, 'utf8')
  return { month, date: key }
}

export async function listArchiveMonths(dataDir) {
  try {
    const names = await readdir(join(String(dataDir ?? ''), 'digest'))
    return names
      .filter((n) => MONTH_RE.test(n.replace(/\.md$/, '')))
      .map((n) => n.replace(/\.md$/, ''))
      .sort()
      .reverse()
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
}

export async function readArchive(dataDir, month = '') {
  const m = MONTH_RE.test(String(month)) ? month : ''
  if (!m) return { month: '', content: '', exists: false }
  try {
    const text = await readFile(join(String(dataDir ?? ''), 'digest', `${m}.md`), 'utf8')
    return { month: m, content: text, exists: true }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { month: m, content: '', exists: false }
    throw e
  }
}
