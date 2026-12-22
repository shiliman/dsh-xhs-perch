// lib/patrol.js
/**
 * 巡检：按关键词搜笔记（或发现流），判重、挑几条、记历史/记忆、写日记与月报归档。
 * 只读 + 本地落盘，不做任何平台写操作。
 * 闸门（总闸/静默/额度）由调用方（定时器/手动路由）先行判断。
 * ============================================================================
 */
import { addHistory, readHistory } from './history.js'
import { appendMemory } from './memory.js'
import { appendDiary, writeDigest, dayKey } from './diary.js'
import { appendRunLog } from './runlog.js'
import { extractJson, chat } from './model.js'

/** 挑选判据（纯函数）：rank 越小越优先，赞数门槛按档位 */
export function judgePick(entry, { rule = 'standard', extra = '' } = {}) {
  const likes = Number(entry?.likes) || 0
  const title = String(entry?.title ?? '')
  const junk = !title.trim() && !String(entry?.text ?? '').trim()
  if (junk) return { ok: false, why: 'junk' }
  const thresholds = { strict: 500, standard: 100, loose: 10 }
  const min = thresholds[rule] ?? thresholds.standard
  if (likes < min) return { ok: false, why: `likes ${likes} < ${min}（${rule}）` }
  if (extra && !new RegExp(extra).test(`${title} ${entry?.text ?? ''}`)) {
    return { ok: false, why: '不匹配附加判据' }
  }
  return { ok: true, why: '' }
}

/**
 * 跑一轮巡检。
 * @param {object} o
 *   reader        只读读取器（createReader 的返回值）
 *   dataDir       数据目录
 *   settings      规整后的设置
 *   manual        true = 面板手动触发（不占自动轮数记录口径，只影响日志标记）
 *   model         可选：已解析的模型参数（smartPick/valueNote 用；失败回退模板）
 *   runAutoState  可选：{ runsToday } 之外的巡检状态由调用方管
 */
export async function runPatrol({ reader, dataDir, settings, manual = false, model = null } = {}) {
  const started = new Date()
  const startedAt = started.toISOString()
  const keywords = (Array.isArray(settings.keywords) ? settings.keywords : []).filter(Boolean)
  const pickPerRound = Math.max(1, Math.min(10, Number(settings.pickPerRound) || 2))
  const errors = []
  const pool = []
  const picked = []
  let fresh = 0

  // 1) 采集候选：有关键词按关键词搜；没有关键词且允许时用发现流
  if (keywords.length) {
    for (const kw of keywords.slice(0, 5)) {
      try {
        const r = await reader.search(kw, { pageSize: 20 })
        for (const item of r.items.slice(0, 12)) {
          pool.push({ ...item, keyword: kw })
        }
      } catch (e) {
        errors.push(`搜索「${kw}」失败：${String(e?.message ?? e).slice(0, 160)}`)
      }
    }
  } else {
    try {
      const r = await reader.feed({ num: 20 })
      for (const item of r.items.slice(0, 12)) pool.push({ ...item, keyword: '' })
    } catch (e) {
      errors.push(`发现流读取失败：${String(e?.message ?? e).slice(0, 160)}`)
    }
  }

  // 2) 判重（历史里已见的跳过）+ 挑选
  const history = await readHistory(dataDir)
  const seenIds = new Set(history.map((e) => String(e.id ?? '')).filter(Boolean))
  const candidates = []
  for (const it of pool) {
    if (seenIds.has(String(it.id))) continue
    fresh++
    candidates.push(it)
  }

  // 3) 智能挑选（可选；失败回退按赞数排序）
  let modelNote = ''
  if (model && settings.smartPick && candidates.length > pickPerRound) {
    try {
      
      const list = candidates.slice(0, 10).map((c, i) => `${i + 1}. ${c.title || '(无标题)'} 赞${c.likes} #${c.keyword || '无词'}`)
      const r = await chat(model, {
        system: `你是笔记挑选助手。用户口味：${model.taste}。从下列笔记里挑最有价值的 ${pickPerRound} 条，只输出 JSON：{"picks":[序号]}`,
        user: list.join('\n'),
        maxTokens: 60,
        temperature: 0.2,
      })
      const j = extractJson(r.text)
      const idxs = (Array.isArray(j?.picks) ? j.picks : [])
        .map((n) => Number(n))
        .filter((n) => n >= 1 && n <= candidates.slice(0, 10).length)
      if (idxs.length) {
        modelNote = 'smartPick 生效'
        const chosenSet = new Set(idxs.map((n) => n - 1))
        for (let i = 0; i < Math.min(candidates.length, 10); i++) {
          candidates[i]._rank = chosenSet.has(i) ? 1 : 2
        }
      }
    } catch (e) {
      modelNote = `smartPick 失败回退（${String(e?.message ?? e).slice(0, 80)}）`
    }
  }

  // 4) 排序：rank 优先，其次赞数
  const sorted = [...candidates].sort(
    (a, b) => (Number(a._rank) || 99) - (Number(b._rank) || 99) || (Number(b.likes) || 0) - (Number(a.likes) || 0),
  )
  for (const c of sorted) {
    if (picked.length >= pickPerRound) break
    const judge = judgePick(c, { rule: 'standard', extra: '' })
    const entry = {
      id: c.id,
      kind: 'note',
      title: c.title,
      author: c.author,
      text: '',
      likes: c.likes,
      cover: c.cover,
      url: c.id ? `https://www.xiaohongshu.com/explore/${c.id}` : '',
      keyword: c.keyword,
      rank: Number(c._rank) || 1,
      picked: judge.ok,
      skipReason: judge.ok ? '' : judge.why,
    }
    if (judge.ok) {
      picked.push(entry)
      if (model && settings.valueNote) {
        try {
          
          const r = await chat(model, {
            system: '用一句话（≤40字）说明这条笔记对记录者的价值，直接输出结论。',
            user: `标题：${c.title || '(无标题)'}\n赞：${c.likes}`,
            maxTokens: 60,
            temperature: 0.3,
          })
          entry.valueNote = String(r.text ?? '').slice(0, 80)
        } catch {
          entry.valueNote = ''
        }
      }
    }
  }

  // 5) 落盘：历史（全部候选都记，含跳过原因）+ 记忆 + 日记 + 月报 + 运行日志
  await addHistory(dataDir, pool.map((c) => ({
    id: c.id,
    kind: 'note',
    title: c.title,
    author: c.author,
    likes: c.likes,
    cover: c.cover,
    url: c.id ? `https://www.xiaohongshu.com/explore/${c.id}` : '',
    keyword: c.keyword,
    rank: Number(c._rank) || 1,
    picked: picked.some((p) => p.id === c.id),
    seen: true,
  })))

  if (settings.rememberTo !== 'none') {
    for (const p of picked) {
      await appendMemory(dataDir, {
        type: 'note',
        id: p.id,
        title: p.title,
        text: `${p.keyword ? '关键词「' + p.keyword + '」' : ''}挑中：${p.title || '(无标题)'}（赞 ${p.likes}）${p.valueNote ? '；' + p.valueNote : ''}`,
      }).catch(() => {})
    }
  }

  const diaryTz = settings.timezone || 'Asia/Shanghai'
  const today = dayKey(started, diaryTz)
  const diaryBody = picked.length
    ? picked.map((p) => `- 《${p.title || '(无标题)'}》 赞${p.likes}${p.valueNote ? ' —— ' + p.valueNote : ''}`).join('\n')
    : '（本轮没有挑中笔记）'
  // 日记与月报写盘失败必须能被调用方与界面看见，不再 catch 后当成无事发生。
  let diaryOk = false
  let digestOk = false
  try {
    const appended = await appendDiary(dataDir, {
      date: today,
      title: `巡检（${manual ? '手动' : '自动'}）`,
      at: started,
      timeZone: diaryTz,
      body: `候选 ${pool.length}，新见 ${fresh}，挑中 ${picked.length}。\n\n${diaryBody}${errors.length ? '\n\n错误：\n' + errors.map((e) => '- ' + e).join('\n') : ''}`,
    })
    diaryOk = true
    try {
      // 同日多轮：月报这一节用写后的完整日记，不再是最后一轮的摘要。
      await writeDigest(dataDir, { date: today, body: appended.body })
      digestOk = true
    } catch (e) {
      errors.push(`月报归档写入失败：${String(e?.message ?? e).slice(0, 160)}`)
    }
  } catch (e) {
    errors.push(`日记写入失败：${String(e?.message ?? e).slice(0, 160)}`)
  }

  const summary = `候选 ${pool.length}，新见 ${fresh}，挑中 ${picked.length}${errors.length ? `，错误 ${errors.length}` : ''}`
  await appendRunLog(dataDir, {
    ts: startedAt,
    type: 'patrol',
    manual,
    pool: pool.length,
    fresh,
    picked: picked.length,
    errors: errors.length,
    summary,
    ...(modelNote ? { modelNote } : {}),
  }).catch(() => {})

  return { ok: errors.length === 0, pool: pool.length, fresh, picked: picked.length, pickedItems: picked, errors, diaryOk, digestOk, lastResult: summary, ...(modelNote ? { modelNote } : {}) }
}
