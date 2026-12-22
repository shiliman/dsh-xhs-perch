// lib/posts.js
/**
 * 发布记录：dataDir/posts.json，{ items: [...] }，最多保留 200 条。
 * 干跑与真实分开记；失败也要记（不丢现场摘要）。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { dayKey } from './diary.js'

export const POSTS_FILE = 'posts.json'
export const POSTS_MAX = 200

/** 规整一条发布记录（成功/失败/干跑都记） */
export function normalizePostRecord(raw = {}, { at = new Date().toISOString() } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const out = {
    id: String(r.id ?? '') || `post-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    date: String(r.date ?? '') || dayKey(new Date(at)),
    at: String(r.at ?? '') || at,
    dry: r.dry === true,
    ok: r.ok === true,
    verified: r.verified === true,
    stage: String(r.stage ?? ''),
    title: String(r.title ?? '').slice(0, 200),
    bodyLength: Number(r.bodyLength) || 0,
    images: Number(r.images) || 0,
    kind: r.kind === 'video' ? 'video' : 'image',
    videos: Number(r.videos) || 0,
    videoBytes: Number(r.videoBytes) || 0,
    url: String(r.url ?? ''),
    note: String(r.note ?? '').slice(0, 600),
  }
  if (r.error) out.error = String(r.error).slice(0, 600)
  return out
}

export async function readPosts(dataDir) {
  let raw
  try {
    raw = await readFile(join(String(dataDir ?? ''), POSTS_FILE), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  const j = JSON.parse(raw)
  const items = Array.isArray(j?.items) ? j.items : []
  return items.map((r) => normalizePostRecord(r))
}

/** 追加发布记录（成功/失败都记；失败带 error 摘要，不写假成功） */
export async function appendPostRecord(dataDir, record) {
  const dir = String(dataDir ?? '')
  const items = await readPosts(dir)
  items.push(normalizePostRecord(record))
  if (items.length > POSTS_MAX) items.splice(0, items.length - POSTS_MAX)
  const text = JSON.stringify({ items }, null, 2)
  JSON.parse(text) // 写前复验
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, POSTS_FILE), text, 'utf8')
  return items[items.length - 1]
}
