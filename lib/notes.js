// lib/notes.js — 肥鱼自己的读书笔记（本地、独立于任何平台/宿主记忆库）
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export const NOTES_FILE = 'notes.json'
export const NOTES_MAX = 3000
export const NOTE_CONTENT_MAX = 8000
const KINDS = ['thought', 'excerpt', 'summary', 'todo']
const clean = (s, n) => String(s ?? '').replace(/\u0000/g, '').trim().slice(0, n)
export function normalizeTags(v) {
  const list = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/[,，\s#]+/) : [])
  return [...new Set(list.map((x) => clean(x, 24).replace(/^#+/, '')).filter(Boolean))].slice(0, 12)
}
export function normalizeNote(raw = {}, { now = new Date().toISOString() } = {}) {
  const title = clean(raw.title, 120)
  const content = clean(raw.content, NOTE_CONTENT_MAX)
  const rawSrc = raw.sourceId ?? raw.noteId ?? ''
  const noteId = /^[A-Za-z0-9_-]{6,80}$/.test(String(rawSrc)) ? String(rawSrc) : ''
  return {
    id: clean(raw.id, 64),
    createdAt: raw.createdAt || now,
    updatedAt: now,
    title,
    content,
    kind: KINDS.includes(raw.kind) ? raw.kind : 'thought',
    tags: normalizeTags(raw.tags),
    sourceId: noteId,
    sourceTitle: clean(raw.sourceTitle, 160),
    sourceAuthor: clean(raw.sourceAuthor, 80),
    sourceUrl: /^https:\/\/(www\.)?xiaohongshu\.com\//.test(String(raw.sourceUrl ?? '')) ? String(raw.sourceUrl).slice(0, 300) : '',
    quote: clean(raw.quote, 800),
  }
}
export async function readNotes(dataDir) {
  const path = join(String(dataDir), NOTES_FILE)
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (e) {
    if (e?.code === 'ENOENT') return []
    throw new Error(`读取笔记失败（原文件未动）：${e?.message || e}`)
  }
  let j
  try { j = JSON.parse(raw) } catch { throw new Error('notes.json 损坏：JSON 无法解析。为保护已有数据，本次拒绝覆盖，请先备份/修复该文件') }
  if (!j || typeof j !== 'object' || !Array.isArray(j.items)) throw new Error('notes.json 结构异常（缺少 items 数组）；本次拒绝覆盖')
  return j.items.filter((n) => n && typeof n.id === 'string' && typeof n.content === 'string').map((n) => normalizeNote(n, { now: n.updatedAt || n.createdAt || new Date().toISOString() }))
}
let writeChain = Promise.resolve()
function serial(fn) { const p = writeChain.then(fn, fn); writeChain = p.catch(() => {}); return p }
async function writeNotes(dataDir, items) {
  await mkdir(String(dataDir), { recursive: true })
  const path = join(String(dataDir), NOTES_FILE)
  const kept = items.slice(-NOTES_MAX)
  const text = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), items: kept }, null, 2)
  const tmp = path + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, path)
  return kept
}
export function addNote(dataDir, input = {}) { return serial(() => addNoteInner(dataDir, input)) }
async function addNoteInner(dataDir, input = {}) {
  const note = normalizeNote(input)
  if (!note.content && !note.title) throw new Error('笔记至少要有标题或正文')
  if (!note.title) note.title = note.content.slice(0, 40)
  note.id = 'n_' + Date.now().toString(36) + '_' + randomBytes(4).toString('hex')
  const items = await readNotes(dataDir)
  items.push(note)
  await writeNotes(dataDir, items)
  return note
}
export function updateNote(dataDir, id, patch = {}) { return serial(() => updateNoteInner(dataDir, id, patch)) }
async function updateNoteInner(dataDir, id, patch = {}) {
  const items = await readNotes(dataDir)
  const i = items.findIndex((x) => x.id === String(id || ''))
  if (i < 0) throw new Error('笔记不存在：' + id)
  const old = items[i]
  const next = normalizeNote({ ...old, ...patch, id: old.id, createdAt: old.createdAt }, { now: new Date().toISOString() })
  if ('tags' in patch) next.tags = normalizeTags(patch.tags)
  if (!next.content && !next.title) throw new Error('笔记标题和正文不能同时为空')
  items[i] = next
  await writeNotes(dataDir, items)
  return next
}
export function deleteNote(dataDir, id) { return serial(() => deleteNoteInner(dataDir, id)) }
async function deleteNoteInner(dataDir, id) {
  const items = await readNotes(dataDir)
  const i = items.findIndex((x) => x.id === String(id || ''))
  if (i < 0) throw new Error('笔记不存在：' + id)
  const [removed] = items.splice(i, 1)
  await writeNotes(dataDir, items)
  return { deleted: true, id: removed.id }
}
export function filterNotes(items = [], { query = '', tag = '', sourceId = '', limit = 100 } = {}) {
  const q = String(query || '').toLowerCase().trim()
  const t = normalizeTags(tag)[0] || ''
  return items.filter((n) => (!t || n.tags.some((x) => x.toLowerCase() === t.toLowerCase())) && (!sourceId || n.sourceId === String(sourceId)) && (!q || [n.title, n.content, n.quote, n.sourceTitle, n.tags.join(' ')].join(' ').toLowerCase().includes(q))).slice(-Math.max(1, Math.min(500, Number(limit) || 100))).reverse()
}
