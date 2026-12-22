// lib/dm.js — 小红书网页私信。只操作自己的账号；发送走真实页面输入+Enter，成功后必须用历史接口核对新增出站消息。
import { sleep } from './http.js'

const ORIGIN = 'https://edith.xiaohongshu.com'
const CHAT_ROOT = 'https://www.xiaohongshu.com/chat'
export const DM_TEXT_MAX = 500
export const DM_UID_RE = /^[A-Za-z0-9_-]{6,80}$/

export class DmError extends Error {
  constructor(message, code = 'ERR_DM', detail = null) { super(message); this.name = 'DmError'; this.code = code; if (detail !== null) this.detail = detail }
}

export function validateDmText(text) {
  const s = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (!s) throw new DmError('私信内容不能为空', 'ERR_DM_TEXT')
  if (s.length > DM_TEXT_MAX) throw new DmError(`私信超长：${s.length} 字，上限 ${DM_TEXT_MAX} 字（已拒绝，不截断）`, 'ERR_DM_TEXT')
  return s
}

export function validateDmRecipient(userId) {
  const s = String(userId ?? '').trim()
  if (!DM_UID_RE.test(s)) throw new DmError('收件人 userId 格式不合法（应为小红书用户 ID，不是昵称）', 'ERR_DM_RECIPIENT')
  return s
}

export async function dmFetch(cdp, page, url) {
  if (!String(url).startsWith(ORIGIN + '/api/')) throw new DmError('拒绝访问非小红书 API 地址', 'ERR_DM_FETCH')
  const expr = `(async()=>{try{const r=await fetch(${JSON.stringify(url)},{credentials:'include'});const t=await r.text();let j=null;try{j=JSON.parse(t)}catch(e){}return JSON.stringify({status:r.status,json:j,text:j?undefined:t.slice(0,300)})}catch(e){return JSON.stringify({error:String(e&&e.message||e)})}})()`
  let raw
  try { raw = await cdp.eval(page, expr) } catch (e) { throw new DmError('读取小红书私信接口失败：' + String(e?.message ?? e), 'ERR_DM_FETCH') }
  let r; try { r = JSON.parse(raw) } catch { throw new DmError('私信接口返回无法解析', 'ERR_DM_FETCH') }
  if (r.error) throw new DmError('私信接口请求失败：' + r.error, 'ERR_DM_FETCH')
  if (r.status !== 200 || !r.json) throw new DmError(`私信接口 HTTP ${r.status}，返回非 JSON`, 'ERR_DM_FETCH')
  if (r.json.code !== 0 || r.json.success === false) throw new DmError('私信接口拒绝：' + String(r.json.msg || r.json.message || r.json.code || '未知错误'), 'ERR_DM_API')
  return r.json
}

async function ensureChatPage(cdp, openUid = '') {
  let pages = await cdp.pages()
  let page = (pages || []).find((p) => p.type === 'page' && String(p.url || '').includes('www.xiaohongshu.com/chat'))
  if (!page && openUid) page = await cdp.openPage(`${CHAT_ROOT}?openUid=${encodeURIComponent(openUid)}`)
  if (!page) page = (pages || []).find((p) => p.type === 'page' && String(p.url || '').includes('www.xiaohongshu.com'))
  if (!page) page = await cdp.openPage(CHAT_ROOT)
  await cdp.connect(page)
  if (openUid) {
    const url = `${CHAT_ROOT}?openUid=${encodeURIComponent(openUid)}`
    if (!String(page.url || '').includes(`openUid=${openUid}`)) await cdp.navigate(page, url)
  }
  return page
}

export async function dmMe(cdp) {
  const page = await ensureChatPage(cdp)
  // 私有接口有签名校验，直接 fetch 会 406/被挂起；从已加载的只读账号状态取身份，不读 cookie。
  const raw = await cdp.eval(page, `(()=>{try{const r=window.__INITIAL_STATE__?.user?.userInfo;const u=r?._value??r?.value??r??{};return JSON.stringify({id:String(u.userId||u.user_id||''),nickname:String(u.nickname||u.nickName||''),guest:u.guest===true})}catch(e){return '{}'}})()`)
  const d = JSON.parse(raw)
  if (!d.id || d.guest) throw new DmError('无法确认当前登录账号的 user_id，拒绝私信操作', 'ERR_DM_IDENTITY')
  return { userId: d.id, nickname: d.nickname || '', via: 'dom' }
}

export function normalizeDmHistory(json, selfId = '') {
  const d = json?.data || {}
  const raw = []
  for (const k of ['out_message_list', 'in_message_list', 'messages', 'message_list', 'records', 'list']) if (Array.isArray(d[k])) raw.push(...d[k])
  const seen = new Set(); const out = []
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const id = String(m.id || m.msg_id || m.message_id || m.uuid || '')
    if (seen.has(id)) continue; seen.add(id)
    let text = ''
    if (typeof m.content === 'string') {
      try { const c = JSON.parse(m.content); text = typeof c === 'string' ? c : String(c?.content ?? c?.text ?? c?.title ?? '') } catch { text = m.content }
    } else if (m.content && typeof m.content === 'object') text = String(m.content.content ?? m.content.text ?? '')
    if (!text) text = String(m.front_chain || m.text || m.message || m.body || '')
    const time = m.created_at || m.create_time || m.time || m.timestamp || m.send_time || m.updated_at || 0
    const senderId = String(m.sender_id || m.senderId || m.from_user_id || m.from || '')
    const receiverId = String(m.receiver_id || m.receiverId || m.to_user_id || m.to || '')
    out.push({ id, text, senderId, receiverId, time, direction: selfId && senderId === selfId && receiverId === selfId ? 'self' : selfId && senderId === selfId ? 'out' : 'in', revoked: m.revoked === true || m.is_revoked === true })
  }
  return out.sort((a, b) => Number(a.time) - Number(b.time))
}

export async function listDms(cdp, { limit = 20, me = null } = {}) {
  const page = await ensureChatPage(cdp)
  const self = me || await dmMe(cdp)
  const n = Math.max(1, Math.min(100, Number(limit) || 20))
  // 读取真实页面已渲染的会话条目；发送确认只用页面消息的 data-message-id 与出站方向，不碰 cookie。
  const raw = await cdp.eval(page, `JSON.stringify([...document.querySelectorAll('.xhs-im-conv-item')].slice(0,${n}).map(e=>({userId:String(e.getAttribute('data-conv-id')||''),kind:String(e.getAttribute('data-conv-kind')||''),nickname:String(e.querySelector('.xhs-im-conv-item__name')?.innerText||'').trim(),timeText:String(e.querySelector('.xhs-im-conv-item__time')?.innerText||'').trim(),lastMessage:String(e.querySelector('.xhs-im-conv-item__summary-text')?.innerText||'').trim()})))`)
  const items = JSON.parse(raw).filter((x) => x.userId)
  return { ok: true, self, total: items.length, items, via: 'dom', unverified: true }
}

export async function readDms(cdp, { userId = '', limit = 30, me = null } = {}) {
  const to = validateDmRecipient(userId)
  const page = await ensureChatPage(cdp)
  const self = me || await dmMe(cdp)
  const n = Math.max(1, Math.min(100, Number(limit) || 30))
  const st = await dmUiState(cdp, page)
  if (st.openUid !== to) throw new DmError('聊天标签当前打开的不是目标收件人，未读取历史', 'ERR_DM_NOT_TARGET', st)
  const raw = await cdp.eval(page, `JSON.stringify([...document.querySelectorAll('.xhs-im-msg-list .chat-item')].map((e,i)=>{const text=[...e.querySelectorAll('.xhs-im-bubble__text')].map(x=>String(x.innerText||'').trim()).join('\\n');const right=!!e.querySelector('.chat-item__content--right');return {id:String(e.getAttribute('data-message-id')||''),text,right,index:i}}))`)
  const rows = JSON.parse(raw)
  const messages = rows.filter((r) => r.id && r.text).map((r) => ({ id: r.id, text: r.text, senderId: r.right ? self.userId : to, receiverId: r.right ? to : self.userId, time: r.index, direction: r.right ? 'out' : 'in', revoked: /消息已撤回|撤回了一条消息/.test(r.text) }))
  return { ok: true, withUserId: to, self, total: messages.length, messages: messages.slice(-n), via: 'dom', unverified: true }
}

const probeExpr = `JSON.stringify((()=>{const vis=e=>{if(!e)return false;const r=e.getBoundingClientRect();const c=getComputedStyle(e);return r.width>0&&r.height>0&&c.display!=='none'&&c.visibility!=='hidden'};const h=document.querySelector('.xhs-im-chat-window__header-name');const eds=[...document.querySelectorAll('.xhs-im-input-bar-editor')];const ed=eds.find(vis)||null;return {url:location.href,header:h?String(h.innerText||h.textContent||'').trim():'',editorCount:eds.length,editorVisible:!!ed,text:ed?String(ed.innerText||ed.textContent||'').trim():''};})())`

export async function dmUiState(cdp, page) {
  let raw; try { raw = await cdp.eval(page, probeExpr) } catch (e) { throw new DmError('读取私信页面状态失败：' + String(e?.message ?? e), 'ERR_DM_UI') }
  let s; try { s = JSON.parse(raw) } catch { throw new DmError('私信页面状态无法解析', 'ERR_DM_UI') }
  let open = ''; try { open = new URL(s.url).searchParams.get('openUid') || '' } catch { /* ignore */ }
  return { ...s, openUid: open }
}

export async function sendDm({ cdp, toUserId, text, expectedSelfId = '', expectedName = '', confirmSent = null, timeoutMs = 15000, pollMs = 500 } = {}) {
  const to = validateDmRecipient(toUserId)
  const body = validateDmText(text)
  const me = await dmMe(cdp)
  if (expectedSelfId && expectedSelfId !== me.userId) throw new DmError('当前登录账号与预期发件账号不一致，拒绝发送', 'ERR_DM_IDENTITY')
  const page = await ensureChatPage(cdp, to)
  // 刚导航后等会话标题和编辑框出现，绝不能把上一页的输入框误作目标。
  let st = null; const started = Date.now()
  for (;;) {
    st = await dmUiState(cdp, page)
    if (st.openUid === to && st.header && st.editorVisible && st.editorCount === 1) break
    if (Date.now() - started > 18000) throw new DmError(`私信会话未就绪或收件人未绑定：openUid=${st.openUid || '-'}，header=${st.header || '-'}，editorVisible=${st.editorVisible}`, 'ERR_DM_NOT_READY', st)
    await sleep(500)
  }
  const list = await listDms(cdp, { me, limit: 100 }).catch(() => ({ items: [] }))
  const known = list.items.find((x) => x.userId === to)
  const wantName = String(expectedName || known?.nickname || '').trim()
  if (known && expectedName && known.nickname !== expectedName) throw new DmError('收件人昵称与会话列表不一致，拒绝发送', 'ERR_DM_RECIPIENT')
  if (wantName && st.header !== wantName) throw new DmError(`当前聊天标题「${st.header}」与预期收件人「${wantName}」不一致，拒绝发送`, 'ERR_DM_RECIPIENT', st)
  if (st.text) throw new DmError('目标会话输入框里已有草稿：为避免覆盖/混发，拒绝自动发送', 'ERR_DM_DRAFT_NOT_EMPTY', st)
  const before = await readDms(cdp, { userId: to, limit: 100, me })
  const beforeIds = new Set(before.messages.map((m) => m.id))
  const inserted = await cdp.eval(page, `(()=>{const el=document.querySelector('.xhs-im-input-bar-editor');if(!el)return 'no-editor';el.focus();const s=getSelection();const r=document.createRange();r.selectNodeContents(el);s.removeAllRanges();s.addRange(r);document.execCommand('insertText',false,${JSON.stringify(body)});return String(el.innerText||el.textContent||'').trim()})()`)
  if (inserted !== body) throw new DmError('私信文字未完整写入输入框，未发送', 'ERR_DM_TYPE', { inserted })
  await sleep(700)
  st = await dmUiState(cdp, page)
  if (st.openUid !== to || (wantName && st.header !== wantName) || st.text !== body) throw new DmError('提交前复核失败（会话/标题/正文不一致），未发送', 'ERR_DM_VERIFY_BEFORE', st)
  if (typeof confirmSent === 'function' && !(await confirmSent({ to, body, st }))) throw new DmError('confirmSent 未批准，未发送', 'ERR_DM_CONFIRM')
  const dispatched = await cdp.eval(page, `(()=>{const el=document.querySelector('.xhs-im-input-bar-editor');if(!el)return 'no-editor';const o={key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true,composed:true};el.dispatchEvent(new KeyboardEvent('keydown',o));el.dispatchEvent(new KeyboardEvent('keypress',o));el.dispatchEvent(new KeyboardEvent('keyup',o));return 'sent'})()`)
  if (dispatched !== 'sent') { const e = new DmError('回车动作未成功派发，发送状态未知，请人工核对；不要自动重发。', 'ERR_RESULT_UNKNOWN'); e.status = 'unknown'; e.submitted = false; throw e }
  // 从动作派发后只能查证；任何异常一律 unknown，调用方须阻断同样的重发。
  let lastErr = ''
  const sentAt = Date.now()
  while (Date.now() - sentAt < timeoutMs) {
    await sleep(pollMs)
    try {
      const after = await readDms(cdp, { userId: to, limit: 100, me })
      const hit = after.messages.find((m) => !beforeIds.has(m.id) && m.text === body && m.senderId === me.userId && m.receiverId === to)
      if (hit) return { ok: true, status: 'confirmed_changed', confirmed: true, submitted: true, recipient: { userId: to, nickname: st.header }, self: me, message: hit, beforeCount: before.messages.length, afterCount: after.messages.length, note: '历史接口已出现新增出站消息，确认发送成功。' }
    } catch (e) { lastErr = String(e?.message ?? e) }
  }
  const cleared = await dmUiState(cdp, page).then((s) => s.text === '').catch(() => null)
  return { ok: false, status: 'unknown', confirmed: false, submitted: true, recipient: { userId: to, nickname: st.header }, self: me, editorCleared: cleared, error: lastErr || '发送后历史接口未观察到新增消息', note: '结果未知：消息可能已发出。请到小红书消息页人工核对；不要自动重发。' }
}
