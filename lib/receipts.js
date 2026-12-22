// lib/receipts.js — 互动回执账本：只按已验证的真实写计额度（北京时间自然日）
import { readFile, appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export const RECEIPTS_FILE = 'interaction-receipts.jsonl'
const TZ = 'Asia/Shanghai'
export function dayKeyCN(date = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date instanceof Date ? date : new Date(date))
  const o = Object.fromEntries(p.map((x) => [x.type, x.value]))
  return `${o.year}-${o.month}-${o.day}`
}
export async function readReceipts(dataDir) {
  let raw
  try { raw = await readFile(join(String(dataDir), RECEIPTS_FILE), 'utf8') } catch (e) { if (e?.code === 'ENOENT') return []; throw e }
  const out = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const r = JSON.parse(line)
      if (r && typeof r === 'object') out.push(r)
    } catch { throw new Error('互动回执账本损坏：为防超额，拒绝真实互动。请先备份/修复 ' + RECEIPTS_FILE) }
  }
  return out
}
export async function countVerifiedToday(dataDir, kind, now = new Date()) {
  const day = dayKeyCN(now)
  const rows = await readReceipts(dataDir)
  return rows.filter((r) => r.kind === String(kind) && r.day === day && r.status === 'confirmed_changed' && r.changed === true).length
}
export async function appendReceipt(dataDir, entry = {}) {
  const now = new Date(entry.at || Date.now())
  const day = dayKeyCN(now)
  const receiptId = 'rcpt_' + now.getTime().toString(36) + '_' + randomBytes(3).toString('hex')
  const row = { ts: now.toISOString(), day, receiptId, kind: String(entry.kind || ''), status: String(entry.status || 'unknown'), noteId: String(entry.noteId ?? ''), changed: entry.changed === true, verified: entry.verified === true, before: entry.before ?? null, after: entry.after ?? null, note: String(entry.note ?? '').slice(0, 400) }
  await mkdir(String(dataDir), { recursive: true })
  await appendFile(join(String(dataDir), RECEIPTS_FILE), JSON.stringify(row) + '\n', 'utf8')
  return row
}
