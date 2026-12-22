import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, normalize } from '../lib/settings.js'
import { inQuietHours, quietState } from '../lib/inbox.js'
import { addNote, readNotes, updateNote, deleteNote, filterNotes, NOTES_FILE } from '../lib/notes.js'
import { appendReceipt, countVerifiedToday, dayKeyCN, RECEIPTS_FILE } from '../lib/receipts.js'

async function dir() { return mkdtemp(join(tmpdir(), 'xhs-perch-test-')) }

test('quiet hours default 09:00-12:00 Asia/Shanghai and 12:00 resumes', () => {
  assert.equal(DEFAULTS.quietHours, '09:00-12:00')
  assert.equal(DEFAULTS.timezone, 'Asia/Shanghai')
  assert.equal(inQuietHours('09:00-12:00', new Date('2026-12-22T01:00:00Z')), true)  // 09:00 CST
  assert.equal(inQuietHours('09:00-12:00', new Date('2026-12-22T03:59:59Z')), true)  // 11:59:59
  assert.equal(inQuietHours('09:00-12:00', new Date('2026-12-22T04:00:00Z')), false) // 12:00 CST
  assert.equal(inQuietHours('23:00-07:00', new Date('2026-12-22T16:00:00Z')), true)
  assert.equal(quietState({ quietHours: '09:00-12:00', timezone: 'Asia/Shanghai' }, new Date('2026-12-22T04:00:00Z')).active, false)
})

test('settings normalize rejects bad quiet range and bad timezone', () => {
  assert.equal(normalize({ quietHours: '25:00-99:00' }, DEFAULTS).quietHours, '09:00-12:00')
  assert.equal(normalize({ quietHours: '' }, DEFAULTS).quietHours, '')
  assert.equal(normalize({ timezone: 'No/Such_Zone' }, DEFAULTS).timezone, 'Asia/Shanghai')
  assert.equal(normalize({ timezone: 'UTC' }, DEFAULTS).timezone, 'UTC')
})

test('local notes: add, search, tag filter, update, delete; independent notes.json', async () => {
  const d = await dir()
  try {
    const src = '65a1b2c3d4e5f6a7b8c9d0e1'
    const a = await addNote(d, { title: '关于咖啡', content: '今天读到浅烘豆的笔记', tags: '生活, 咖啡', kind: 'excerpt', sourceId: src, sourceTitle: '手冲入门' })
    const b = await addNote(d, { title: '周末计划', content: '整理相册', tags: ['todo'], kind: 'todo' })
    assert.equal((await readNotes(d)).length, 2)
    assert.equal(filterNotes(await readNotes(d), { query: '浅烘' }).length, 1)
    assert.equal(filterNotes(await readNotes(d), { tag: '#咖啡' })[0].id, a.id)
    assert.equal(filterNotes(await readNotes(d), { sourceId: src })[0].id, a.id)
    const up = await updateNote(d, b.id, { title: '周末计划（改）', content: '' })
    assert.equal(up.title, '周末计划（改）')
    const raw = JSON.parse(await readFile(join(d, NOTES_FILE), 'utf8'))
    assert.equal(raw.items.length, 2)
    await deleteNote(d, a.id)
    assert.equal((await readNotes(d)).length, 1)
    await assert.rejects(() => deleteNote(d, 'missing'), /不存在|找不到|未找到/)
    await assert.rejects(() => addNote(d, { title: '', content: '' }), /至少要有标题或正文/)
  } finally { await rm(d, { recursive: true, force: true }) }
})

test('notes refuses to overwrite corrupt notes.json', async () => {
  const d = await dir()
  try {
    await writeFile(join(d, NOTES_FILE), '{broken', 'utf8')
    await assert.rejects(() => readNotes(d), /损坏/)
    await assert.rejects(() => addNote(d, { title: 'x' }), /损坏/)
    assert.equal(await readFile(join(d, NOTES_FILE), 'utf8'), '{broken')
  } finally { await rm(d, { recursive: true, force: true }) }
})

test('receipts count only verified changed actions on Beijing day; corrupt ledger refuses', async () => {
  const d = await dir()
  try {
    const now = new Date('2026-12-22T04:30:00Z')
    await appendReceipt(d, { at: now, kind: 'like', noteId: 'n1', status: 'confirmed_changed', changed: true, verified: true })
    await appendReceipt(d, { at: now, kind: 'like', noteId: 'n2', status: 'confirmed_unchanged', changed: false, verified: true })
    await appendReceipt(d, { at: now, kind: 'like', noteId: 'n3', status: 'unknown', changed: true, verified: false })
    await appendReceipt(d, { at: now, kind: 'fav', noteId: 'n4', status: 'confirmed_changed', changed: true, verified: true })
    assert.equal(dayKeyCN(now), '2026-12-22')
    assert.equal(await countVerifiedToday(d, 'like', now), 1)
    assert.equal(await countVerifiedToday(d, 'fav', now), 1)
    assert.equal(await countVerifiedToday(d, 'like', new Date('2026-12-22T16:01:00Z')), 0)
    const lines = (await readFile(join(d, RECEIPTS_FILE), 'utf8')).trim().split('\n')
    assert.equal(lines.length, 4)
    assert.ok(!lines.join('\n').includes('web_session'))
    await writeFile(join(d, RECEIPTS_FILE), 'not-json\n', 'utf8')
    await assert.rejects(() => countVerifiedToday(d, 'like', now), /账本损坏/)
  } finally { await rm(d, { recursive: true, force: true }) }
})
