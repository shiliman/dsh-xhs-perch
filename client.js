// client.js — 肥鱼刷小红书 · 案头
// 2026-12-22 重写：不再沿用旧面板的视觉、组件结构与文案。
// 页面只做三件事：把每天的记录摆好、把手记收好、把值守开关交到手里。
window.__ModuleLoader__.load({
  id: 'dsh-xhs-perch',
  factory(require) {
    const React = require('react')
    const e = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback } = React
    const API = '/__xhs-perch'
    const PANEL_ID = 'dsh-xhs-perch'

    // ── 小工具 ───────────────────────────────────────────────────────────────
    const pad = (n) => String(n).padStart(2, '0')

    const safeCover = (raw) => {
      try {
        const u = new URL(String(raw ?? '').trim())
        if (u.protocol !== 'https:') return ''
        const host = u.hostname.toLowerCase()
        if (host === 'xhscdn.com' || host.endsWith('.xhscdn.com')) return u.href
      } catch { /* 非法地址不显示 */ }
      return ''
    }

    const safeLink = (id) => {
      const s = String(id ?? '').trim()
      return /^[A-Za-z0-9_-]{1,80}$/.test(s) ? 'https://www.xiaohongshu.com/explore/' + encodeURIComponent(s) : ''
    }

    const numberText = (n) => {
      const v = Number(n)
      return Number.isFinite(v) ? v.toLocaleString('zh-CN') : '0'
    }

    const stampText = (iso) => {
      if (!iso) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16)
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    const clockText = (iso) => {
      if (!iso) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso).slice(11, 16)
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    const dateParts = (date) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''))
      if (!m) return { main: String(date || ''), week: '' }
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)
      const week = '星期' + '日一二三四五六'[d.getDay()]
      return { main: `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日`, week }
    }

    // ── 数据通道 ─────────────────────────────────────────────────────────────
    async function getJson(path) {
      const r = await fetch(path)
      let j = null
      try { j = await r.json() } catch { j = null }
      if (!r.ok) throw new Error((j && j.error) || 'HTTP ' + r.status)
      if (j === null) throw new Error('服务器返回了空响应')
      if (j.ok === false && j.error) throw new Error(String(j.error))
      return j
    }

    async function postJson(path, payload) {
      const r = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {}),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok) throw new Error((j && j.error) || 'HTTP ' + r.status)
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('返回不是合法的 JSON')
      if (j.ok === false && j.error) throw new Error(String(j.error))
      if (j.ok === false && j.why) throw new Error(String(j.why))
      return j
    }

    // ── 样式：暖灯案头 ───────────────────────────────────────────────────────
    // 只读取宿主真实存在的 token；深色兜底与宿主同族。
    const CSS = `
.xg {
  --xg-base: var(--dsw-alias-bg-base, #151517);
  --xg-sheet: var(--dsw-alias-bg-layer-1, #232324);
  --xg-well: var(--dsw-alias-bg-layer-2, #2c2c2e);
  --xg-raised: var(--dsw-alias-bg-layer-3, #353638);
  --xg-hover: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.10));
  --xg-line: var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  --xg-line2: var(--dsw-alias-border-l2, rgba(255,255,255,.12));
  --xg-text: var(--dsw-alias-label-primary, #f9fafb);
  --xg-muted: var(--dsw-alias-label-secondary, #cfd3d6);
  --xg-faint: var(--dsw-alias-label-tertiary, #9ca3af);
  --xg-accent: #e3a75a;
  --xg-accent-soft: rgba(227, 167, 90, .11);
  --xg-on-accent: #201607;
  --xg-jade: #74c7a2;
  --xg-jade-soft: rgba(116, 199, 162, .12);
  --xg-rose: #f08a84;
  --xg-rose-soft: rgba(240, 138, 132, .12);
  --xg-serif: "Noto Serif SC", "Source Han Serif SC", "Songti SC", "STSong", "SimSun", Georgia, serif;
  --xg-mono: "JetBrains Mono", "Cascadia Mono", Consolas, "Courier New", monospace;
  height: 100%;
  overflow: hidden;
  container-type: inline-size;
  color: var(--xg-text);
  font-size: 13px;
  line-height: 1.55;
  background:
    radial-gradient(900px 320px at 16% -8%, rgba(227, 167, 90, .07), transparent 70%),
    var(--xg-base);
}
body:not([data-ds-dark-theme]) .xg {
  --xg-accent: #9a5b10;
  --xg-accent-soft: rgba(154, 91, 16, .10);
  --xg-on-accent: #fff9ee;
  --xg-jade: #157a58;
  --xg-jade-soft: rgba(21, 122, 88, .09);
  --xg-rose: #b33630;
  --xg-rose-soft: rgba(179, 54, 48, .08);
}
.xg *, .xg *::before, .xg *::after { box-sizing: border-box; }
.xg button, .xg input, .xg textarea, .xg select { font-family: inherit; color: inherit; }
.xg button { white-space: nowrap; }
.xg button:focus-visible, .xg input:focus-visible, .xg textarea:focus-visible, .xg select:focus-visible, .xg a:focus-visible {
  outline: 2px solid var(--xg-accent); outline-offset: 2px;
}
.xg ::selection { background: rgba(227, 167, 90, .28); }

.xg-frame { height: 100%; max-width: 1320px; margin: 0 auto; padding: 22px 30px 0; display: flex; flex-direction: column; min-width: 0; }

/* 题头 */
.xg-mast { flex: none; display: flex; align-items: flex-end; justify-content: space-between; gap: 18px; padding-bottom: 16px; border-bottom: 1px solid var(--xg-line2); position: relative; }
.xg-mast::after { content: ''; position: absolute; left: 0; bottom: -1px; width: 72px; height: 2px; background: var(--xg-accent); }
.xg-brand { display: flex; align-items: center; gap: 14px; min-width: 0; }
.xg-seal { width: 46px; height: 46px; flex: 0 0 46px; display: grid; place-items: center; border: 1px solid var(--xg-accent); border-radius: 4px; background: var(--xg-accent-soft); color: var(--xg-accent); font-family: var(--xg-serif); font-size: 25px; font-weight: 700; line-height: 1; box-shadow: inset 0 0 0 3px var(--xg-base), inset 0 0 0 4px rgba(227,167,90,.22); }
.xg-kicker { margin: 0 0 3px; font-family: var(--xg-mono); font-size: 10px; letter-spacing: .17em; text-transform: uppercase; color: var(--xg-accent); white-space: nowrap; }
.xg-title { margin: 0; font-family: var(--xg-serif); font-size: 28px; font-weight: 700; letter-spacing: .045em; line-height: 1.18; color: var(--xg-text); white-space: nowrap; }
.xg-tagline { margin: 4px 0 0; font-size: 11.5px; color: var(--xg-faint); letter-spacing: .06em; }
.xg-stamps { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; padding-bottom: 2px; }
.xg-stamp { display: inline-flex; align-items: center; gap: 6px; height: 25px; padding: 0 9px; border: 1px solid var(--xg-line2); border-radius: 3px; background: transparent; color: var(--xg-muted); font-size: 11.5px; white-space: nowrap; }
.xg-stamp i { width: 6px; height: 6px; border-radius: 50%; background: var(--xg-faint); flex: none; }
.xg-stamp.ok i { background: var(--xg-jade); box-shadow: 0 0 0 2px var(--xg-jade-soft); }
.xg-stamp.warm i { background: var(--xg-accent); box-shadow: 0 0 0 2px var(--xg-accent-soft); }
.xg-stamp.bad i { background: var(--xg-rose); }

/* 工作区 */
.xg-main { flex: 1 1 auto; min-height: 0; display: flex; gap: 24px; padding-top: 18px; }
.xg-aside { width: 198px; flex: 0 0 198px; display: flex; flex-direction: column; padding-bottom: 20px; overflow-y: auto; overflow-x: hidden; scrollbar-width: thin; }
.xg-indexlabel { margin: 0 0 8px 12px; font-family: var(--xg-mono); font-size: 9.5px; letter-spacing: .16em; color: var(--xg-faint); }
.xg-nav { display: flex; flex-direction: column; }
.xg-navbtn { width: 100%; display: flex; align-items: baseline; gap: 10px; padding: 9px 10px 9px 12px; border: 0; border-left: 2px solid transparent; border-radius: 0 4px 4px 0; background: transparent; color: var(--xg-muted); text-align: left; cursor: pointer; transition: background .14s ease, color .14s ease; }
.xg-navbtn:hover { background: var(--xg-hover); color: var(--xg-text); }
.xg-navbtn.on { border-left-color: var(--xg-accent); color: var(--xg-text); background: linear-gradient(90deg, var(--xg-accent-soft), transparent 88%); }
.xg-navno { width: 19px; flex: none; font-family: var(--xg-mono); font-size: 10px; letter-spacing: .04em; color: var(--xg-faint); }
.xg-navbtn.on .xg-navno { color: var(--xg-accent); }
.xg-navname { font-family: var(--xg-serif); font-size: 16px; font-weight: 600; letter-spacing: .08em; line-height: 1.4; white-space: nowrap; }
.xg-navbtn.on .xg-navname { font-weight: 700; }

.xg-rail { margin-top: 24px; padding-top: 14px; border-top: 1px solid var(--xg-line); }
.xg-rail .xg-indexlabel { margin-left: 2px; margin-bottom: 9px; }
.xg-flag { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 1px; color: var(--xg-muted); font-size: 12px; }
.xg-flaglabel { white-space: nowrap; }
.xg-flagright { display: inline-flex; align-items: center; gap: 6px; flex: none; }
.xg-flagstate { font-family: var(--xg-mono); font-size: 9.5px; color: var(--xg-faint); width: 22px; text-align: right; }
.xg-toggle { position: relative; width: 30px; height: 16px; padding: 0; border: 1px solid var(--xg-line2); border-radius: 4px; background: var(--xg-well); cursor: pointer; flex: none; transition: background .14s ease, border-color .14s ease; }
.xg-toggle .xg-knob { position: absolute; top: 2px; left: 2px; width: 10px; height: 10px; border-radius: 2px; background: var(--xg-muted); transition: left .14s ease, background .14s ease; }
.xg-toggle.on { background: var(--xg-accent); border-color: var(--xg-accent); }
.xg-toggle.on.safe { background: var(--xg-jade); border-color: var(--xg-jade); }
.xg-toggle.on.alert { background: var(--xg-rose); border-color: var(--xg-rose); }
.xg-toggle.on .xg-knob { left: 16px; background: var(--xg-on-accent); }
.xg-toggle:hover:not(:disabled) { filter: brightness(1.08); }
.xg-toggle:disabled { opacity: .45; cursor: not-allowed; }
.xg-run { width: 100%; min-height: 36px; margin-top: 16px; padding: 8px 12px; display: inline-flex; align-items: center; justify-content: center; gap: 8px; border: 1px solid var(--xg-accent); border-radius: 4px; background: var(--xg-accent); color: var(--xg-on-accent); font-size: 13px; font-weight: 700; letter-spacing: .05em; cursor: pointer; transition: filter .14s ease, transform .14s ease; }
.xg-run:hover:not(:disabled) { filter: brightness(1.08); }
.xg-run:active:not(:disabled) { transform: translateY(1px); }
.xg-run:disabled { opacity: .55; cursor: progress; }
.xg-runflower { font-family: var(--xg-serif); font-size: 15px; line-height: 1; font-weight: 700; }
.xg-quietbtn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; margin-top: 9px; padding: 4px 6px; border: 0; border-radius: 3px; background: transparent; color: var(--xg-faint); font-size: 11.5px; cursor: pointer; }
.xg-quietbtn:hover { color: var(--xg-text); background: var(--xg-hover); }
.xg-lastrun { margin-top: 8px; font-family: var(--xg-mono); font-size: 10px; color: var(--xg-faint); line-height: 1.65; overflow-wrap: anywhere; }
.xg-lastrun b { font-weight: 500; color: var(--xg-muted); }

.xg-content { flex: 1 1 auto; min-width: 0; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 2px 10px 44px 2px; scrollbar-width: thin; scrollbar-color: var(--xg-line2) transparent; }
.xg-content::-webkit-scrollbar { width: 8px; }
.xg-content::-webkit-scrollbar-thumb { background: var(--xg-line2); border-radius: 8px; border: 2px solid var(--xg-base); }

/* 页头 */
.xg-pagehead { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
.xg-h2 { margin: 0; font-family: var(--xg-serif); font-size: 26px; font-weight: 700; letter-spacing: .05em; line-height: 1.25; color: var(--xg-text); }
.xg-lede { margin: 6px 0 0; max-width: 650px; color: var(--xg-muted); font-size: 12.5px; line-height: 1.7; }
.xg-headtools { display: flex; gap: 8px; align-items: center; flex: none; }

/* 通用按钮与表单 */
.xg-btn { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 31px; padding: 5px 13px; border: 1px solid var(--xg-line2); border-radius: 4px; background: var(--xg-well); color: var(--xg-muted); font-size: 12.5px; line-height: 1.4; cursor: pointer; text-decoration: none; transition: background .14s ease, border-color .14s ease, color .14s ease; }
.xg-btn:hover:not(:disabled) { background: var(--xg-hover); color: var(--xg-text); border-color: var(--xg-line2); }
.xg-btn:disabled { opacity: .5; cursor: not-allowed; }
.xg-btn.ink { color: var(--xg-text); }
.xg-btn.amber { background: var(--xg-accent); border-color: var(--xg-accent); color: var(--xg-on-accent); font-weight: 700; }
.xg-btn.amber:hover:not(:disabled) { background: var(--xg-accent); color: var(--xg-on-accent); filter: brightness(1.08); }
.xg-btn.danger { color: var(--xg-rose); }
.xg-btn.danger:hover:not(:disabled) { background: var(--xg-rose-soft); color: var(--xg-rose); }
.xg-btn.small { min-height: 26px; padding: 3px 9px; font-size: 11.5px; }
.xg-label { display: block; margin-bottom: 5px; font-size: 11.5px; color: var(--xg-muted); line-height: 1.5; }
.xg-label small { color: var(--xg-faint); font-size: 10.5px; margin-left: 4px; }
.xg-input, .xg-area, .xg-select { width: 100%; min-width: 0; border: 1px solid var(--xg-line2); border-radius: 4px; background: var(--xg-well); color: var(--xg-text); padding: 7px 10px; font-size: 12.5px; line-height: 1.55; transition: border-color .14s ease, box-shadow .14s ease; }
.xg-input:hover, .xg-area:hover, .xg-select:hover { border-color: var(--xg-faint); }
.xg-input:focus, .xg-area:focus, .xg-select:focus { outline: none; border-color: var(--xg-accent); box-shadow: 0 0 0 2px var(--xg-accent-soft); }
.xg-input::placeholder, .xg-area::placeholder { color: var(--xg-faint); opacity: .7; }
.xg-input:disabled, .xg-area:disabled, .xg-select:disabled { opacity: .55; cursor: not-allowed; }
.xg-area { display: block; min-height: 92px; resize: vertical; }
.xg-select { appearance: auto; }
.xg-select option { background: var(--xg-raised); color: var(--xg-text); }
.xg-field { margin-bottom: 12px; min-width: 0; }
.xg-field:last-child { margin-bottom: 0; }
.xg-hint { margin: 6px 0 0; color: var(--xg-faint); font-size: 11px; line-height: 1.7; overflow-wrap: anywhere; }
.xg-hint b { color: var(--xg-muted); font-weight: 500; }
.xg-err { margin: 8px 0 0; padding: 7px 10px; border-left: 2px solid var(--xg-rose); background: var(--xg-rose-soft); color: var(--xg-rose); font-size: 12px; line-height: 1.65; word-break: break-word; }
.xg-good { color: var(--xg-jade); }
.xg-warn { color: var(--xg-accent); }
.xg-danger { color: var(--xg-rose); }
.xg-mono { font-family: var(--xg-mono); }
.xg-empty { padding: 30px 12px; text-align: center; color: var(--xg-faint); font-size: 12.5px; line-height: 1.9; }
.xg-empty b { display: block; margin-bottom: 4px; font-family: var(--xg-serif); font-size: 17px; font-weight: 600; color: var(--xg-muted); letter-spacing: .06em; }
.xg-pad { border: 1px solid var(--xg-line2); border-radius: 6px; background: var(--xg-sheet); padding: 18px 20px; min-width: 0; }

/* 日记：一本按日落笔的簿子 */
.xg-datetabs { display: flex; flex-wrap: wrap; gap: 6px; margin: -4px 0 14px; }
.xg-datebtn { flex: 0 0 auto; padding: 4px 10px; border: 1px solid var(--xg-line); border-radius: 3px; background: transparent; color: var(--xg-faint); font-family: var(--xg-mono); font-size: 11px; cursor: pointer; transition: all .14s ease; }
.xg-datebtn:hover { color: var(--xg-text); border-color: var(--xg-line2); background: var(--xg-hover); }
.xg-datebtn.on { color: var(--xg-accent); border-color: var(--xg-accent); background: var(--xg-accent-soft); }
.xg-diarybook { position: relative; overflow: hidden; border: 1px solid var(--xg-line2); border-radius: 6px; background: linear-gradient(180deg, rgba(255,255,255,.018), transparent 150px), var(--xg-sheet); }
.xg-diarybook::before { content: ''; position: absolute; top: 0; bottom: 0; left: 48px; width: 1px; background: var(--xg-accent-soft); pointer-events: none; }
.xg-diarytop { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 20px 26px 17px 68px; border-bottom: 1px solid var(--xg-line2); }
.xg-diarybig { margin: 0; font-family: var(--xg-serif); font-size: 23px; font-weight: 700; letter-spacing: .04em; line-height: 1.35; color: var(--xg-text); }
.xg-diaryweek { margin-top: 4px; color: var(--xg-faint); font-family: var(--xg-mono); font-size: 10.5px; letter-spacing: .12em; }
.xg-diarycount { flex: none; padding-top: 4px; font-family: var(--xg-mono); font-size: 10.5px; color: var(--xg-accent); letter-spacing: .05em; white-space: nowrap; }
.xg-diaryentry { position: relative; padding: 21px 28px 23px 68px; }
.xg-diaryentry + .xg-diaryentry { border-top: 1px dashed var(--xg-line2); }
.xg-diaryentry::before { content: ''; position: absolute; left: 44px; top: 29px; width: 7px; height: 7px; border-radius: 50%; border: 1.5px solid var(--xg-accent); background: var(--xg-base); }
.xg-entryhead { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px 12px; margin-bottom: 9px; }
.xg-entrytime { font-family: var(--xg-mono); font-size: 11.5px; color: var(--xg-accent); letter-spacing: .06em; }
.xg-entrytitle { margin: 0; font-family: var(--xg-serif); font-size: 18px; font-weight: 600; color: var(--xg-text); letter-spacing: .04em; line-height: 1.4; }
.xg-metrics { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 14px; }
.xg-metric { display: inline-flex; align-items: baseline; gap: 5px; padding: 2px 8px; border: 1px solid var(--xg-line); border-radius: 3px; color: var(--xg-faint); font-size: 11px; white-space: nowrap; }
.xg-metric b { font-family: var(--xg-mono); font-size: 12px; font-weight: 500; color: var(--xg-text); }
.xg-picks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 11px; }
.xg-pick { display: flex; align-items: flex-start; gap: 10px; }
.xg-pickmark { width: 5px; height: 5px; margin-top: 8px; border-radius: 50%; background: var(--xg-accent); flex: none; }
.xg-pickmain { flex: 1 1 auto; min-width: 0; }
.xg-picktitle { font-family: var(--xg-serif); font-size: 16px; font-weight: 600; line-height: 1.55; letter-spacing: .025em; color: var(--xg-text); overflow-wrap: anywhere; }
.xg-picknote { margin-top: 3px; color: var(--xg-muted); font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; }
.xg-picklikes { flex: none; margin-top: 3px; padding: 1px 6px; border: 1px solid var(--xg-line); border-radius: 3px; color: var(--xg-accent); font-family: var(--xg-mono); font-size: 10px; line-height: 1.6; white-space: nowrap; }
.xg-entryline { margin: 8px 0 0; color: var(--xg-muted); font-size: 12.5px; line-height: 1.75; overflow-wrap: anywhere; }
.xg-entryline.muted { color: var(--xg-faint); }
.xg-entryerrors { margin: 10px 0 0; padding: 8px 11px; border-left: 2px solid var(--xg-rose); background: var(--xg-rose-soft); color: var(--xg-rose); font-size: 12px; line-height: 1.7; }
.xg-entryerrors div + div { margin-top: 3px; }
.xg-diaryblank { padding: 40px 26px 46px 68px; }
.xg-diaryblank .xg-empty { text-align: left; padding: 0; }
.xg-diaryblank .xg-empty b { color: var(--xg-muted); }
.xg-diaryloading { padding: 26px 26px 30px 68px; color: var(--xg-faint); font-size: 12px; }

/* 手记 */
.xg-notegrid { display: grid; grid-template-columns: minmax(280px, 350px) minmax(0, 1fr); gap: 24px; align-items: start; }
.xg-composer { position: relative; }
.xg-composer::before { content: ''; position: absolute; top: 0; left: 20px; width: 34px; height: 2px; background: var(--xg-accent); }
.xg-h3 { margin: 0 0 12px; font-family: var(--xg-serif); font-size: 17px; font-weight: 700; letter-spacing: .05em; color: var(--xg-text); line-height: 1.45; }
.xg-kinds { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 10px; }
.xg-kindbtn { flex: 0 0 auto; padding: 3px 10px; border: 1px solid var(--xg-line2); border-radius: 3px; background: transparent; color: var(--xg-muted); font-size: 11.5px; cursor: pointer; transition: all .14s ease; }
.xg-kindbtn:hover { background: var(--xg-hover); color: var(--xg-text); }
.xg-kindbtn.on { border-color: var(--xg-accent); background: var(--xg-accent-soft); color: var(--xg-accent); font-weight: 600; }
.xg-composefoot { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 11px; flex-wrap: wrap; }
.xg-notetools { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 5px; flex-wrap: wrap; }
.xg-notetools .xg-h3 { margin: 0; }
.xg-notetools .xg-h3 span { margin-left: 7px; font-family: var(--xg-mono); font-size: 10px; font-weight: 400; color: var(--xg-faint); letter-spacing: .04em; }
.xg-searchmini { display: flex; gap: 6px; align-items: center; flex: 1 1 190px; max-width: 290px; min-width: 0; }
.xg-searchmini .xg-input { min-height: 29px; padding: 4px 9px; font-size: 11.5px; }
.xg-notelist { margin-top: 6px; }
.xg-noteitem { padding: 14px 2px 16px; border-bottom: 1px dashed var(--xg-line2); }
.xg-noteitem:last-child { border-bottom: 0; }
.xg-notemeta { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; margin-bottom: 5px; }
.xg-kindstamp { display: inline-block; padding: 1px 7px; border: 1px solid var(--xg-line2); border-radius: 3px; color: var(--xg-muted); font-family: var(--xg-serif); font-size: 11px; line-height: 1.55; white-space: nowrap; }
.xg-kindstamp.thought { color: var(--xg-accent); border-color: rgba(227,167,90,.38); }
.xg-kindstamp.excerpt { color: var(--xg-jade); border-color: rgba(116,199,162,.36); }
.xg-kindstamp.summary { color: var(--xg-text); }
.xg-kindstamp.todo { color: var(--xg-rose); border-color: rgba(240,138,132,.34); }
.xg-notetime { font-family: var(--xg-mono); font-size: 10px; color: var(--xg-faint); }
.xg-notedelete { margin-left: auto; border: 0; background: transparent; color: var(--xg-faint); font-size: 11px; cursor: pointer; padding: 2px 4px; border-radius: 3px; }
.xg-notedelete:hover { color: var(--xg-rose); background: var(--xg-rose-soft); }
.xg-notetitle { margin: 0 0 4px; font-family: var(--xg-serif); font-size: 17px; font-weight: 600; line-height: 1.55; letter-spacing: .03em; color: var(--xg-text); overflow-wrap: anywhere; }
.xg-notebody { margin: 0; color: var(--xg-muted); font-size: 12.5px; line-height: 1.8; white-space: pre-wrap; overflow-wrap: anywhere; }
.xg-notetags { display: flex; flex-wrap: wrap; gap: 5px 9px; margin-top: 7px; }
.xg-notetag { color: var(--xg-accent); font-size: 11px; line-height: 1.5; white-space: nowrap; }

/* 逛逛 */
.xg-searchy { display: flex; gap: 8px; align-items: stretch; flex-wrap: wrap; margin-bottom: 16px; }
.xg-searchy .xg-input { flex: 1 1 260px; min-height: 36px; padding: 7px 12px; font-size: 13px; }
.xg-searchy .xg-btn { min-height: 36px; }
.xg-resultlabel { display: flex; align-items: center; gap: 10px; margin: 2px 0 3px; color: var(--xg-faint); font-family: var(--xg-mono); font-size: 10.5px; letter-spacing: .05em; }
.xg-resultlabel::after { content: ''; height: 1px; flex: 1 1 auto; background: var(--xg-line); }
.xg-clip { display: flex; gap: 16px; padding: 16px 2px 17px; border-bottom: 1px dashed var(--xg-line2); align-items: flex-start; }
.xg-clip:last-child { border-bottom: 0; }
.xg-thumb { width: 148px; height: 96px; flex: 0 0 148px; object-fit: cover; border-radius: 4px; border: 1px solid var(--xg-line2); background: var(--xg-well); display: block; }
.xg-clipmain { flex: 1 1 auto; min-width: 0; }
.xg-cliptitle { margin: 0 0 5px; font-family: var(--xg-serif); font-size: 18px; font-weight: 600; line-height: 1.5; letter-spacing: .03em; color: var(--xg-text); overflow-wrap: anywhere; }
.xg-clipmeta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; color: var(--xg-faint); font-size: 11.5px; line-height: 1.6; }
.xg-clipauthor { color: var(--xg-muted); }
.xg-cliplikes { color: var(--xg-accent); font-family: var(--xg-mono); font-size: 11px; }
.xg-clipactions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; align-items: center; }
.xg-textlink { flex: 0 0 auto; color: var(--xg-faint); font-size: 11.5px; text-decoration: none; padding: 4px 4px; white-space: nowrap; }
.xg-textlink:hover { color: var(--xg-accent); }

/* 发布与回执 */
.xg-pubgrid { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(240px, .65fr); gap: 24px; align-items: start; }
.xg-counter { float: right; color: var(--xg-faint); font-family: var(--xg-mono); font-size: 10.5px; letter-spacing: .02em; }
.xg-pubchecks { display: grid; gap: 4px; margin: 12px 0; }
.xg-gateline { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.xg-gatechip { display: inline-flex; align-items: baseline; gap: 5px; padding: 2px 7px; border: 1px solid var(--xg-line); border-radius: 3px; color: var(--xg-faint); font-size: 10.5px; line-height: 1.6; white-space: nowrap; }
.xg-gatechip b { font-weight: 500; color: var(--xg-muted); }
.xg-gatechip.on { border-color: rgba(116,199,162,.36); color: var(--xg-jade); }
.xg-gatechip.on b { color: var(--xg-jade); }
.xg-receipts { margin-top: 4px; }
.xg-receipt { padding: 12px 1px 13px; border-bottom: 1px dashed var(--xg-line2); }
.xg-receipt:last-child { border-bottom: 0; }
.xg-receipthead { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; margin-bottom: 5px; }
.xg-receipttitle { font-family: var(--xg-serif); font-weight: 600; font-size: 14px; color: var(--xg-text); line-height: 1.6; overflow-wrap: anywhere; }
.xg-receiptmeta { color: var(--xg-faint); font-family: var(--xg-mono); font-size: 10px; line-height: 1.7; overflow-wrap: anywhere; }
.xg-receiptnote { color: var(--xg-muted); font-size: 11.5px; line-height: 1.7; margin-top: 3px; overflow-wrap: anywhere; }
.xg-badge { display: inline-flex; align-items: baseline; padding: 1px 6px; border: 1px solid var(--xg-line2); border-radius: 3px; font-size: 10.5px; line-height: 1.55; color: var(--xg-muted); white-space: nowrap; }
.xg-badge.dry { color: var(--xg-accent); border-color: rgba(227,167,90,.36); }
.xg-badge.ok { color: var(--xg-jade); border-color: rgba(116,199,162,.36); }
.xg-badge.bad { color: var(--xg-rose); border-color: rgba(240,138,132,.36); }

/* 设置 */
.xg-subnav { display: flex; flex-wrap: wrap; gap: 2px 18px; margin: 0 0 14px; border-bottom: 1px solid var(--xg-line); }
.xg-subbtn { position: relative; flex: 0 0 auto; padding: 7px 1px 9px; border: 0; background: transparent; color: var(--xg-faint); font-size: 12.5px; cursor: pointer; }
.xg-subbtn:hover { color: var(--xg-text); }
.xg-subbtn.on { color: var(--xg-accent); font-weight: 600; }
.xg-subbtn.on::after { content: ''; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; background: var(--xg-accent); }
.xg-settingsbody { padding: 20px 22px 22px; }
.xg-group + .xg-group { margin-top: 22px; padding-top: 19px; border-top: 1px solid var(--xg-line); }
.xg-grouptitle { margin: 0 0 12px; font-family: var(--xg-serif); font-size: 16px; font-weight: 700; letter-spacing: .05em; color: var(--xg-text); line-height: 1.45; }
.xg-groupsub { margin: 20px 0 10px; padding-top: 17px; border-top: 1px dashed var(--xg-line2); font-family: var(--xg-serif); font-size: 14px; font-weight: 600; letter-spacing: .04em; color: var(--xg-muted); }
.xg-togglegrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px 24px; margin-bottom: 4px; }
.xg-togrow { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 30px; padding: 3px 0; }
.xg-togtext { min-width: 0; display: flex; flex-direction: column; flex: 1 1 auto; }
.xg-toglabel { color: var(--xg-text); font-size: 12.5px; line-height: 1.5; }
.xg-toghint { color: var(--xg-faint); font-size: 10.5px; line-height: 1.5; }
.xg-numgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(178px, 1fr)); gap: 12px 16px; margin: 12px 0; }
.xg-numgrid .xg-field, .xg-twocol .xg-field { margin-bottom: 0; }
.xg-twocol { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px 16px; margin: 12px 0; }
.xg-inline { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px; }
.xg-inline .xg-input { flex: 1 1 180px; }
.xg-qr { margin: 13px 0 3px; padding: 10px; width: 240px; max-width: 100%; border: 1px solid var(--xg-line2); border-radius: 6px; background: #fff; }
.xg-qr img { display: block; width: 220px; height: 220px; max-width: 100%; object-fit: contain; image-rendering: pixelated; margin: 0 auto; }
.xg-msg { margin: 8px 0 0; padding: 8px 11px; border-left: 2px solid var(--xg-accent); background: var(--xg-accent-soft); color: var(--xg-muted); font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; border-radius: 0 3px 3px 0; }
.xg-msg.bad { border-left-color: var(--xg-rose); background: var(--xg-rose-soft); color: var(--xg-rose); }
.xg-ledgerrow { display: grid; grid-template-columns: 104px minmax(0, 1.1fr) minmax(0, 1.4fr) minmax(0, .7fr); gap: 10px; align-items: baseline; padding: 7px 1px; border-bottom: 1px dashed var(--xg-line); font-size: 11.5px; line-height: 1.65; }
.xg-ledgerrow:last-child { border-bottom: 0; }
.xg-ledgerstat { font-family: var(--xg-mono); font-size: 9.5px; letter-spacing: .02em; color: var(--xg-accent); overflow-wrap: anywhere; }
.xg-ledgername { color: var(--xg-text); overflow-wrap: anywhere; }
.xg-code { font-family: var(--xg-mono); font-size: 10px; color: var(--xg-faint); overflow-wrap: anywhere; word-break: break-word; }
.xg-ledgeraccess { color: var(--xg-faint); font-size: 10.5px; overflow-wrap: anywhere; }
.xg-datacard { margin-top: 6px; padding: 10px 12px; background: var(--xg-well); border: 1px solid var(--xg-line); border-radius: 4px; color: var(--xg-faint); font-size: 11px; line-height: 1.8; overflow-wrap: anywhere; }

/* 等待、错误、吐司 */
.xg-wait { min-height: 320px; display: flex; align-items: center; justify-content: center; color: var(--xg-faint); font-family: var(--xg-serif); font-size: 16px; letter-spacing: .08em; }
.xg-fail { max-width: 560px; margin: 40px auto; padding: 22px 24px; border: 1px solid var(--xg-line2); border-left: 3px solid var(--xg-rose); border-radius: 4px; background: var(--xg-sheet); }
.xg-fail h3 { margin: 0 0 6px; font-family: var(--xg-serif); font-size: 18px; }
.xg-fail p { margin: 0 0 12px; color: var(--xg-muted); font-size: 12.5px; line-height: 1.7; word-break: break-word; }
.xg-toast { position: fixed; right: 24px; bottom: 24px; z-index: 9999; max-width: min(460px, calc(100vw - 48px)); padding: 10px 15px; border: 1px solid var(--xg-line2); border-left: 3px solid var(--xg-accent); border-radius: 4px; background: var(--xg-raised); color: var(--xg-text); box-shadow: 0 10px 30px rgba(0,0,0,.35); font-size: 12.5px; line-height: 1.65; overflow-wrap: anywhere; cursor: pointer; }
.xg-toast.ok { border-left-color: var(--xg-jade); }
.xg-toast.bad { border-left-color: var(--xg-rose); }

/* 窄容器：目录变横排，内容自然滚动 */
@container (max-width: 780px) {
  .xg-frame { padding: 16px 16px 0; }
  .xg-mast { align-items: flex-start; flex-wrap: wrap; gap: 10px 14px; }
  .xg-title { font-size: 24px; }
  .xg-stamps { justify-content: flex-start; padding-bottom: 0; }
  .xg-main { flex-direction: column; gap: 8px; padding-top: 11px; overflow-y: auto; min-height: 0; }
  .xg-aside { width: auto; flex: 0 0 auto; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 6px 12px; overflow: visible; padding-bottom: 0; }
  .xg-indexlabel { display: none; }
  .xg-nav { flex-direction: row; flex-wrap: wrap; gap: 2px; }
  .xg-navbtn { width: auto; border-left: 0; border-bottom: 2px solid transparent; border-radius: 4px 4px 0 0; padding: 6px 9px; gap: 6px; }
  .xg-navbtn.on { border-left-color: transparent; border-bottom-color: var(--xg-accent); background: linear-gradient(180deg, transparent, var(--xg-accent-soft)); }
  .xg-rail { margin-top: 0; padding-top: 0; border-top: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 3px 12px; }
  .xg-rail .xg-indexlabel, .xg-flagstate, .xg-lastrun, .xg-quietbtn { display: none; }
  .xg-flag { padding: 2px 0; gap: 6px; }
  .xg-run { width: auto; min-height: 30px; margin-top: 0; padding: 5px 12px; }
  .xg-content { overflow: visible; padding: 4px 0 34px; flex: none; }
  .xg-notegrid, .xg-pubgrid { grid-template-columns: minmax(0, 1fr); gap: 20px; }
  .xg-diarytop { padding-left: 56px; padding-right: 18px; }
  .xg-diaryentry { padding-left: 56px; padding-right: 18px; }
  .xg-diaryentry::before { left: 32px; }
  .xg-diarybook::before { left: 36px; }
  .xg-diaryblank, .xg-diaryloading { padding-left: 56px; }
  .xg-buttonrow { flex-wrap: wrap; }
}
@container (max-width: 460px) {
  .xg-seal { width: 40px; height: 40px; flex-basis: 40px; font-size: 22px; }
  .xg-title { font-size: 22px; }
  .xg-navname { font-size: 15px; }
  .xg-pagehead { align-items: flex-start; flex-direction: column; gap: 8px; }
  .xg-clip { gap: 12px; }
  .xg-thumb { width: 104px; height: 78px; flex-basis: 104px; }
  .xg-ledgerrow { grid-template-columns: 92px minmax(0, 1fr); }
  .xg-ledgerrow .xg-code, .xg-ledgerrow .xg-ledgeraccess { grid-column: 2; }
  .xg-settingsbody { padding: 16px; }
}
@media (prefers-reduced-motion: reduce) { .xg * { transition: none !important; } }
`

    // ── 小组件 ───────────────────────────────────────────────────────────────
    function Toggle({ label, hint, checked, onChange, disabled, tone }) {
      return e('div', { className: 'xg-togrow' },
        e('div', { className: 'xg-togtext' },
          e('span', { className: 'xg-toglabel' }, label),
          hint ? e('span', { className: 'xg-toghint' }, hint) : null,
        ),
        e('button', {
          type: 'button', role: 'switch', 'aria-checked': !!checked, 'aria-label': label,
          disabled: !!disabled,
          className: 'xg-toggle' + (checked ? ' on' : '') + (tone ? ' ' + tone : ''),
          onClick: () => { if (!disabled) onChange(!checked) },
        }, e('span', { className: 'xg-knob' })),
      )
    }

    function Flag({ label, on, onToggle, disabled, tone, hint }) {
      return e('div', { className: 'xg-flag', title: hint || label },
        e('span', { className: 'xg-flaglabel' }, label),
        e('span', { className: 'xg-flagright' },
          e('span', { className: 'xg-flagstate' }, on ? '开' : '关'),
          e('button', {
            type: 'button', role: 'switch', 'aria-checked': !!on, 'aria-label': label,
            disabled: !!disabled,
            className: 'xg-toggle' + (on ? ' on' : '') + (tone ? ' ' + tone : ''),
            onClick: () => { if (!disabled) onToggle(!on) },
          }, e('span', { className: 'xg-knob' })),
        ),
      )
    }

    function TextField({ label, value, onCommit, placeholder, hint, rows, disabled, password }) {
      const [draft, setDraft] = useState(String(value ?? ''))
      useEffect(() => { setDraft(String(value ?? '')) }, [value])
      const commit = async () => {
        if (disabled) return
        const shown = String(value ?? '')
        if (draft === shown) return
        try {
          await onCommit(draft)
        } catch {
          setDraft(shown)
        }
      }
      const props = {
        className: rows ? 'xg-area' : 'xg-input',
        value: draft,
        disabled: !!disabled,
        placeholder: placeholder || '',
        onChange: (ev) => setDraft(ev.target.value),
        onBlur: commit,
      }
      if (rows) props.rows = rows
      else props.type = password ? 'password' : 'text'
      if (!rows) {
        props.onKeyDown = (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); ev.currentTarget.blur() }
          if (ev.key === 'Escape') { setDraft(String(value ?? '')); ev.currentTarget.blur() }
        }
      }
      return e('div', { className: 'xg-field' },
        e('label', { className: 'xg-label' }, label),
        e(rows ? 'textarea' : 'input', props),
        hint ? e('div', { className: 'xg-hint' }, hint) : null,
      )
    }

    function NumberField({ label, value, min, max, onCommit, hint, disabled }) {
      const [draft, setDraft] = useState(String(value ?? ''))
      useEffect(() => { setDraft(String(value ?? '')) }, [value])
      const commit = async () => {
        if (disabled) return
        const raw = draft.trim()
        let n = Number(raw)
        if (raw === '' || !Number.isFinite(n)) { setDraft(String(value ?? '')); return }
        n = Math.trunc(n)
        if (Number.isFinite(min)) n = Math.max(min, n)
        if (Number.isFinite(max)) n = Math.min(max, n)
        if (n === Number(value)) { setDraft(String(n)); return }
        try {
          await onCommit(n)
          setDraft(String(n))
        } catch {
          setDraft(String(value ?? ''))
        }
      }
      return e('div', { className: 'xg-field' },
        e('label', { className: 'xg-label' }, label, e('small', null, `${Number.isFinite(min) ? min : ''}–${Number.isFinite(max) ? max : ''}`)),
        e('input', {
          className: 'xg-input', type: 'text', inputMode: 'numeric', value: draft, disabled: !!disabled,
          onChange: (ev) => setDraft(ev.target.value),
          onBlur: commit,
          onKeyDown: (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); ev.currentTarget.blur() }
            if (ev.key === 'Escape') { setDraft(String(value ?? '')); ev.currentTarget.blur() }
          },
        }),
        hint ? e('div', { className: 'xg-hint' }, hint) : null,
      )
    }

    function SelectField({ label, value, options, onCommit, hint, disabled }) {
      return e('div', { className: 'xg-field' },
        e('label', { className: 'xg-label' }, label),
        e('select', {
          className: 'xg-select', value: String(value ?? ''), disabled: !!disabled,
          onChange: async (ev) => {
            const next = ev.target.value
            try { await onCommit(next) } catch { /* 由上层吐司说明；受控值会回到原选项 */ }
          },
        }, options.map((o) => e('option', { key: o.value, value: o.value }, o.label))),
        hint ? e('div', { className: 'xg-hint' }, hint) : null,
      )
    }

    // ── 日记解析：只认自己的短日志格式，也兼容改写前已落盘的首篇 ─────────────
    function parseDiary(raw) {
      const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n')
      const entries = []
      let cur = null
      for (const original of lines) {
        const line = original.replace(/\r$/, '')
        if (/^#\s+/.test(line)) continue
        if (/^-{3,}\s*$/.test(line)) { cur = null; continue }
        const h = /^##\s+(\d{1,2}:\d{2})\s*(?:[·•|—-]\s*)?(.*)$/.exec(line)
        if (h) {
          cur = { time: h[1], title: h[2].trim() || '巡检记录', lines: [] }
          entries.push(cur)
          continue
        }
        const h2 = /^##\s+(.+)$/.exec(line)
        if (h2) {
          cur = { time: '', title: h2[1].trim(), lines: [] }
          entries.push(cur)
          continue
        }
        // 分隔线、日期标题后面的空行只是排版，不是一条记录。
        if (!cur) {
          if (!line.trim()) continue
          cur = { time: '', title: '巡检记录', lines: [] }
          entries.push(cur)
        }
        cur.lines.push(line)
      }
      const out = []
      for (const item of entries) {
        let title = item.title
        let summary = ''
        let metrics = null
        let picked = []
        let errors = []
        const rest = []
        let inErrors = false
        for (const rawLine of item.lines) {
          const ln = rawLine.trim()
          if (!ln) continue
          if (/^错误[:：]?$/.test(ln)) { inErrors = true; continue }
          if (inErrors) {
            errors.push(ln.replace(/^-\s*/, ''))
            continue
          }
          const pref = /^(巡检(?:（[^）]*）|·[^：:]*)?)[：:]\s*(候选.*)$/.exec(ln)
          if (pref) {
            if (title === '巡检记录') title = pref[1]
            summary = pref[2]
            continue
          }
          const m = /候选\s*(\d+)[，,]\s*新见\s*(\d+)[，,]\s*挑中\s*(\d+)/.exec(ln)
          if (m && !metrics && !ln.startsWith('-')) {
            metrics = { pool: m[1], fresh: m[2], picked: m[3] }
            summary = ln
            continue
          }
          const p = /^-\s*《(.*?)》\s*赞\s*([0-9]+)\s*(?:——\s*(.*))?$/.exec(ln)
          if (p) {
            picked.push({ title: p[1] || '(无标题)', likes: p[2], note: p[3] || '' })
            continue
          }
          rest.push(ln)
        }
        if (!title || title === '巡检记录') {
          if (summary.includes('巡检')) title = '巡检记录'
        }
        out.push({ time: item.time, title, summary: metrics ? '' : summary, metrics, picked, rest, errors })
      }
      return out
    }

    function DiaryEntry({ entry, index }) {
      return e('section', { className: 'xg-diaryentry' },
        e('div', { className: 'xg-entryhead' },
          entry.time ? e('span', { className: 'xg-entrytime' }, entry.time) : null,
          e('h3', { className: 'xg-entrytitle' }, entry.title || '巡检记录'),
        ),
        entry.metrics
          ? e('div', { className: 'xg-metrics' },
              [['翻过', entry.metrics.pool], ['新见', entry.metrics.fresh], ['留下', entry.metrics.picked]].map(([k, v]) =>
                e('span', { key: k, className: 'xg-metric' }, k, e('b', null, String(v))),
              ),
            )
          : null,
        entry.summary ? e('p', { className: 'xg-entryline' }, entry.summary) : null,
        entry.picked.length
          ? e('ul', { className: 'xg-picks' },
              entry.picked.map((p, i) =>
                e('li', { key: i, className: 'xg-pick' },
                  e('span', { className: 'xg-pickmark', 'aria-hidden': true }),
                  e('div', { className: 'xg-pickmain' },
                    e('div', { className: 'xg-picktitle' }, p.title),
                    p.note ? e('div', { className: 'xg-picknote' }, p.note) : null,
                  ),
                  e('span', { className: 'xg-picklikes' }, '赞 ' + numberText(p.likes)),
                ),
              ),
            )
          : null,
        entry.rest.map((txt, i) =>
          e('p', { key: 'r' + i, className: 'xg-entryline' + (/没有挑中/.test(txt) ? ' muted' : '') }, txt.replace(/^（|）$/g, '')),
        ),
        entry.errors.length
          ? e('div', { className: 'xg-entryerrors' }, entry.errors.map((txt, i) => e('div', { key: i }, txt)))
          : null,
      )
    }

    function DiaryView({ pond, reload }) {
      const today = pond?.diary?.date || ''
      const dates = pond?.diary?.dates || []
      const [pick, setPick] = useState('')
      const [past, setPast] = useState(null)
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)
      const active = pick || today
      const dateList = useMemo(() => {
        const list = [today, ...dates].filter(Boolean)
        return [...new Set(list)]
      }, [today, dates])

      useEffect(() => {
        if (!pick || pick === today) { setPast(null); setErr(''); return undefined }
        let live = true
        setErr(''); setBusy(true); setPast(null)
        getJson(API + '/diary?date=' + encodeURIComponent(pick))
          .then((r) => { if (live) setPast(r) })
          .catch((ex) => { if (live) setErr(String(ex?.message ?? ex)) })
          .finally(() => { if (live) setBusy(false) })
        return () => { live = false }
      }, [pick, today])

      const text = active === today ? (pond?.diary?.text || '') : (past?.content || '')
      const entries = useMemo(() => parseDiary(text), [text])
      const parts = dateParts(active)
      const isToday = active === today

      return e('div', null,
        e('div', { className: 'xg-pagehead' },
          e('div', null,
            e('p', { className: 'xg-kicker' }, 'DAILY LOG'),
            e('h2', { className: 'xg-h2' }, '日记'),
            e('p', { className: 'xg-lede' }, '每一轮巡检都直接落进当天的这一页。挑中的笔记、赞数、没挑中的原因，按发生的时间排好。'),
          ),
          e('div', { className: 'xg-headtools' },
            e('button', { type: 'button', className: 'xg-btn', disabled: busy, onClick: () => { reload?.() } }, busy ? '翻页中…' : '刷新状态'),
          ),
        ),
        dateList.length > 1
          ? e('div', { className: 'xg-datetabs', role: 'tablist', 'aria-label': '按日期翻日记' },
              dateList.map((d) =>
                e('button', {
                  key: d, type: 'button', role: 'tab', 'aria-selected': active === d,
                  className: 'xg-datebtn' + (active === d ? ' on' : ''),
                  onClick: () => setPick(d === today ? '' : d),
                }, d === today ? '今天 · ' + d.slice(5) : d),
              ),
            )
          : null,
        e('div', { className: 'xg-diarybook' },
          e('div', { className: 'xg-diarytop' },
            e('div', null,
              e('h3', { className: 'xg-diarybig' }, parts.main || '今天'),
              e('div', { className: 'xg-diaryweek' }, parts.week, isToday ? ' · 今日这一页' : ' · 往日一页'),
            ),
            e('div', { className: 'xg-diarycount' }, busy ? '翻页中…' : entries.length ? entries.length + ' 则记录' : '空白页'),
          ),
          err
            ? e('div', { className: 'xg-diaryloading xg-danger' }, '这一页没翻出来：' + err)
            : busy && active !== today
              ? e('div', { className: 'xg-diaryloading' }, '正在翻这一页…')
              : entries.length
                ? entries.map((en, i) => e(DiaryEntry, { key: i, entry: en, index: i }))
                : e('div', { className: 'xg-diaryblank' },
                    e('div', { className: 'xg-empty' },
                      e('b', null, isToday ? '今天还是空页。' : '这一页还没有字。'),
                      isToday ? '点左边的「跑一轮」，挑中的笔记会带着时间写进这里。' : '换一天看看，或者回到今天。',
                    ),
                  ),
        ),
      )
    }

    // ── 手记：自己的本地笔记 ─────────────────────────────────────────────────
    const KINDS = [['thought', '想法'], ['excerpt', '摘录'], ['summary', '总结'], ['todo', '待办']]
    const kindName = (k) => (KINDS.find((x) => x[0] === k) || ['thought', '想法'])[1]

    function NotesView({ toast }) {
      const [items, setItems] = useState(null)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const [title, setTitle] = useState('')
      const [content, setContent] = useState('')
      const [tags, setTags] = useState('')
      const [kind, setKind] = useState('thought')
      const [query, setQuery] = useState('')
      const seqRef = useRef(0)

      const load = useCallback(async (q = '') => {
        const seq = ++seqRef.current
        setBusy(true); setErr('')
        try {
          const r = await getJson(API + '/notes?limit=200' + (q ? '&q=' + encodeURIComponent(q) : ''))
          if (seq === seqRef.current) setItems(Array.isArray(r.items) ? r.items : [])
        } catch (ex) {
          if (seq === seqRef.current) { setItems(null); setErr(String(ex?.message ?? ex)) }
        } finally {
          if (seq === seqRef.current) setBusy(false)
        }
      }, [])
      useEffect(() => { load('') }, [load])

      const save = async () => {
        if (busy) return
        if (!title.trim() && !content.trim()) { toast('bad', '至少写个标题或者一点正文。'); return }
        setBusy(true); setErr('')
        try {
          const r = await postJson(API + '/notes', { action: 'add', title, content, tags, kind })
          setTitle(''); setContent(''); setTags('')
          toast('ok', '收进手记了：' + ((r.note && r.note.title) || '未命名'))
          setQuery('')
          await load('')
        } catch (ex) {
          setErr(String(ex?.message ?? ex)); toast('bad', String(ex?.message ?? ex))
        } finally { setBusy(false) }
      }

      const remove = async (item) => {
        const name = item.title || '这条手记'
        if (!window.confirm('把「' + name + '」从手记里删掉？删了找不回来。')) return
        try {
          await postJson(API + '/notes', { action: 'delete', id: item.id, confirm: true })
          toast('ok', '删掉了。')
          await load(query)
        } catch (ex) { setErr(String(ex?.message ?? ex)); toast('bad', String(ex?.message ?? ex)) }
      }

      return e('div', null,
        e('div', { className: 'xg-pagehead' },
          e('div', null,
            e('p', { className: 'xg-kicker' }, 'PRIVATE NOTES'),
            e('h2', { className: 'xg-h2' }, '手记'),
            e('p', { className: 'xg-lede' }, '想到的、读到的、要做的，都放在这只肥鱼自己的本子里。存在本地，不上传，也不写进宿主记忆。'),
          ),
        ),
        e('div', { className: 'xg-notegrid' },
          e('section', { className: 'xg-pad xg-composer' },
            e('h3', { className: 'xg-h3' }, '落一笔'),
            e('div', { className: 'xg-kinds', role: 'group', 'aria-label': '手记类型' },
              KINDS.map(([k, label]) =>
                e('button', { key: k, type: 'button', className: 'xg-kindbtn' + (kind === k ? ' on' : ''), 'aria-pressed': kind === k, onClick: () => setKind(k) }, label),
              ),
            ),
            e('div', { className: 'xg-field' },
              e('input', { className: 'xg-input', placeholder: '标题（可以只写正文）', value: title, onChange: (ev) => setTitle(ev.target.value) }),
            ),
            e('div', { className: 'xg-field' },
              e('textarea', { className: 'xg-area', rows: 6, placeholder: '写点什么…', value: content, onChange: (ev) => setContent(ev.target.value) }),
            ),
            e('div', { className: 'xg-field' },
              e('input', { className: 'xg-input', placeholder: '标签，用空格或逗号隔开（可空）', value: tags, onChange: (ev) => setTags(ev.target.value) }),
            ),
            e('div', { className: 'xg-composefoot' },
              e('span', { className: 'xg-hint', style: { margin: 0 } }, '存在本机 notes.json'),
              e('button', { type: 'button', className: 'xg-btn amber', disabled: busy, onClick: save }, busy ? '收着…' : '收进手记'),
            ),
          ),
          e('section', { 'aria-label': '我的手记' },
            e('div', { className: 'xg-notetools' },
              e('h3', { className: 'xg-h3' }, '案头笺', e('span', null, items ? items.length + ' 条' : '')),
              e('div', { className: 'xg-searchmini' },
                e('input', {
                  className: 'xg-input', placeholder: '搜标题、正文、标签…', value: query,
                  onChange: (ev) => setQuery(ev.target.value),
                  onKeyDown: (ev) => { if (ev.key === 'Enter') load(query.trim()) },
                }),
                e('button', { type: 'button', className: 'xg-btn small', disabled: busy, onClick: () => load(query.trim()) }, busy ? '翻…' : '找'),
              ),
            ),
            err ? e('div', { className: 'xg-err' }, err) : null,
            items === null
              ? (busy ? e('div', { className: 'xg-wait' }, '正在翻手记…') : null)
              : items.length === 0
                ? e('div', { className: 'xg-empty' },
                    e('b', null, query.trim() ? '没找到这样的手记。' : '案头还空着。'),
                    query.trim() ? '换个词试试，或者把搜索框清空。' : '左边写第一笔，收进来就会排在这里。',
                  )
                : e('div', { className: 'xg-notelist' },
                    items.map((n) =>
                      e('article', { key: n.id, className: 'xg-noteitem' },
                        e('div', { className: 'xg-notemeta' },
                          e('span', { className: 'xg-kindstamp ' + (n.kind || 'thought') }, kindName(n.kind)),
                          e('span', { className: 'xg-notetime' }, stampText(n.updatedAt || n.createdAt)),
                          e('button', { type: 'button', className: 'xg-notedelete', onClick: () => remove(n) }, '删掉'),
                        ),
                        n.title ? e('h4', { className: 'xg-notetitle' }, n.title) : null,
                        n.content ? e('p', { className: 'xg-notebody' }, n.content) : null,
                        n.tags && n.tags.length
                          ? e('div', { className: 'xg-notetags' }, n.tags.map((t) => e('span', { key: t, className: 'xg-notetag' }, '#' + t)))
                          : null,
                      ),
                    ),
                  ),
          ),
        ),
      )
    }

    // ── 逛逛：只读翻看，互动按钮只能试跑 ─────────────────────────────────────
    function DiscoverView({ toast, config }) {
      const [q, setQ] = useState('')
      const [mode, setMode] = useState('')
      const [items, setItems] = useState(null)
      const [busy, setBusy] = useState('')
      const [err, setErr] = useState('')
      const [acting, setActing] = useState('')
      const seqRef = useRef(0)
      const likeOn = config?.likeOn === true
      const favOn = config?.favOn === true
      const gatesOff = [!likeOn ? '点赞' : '', !favOn ? '收藏' : ''].filter(Boolean)

      const run = async (kind) => {
        if (busy) return
        const keyword = q.trim()
        if (kind === 'search' && !keyword) { setErr('先写个词再搜。'); return }
        const seq = ++seqRef.current
        setBusy(kind); setErr(''); setItems(null)
        try {
          const path = kind === 'feed'
            ? API + '/feed'
            : API + '/search?q=' + encodeURIComponent(keyword) + '&n=12'
          const r = await getJson(path)
          if (seq !== seqRef.current) return
          setMode(kind)
          setItems(Array.isArray(r.items) ? r.items : [])
        } catch (ex) {
          if (seq === seqRef.current) { setErr(String(ex?.message ?? ex)); setItems(null) }
        } finally {
          if (seq === seqRef.current) setBusy('')
        }
      }

      const interact = async (kind, id) => {
        if (acting) return
        const key = kind + ':' + id
        setActing(key)
        try {
          const r = await postJson(API + '/' + kind, { id, dry: true })
          toast('ok', (r && (r.note || r.message)) || '试跑完成：没有改动线上状态。')
        } catch (ex) {
          toast('bad', String(ex?.message ?? ex))
        } finally { setActing('') }
      }

      return e('div', null,
        e('div', { className: 'xg-pagehead' },
          e('div', null,
            e('p', { className: 'xg-kicker' }, 'LOOK AROUND'),
            e('h2', { className: 'xg-h2' }, '逛逛'),
            e('p', { className: 'xg-lede' }, '搜一搜，或者翻翻发现页。看笔记只读；点赞与收藏即使开着开关，这里也只做试跑，不会真的动手。'),
          ),
        ),
        gatesOff.length
          ? e('div', { className: 'xg-hint' }, `${gatesOff.join('、')}开关现在关着，对应试跑按钮不可用。要试跑，先去「设置 → 写闸门与互动」打开开关；真实写仍另受写总闸保护。`)
          : null,
        e('div', { className: 'xg-searchy' },
          e('input', {
            className: 'xg-input', placeholder: '搜点什么，比如：咖啡、手作、旅行…', value: q,
            onChange: (ev) => setQ(ev.target.value),
            onKeyDown: (ev) => { if (ev.key === 'Enter') run('search') },
          }),
          e('button', { type: 'button', className: 'xg-btn amber', disabled: !!busy, onClick: () => run('search') }, busy === 'search' ? '翻着…' : '搜一搜'),
          e('button', { type: 'button', className: 'xg-btn ink', disabled: !!busy, onClick: () => run('feed') }, busy === 'feed' ? '翻着…' : '翻发现页'),
        ),
        err ? e('div', { className: 'xg-err' }, err) : null,
        items === null
          ? (busy ? e('div', { className: 'xg-wait' }, '正在翻小红书…') : e('div', { className: 'xg-empty', style: { paddingTop: 46 } },
              e('b', null, '想看点什么？'),
              '写个词按 Enter，或者点「翻发现页」看看今天大家发了什么。搜索走当前登录的专用浏览器；读不到时会明说是哪一步。',
            ))
          : e('div', null,
              e('div', { className: 'xg-resultlabel' }, (mode === 'feed' ? '发现页' : '搜索「' + q.trim() + '」') + ' · ' + items.length + ' 条'),
              items.length === 0
                ? e('div', { className: 'xg-empty' }, e('b', null, '这次没翻到东西。'), '换个词，或者过一会儿再试。')
                : items.map((it) => {
                    const cover = safeCover(it.cover)
                    const link = safeLink(it.id)
                    return e('article', { key: String(it.id), className: 'xg-clip' },
                      cover ? e('img', {
                        className: 'xg-thumb', src: cover, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer',
                        onError: (ev) => { ev.currentTarget.style.visibility = 'hidden' },
                      }) : e('div', { className: 'xg-thumb', 'aria-hidden': true }),
                      e('div', { className: 'xg-clipmain' },
                        e('h4', { className: 'xg-cliptitle' }, it.title || '(无标题)'),
                        e('div', { className: 'xg-clipmeta' },
                          e('span', { className: 'xg-clipauthor' }, it.author || '未知作者'),
                          e('span', { className: 'xg-cliplikes' }, '赞 ' + numberText(it.likes)),
                        ),
                        e('div', { className: 'xg-clipactions' },
                          e('button', { type: 'button', className: 'xg-btn small', disabled: !!acting || !likeOn, title: likeOn ? '只试跑，不会真的点赞' : '先在设置里打开 likeOn', onClick: () => interact('like', it.id) }, acting === 'like:' + it.id ? '试着…' : '赞 · 试跑'),
                          e('button', { type: 'button', className: 'xg-btn small', disabled: !!acting || !favOn, title: favOn ? '只试跑，不会真的收藏' : '先在设置里打开 favOn', onClick: () => interact('fav', it.id) }, acting === 'fav:' + it.id ? '试着…' : '收藏 · 试跑'),
                          link ? e('a', { className: 'xg-textlink', href: link, target: '_blank', rel: 'noreferrer noopener' }, '去原页看 ↗') : null,
                        ),
                      ),
                    )
                  }),
            ),
      )
    }

    // ── 发布：三步闸，默认只演练 ────────────────────────────────────────────
    function PublishView({ pond, reload, toast }) {
      const cfg = pond?.config || {}
      const posts = pond?.posts || []
      const [title, setTitle] = useState('')
      const [body, setBody] = useState('')
      const [images, setImages] = useState('')
      const [dry, setDry] = useState(cfg.dryRunDefault !== false)
      const [confirm, setConfirm] = useState(false)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState(null)

      useEffect(() => { setDry(cfg.dryRunDefault !== false); setConfirm(false) }, [cfg.dryRunDefault])

      const submit = async () => {
        if (busy) return
        const paths = images.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        const liveAttempt = !dry
        setBusy(true); setMsg(null)
        try {
          const r = await postJson(API + '/publish', { title, body, images: paths, dry, confirm })
          const text = r.note || (r.dry ? '试跑通过：只在本机做了校验，没有发出去。' : '已提交，平台还在审核。到笔记管理页亲眼看到才算公开。')
          setMsg({ ok: true, text })
          toast('ok', text)
          try { await reload?.() } catch { /* 刷新失败不抹掉本次回执 */ }
        } catch (ex) {
          const text = String(ex?.message ?? ex)
          setMsg({ ok: false, text })
          toast('bad', text)
        } finally {
          // 对外发布确认只用一次：成功、失败或请求中途出错都收回勾选。
          if (liveAttempt) setConfirm(false)
          setBusy(false)
        }
      }

      return e('div', null,
        e('div', { className: 'xg-pagehead' },
          e('div', null,
            e('p', { className: 'xg-kicker' }, 'NEW POST'),
            e('h2', { className: 'xg-h2' }, '发布'),
            e('p', { className: 'xg-lede' }, '图文笔记。默认只试跑；真要发出去，得同时打开写总闸、关掉试跑、勾上确认，三道都过才会碰平台。'),
          ),
        ),
        e('div', { className: 'xg-pubgrid' },
          e('section', { className: 'xg-pad', style: { position: 'relative' } },
            e('div', { className: 'xg-field' },
              e('label', { className: 'xg-label' }, '标题', e('span', { className: 'xg-counter' }, title.length + ' / 20')),
              e('input', { className: 'xg-input', placeholder: '笔记标题', value: title, onChange: (ev) => setTitle(ev.target.value) }),
            ),
            e('div', { className: 'xg-field' },
              e('label', { className: 'xg-label' }, '正文', e('span', { className: 'xg-counter' }, body.length + ' / 1000')),
              e('textarea', { className: 'xg-area', rows: 6, placeholder: '正文必填。写清楚这一篇想说什么。', value: body, onChange: (ev) => setBody(ev.target.value) }),
            ),
            e('div', { className: 'xg-field' },
              e('label', { className: 'xg-label' }, '图片的本地绝对路径', e('small', null, '每行一张 · 1–18 张')),
              e('textarea', { className: 'xg-area', rows: 3, placeholder: 'C:/图片/a.jpg\nC:/图片/b.png', value: images, onChange: (ev) => setImages(ev.target.value) }),
              e('div', { className: 'xg-hint' }, '只收 jpg / jpeg / png / webp；必须放在插件数据目录或设置里允许的图片目录内，普通文件，单张不超过 20MB。'),
            ),
            e('div', { className: 'xg-pubchecks' },
              e(Toggle, { label: '先试跑', hint: '只做本机校验并记一笔回执，不开页面、不联网发布', checked: dry, onChange: (v) => { setDry(v); if (v) setConfirm(false) } }),
              e(Toggle, { label: '我确认：这次是真的要发', hint: '关掉试跑时才可用，每次都要重新勾', checked: confirm, disabled: dry, tone: 'alert', onChange: setConfirm }),
            ),
            e('div', { className: 'xg-inline' },
              e('button', { type: 'button', className: 'xg-btn amber', disabled: busy, onClick: submit }, busy ? '处理中…' : dry ? '试跑一遍' : '提交发布'),
              e('span', { className: 'xg-hint', style: { margin: 0 } }, '发布是不可撤回的对外动作，请核对标题、正文和图片。'),
            ),
            e('div', { className: 'xg-gateline' },
              e('span', { className: 'xg-gatechip' + (dry ? ' on' : '') }, '试跑 ', e('b', null, dry ? '开' : '关')),
              e('span', { className: 'xg-gatechip' + (cfg.allowWrites === true ? ' on' : '') }, '写总闸 ', e('b', null, cfg.allowWrites === true ? '开' : '关')),
              e('span', { className: 'xg-gatechip' + (confirm && !dry ? ' on' : '') }, '本次确认 ', e('b', null, confirm && !dry ? '已勾' : '未勾')),
              e('span', { className: 'xg-gatechip' }, '每日上限 ', e('b', null, String(cfg.postPerDay ?? 3))),
            ),
            msg ? e('div', { className: msg.ok ? 'xg-msg' : 'xg-err', style: { marginTop: 12 } }, msg.text) : null,
            e('div', { className: 'xg-hint', style: { marginTop: 12 } },
              '真实发布走专用 Edge 的页面操作：上传图片 → 填标题正文 → 点发布 → 等平台回应。走到“提交成功”也只代表进入审核，公开可见要你自己到笔记页确认；视频笔记还没接入。',
            ),
          ),
          e('section', { className: 'xg-receipts', 'aria-label': '投递回执' },
            e('h3', { className: 'xg-h3' }, '投递回执', e('span', { className: 'xg-mono', style: { fontSize: 10, fontWeight: 400, color: 'var(--xg-faint)', marginLeft: 7 } }, posts.length ? posts.length + ' 条' : '')),
            posts.length === 0
              ? e('div', { className: 'xg-empty', style: { textAlign: 'left', paddingLeft: 0 } }, '还没有投递记录。试跑或正式发过一次，回执会留在这。')
              : posts.map((p) => {
                  const id = p.id || p.at
                  return e('div', { key: id, className: 'xg-receipt' },
                    e('div', { className: 'xg-receipthead' },
                      p.dry
                        ? e('span', { className: 'xg-badge dry' }, '试跑')
                        : p.ok
                          ? e('span', { className: 'xg-badge dry' }, '已提交 · 待核对')
                          : e('span', { className: 'xg-badge bad' }, '未成功'),
                      p.verified ? e('span', { className: 'xg-badge ok' }, '页面已核验') : null,
                    ),
                    e('div', { className: 'xg-receipttitle' }, p.title || '(无标题)'),
                    e('div', { className: 'xg-receiptmeta' }, (p.date || '') + ' · 图 ' + (p.images ?? 0) + ' 张 · 正文 ' + (p.bodyLength ?? 0) + ' 字'),
                    p.note ? e('div', { className: 'xg-receiptnote' }, p.note) : null,
                    p.error ? e('div', { className: 'xg-receiptnote xg-danger' }, p.error) : null,
                  )
                }),
          ),
        ),
      )
    }

    // ── 设置：五格抽屉，所有值都在这里可调 ─────────────────────────────────
    const SETTINGS_SHEETS = [
      ['patrol', '巡检与模型'],
      ['writes', '写闸门与互动'],
      ['watch', '值守与唤醒'],
      ['link', '账号与通道'],
      ['manual', '运行手册'],
    ]

    function SettingsView({ pond, reload, patch, toast }) {
      const cfg = pond?.config || {}
      const account = pond?.account || {}
      const channel = pond?.channel || {}
      const risk = pond?.risk || {}
      const wake = pond?.wake || {}
      const modelStatus = pond?.modelStatus || {}
      const ledger = pond?.ledger || []
      const [sheet, setSheet] = useState('patrol')
      const [sessions, setSessions] = useState(null)
      const [apiKey, setApiKey] = useState('')
      const [loginBusy, setLoginBusy] = useState(false)
      const [loginMsg, setLoginMsg] = useState('')
      const [loginBad, setLoginBad] = useState(false)
      const [qr, setQr] = useState('')
      const timerRef = useRef(null)
      const aliveRef = useRef(true)

      const stopClock = useCallback(() => {
        if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
      }, [])

      useEffect(() => {
        aliveRef.current = true
        let live = true
        getJson(API + '/wake')
          .then((r) => { if (live) setSessions(Array.isArray(r.sessions) ? r.sessions : null) })
          .catch(() => { if (live) setSessions(null) })
        return () => { live = false; aliveRef.current = false; stopClock() }
      }, [stopClock])

      const save = (p, msg) => patch(p, msg).catch(() => {})

      const say = (text, bad) => { setLoginMsg(text); setLoginBad(!!bad) }

      const openLogin = async () => {
        if (loginBusy) return
        setLoginBusy(true)
        try {
          const r = await postJson(API + '/login/open', {})
          if (!aliveRef.current) return
          const text = r.note || ('登录页已打开在专用 Edge（端口 ' + (r.port ?? cfg.cdpPort ?? '') + '）。扫码或输验证码都由你自己来。')
          say(text, r.ok === false)
          if (r.ok !== false) toast('ok', '登录页已打开')
        } catch (ex) {
          say('打开登录页失败：' + String(ex?.message ?? ex), true)
        } finally { if (aliveRef.current) setLoginBusy(false) }
      }

      const checkLogin = async () => {
        if (loginBusy) return
        setLoginBusy(true)
        try {
          const r = await getJson(API + '/login/check')
          if (!aliveRef.current) return
          if (r.login) {
            stopClock(); setQr('')
            say('已登录：专用浏览器里有登录态。', false)
            toast('ok', '已登录')
            reload?.()
          } else {
            say('还没登录：' + String(r.reason || '页面里没找到登录态'), true)
            toast('bad', String(r.reason || '还没登录'))
          }
        } catch (ex) {
          say('检查登录态失败：' + String(ex?.message ?? ex), true)
        } finally { if (aliveRef.current) setLoginBusy(false) }
      }

      const startQr = async () => {
        if (loginBusy) return
        stopClock(); setLoginBusy(true); setQr(''); setLoginBad(false)
        say('正在打开专用 Edge 的登录页，把二维码取回来…', false)
        try {
          const first = await postJson(API + '/login/start', {})
          if (!aliveRef.current) return
          if (!first || first.ok === false || !first.qr) throw new Error((first && first.error) || '登录页没有给出二维码')
          setQr(String(first.qr))
          say('等你在手机上扫一扫。码会自己换新的；也可以直接在那个 Edge 窗口里自己登录。', false)
          setLoginBusy(false)
          let count = 0
          const tick = async () => {
            if (!aliveRef.current) return
            count += 1
            if (count > 90) {
              stopClock(); setQr('')
              say('等太久了（约三分钟），这张码已经不用了。想好了再点「扫码登录」重新出码。', true)
              return
            }
            try {
              const p = await postJson(API + '/login/poll', {})
              if (!aliveRef.current) return
              const state = String((p && p.state) || '')
              if (state === 'ok' || (p && p.login)) {
                stopClock(); setQr('')
                say('登上了：登录态已经写进专用的 Edge 档案。', false)
                toast('ok', '登录成功')
                try { await reload?.() } catch { /* 通知已到即可 */ }
                return
              }
              if (state === 'waiting') {
                if (count % 20 === 0) {
                  try {
                    const q = await postJson(API + '/login/start', {})
                    if (aliveRef.current && q && q.ok !== false && q.qr) setQr(String(q.qr))
                  } catch { /* 下一轮再试；旧码还能用一会儿 */ }
                }
                timerRef.current = setTimeout(tick, 2000)
                return
              }
              stopClock(); setQr('')
              say('二维码不在了：' + String((p && p.error) || '登录页可能被关掉了') + '。点「扫码登录」重新来一次。', true)
            } catch (ex) {
              if (!aliveRef.current) return
              stopClock(); setQr('')
              say('查扫码结果时断了一下：' + String(ex?.message ?? ex) + '。可以点「扫码登录」重新出码。', true)
            }
          }
          timerRef.current = setTimeout(tick, 2000)
        } catch (ex) {
          if (!aliveRef.current) return
          setLoginBusy(false); setQr('')
          say('出码失败：' + String(ex?.message ?? ex), true)
        }
      }

      const testModel = async () => {
        try {
          const r = await postJson(API + '/model/test', {})
          toast('ok', r.ok ? `线路通：${r.provider}/${r.model}（${r.ms}ms）` : '模型没有回应')
        } catch (ex) { toast('bad', '模型测试失败：' + String(ex?.message ?? ex)) }
      }

      const testWake = async () => {
        try {
          await postJson(API + '/wake/test', {})
          toast('ok', '测试唤醒已发出。')
        } catch (ex) { toast('bad', String(ex?.message ?? ex)) }
      }

      const isAuto = !['qwen', 'zhipu', 'custom'].includes(cfg.modelProvider)
      const providerOptions = [
        { value: 'auto', label: '自动（跟随宿主默认线路）' },
        { value: 'qwen', label: 'Qwen · 阿里云百炼' },
        { value: 'zhipu', label: '智谱 · GLM' },
        { value: 'custom', label: '自定义' },
      ]
      const T = (k, label, hint, tone) => e(Toggle, {
        label, hint, tone,
        checked: cfg[k] === true,
        disabled: !!pond?._saving,
        onChange: (v) => save({ [k]: v }, '已保存：' + label + (v ? ' 开' : ' 关')),
      })
      const N = (k, label, min, max, hint) => e(NumberField, {
        label, value: cfg[k], min, max, hint,
        disabled: !!pond?._saving,
        onCommit: (v) => patch({ [k]: v }, '已保存：' + label),
      })
      const Tx = (k, label, placeholder, hint, rows) => e(TextField, {
        label, value: Array.isArray(cfg[k]) ? cfg[k].join(rows ? '\n' : ', ') : (cfg[k] ?? ''),
        placeholder, hint, rows,
        disabled: !!pond?._saving,
        onCommit: (v) => patch({ [k]: v }, '已保存：' + label),
      })

      let body = null
      if (sheet === 'patrol') {
        body = e('div', null,
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '巡检节奏'),
            e('div', { className: 'xg-togglegrid' }, T('autoRun', '自动巡检', '按间隔自己翻开发现页或关键词；默认关')),
            e('div', { className: 'xg-numgrid' },
              N('autoEveryMinutes', '每两轮之间隔多久（分钟）', 5, 1440),
              N('runsPerDay', '每天最多跑几轮', 0, 48, '0 = 不限制'),
              N('pickPerRound', '每轮最多留几条', 1, 10),
            ),
            Tx('keywords', '盯着的关键词', '留空 = 翻发现页；多个词用逗号或换行隔开', '写入后按回车或点别处保存。留空时，巡检用发现页。'),
            e(SelectField, {
              label: '挑中的笔记要不要同时记进 memory.jsonl', value: cfg.rememberTo ?? 'file',
              options: [{ value: 'file', label: '要，留给工具查' }, { value: 'none', label: '不要，只写进当天日记' }],
              disabled: !!pond?._saving, onCommit: (v) => patch({ rememberTo: v }, '已保存：记忆落盘方式'),
            }),
          ),
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '模型陪你读'),
            e('p', { className: 'xg-hint', style: { marginTop: -4, marginBottom: 10 } }, '当前线路：', modelStatus.found ? `${modelStatus.provider}/${modelStatus.model}（${modelStatus.source || '?'}）` : '没找到可用线路', modelStatus.routeError ? '；' + modelStatus.routeError : ''),
            e('div', { className: 'xg-togglegrid' },
              T('modelOn', '允许巡检查阅时用模型', '关着时下面的智能开关不起作用'),
              T('smartPick', '按口味挑笔记', '只改挑选顺序；模型出错会回退到按赞数'),
              T('valueNote', '给留下的笔记写一句价值', '不超过约 40 字'),
            ),
            e('div', { className: 'xg-pad', style: { marginTop: 12, background: 'var(--xg-well)' } },
              e(SelectField, {
                label: '模型线路', value: cfg.modelProvider ?? 'auto', options: providerOptions,
                disabled: !!pond?._saving, onCommit: (v) => patch({ modelProvider: v }, '线路已切到：' + v),
              }),
              !isAuto ? e('div', { className: 'xg-field' },
                e('label', { className: 'xg-label' }, '本地保管的 API Key', e('small', null, '只写不回显')),
                e('div', { className: 'xg-inline', style: { marginTop: 0 } },
                  e('input', { className: 'xg-input', type: 'password', autoComplete: 'off', placeholder: 'sk-… 留空就不动它', value: apiKey, onChange: (ev) => setApiKey(ev.target.value) }),
                  e('button', { type: 'button', className: 'xg-btn', disabled: !apiKey.trim(), onClick: async () => { try { await patch({ modelApiKey: apiKey.trim() }, '密钥已收好，不回显'); setApiKey('') } catch { /* 吐司已说 */ } } }, '收下密钥'),
                  e('button', { type: 'button', className: 'xg-btn danger', onClick: () => save({ clearModelKey: true }, '本地密钥已抹掉') }, '抹掉密钥'),
                ),
              ) : e('div', { className: 'xg-hint', style: { marginTop: 2 } }, '自动线路借用 DSH 自己的模型线路与 ~/.dsh/.env，不在本插件里存手动密钥。'),
              e('div', { className: 'xg-twocol' },
                Tx('modelProfile', 'DSH profile 名', '留空 = 自动探测', '一般留空即可。'),
                Tx('modelName', '模型名', '留空 = 线路的默认模型'),
              ),
              (cfg.modelProvider === 'custom' || cfg.modelProvider === 'qwen' || cfg.modelProvider === 'zhipu') ? e('div', { className: 'xg-twocol' },
                Tx('modelBaseUrl', '接口地址（自定义线路）', 'https://…', '只有自定义线路需要。'),
                Tx('modelKeyEnv', '密钥环境变量名（自定义线路）', '例如 MY_LLM_KEY', '如果密钥放在环境变量而不是上面，就写变量名。'),
              ) : null,
              e('div', { className: 'xg-twocol' },
                N('modelTimeoutSec', '等模型回话的超时（秒）', 5, 120),
                e('div', { className: 'xg-field', style: { display: 'flex', alignItems: 'flex-end' } },
                  e('button', { type: 'button', className: 'xg-btn', onClick: testModel }, '试一下线路'),
                ),
              ),
              Tx('modelTaste', '这只肥鱼的口味', '喜欢什么、不想看什么…', '挑读与价值判断时作为参考；留空用内置口味。', 3),
            ),
          ),
        )
      } else if (sheet === 'writes') {
        body = e('div', null,
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '写闸门'),
            e('p', { className: 'xg-hint', style: { marginTop: -5, marginBottom: 9 } }, '关着写总闸时，所有会改变线上状态的动作都拒绝。开了写总闸也只是允许，单次还要关闭试跑并确认。'),
            e('div', { className: 'xg-togglegrid' },
              T('allowWrites', '写总闸', '允许真实写；默认关', 'alert'),
              T('dryRunDefault', '发布默认先试跑', '默认开；关掉后发布页默认是真发', 'safe'),
            ),
            e('div', { className: 'xg-numgrid' },
              N('postPerDay', '每天最多真实发几篇', 0, 50, '0 = 不限制'),
              N('riskCooldownMinutes', '碰到风控后歇多久（分钟）', 1, 1440),
            ),
            risk.cooling
              ? e('div', { className: 'xg-msg', style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                  e('span', null, `现在在风控冷却里，到 ${risk.until || '?'}。${risk.reason || ''} 读还能读，写会先停下。`),
                  e('button', { type: 'button', className: 'xg-btn small', onClick: async () => { try { await postJson(API + '/risk/clear', {}); toast('ok', '已解除冷却'); reload?.() } catch (ex) { toast('bad', String(ex?.message ?? ex)) } } }, '手动解除'),
                )
              : e('div', { className: 'xg-hint' }, '现在没有风控冷却。'),
          ),
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '互动开关与每日额度'),
            e('p', { className: 'xg-hint', style: { marginTop: -5, marginBottom: 9 } }, '三个开关默认全关。每次点赞、收藏、评论都以页面状态真正变化才计入额度。'),
            e('div', { className: 'xg-togglegrid' },
              T('likeOn', '允许点赞'),
              T('favOn', '允许收藏'),
              T('commentOn', '允许评论'),
            ),
            e('div', { className: 'xg-numgrid' },
              N('likePerDay', '每天最多点赞几次', 0, 200, '0 = 不限制'),
              N('favPerDay', '每天最多收藏几次', 0, 200, '0 = 不限制'),
              N('commentPerDay', '每天最多评论几次', 0, 200, '0 = 不限制'),
            ),
            e('div', { className: 'xg-hint' }, '当前面板里的「赞 · 试跑 / 收藏 · 试跑」始终只是试跑，不受这里开关影响。'),
          ),
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '读写速度的上限'),
            e('div', { className: 'xg-numgrid' },
              N('readPerMinute', '每分钟最多读几页', 1, 120),
              N('writePerMinute', '每分钟最多写几次', 1, 30),
            ),
            e('div', { className: 'xg-hint' }, '这两项是给真实浏览器动作踩刹车的，不是跑分。慢一点更稳。'),
          ),
        )
      } else if (sheet === 'watch') {
        body = e('div', null,
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '歇一歇'),
            e('div', { className: 'xg-togglegrid' },
              T('autoPaused', '总闸：暂停所有自动动作', '只停自动巡检与唤醒；你自己点的按钮仍然能动', 'alert'),
            ),
            e('div', { className: 'xg-twocol' },
              Tx('quietHours', '每天的静默时段', '例如 09:00-12:00', '格式 HH:MM-HH:MM；留空 = 不设静默；支持跨午夜。现在默认 09:00–12:00。'),
              Tx('timezone', '静默按哪个时区算', 'Asia/Shanghai', 'IANA 时区名，例如 Asia/Shanghai、UTC。'),
            ),
          ),
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '做好之后，去告诉负责的那个会话'),
            e('p', { className: 'xg-hint', style: { marginTop: -4, marginBottom: 9 } }, `队列里待说 ${wake.pending ?? 0} 条 · 上次开口 ${wake.lastWakeAt || '还没有'}${wake.lastError ? ' · 出错：' + wake.lastError : ''}`),
            e('div', { className: 'xg-togglegrid' },
              T('wakeOn', '打开唤醒', '要先在下面绑好负责会话'),
              T('wakePaused', '只暂停投递', '先攒着，不往会话里送'),
            ),
            e(SelectField, {
              label: '负责会话', value: cfg.wakeSessionId ?? '',
              options: [{ value: '', label: sessions === null ? '（读不到会话列表）' : '（先选一个会话）' }, ...(sessions || []).map((s) => ({ value: s.sessionId, label: (s.title || s.sessionId) + (s.running ? ' · 正在忙' : '') }))],
              hint: '只认 session-… 格式的会话号。选完即保存。',
              disabled: !!pond?._saving, onCommit: (v) => patch({ wakeSessionId: v }, v ? '负责会话已绑定' : '已解绑负责会话'),
            }),
            e('div', { className: 'xg-inline', style: { marginBottom: 12 } }, e('button', { type: 'button', className: 'xg-btn', onClick: testWake }, '发一条测试唤醒')),
            e('div', { className: 'xg-label' }, '什么消息值得叫醒你'),
            e('div', { className: 'xg-kinds' },
              [['publish', '发布结果'], ['patrol', '巡检新发现']].map(([k, label]) => {
                const list = Array.isArray(cfg.wakeTypes) ? cfg.wakeTypes : []
                const on = list.includes(k)
                return e('button', {
                  key: k, type: 'button', className: 'xg-kindbtn' + (on ? ' on' : ''), 'aria-pressed': on,
                  onClick: () => save({ wakeTypes: on ? list.filter((x) => x !== k) : [...list, k] }, '唤醒类型已更新'),
                }, label)
              }),
            ),
            e('div', { className: 'xg-numgrid' },
              N('wakeIntervalSec', '隔几秒看一次队列', 20, 300),
              N('wakeMaxItems', '每次最多说几条', 1, 10),
              N('wakeMinGapSec', '两次之间至少隔几秒', 0, 3600, '0 = 不额外间隔'),
              N('wakeMaxPerHour', '一小时最多叫几次', 0, 999, '0 = 不限制'),
            ),
            e('div', { className: 'xg-hint' }, '评论与通知源现在拿不到，唤醒只接这两类。'),
          ),
        )
      } else if (sheet === 'link') {
        body = e('div', null,
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '账号与专用浏览器'),
            e('div', { className: 'xg-hint', style: { marginTop: -4, marginBottom: 10 } },
              account.unknown
                ? (channel.up ? '通道已起，登录态还不知道：' + (account.reason || '') : (account.reason || '通道还没起。第一次读写时才会打开专用 Edge。'))
                : account.login ? '已登录。登录态只在专用 Edge 档案里，插件不保存明文 cookie。' : '还没登录：' + (account.reason || ''),
              '　端口 ' + (channel.port ?? cfg.cdpPort ?? '9347') + '。',
            ),
            e('div', { className: 'xg-inline', style: { marginTop: 0 } },
              e('button', { type: 'button', className: 'xg-btn amber', disabled: loginBusy, onClick: startQr }, loginBusy ? '出码中…' : (qr ? '换一张码' : '扫码登录')),
              e('button', { type: 'button', className: 'xg-btn', disabled: loginBusy, onClick: openLogin }, '只打开登录页'),
              e('button', { type: 'button', className: 'xg-btn', disabled: loginBusy, onClick: checkLogin }, '检查登录态'),
            ),
            qr ? e('div', { className: 'xg-qr' }, e('img', { src: qr, alt: '小红书扫码登录二维码' })) : null,
            loginMsg ? e('div', { className: loginBad ? 'xg-msg bad' : 'xg-msg' }, loginMsg) : null,
            e('div', { className: 'xg-hint' }, '扫码、短信验证码或密码都由你自己在手机/专用窗口完成；助手不代填。二维码只来自专用 Edge 里的登录页截图。'),
          ),
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '通道参数'),
            e('div', { className: 'xg-twocol' },
              N('cdpPort', '专用 Edge 的调试端口', 1024, 65535, '改了之后要重启插件/重开通道才换过去。'),
              e('div', { className: 'xg-field', style: { display: 'flex', alignItems: 'flex-end' } },
                Tx('signServiceUrl', '外部签名服务（可选）', 'https://…/sign', '没有就留空，默认走专用 Edge 页面里签名。'),
              ),
            ),
            Tx('imageRoots', '允许发布图片的额外目录', '每行一个绝对路径', '默认只允许插件数据目录里的图。其它目录写在这里，每行一个；只收普通文件，拒符号链接。', 3),
          ),
        )
      } else {
        const notImpl = pond?.notImplemented || {}
        body = e('div', null,
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '数据在哪'),
            e('div', { className: 'xg-datacard' },
              'settings.json · notes.json（手记）· out/（每天日记）· digest/（月报归档）· posts.json（投递回执）· history.json（只用于判重，面板不展示）· memory.jsonl · run-log.jsonl · edge-profile/。', e('br'),
              '都在本机插件数据目录：$DSH_HOME/dsh-xhs-perch（~/.dsh/dsh-xhs-perch）。不在 npm 包里，升级不丢。',
            ),
            e('p', { className: 'xg-hint' }, '版本 ' + (pond?.version ?? '?') + ' · 还没接入：视频笔记（' + (notImpl.videoNote ?? '未接入') + '）。'),
          ),
          e('div', { className: 'xg-group' },
            e('h3', { className: 'xg-grouptitle' }, '接口台账（如实标注）'),
            ledger.length === 0
              ? e('div', { className: 'xg-hint' }, '没有可列出的接口。')
              : ledger.map((l, i) => e('div', { key: i, className: 'xg-ledgerrow' },
                  e('span', { className: 'xg-ledgerstat' }, String(l.status || '').toUpperCase()),
                  e('span', { className: 'xg-ledgername' }, l.name || ''),
                  e('code', { className: 'xg-code' }, l.api || ''),
                  e('span', { className: 'xg-ledgeraccess' }, l.access || ''),
                )),
          ),
        )
      }

      return e('div', null,
        e('div', { className: 'xg-pagehead' },
          e('div', null,
            e('p', { className: 'xg-kicker' }, 'CONTROLS'),
            e('h2', { className: 'xg-h2' }, '设置'),
            e('p', { className: 'xg-lede' }, '改完立刻作用在本机，不用重启。带开关的就在左边值守栏，细的参数分在下面五格里。'),
          ),
        ),
        e('div', { className: 'xg-subnav', role: 'tablist', 'aria-label': '设置分类' },
          SETTINGS_SHEETS.map(([k, label]) =>
            e('button', { key: k, type: 'button', role: 'tab', 'aria-selected': sheet === k, className: 'xg-subbtn' + (sheet === k ? ' on' : ''), onClick: () => setSheet(k) }, label),
          ),
        ),
        e('div', { className: 'xg-pad xg-settingsbody' }, body),
      )
    }

    // ── 案头本体 ─────────────────────────────────────────────────────────────
    function Desk() {
      const [tab, setTab] = useState('diary')
      const [pond, setPond] = useState(null)
      const [loading, setLoading] = useState(true)
      const [loadErr, setLoadErr] = useState('')
      const [toastMsg, setToastMsg] = useState(null)
      const [patrolIssue, setPatrolIssue] = useState(null)
      const [running, setRunning] = useState(false)
      const [saving, setSaving] = useState(false)
      const toastTimer = useRef(null)
      const mounted = useRef(true)

      useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false; if (toastTimer.current) clearTimeout(toastTimer.current) }
      }, [])

      const toast = useCallback((tone, text) => {
        setToastMsg({ tone: tone === 'bad' ? 'bad' : 'ok', text: String(text ?? '') })
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => { if (mounted.current) setToastMsg(null) }, 5200)
      }, [])

      const loadPond = useCallback(async (quiet) => {
        if (!quiet) setLoading(true)
        try {
          const r = await getJson(API + '/state')
          if (!mounted.current) return
          setPond(r); setLoadErr('')
        } catch (ex) {
          if (mounted.current) setLoadErr(String(ex?.message ?? ex))
        } finally {
          if (mounted.current) setLoading(false)
        }
      }, [])

      useEffect(() => {
        loadPond(false)
        const timer = setInterval(() => { loadPond(true) }, 60000)
        return () => clearInterval(timer)
      }, [loadPond])

      const patchSettings = useCallback(async (p, msg) => {
        setSaving(true)
        try {
          const next = await postJson(API + '/settings', p)
          if (mounted.current) {
            setPond((prev) => (prev ? { ...prev, config: { ...prev.config, ...next } } : prev))
          }
          if (msg) toast('ok', msg)
          await loadPond(true)
          return next
        } catch (ex) {
          toast('bad', String(ex?.message ?? ex))
          throw ex
        } finally { if (mounted.current) setSaving(false) }
      }, [loadPond, toast])

      const runPatrol = async () => {
        if (running) return
        setRunning(true)
        try {
          const r = await postJson(API + '/patrol', {})
          const detail = r.message || '这一轮翻完了。'
          const problems = Array.isArray(r.errors) ? r.errors.map(String) : []
          const failed = r.ok === false || r.diaryOk === false || r.digestOk === false || problems.length > 0
          if (failed) {
            setPatrolIssue({ detail, problems })
            toast('bad', detail + (problems.length ? '：' + problems.join('；') : '：有一步没写成，详情留在页面上。'))
          } else {
            setPatrolIssue(null)
            toast('ok', detail)
            setTab('diary')
          }
          try { await loadPond(true) } catch { /* loadPond 自己会记错误 */ }
        } catch (ex) {
          const why = String(ex?.message ?? ex)
          setPatrolIssue({ detail: '巡检请求没有正常返回', problems: [why] })
          toast('bad', why)
        } finally { if (mounted.current) setRunning(false) }
      }

      const cfg = pond?.config || {}
      const account = pond?.account || {}
      const channel = pond?.channel || {}
      const risk = pond?.risk || {}
      const runlog = Array.isArray(pond?.runlog) ? pond.runlog : []
      const lastPatrol = runlog.find((x) => x && x.type === 'patrol')
      const savingOrBusy = saving || running

      if (!pond && loading) {
        return e('div', { className: 'xg' }, e('div', { className: 'xg-frame' }, e('div', { className: 'xg-wait' }, '正在把案头翻开…')))
      }
      if (!pond && loadErr) {
        return e('div', { className: 'xg' },
          e('div', { className: 'xg-frame' },
            e('div', { className: 'xg-fail' },
              e('h3', null, '案头没翻开'),
              e('p', null, loadErr),
              e('button', { type: 'button', className: 'xg-btn amber', onClick: () => loadPond(false) }, '再试一次'),
            ),
          ),
        )
      }

      const stamp = (label, tone, key) => e('span', { key, className: 'xg-stamp ' + (tone || '') }, e('i', { 'aria-hidden': true }), label)
      const stamps = [
        stamp(account.unknown ? (channel.up ? '登录态未知' : '通道未启动') : account.login ? '已登录' : '未登录', account.login ? 'ok' : account.unknown ? '' : 'bad', 'login'),
        stamp(channel.up ? '通道在线' : '通道待命', channel.up ? 'ok' : '', 'chan'),
        stamp(cfg.autoPaused === true ? '自动已暂停' : cfg.autoRun === true ? '自动巡检开' : '自动巡检关', cfg.autoPaused === true ? 'warm' : cfg.autoRun === true ? 'ok' : '', 'auto'),
        cfg.quietHours ? stamp('静默 ' + cfg.quietHours, '', 'quiet') : null,
        loadErr ? stamp('刷新失败', 'bad', 'err') : null,
      ]

      const flag = (k, label, hint, tone) => {
        const onRaw = cfg[k]
        const on = k === 'dryRunDefault' ? onRaw !== false : onRaw === true
        return e(Flag, {
          key: k, label, hint, tone, on, disabled: savingOrBusy,
          onToggle: async (v) => {
            try { await patchSettings({ [k]: v }) } catch { /* 吐司已说 */ }
          },
        })
      }

      let sheet = null
      if (tab === 'diary') sheet = e(DiaryView, { pond, reload: () => loadPond(true) })
      else if (tab === 'notes') sheet = e(NotesView, { toast })
      else if (tab === 'discover') sheet = e(DiscoverView, { toast, config: pond?.config || {} })
      else if (tab === 'publish') sheet = e(PublishView, { pond, reload: () => loadPond(true), toast })
      else if (tab === 'settings') sheet = e(SettingsView, { pond: saving ? { ...pond, _saving: true } : pond, reload: () => loadPond(true), patch: patchSettings, toast })

      return e('div', { className: 'xg' },
        e('div', { className: 'xg-frame' },
          e('header', { className: 'xg-mast' },
            e('div', { className: 'xg-brand' },
              e('div', { className: 'xg-seal', 'aria-hidden': true }, '魚'),
              e('div', null,
                e('p', { className: 'xg-kicker' }, 'XIAOHONGSHU · FIELD NOTES'),
                e('h1', { className: 'xg-title' }, '肥鱼刷小红书'),
                e('p', { className: 'xg-tagline' }, '把想看的留下，把写下的收好'),
              ),
            ),
            e('div', { className: 'xg-stamps', 'aria-label': '状态' }, stamps),
          ),
          e('div', { className: 'xg-main' },
            e('aside', { className: 'xg-aside' },
              e('div', { className: 'xg-indexlabel' }, 'INDEX · 目录'),
              e('nav', { className: 'xg-nav', 'aria-label': '案头目录' },
                [['diary', '01', '日记'], ['notes', '02', '手记'], ['discover', '03', '逛逛'], ['publish', '04', '发布'], ['settings', '05', '设置']].map(([k, no, label]) =>
                  e('button', {
                    key: k, type: 'button', className: 'xg-navbtn' + (tab === k ? ' on' : ''), 'aria-current': tab === k ? 'page' : undefined,
                    onClick: () => setTab(k),
                  }, e('span', { className: 'xg-navno' }, no), e('span', { className: 'xg-navname' }, label)),
                ),
              ),
              e('div', { className: 'xg-rail' },
                e('div', { className: 'xg-indexlabel' }, 'WATCH · 值守'),
                flag('autoRun', '自动巡检', '按设置里的间隔自己巡一轮'),
                flag('autoPaused', '暂停自动', '总闸：停掉全部自动动作', 'alert'),
                flag('allowWrites', '写总闸', '允许会改动线上内容的动作', 'alert'),
                flag('dryRunDefault', '默认试跑', '发布页默认只在本机演练', 'safe'),
                flag('wakeOn', '唤醒', '把新发现说给负责的会话'),
                e('button', { type: 'button', className: 'xg-run', disabled: savingOrBusy, onClick: runPatrol },
                  e('span', { className: 'xg-runflower', 'aria-hidden': true }, running ? '…' : '›'),
                  running ? '正在翻一轮…' : '跑一轮 · 巡检',
                ),
                e('button', { type: 'button', className: 'xg-quietbtn', onClick: () => loadPond(true) }, '刷新状态'),
                e('div', { className: 'xg-lastrun' },
                  lastPatrol ? e('span', null, '上次巡检 ', e('b', null, stampText(lastPatrol.ts)), ' · ', e('b', null, lastPatrol.summary || '')) : '还没跑过巡检',
                ),
              ),
            ),
            e('main', { className: 'xg-content' },
              patrolIssue
                ? e('div', { className: 'xg-err', role: 'alert', style: { marginBottom: 14 } },
                    e('b', null, patrolIssue.detail),
                    patrolIssue.problems.map((x, i) => e('div', { key: i }, '· ' + x)),
                    e('button', { type: 'button', className: 'xg-btn small', onClick: () => setPatrolIssue(null) }, '知道了'),
                  )
                : null,
              sheet,
            ),
          ),
        ),
        risk.cooling && tab !== 'settings'
          ? e('div', { className: 'xg-toast bad', style: { bottom: 76 }, role: 'alert' }, '风控冷却中（到 ' + (risk.until || '?') + '）：' + (risk.reason || '') + '。读还能读，写会先停下。')
          : null,
        toastMsg
          ? e('div', { className: 'xg-toast ' + toastMsg.tone, role: 'status', title: '点一下收起', onClick: () => setToastMsg(null) }, toastMsg.text)
          : null,
      )
    }

    // 侧栏图标：自己的一枚小鱼印，不用旧面板的图。
    function DeskIcon(props) {
      const size = (props && props.size) || 20
      return e('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, style: { display: 'block' } },
        e('rect', { x: 1.5, y: 1.5, width: 21, height: 21, rx: 5, fill: '#201607' }),
        e('rect', { x: 1.5, y: 1.5, width: 21, height: 21, rx: 5, stroke: '#e3a75a', strokeWidth: 1.2 }),
        e('path', { d: 'M4.8 13.9c2.3-3.9 4.2-3.9 6.4-.4 1.9 3 3.6 3.4 6.1-.6', stroke: '#e3a75a', strokeWidth: 1.8, strokeLinecap: 'round' }),
        e('circle', { cx: 16.9, cy: 8.1, r: 1.35, fill: '#e3a75a' }),
      )
    }

    return {
      // 仅供离线解析回归测试；不注册为宿主能力。
      __test: { parseDiary },
      inject: ['slots'],
      apply(ctx) {
        const STYLE_ID = 'dsh-xhs-perch-desk-css'
        let style = document.getElementById(STYLE_ID)
        if (!style) {
          style = document.createElement('style')
          style.id = STYLE_ID
          style.setAttribute('data-plugin-css', 'dsh-xhs-perch')
          document.head.appendChild(style)
        }
        // 热更新：节点在就换内容，避免旧样式配新组件。
        if (style.textContent !== CSS) style.textContent = CSS
        ctx.effect(() => () => { const old = document.getElementById(STYLE_ID); if (old) old.remove() }, 'dsh-xhs-perch: 案头样式')

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) {
          console.warn('[dsh-xhs-perch] 拿不到 slots 服务，面板未注册')
          return
        }
        slots.inject('sidebar.panellist', () =>
          slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 87, label: '肥鱼刷小红书' },
            () => e(DeskIcon, { size: 20 }),
          ),
        )
        slots.inject('main', () =>
          slots.register({ name: 'main', key: PANEL_ID }, () => e(Desk)),
        )
      },
    }
  },
})
