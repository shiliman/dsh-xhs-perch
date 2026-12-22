// test/diary.test.mjs — 验收：多轮追加不覆盖、旧文迁移、月报同步、落盘失败可见
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile as readText } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { dayKey, entryTime, diaryBodyOf, appendDiary, readDiary, writeDiary, writeDigest, readArchive } from '../lib/diary.js'
import { runPatrol } from '../lib/patrol.js'

async function dir() { return mkdtemp(join(tmpdir(), 'xhs-diary-test-')) }
const baseSettings = {
  keywords: [], pickPerRound: 1, smartPick: false, valueNote: false,
  rememberTo: 'none', timezone: 'Asia/Shanghai', rule: 'standard',
}

test('entryTime 按北京时间显示，且能容忍非法时区', () => {
  const at = new Date('2026-12-22T05:04:00Z')
  assert.equal(entryTime(at, 'Asia/Shanghai'), '13:04')
  assert.equal(entryTime(at, 'UTC'), '05:04')
  assert.match(entryTime(at, 'No/Such_Zone'), /^\d{2}:\d{2}$/)
})

test('dayKey 与 appendDiary 按设置的时区归日，不跟主机时区跑', async () => {
  const at = new Date('2026-12-22T23:30:00Z')
  assert.equal(dayKey(at, 'Asia/Shanghai'), '2026-12-23')
  const d = await dir()
  try {
    const a = await appendDiary(d, {
      at, timeZone: 'Asia/Shanghai', title: '巡检（手动）', body: '候选 1，新见 1，挑中 0。',
    })
    assert.equal(a.date, '2026-12-23')
    assert.equal(a.path, join('out', '2026-12-23.md'))
    assert.match(a.content, /^# 2026-12-23\n\n## 07:30 · 巡检（手动）/)
  } finally { await rm(d, { recursive: true, force: true }) }
})

test('appendDiary 同进程并发两轮：排队写入，两篇都在', async () => {
  const d = await dir()
  try {
    await Promise.all([
      appendDiary(d, { date: '2026-12-22', title: '巡检（甲）', body: '- 《第一篇》' }),
      appendDiary(d, { date: '2026-12-22', title: '巡检（乙）', body: '- 《第二篇》' }),
    ])
    const text = (await readDiary(d, '2026-12-22')).content
    assert.match(text, /《第一篇》/)
    assert.match(text, /《第二篇》/)
    assert.equal((text.match(/^## /gm) || []).length, 2)
  } finally { await rm(d, { recursive: true, force: true }) }
})

test('parseDiary 不把标题后的排版空行当幽灵记录，新日子首篇只算一则', async () => {
  const source = await readText(new URL('../client.js', import.meta.url), 'utf8')
  let definition = null
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(d) { definition = d } } } })
  const hooks = () => []
  const reactStub = new Proxy({}, { get: (_, key) => (key === 'createElement' ? () => null : hooks) })
  const plugin = definition.factory(() => reactStub)
  const parseDiary = plugin.__test.parseDiary
  const d = await dir()
  try {
    const a = await appendDiary(d, {
      date: '2026-12-22', title: '巡检（手动）', at: new Date('2026-12-22T05:43:00Z'),
      body: '候选 12，新见 12，挑中 1。\n\n- 《第一轮》 赞120',
    })
    const b = await appendDiary(d, {
      date: '2026-12-22', title: '巡检（自动）', at: new Date('2026-12-22T06:15:00Z'),
      body: '候选 8，新见 2，挑中 1。\n\n- 《第二轮》 赞260',
    })
    const first = parseDiary(b.content)
    assert.equal(first.length, 2)
    assert.equal(first.map((x) => x.title).join('|'), '巡检（手动）|巡检（自动）')
    assert.equal(first.map((x) => x.time).join('|'), '13:43|14:15')
    assert.equal(first[1].metrics.picked, '1')
    assert.equal(first.some((x) => !x.summary && !x.metrics && !x.picked.length && !x.rest.length && !x.errors.length), false)
    const legacy = parseDiary(a.content.replace('## 13:43 · ', '').replace(/巡检（手动）\n\n候选/, '巡检（手动）：候选'))
    assert.equal(legacy.length, 1)
    assert.match(legacy[0].summary, /候选 12/)
    assert.equal(legacy[0].picked[0].title, '第一轮')
  } finally { await rm(d, { recursive: true, force: true }) }
})

test('appendDiary 同日两轮都保留，旧格式正文迁为第一篇', async () => {
  const d = await dir()
  try {
    await writeDiary(d, { date: '2026-12-21', body: '旧版只留了这一段。' })
    const legacy = await readDiary(d, '2026-12-21')
    assert.match(legacy.content, /旧版只留了这一段。/)

    const a = await appendDiary(d, {
      date: '2026-12-21', title: '巡检（手动）', at: new Date('2026-12-21T05:04:00Z'),
      timeZone: 'Asia/Shanghai', body: '候选 6，新见 2，挑中 1。\n\n- 《第一轮》 赞120',
    })
    assert.match(a.content, /^# 2026-12-21\n\n旧版只留了这一段。\n\n---\n\n## 13:04 · 巡检（手动）/)
    assert.match(a.content, /《第一轮》/)
    assert.equal(diaryBodyOf(a.content), a.body)

    const b = await appendDiary(d, {
      date: '2026-12-21', title: '巡检（自动）', at: new Date('2026-12-21T06:30:00Z'),
      timeZone: 'Asia/Shanghai', body: '候选 9，新见 3，挑中 1。\n\n- 《第二轮》 赞260',
    })
    assert.match(b.content, /旧版只留了这一段。/)
    assert.match(b.content, /## 13:04 · 巡检（手动）/)
    assert.match(b.content, /## 14:30 · 巡检（自动）/)
    assert.match(b.content, /《第一轮》[\s\S]*《第二轮》/)
    assert.equal((b.content.match(/^# 2026-12-21$/gm) || []).length, 1)
    assert.equal((await readDiary(d, '2026-12-21')).content, b.content)
  } finally { await rm(d, { recursive: true, force: true }) }
})

test('runPatrol 连跑两轮：日记与月报都累积，不互相覆盖', async () => {
  const d = await dir()
  try {
    let round = 0
    const reader = {
      async feed() {
        round++
        return { items: round === 1
          ? [{ id: 'note-a', title: '第一轮的咖啡', author: '甲', likes: 120, cover: '' }]
          : [{ id: 'note-a', title: '第一轮的咖啡', author: '甲', likes: 120, cover: '' },
             { id: 'note-b', title: '第二轮的手作', author: '乙', likes: 260, cover: '' }] }
      },
      async search() { throw new Error('本用例不走关键词') },
    }
    const r1 = await runPatrol({ reader, dataDir: d, settings: baseSettings, manual: true })
    const r2 = await runPatrol({ reader, dataDir: d, settings: baseSettings, manual: false })
    assert.equal(r1.ok, true, JSON.stringify(r1.errors))
    assert.equal(r2.ok, true, JSON.stringify(r2.errors))
    assert.equal(r1.diaryOk, true); assert.equal(r1.digestOk, true)
    assert.equal(r2.diaryOk, true); assert.equal(r2.digestOk, true)
    assert.equal(r1.picked, 1); assert.equal(r2.picked, 1)
    assert.match(r2.lastResult, /候选 2，新见 1，挑中 1/)

    const diary = await readDiary(d)
    assert.match(diary.content, /《第一轮的咖啡》/)
    assert.match(diary.content, /《第二轮的手作》/)
    assert.equal((diary.content.match(/ · 巡检（/g) || []).length, 2)
    assert.equal(diary.content.split('\n\n---\n\n').length, 2)

    const archive = await readArchive(d, diary.date.slice(0, 7))
    assert.match(archive.content, /《第一轮的咖啡》/)
    assert.match(archive.content, /《第二轮的手作》/)
  } finally { await rm(d, { recursive: true, force: true }) }
})

test('月报写盘失败：巡检报错可见，日记仍保留', async () => {
  const d = await dir()
  try {
    await writeFile(join(d, 'digest'), '占住文件名，让摘要目录建不出来', 'utf8')
    const reader = { async feed() { return { items: [{ id: 'n1', title: '正常笔记', author: '甲', likes: 150, cover: '' }] } } }
    const r = await runPatrol({ reader, dataDir: d, settings: baseSettings, manual: true })
    assert.equal(r.ok, false)
    assert.equal(r.diaryOk, true)
    assert.equal(r.digestOk, false)
    assert.ok(r.errors.some((e) => e.startsWith('月报归档写入失败：')), JSON.stringify(r.errors))
    assert.match((await readDiary(d)).content, /《正常笔记》/)
  } finally { await rm(d, { recursive: true, force: true }) }
})

test('日记写盘失败：巡检报错可见，不伪报成功', async () => {
  const d = await dir()
  try {
    await writeFile(join(d, 'out'), '占住文件名，让 out 目录建不出来', 'utf8')
    const reader = { async feed() { return { items: [{ id: 'n1', title: '正常笔记', author: '甲', likes: 150, cover: '' }] } } }
    const r = await runPatrol({ reader, dataDir: d, settings: baseSettings, manual: true })
    assert.equal(r.ok, false)
    assert.equal(r.diaryOk, false)
    assert.equal(r.digestOk, false)
    assert.ok(r.errors.some((e) => e.startsWith('日记写入失败：')), JSON.stringify(r.errors))
    assert.match(r.lastResult, /错误 1/)
  } finally { await rm(d, { recursive: true, force: true }) }
})
