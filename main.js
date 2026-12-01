// Electron에서 필요한 도구 두 개를 가져온다
// app: 앱 전체의 생명주기 관리 (켜기/끄기)
// BrowserWindow: 창을 만드는 도구
const { app, BrowserWindow, ipcMain, Menu, MenuItem, dialog, shell, screen, powerMonitor, systemPreferences, desktopCapturer } = require('electron')
const { execFile, exec, spawn } = require('child_process')
const path = require('path')
const fs = require('fs')
const os = require('os')
const CLAUDE_BIN = path.join(os.homedir(), '.local', 'bin', 'claude')   // 맥에 깔린 Claude Code (구독)
const https = require('https')
const { createOverlay: createFocusPile } = require('./focus-pile/main-overlay')
const R = require('./rules')   // 시간·순서·이름 읽기 공통 규칙 (화면도 같은 파일을 씀)
const subj = (x) => R.canonSubject(str(x, 60))   // 닷 자료의 과목 이름 → 기준 과목 이름 (읽어 들일 때 한 번)
// 등록한 IPC 처리기를 main 안에서도 다시 부를 수 있게 모아 둠 (두기 채팅의 [웅] 실행용)
const HANDLERS = {}
{ const h = ipcMain.handle.bind(ipcMain); ipcMain.handle = (ch, fn) => { HANDLERS[ch] = fn; return h(ch, fn) } }
let focusPile = null


// ── 설정 및 메일박스 상태 ──────────────────────────────
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json')
// 개발용 테스트: DUGI_TEST_DIR=<폴더>로 실행하면 우편함(<폴더>/mailbox)과 기록 파일을 그 폴더로 — 실제 Drive 우편함·기록은 안 건드림 (설치본엔 영향 없음)
const TEST_DIR = !app.isPackaged && process.env.DUGI_TEST_DIR ? process.env.DUGI_TEST_DIR : ''
const STATE_PATH  = TEST_DIR ? path.join(TEST_DIR, 'mailbox-state.json') : path.join(app.getPath('userData'), 'mailbox-state.json')

function loadConfig() {
  let c = {}
  try { c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) } catch {}
  if (TEST_DIR) c.mailboxFolder = path.join(TEST_DIR, 'mailbox')
  return c
}
function saveConfig(c) {
  if (TEST_DIR) { const real = (() => { try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) } catch { return {} } })(); c = { ...c, mailboxFolder: real.mailboxFolder } }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2))
  refreshSubjects(c)
}
// 기준 과목 목록 = 열품타 과목 + 시험 설정 과목, 별칭 = 설정 subjectAliases (예: { "NLP": "자연어처리" })
function refreshSubjects(c = loadConfig()) { R.setSubjects([...(c.yptSubjectNames || []), ...Object.keys(c.examSubjects || {})], c.subjectAliases || {}) }
refreshSubjects()
ipcMain.handle('subject-rules', () => { const c = loadConfig(); return { known: [...(c.yptSubjectNames || []), ...Object.keys(c.examSubjects || {})], aliases: c.subjectAliases || {} } })   // 화면도 같은 기준으로

// ── 상태 파일(mailbox-state.json) 저장은 여기 한 곳에서만 ──
// · 읽은 뒤 다른 곳이 먼저 저장했으면(오래된 사본) 통째로 덮어쓰지 않고, 내가 바꾼 칸만 최신 상태 위에 얹음 (두 단계 깊이: planDone·studyRecords 같은 칸은 항목별로)
// · 임시 파일에 쓴 뒤 바꿔 끼움 → 저장 중 꺼져도 파일이 반쯤 쓰이지 않음. 6시간마다 .bak 백업
// · 파일이 깨졌으면 백업에서 읽고, 백업도 깨졌으면 저장을 멈춤 (빈 상태로 덮어써서 기록이 지워지는 일 방지)
const EMPTY_STATE = () => ({ seen: {}, completed: [], snoozed: {} })
const stateBase = new WeakMap()   // 읽은 객체 → { ver: 읽을 때 저장 번호, raw: 읽은 글 }
let stateVer = 0, stateBroken = false
function loadState() {
  let raw = null, s = null
  try { raw = fs.readFileSync(STATE_PATH, 'utf8') } catch {}
  if (raw != null) { try { s = JSON.parse(raw) } catch {} }
  if (raw != null && !s) {
    try { raw = fs.readFileSync(STATE_PATH + '.bak', 'utf8'); s = JSON.parse(raw); console.error('상태 파일이 깨져서 백업에서 읽음') } catch { s = null }
    if (!s && !stateBroken) { stateBroken = true; console.error('상태 파일과 백업이 모두 깨짐 — 저장을 멈춤') }
  }
  if (!s || typeof s !== 'object') { s = EMPTY_STATE(); raw = null }
  stateBase.set(s, { ver: stateVer, raw })
  return s
}
const plainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
function mergeChanges(fresh, base, mine) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  for (const k of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    const bv = base[k], mv = mine[k]
    if (same(bv, mv)) continue   // 내가 안 바꾼 칸은 최신 그대로
    if (mv === undefined) { delete fresh[k]; continue }
    if (plainObj(bv) && plainObj(mv) && plainObj(fresh[k])) {
      for (const kk of new Set([...Object.keys(bv), ...Object.keys(mv)])) {
        if (same(bv[kk], mv[kk])) continue
        if (mv[kk] === undefined) delete fresh[k][kk]; else fresh[k][kk] = mv[kk]
      }
    } else fresh[k] = mv
  }
  return fresh
}
function saveState(s) {
  if (stateBroken) return
  const base = stateBase.get(s)
  let out = s
  if (base && base.ver !== stateVer) {   // 오래된 사본 → 바뀐 칸만 최신 위에
    let b = {}
    try { b = base.raw ? JSON.parse(base.raw) : {} } catch {}
    out = mergeChanges(loadState(), b, s)
  }
  const text = JSON.stringify(out, null, 2)
  try {
    let bakOld = true
    try { bakOld = Date.now() - fs.statSync(STATE_PATH + '.bak').mtimeMs > 6 * 3600e3 } catch {}
    if (bakOld && fs.existsSync(STATE_PATH)) { try { JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); fs.copyFileSync(STATE_PATH, STATE_PATH + '.bak') } catch {} }
    fs.writeFileSync(STATE_PATH + '.tmp', text)
    fs.renameSync(STATE_PATH + '.tmp', STATE_PATH)
  } catch (err) { console.error('상태 저장 실패:', err); return }
  stateVer++
  if (out === s) stateBase.set(s, { ver: stateVer, raw: text })   // 같은 객체를 이어서 고쳐 저장해도 됨
  else { stateBase.set(out, { ver: stateVer, raw: text }); stateBase.set(s, { ver: -1, raw: JSON.stringify(s) }) }   // 오래된 사본은 다음에도 바뀐 칸만 얹음
  if (typeof scheduleProgressFile === 'function') scheduleProgressFile()
}

// ── 메일박스 감시 ──────────────────────────────────────
let mainWin = null
let mailboxWatcher = null
let pollTimer = null

const PRIORITIES = new Set(['P1', 'P2', 'P3'])
const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const safeUrl = (u) => (/^https?:\/\//i.test(str(u, 2000)) ? str(u, 2000) : '')
const validDate = (v) => (v && !Number.isNaN(new Date(v).getTime()) ? v : null)

// 우편함 알림 한 건 → 화면에 쓸 모양으로 정리 (v1: 글 한 줄, v2: 우선순위·할 일·태그·출처·마감·링크)
function normalizeNotification(d) {
  if (!d || d.kind !== 'notification' || ![1, 2].includes(d.schemaVersion)) return null
  const notificationId = str(d.notificationId, 120), taskId = str(d.taskId, 120)
  if (!notificationId || !taskId) return null
  const title = str(d.title) || str(d.text, 500)
  if (!title) return null
  return {
    notificationId, taskId, test: d.test === true, type: ['recommendation', 'event'].includes(d.type) ? d.type : 'task',
    start: validDate(d.start), end: validDate(d.end), location: str(d.location, 80),
    priority: PRIORITIES.has(d.priority) ? d.priority : null,
    title, detail: str(d.detail, 500), tag: str(d.tag, 40), source: str(d.source, 40),
    dueAt: validDate(d.dueAt), url: safeUrl(d.url) || urlInText(d.text, d.detail, d.title), suggest: normalizeSuggest(d.suggest), ...planFields(d),
    createdAt: validDate(d.createdAt) || new Date(0).toISOString(), expiresAt: validDate(d.expiresAt)
  }
}
function urlInText(...xs) {
  for (const x of xs) {
    const m = typeof x === 'string' && x.match(/https?:\/\/[^\s"'<>)\]]+/)
    if (m) { const u = safeUrl(m[0].replace(/[.,!?~]+$/, '')); if (u) return u }
  }
  return ''
}
// 닷이 정한 시작 시각(suggestedStartAt)·예상 소요 시간(estimatedMinutes) — 줄에 직접 또는 suggest 안에
function planFields(d) {
  const sg = d.suggest && typeof d.suggest === 'object' ? d.suggest : {}
  const m = Math.round(Number(d.estimatedMinutes ?? sg.estimatedMinutes))
  return {
    suggestedStartAt: validDate(d.suggestedStartAt) || validDate(sg.suggestedStartAt),
    estimatedMinutes: Number.isFinite(m) && m > 0 && m <= 24 * 60 ? m : null
  }
}
// 닷의 제안: 넣을 곳(미리알림/캘린더)·제목·시각 (두기는 미리보기에 채워 넣기만 함). 시각 이름이 조금 달라도 받음
function normalizeSuggest(sg) {
  if (!sg || typeof sg !== 'object') return null
  return {
    type: sg.type === 'calendar' ? 'calendar' : 'reminder',
    title: str(sg.title, 200),
    remindAt: validDate(sg.suggestedStartAt) || validDate(sg.remindAt) || validDate(sg.at) || validDate(sg.time) || validDate(sg.start),
    end: validDate(sg.end),
    calendar: str(sg.calendar, 60)
  }
}

function checkInbox(inboxPath) {
  if (!mainWin) return
  const state = loadState()
  state.deferred = state.deferred || {}
  const now = new Date()
  let files
  try { files = fs.readdirSync(inboxPath) } catch { return }

  const byTask = new Map()
  for (const file of files) {
    if (!file.startsWith('notification--') || !file.endsWith('.json')) continue
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(inboxPath, file), 'utf8'))
      if (raw.expiresAt && new Date(raw.expiresAt) < now) continue
      const n = normalizeNotification(raw)
      if (!n) continue
      const added = (state.added || {})[n.taskId]
      if (added) {
        n.added = added
        // 미리알림에만 알리기로 했으면, 그 시각 ±15분에 온 같은 일 알림은 띄우지 않음 (겹침 방지)
        if (added.alsoNotify === false && added.dueAt && Math.abs(new Date(n.createdAt) - new Date(added.dueAt)) <= 15 * 60 * 1000) continue
      }
      if (state.completed.includes(n.taskId)) continue
      if ((state.dismissed || []).includes(n.taskId)) continue   // 관심 없음·버린 것
      if (state.snoozed[n.taskId] && new Date(state.snoozed[n.taskId]) > now) continue
      if (state.seen[n.notificationId]) continue
      if (state.deferred[n.notificationId] && new Date(state.deferred[n.notificationId]) > now) continue
      const prev = byTask.get(n.taskId)
      if (!prev || new Date(n.createdAt) > new Date(prev.createdAt)) byTask.set(n.taskId, n)   // 같은 할 일은 최신 하나만
    } catch { continue }
  }
  if (byTask.size > 0) sendToRenderer('mailbox-notifications', [...byTask.values()])
  checkBriefing(inboxPath)
  checkWeeklyDraft(inboxPath)
  checkWeeklyPlanArrival(inboxPath)
}

// ── 주간 계획 — 닷이 노션 초안을 만들면 일요일 밤(showAt)에 알려 주고, 확정본(weekly--)은 하루 계획 카드로 보여 줌 ──
// 두기는 노션에 로그인·수정하지 않음. 링크를 브라우저로 열기만 하고, 체크는 receipts(plan-done)로 닷에게 넘김
const PLAN_NOTION_DEFAULT = ''   // 계획표 노션 주소는 설정에서 (개인 링크라 코드에 안 넣음)
const WEEK_RE = /^\d{4}-W\d{2}$/
function notionUrl(u) {
  try { const x = new URL(str(u, 2000)); return x.protocol === 'https:' && /(^|\.)notion\.(so|site|com)$/.test(x.hostname) ? x.href : '' } catch { return '' }
}
function dotUrl(u) {
  try { const x = new URL(str(u, 2000)); return x.protocol === 'https:' && ['chatgpt.com', 'chat.openai.com'].includes(x.hostname) ? x.href : '' } catch { return '' }
}
function planSettings() {
  const c = loadConfig().plan || {}
  return { dotUrl: dotUrl(c.dotUrl), notionUrl: notionUrl(c.notionUrl) || PLAN_NOTION_DEFAULT }
}
function readWeeklyDraft(file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (d.kind !== 'weekly-draft' || d.schemaVersion !== 1 || !WEEK_RE.test(d.weekId || '')) return null
  return { weekId: d.weekId, weekStart: str(d.weekStart, 10), showAt: validDate(d.showAt) || new Date(0).toISOString(),
    notionUrl: notionUrl(d.notionUrl), dotUrl: dotUrl(d.dotUrl), text: str(d.text, 200), test: d.test === true }
}
function checkWeeklyDraft(inboxPath = inboxDir()) {
  if (!mainWin || !inboxPath) return
  let files
  try { files = fs.readdirSync(inboxPath).filter(f => f.startsWith('weekly-draft--') && f.endsWith('.json')) } catch { return }
  const state = loadState()
  const wd = state.weeklyDraft || {}
  const now = Date.now()
  for (const f of files.sort().reverse()) {
    let d
    try { d = readWeeklyDraft(path.join(inboxPath, f)) } catch { continue }
    if (!d || new Date(d.showAt).getTime() > now) continue
    const st = wd[d.weekId]
    if (st && (st.opened || (st.snoozeUntil && new Date(st.snoozeUntil).getTime() > now) || st.shownAt && !st.snoozeUntil)) continue
    wd[d.weekId] = { ...(st || {}), shownAt: new Date().toISOString(), snoozeUntil: null }
    state.weeklyDraft = wd
    saveState(state)
    sendToRenderer('weekly-draft', withPlanLinks(d))
    return
  }
}
function withPlanLinks(d) {
  const ps = planSettings()
  return { ...d, openNotion: d.notionUrl || ps.notionUrl, openDot: ps.dotUrl || d.dotUrl || '' }   // 닷 대화: 설정 링크 → 닷이 보낸 링크
}
setInterval(() => checkWeeklyDraft(), 60 * 1000)   // showAt(일요일 21시)이 지났는지 1분마다
ipcMain.handle('weekly-draft-open', (event, d) => {
  const notion = notionUrl(d && d.openNotion) || planSettings().notionUrl
  const dot = dotUrl(d && d.openDot)
  if (dot) shell.openExternal(dot)
  shell.openExternal(notion)
  if (d && WEEK_RE.test(d.weekId || '') && !d.preview) {
    const state = loadState()
    state.weeklyDraft = state.weeklyDraft || {}
    state.weeklyDraft[d.weekId] = { ...(state.weeklyDraft[d.weekId] || {}), opened: new Date().toISOString(), snoozeUntil: null }
    saveState(state)
  }
  return { ok: true, openedDot: !!dot }
})
ipcMain.on('weekly-draft-snooze', (event, { weekId, until }) => {
  if (!WEEK_RE.test(weekId || '') || !validDate(until)) return
  const state = loadState()
  state.weeklyDraft = state.weeklyDraft || {}
  state.weeklyDraft[weekId] = { ...(state.weeklyDraft[weekId] || {}), snoozeUntil: validDate(until) }
  saveState(state)
})
// 다시 열기 (우클릭 메뉴) — 가장 최근 초안
function reopenWeeklyDraft() {
  const dir = inboxDir()
  let files = []
  try { files = fs.readdirSync(dir).filter(f => f.startsWith('weekly-draft--') && f.endsWith('.json')).sort().reverse() } catch {}
  for (const f of files) {
    try { const d = readWeeklyDraft(path.join(dir, f)); if (d) { sendToRenderer('weekly-draft', withPlanLinks(d)); return } } catch {}
  }
  sendToRenderer('weekly-draft', withPlanLinks({ weekId: '', notionUrl: '', dotUrl: '', none: true }))
}

// 확정본: weekly--YYYY-Www.json → 날짜별 오전(12시 전)·낮(12–18시)·저녁(18시 이후)
const slotOf = R.slotOfTime   // 시간 규칙은 rules.js 한 곳
function posMin(v) { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 && n <= 24 * 60 ? n : null }
function normalizePlanDay(weekId, date, raw, done, test) {
  const out = { morning: [], afternoon: [], evening: [] }
  const mk = (x, kind, i, slot) => {
    const title = str(x && x.title, 200)
    if (!title) return null
    const id = str(x.id, 120) || `${date}-${slot}-${i}-${title.slice(0, 30)}`
    const nb = str(x.notionBlockId, 40).replace(/-/g, '')
    return { id, kind, title, tag: str(x.tag, 40), location: str(x.location, 80), detail: str(x.detail, 300), window: str(x.suggestedWindow, 60), slot, studyOk: x.studyOk === true,
      start: validDate(x.start), end: validDate(x.end), at: validDate(x.at),
      done: !!done[`${weekId}:${id}`], weekId, date, test, notionBlockId: /^[0-9a-f]{32}$/i.test(nb) ? nb : '',
      goalId: str(x.goalId, 60), subject: subj(x.subject) || (kind === 'task' ? R.subjectOfTitle(title) : ''), sequenceId: str(x.sequenceId, 60), seq: Number.isFinite(+x.seq) ? +x.seq : null,
      estimatedMinutes: posMin(x.estimatedMinutes), priority: ['P1', 'P2', 'P3'].includes(x.priority) ? x.priority : null,
      dueBy: /^\d{4}-\d{2}-\d{2}/.test(x.dueBy || '') ? String(x.dueBy).slice(0, 10) : '', dueKind: ['hard', 'target'].includes(x.dueKind) ? x.dueKind : '' }
  }
  ;(Array.isArray(raw.fixed) ? raw.fixed : []).forEach((x, i) => { const it = mk(x, 'fixed', i, 'f'); if (it && it.start) { it.slot = slotOf(it.start); out[it.slot].push(it) } })
  ;(Array.isArray(raw.deadlines) ? raw.deadlines : []).forEach((x, i) => { const it = mk(x, 'deadline', i, 'd'); if (it && it.at) { it.slot = slotOf(it.at); out[it.slot].push(it) } })
  for (const slot of ['morning', 'afternoon', 'evening']) {
    ;(Array.isArray(raw[slot]) ? raw[slot] : []).forEach((x, i) => { const it = mk(typeof x === 'string' ? { title: x } : x, 'task', i, slot); if (it) out[slot].push(it) })
  }
  const t = (x) => new Date(x.start || x.at).getTime()
  for (const slot of Object.keys(out)) {   // 시간 있는 것(고정·마감) 시간순 먼저, 할 일은 그 아래
    const timed = out[slot].filter(x => x.kind !== 'task').sort((a, b) => t(a) - t(b))
    out[slot] = [...timed, ...out[slot].filter(x => x.kind === 'task')]
  }
  return out
}
function readWeeklyPlan(raw, done) {
  if (!raw || raw.kind !== 'weekly-plan' || raw.schemaVersion !== 1 || !WEEK_RE.test(raw.weekId || '') || !raw.days || typeof raw.days !== 'object') return null
  const goals = (Array.isArray(raw.goals) ? raw.goals : []).map(g => ({ goalId: str(g && g.goalId, 60), subject: subj(g && g.subject), title: str(g && g.title, 80), targetDate: /^\d{4}-\d{2}-\d{2}$/.test(g && g.targetDate || '') ? g.targetDate : '' }))
    .filter(g => g.goalId && g.title && g.targetDate)
  return { weekId: raw.weekId, weekStart: str(raw.weekStart, 10), confirmedAt: validDate(raw.confirmedAt), notionUrl: notionUrl(raw.notionUrl), test: raw.test === true, days: raw.days, done, goals }
}
let planPreview = null   // 설정의 미리보기 (우편함엔 안 씀)
function findPlanFor(date) {
  const done = loadState().planDone || {}
  if (planPreview && planPreview.days[date]) return readWeeklyPlan(planPreview, done)
  const dir = inboxDir()
  let best = null
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith('weekly--') || !f.endsWith('.json')) continue
      try {
        const p = readWeeklyPlan(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), done)
        if (p && p.days[date] && (!best || R.isLater(p.confirmedAt, best.confirmedAt))) best = p
      } catch {}
    }
  } catch {}
  return best
}
// 닷 새 주간 계획(weekly--)이 왔을 때 내가 옮긴 일정과 맞추기 — 완료 기록은 계획과 따로라 영향 없음
//  · 새 계획이 그 할 일을 원래 자리 그대로 두면: 내가 옮긴 것 유지
//  · 새 계획이 내가 옮긴 자리에 두면: 닷이 반영함 → 옮긴 기록 정리
//  · 새 계획이 다른 자리에 두고, 내가 옮긴 게 그 계획보다 먼저면: 닷이 보고 다시 짠 것 → 계획대로
//  · 내가 옮긴 게 더 최신인데 새 계획과 다르면: 충돌 → 하루 계획 카드에서 확인받기 (그 전까진 내가 옮긴 대로)
function planPosOf(p, id) {
  for (const [date, day] of Object.entries(p.days || {})) {
    for (const slot of ['morning', 'afternoon', 'evening']) if ((day[slot] || []).some(x => x && x.id === id)) return { date, slot }
    for (const x of [...(day.fixed || []), ...(day.deadlines || [])]) if (x && x.id === id && (x.start || x.at)) return { date, slot: slotOf(x.start || x.at) }
  }
  return null
}
function reconcileMoves() {
  const st = loadState(), moves = st.planMoves || {}, conflicts = []
  let changed = false
  for (const [key, m] of Object.entries(moves)) {
    const weekId = key.slice(0, key.indexOf(':')), id = key.slice(key.indexOf(':') + 1)
    let p = null
    try { p = readWeeklyPlan(JSON.parse(fs.readFileSync(path.join(inboxDir(), `weekly--${weekId}.json`), 'utf8')), {}) } catch {}
    if (!p || !p.confirmedAt || (m.basePlan && m.basePlan === p.confirmedAt)) continue
    const pos = planPosOf(p, id)
    if (!pos) continue
    const atFrom = pos.date === m.from && (!m.fromSlot || pos.slot === m.fromSlot)
    if (atFrom) continue
    if ((pos.date === m.to && pos.slot === m.slot) || (m.movedAt && Date.parse(m.movedAt) < Date.parse(p.confirmedAt))) { delete moves[key]; changed = true; continue }
    conflicts.push({ key, title: (m.item && m.item.title) || id, plan: pos, mine: { date: m.to, slot: m.slot }, confirmedAt: p.confirmedAt })
  }
  if (changed) saveState(st)
  return conflicts
}
ipcMain.handle('plan-conflict', (event, { key, keep }) => {
  const conflicts = reconcileMoves(), c = conflicts.find(x => x.key === key)
  if (!c) return { ok: false }
  const st = loadState(), m = (st.planMoves || {})[key]
  if (!m) return { ok: false }
  if (keep === 'plan') { delete st.planMoves[key]; saveState(st); writePlanReceipt('plan-conflict', m.item, { keep: 'plan', plan: c.plan, mine: c.mine }) }
  else { m.basePlan = c.confirmedAt; saveState(st); writePlanReceipt('plan-conflict', m.item, { keep: 'mine', plan: c.plan, mine: c.mine, note: '내가 옮긴 자리를 유지해. 다음 계획에 반영해 줘' }) }
  return { ok: true }
})
ipcMain.handle('plan-day', async (event, date) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return { ok: false }
  const conflicts = reconcileMoves()
  const p = findPlanFor(date)
  if (!p) {   // 그날 계획표가 없어도 옮겨 온 할 일·지난날 남은 일은 보여 줌
    const moved = movedInto(date)
    const leftovers = date === localDate() ? await planLeftovers(date) : []
    const dpOnly = dayPlanFor(date)
    if (!moved.length && !leftovers.length && !dpOnly) return { ok: true, date, plan: null }
    await syncNotionChecks(moved)
    resolvePlan(date, moved, dpOnly)
    const slots = { morning: [], afternoon: [], evening: [] }
    for (const it of moved) slots[it.slot].push(it)
    finalizeSlots(slots)
    return { ok: true, date, plan: { next: date === localDate() ? nextStudy(date) : null, weekId: '', slots, leftovers, conflicts, notion: null, preview: false, dayplan: resolvedDayPlan(date), subjects: subjectSummary(date), goals: [] } }
  }
  const preview = !!(planPreview && planPreview.weekId === p.weekId && planPreview.days[date])
  const done = preview ? Object.fromEntries(Object.keys(planPreview._done || {}).map(k => [`${p.weekId}:${k}`, true])) : p.done
  const slots = normalizePlanDay(p.weekId, date, p.days[date] || {}, done, p.test)
  const moved = preview ? [] : movedInto(date)
  let notion = null
  if (!preview) notion = await syncNotionChecks([...Object.values(slots).flat(), ...moved])
  if (!preview) resolvePlan(date, [...Object.values(slots).flat(), ...moved], dayPlanFor(date))
  applyPlanStatus(slots, date)
  for (const it of moved) (slots[it.slot] || slots.morning).push(it)   // 다른 날에서 옮겨 온 일정
  if (!preview) finalizeSlots(slots)
  for (const it of Object.values(slots).flat()) if (it.kind === 'task') { const r = remainingMin(it); it.minutes = r || null; it.progress = ((loadState().planProgress || {})[`${it.weekId}:${it.id}`] || {}).progress || '' }
  const leftovers = !preview && date === localDate() ? await planLeftovers(date) : []
  const goals = preview ? [] : goalStatus(localDate()).filter(g => date <= g.targetDate)
  const dayplan = preview ? null : resolvedDayPlan(date)   // 닷 하루 계획 할 일의 완료도 같은 판정기로
  const next = !preview && date === localDate() ? nextStudy(date) : null
  return { ok: true, date, plan: { next, weekId: p.weekId, notionUrl: p.notionUrl, test: p.test, preview, slots, notion, leftovers, conflicts: preview ? [] : conflicts, goals, studySlots: studySlotsOf(p, date), dayplan, subjects: preview ? [] : subjectSummary(date) } }
})
// 지난날·이동 상태: 옮긴 건 원래 날짜에 "12/3으로 이동", 지난 날의 할 일은 미완료, 수업·근로는 지난 일정, 마감은 마감 지남
function md(date) { const [, m, d] = date.split('-').map(Number); return `${m}/${d}` }
function applyPlanStatus(slots, date) {
  const moves = loadState().planMoves || {}
  const today = localDate(), now = Date.now()
  for (const it of Object.values(slots).flat()) {
    const mv = moves[`${it.weekId}:${it.id}`]
    if (mv && mv.from === date && mv.to !== date) { it.status = 'moved'; it.movedTo = md(mv.to); continue }
    if (mv && mv.to === date) { it.relocate = mv.slot; if (mv.window != null) it.window = mv.window; if (mv.start) { it.start = mv.start; it.end = mv.end || null } if (mv.at) it.at = mv.at }
    if (it.done) continue
    if (it.kind === 'fixed') { if (date < today || (it.end && new Date(it.end).getTime() < now)) it.status = 'past' }
    else if (it.kind === 'deadline') { if (new Date(it.at).getTime() < now) it.status = 'overdue' }
    else if (date < today) it.status = 'missed'
  }
}
// 지운 것 빼기 · 같은 날 칸을 바꾼 것 옮기기 · 시간 있는 것 먼저 정렬
function finalizeSlots(slots) {
  const st0 = loadState(), del = { ...(st0.planDeleted || {}), ...(st0.planUnassigned || {}) }   // 미배정도 하루 목록에선 빠짐
  const all = Object.entries(slots).flatMap(([k, arr]) => arr.map(it => [k, it]))
  for (const k of Object.keys(slots)) slots[k] = []
  for (const [k, it] of all) {
    if (del[`${it.weekId}:${it.id}`]) continue
    const rn = (st0.planRenames || {})[`${it.weekId}:${it.id}`]
    if (rn) it.title = rn
    const slot = it.relocate || k
    delete it.relocate
    it.slot = slot
    slots[slot].push(it)
  }
  const t = (x) => new Date(x.start || x.at).getTime()
  for (const k of Object.keys(slots)) {
    const timed = slots[k].filter(x => x.kind !== 'task').sort((a, b) => t(a) - t(b))
    slots[k] = [...timed, ...slots[k].filter(x => x.kind === 'task')]
  }
}
function movedInto(date) {
  const st = loadState(), moves = st.planMoves || {}, done = st.planDone || {}
  return Object.entries(moves).filter(([, m]) => m.to === date && m.from !== date).map(([k, m]) => ({
    ...m.item, subject: subj(m.item.subject) || R.subjectOfTitle(m.item.title), slot: m.slot, window: m.window || '', start: m.start || m.item.start || null, end: m.end || m.item.end || null, at: m.at || m.item.at || null,
    movedFrom: md(m.from), done: !!done[k], status: null }))
}
// 오늘 기준 지난 7일의 못 한 할 일 (자동으로 옮기지 않음 — 골라서 옮김). 수업·근로·마감은 제외
function leftoverItems(today) {
  const out = []
  const moves = loadState().planMoves || {}
  for (let k = 7; k >= 1; k--) {
    const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() - k)
    const date = localDate(d)
    const p = findPlanFor(date)
    const slots = p ? normalizePlanDay(p.weekId, date, p.days[date] || {}, p.done, p.test) : {}
    const moved = movedInto(date).filter(it => it.kind === 'task')   // 그날로 옮겨 놓고 못 한 일도 남은 일
    const items = [...Object.values(slots).flat(), ...moved]
    if (!items.length) continue
    resolvePlan(date, items, dayPlanFor(date))
    for (const it of items) {
      const mv = moves[`${it.weekId}:${it.id}`]
      if (it.kind !== 'task' || it.done || it.superseded || (mv && mv.to !== date) || (loadState().planDeleted || {})[`${it.weekId}:${it.id}`] || (loadState().planUnassigned || {})[`${it.weekId}:${it.id}`]) continue
      out.push({ ...it, title: it.restTitle || it.title, fromLabel: md(date), unassigned: true })   // 일부만 했으면 남은 번호만
    }
  }
  const cover = planCover(today)   // 오늘부터 닷 계획(주간·하루)이 이미 그 번호를 잡아 뒀으면 미배정 아님
  return out.filter(it => !coveredBy(it, cover))
}
// 지난 7일의 못 한 할 일 = '미배정' (자동으로 다른 날에 안 넣음 — 닷이 다음 계획에 넣으면 사라짐)
async function planLeftovers(today) {
  const out = leftoverItems(today)
  if (out.length) await syncNotionChecks(out)   // 노션에서 이미 체크한 건 빼기
  if (out.length) resolvePlan(today, out, null)
  return out.filter(it => !it.done)
}
// 오늘(from)부터 7일 안 계획이 잡아 둔 번호: '과목|강의' → Set(번호)
function planCover(from) {
  const cover = new Map()
  const put = (it) => { const ref = stepRef(it); if (!ref) return; const k = `${ref.sid}|${ref.unit}`; if (!cover.has(k)) cover.set(k, new Set()); for (const n of ref.nums) cover.get(k).add(n) }
  for (let k = 0; k <= 7; k++) {
    const d = new Date(from + 'T00:00:00'); d.setDate(d.getDate() + k)
    const date = localDate(d)
    for (const it of Object.values(daySlots(date).slots).flat()) if (it.kind === 'task' && it.status !== 'moved') put(it)
    const dp = dayPlanFor(date)
    if (dp) for (const sl of Object.values(dp.slots || {})) for (const it of [...(sl.must || []), ...(sl.extra || [])]) put(it)
  }
  return cover
}
function coveredBy(it, cover) {
  const ref = stepRef(it)
  if (!ref) return false
  const got = cover.get(`${ref.sid}|${ref.unit}`)
  return !!got && (it.restNums && it.restNums.length ? it.restNums : ref.nums).every(n => got.has(n))
}
// 옮기기: 두기에 저장하고 receipts(plan-move)로 닷에게 — 노션 블록 위치는 닷이 옮김
ipcMain.handle('plan-move', (event, it) => {
  if (!it || !WEEK_RE.test(it.weekId || '') || typeof it.id !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(it.to || '') || !['morning', 'afternoon', 'evening'].includes(it.slot)) return { ok: false }
  const state = loadState()
  state.planMoves = state.planMoves || {}
  const key = `${it.weekId}:${it.id}`
  const from = state.planMoves[key]?.from || it.date
  const kind = ['fixed', 'deadline'].includes(it.kind) ? it.kind : 'task'
  const prevMove = state.planMoves[key]
  state.planMoves[key] = { from, fromSlot: prevMove ? prevMove.fromSlot : (it.fromSlot || ''), to: it.to, slot: it.slot, window: kind === 'task' ? str(it.window, 60) : null, movedAt: new Date().toISOString(),
    basePlan: (findPlanFor(from) || {}).confirmedAt || null, reason: str(it.reason, 20) || null,
    start: kind === 'fixed' ? validDate(it.newStart) : null, end: kind === 'fixed' ? validDate(it.newEnd) : null, at: kind === 'deadline' ? validDate(it.newAt) : null,
    item: { id: it.id, weekId: it.weekId, kind, title: str(it.title, 200), detail: str(it.detail, 300), tag: str(it.tag, 40), location: str(it.location, 80),
      start: it.start || null, end: it.end || null, at: it.at || null, notionBlockId: it.notionBlockId || '', date: from, test: !!it.test,
      goalId: str(it.goalId, 60), subject: str(it.subject, 60), sequenceId: str(it.sequenceId, 60), seq: Number.isFinite(+it.seq) && it.seq !== null ? +it.seq : null,
      estimatedMinutes: posMin(it.estimatedMinutes), priority: it.priority || null, dueBy: it.dueBy || '', dueKind: it.dueKind || '' } }
  saveState(state)
  const config = loadConfig()
  if (config.mailboxFolder) {
    const dir = path.join(config.mailboxFolder, 'receipts')
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const receiptId = `move-${it.weekId}-${String(it.id).replace(/[^\w-]/g, '_').slice(0, 60)}-${Date.now()}`
    const r = { schemaVersion: 1, kind: 'receipt', receiptId, action: 'plan-move', weekId: it.weekId, planItemId: it.id, title: str(it.title, 200),
      kind, from: { date: from, slot: it.fromSlot || '' }, to: { date: it.to, slot: it.slot }, suggestedWindow: kind === 'task' ? (str(it.window, 60) || null) : null,
      start: state.planMoves[key].start, end: state.planMoves[key].end, at: state.planMoves[key].at,
      notionBlockId: it.notionBlockId || null, reason: str(it.reason, 20) || null, test: !!it.test, actedAt: new Date().toISOString() }
    const fp = path.join(dir, `receipt--${receiptId}.json`)
    try { fs.writeFileSync(fp + '.tmp', JSON.stringify(r, null, 2)); fs.renameSync(fp + '.tmp', fp) } catch (err) { console.error('이동 영수증 실패:', err) }
  }
  return { ok: true }
})

// 하루 일정(옮김·삭제 반영, 노션 확인 없이) — 밤 마무리·지금 할 일 계산용
function studySlotsOf(p, date) {
  const raw = p && p.days[date] && p.days[date].studySlots
  const out = {}
  if (raw && typeof raw === 'object') for (const k of ['morning', 'afternoon', 'evening']) {
    const v = raw[k]; const m = v && posMin(v.minutes)
    if (m) out[k] = { minutes: m, reserve: v.reserve === true }
  }
  return out
}
// 할 일의 남은 분: 진행 기록(멈출 때 고른 것) → 닷의 예상 분
function remainingMin(it) {
  const pr = (loadState().planProgress || {})[`${it.weekId}:${it.id}`]
  if (pr && Number.isFinite(pr.remainingMinutes)) return pr.remainingMinutes
  return it.estimatedMinutes || 0
}
// 목표별 여유: (목표일까지 남은 할 일 분) − (그 할 일이 놓인 남은 공부 칸 분). 칸을 여러 목표가 나눠 쓰면 예상 분 비율로 나눔
function goalStatus(today) {
  const st = loadState(), del = st.planDeleted || {}
  const now = new Date(), nowH = now.getHours() + now.getMinutes() / 60
  const plans = new Map()
  const result = []
  const goals = []
  for (let k = -7; k <= 7; k++) {   // 이번 주 계획들에서 목표 모으기
    const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k)
    const p = findPlanFor(localDate(d))
    if (p && !plans.has(p.weekId)) { plans.set(p.weekId, p); for (const g of p.goals || []) if (!goals.some(x => x.goalId === g.goalId)) goals.push({ ...g, weekId: p.weekId }) }
  }
  for (const g of goals) {
    if (g.targetDate < today) continue
    let need = 0, cap = 0, items = 0
    for (let k = -7; ; k++) {
      const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k)
      const date = localDate(d)
      if (date > g.targetDate) break
      const { plan, slots } = daySlots(date)
      const ss = studySlotsOf(plan, date)
      for (const [slot, arr] of Object.entries(slots)) {
        const mine = arr.filter(it => it.kind === 'task' && it.goalId === g.goalId && it.status !== 'moved' && !del[`${it.weekId}:${it.id}`])
        const open = mine.filter(it => !it.done)
        items += mine.length
        need += open.reduce((a, it) => a + remainingMin(it), 0)
        if (date < today || !ss[slot] || ss[slot].reserve || !open.length) continue
        // 칸 남은 분 (오늘 지나간 칸은 0, 지금 칸은 남은 시간 비율)
        const [h0, h1] = SLOT_HOURS[slot]
        let m = ss[slot].minutes
        if (date === today) { if (nowH >= h1) m = 0; else if (nowH > h0) m = Math.round(m * (h1 - nowH) / (h1 - h0)) }
        const all = arr.filter(it => it.kind === 'task' && !it.done && it.status !== 'moved')
        const tot = all.reduce((a, it) => a + (remainingMin(it) || 1), 0)
        const mineM = open.reduce((a, it) => a + (remainingMin(it) || 1), 0)
        cap += tot ? Math.round(m * mineM / tot) : 0
      }
    }
    if (!items) continue
    result.push({ goalId: g.goalId, title: g.title, targetDate: g.targetDate, needMin: need, capMin: cap, shortMin: Math.max(0, need - cap) })
  }
  return result
}
function daySlots(date) {
  const p = findPlanFor(date)
  const slots = p ? normalizePlanDay(p.weekId, date, p.days[date] || {}, p.done, p.test) : { morning: [], afternoon: [], evening: [] }
  const moved = movedInto(date)
  resolvePlan(date, [...Object.values(slots).flat(), ...moved], dayPlanFor(date))
  if (p) applyPlanStatus(slots, date)
  for (const it of moved) (slots[it.slot] || slots.morning).push(it)
  finalizeSlots(slots)
  return { plan: p, slots }
}
// "09:15~11:00" → 분
function windowMinutes(w) {
  const short = String(w || '').match(/(\d{1,3})\s*~\s*(\d{1,3})\s*분/)   // "근로 중 10~15분" → 15분
  if (short) return Math.min(180, +short[2])
  const m = String(w || '').match(/(\d{1,2}):(\d{2})\s*~\s*(\d{1,2}):(\d{2})/)
  if (!m) return 0
  const d = (+m[3] * 60 + +m[4]) - (+m[1] * 60 + +m[2])
  return d > 0 && d <= 6 * 60 ? d : 0
}
function windowRange(date, w) {
  const m = String(w || '').match(/(\d{1,2}):(\d{2})\s*~\s*(\d{1,2}):(\d{2})/)
  if (!m) return null
  const base = new Date(date + 'T00:00:00').getTime()
  return [base + (+m[1] * 60 + +m[2]) * 60000, base + (+m[3] * 60 + +m[4]) * 60000]
}
const SLOT_HOURS = R.STUDY_HOURS   // 공부에 쓰는 시간 (rules.js)
// 못 한 일을 옮길 자리 찾기: 내일부터 6일, 원래 칸 종류 먼저 → 다른 칸. 고정 일정·이미 정한 할 일 시간과 안 겹치는 빈 시간(앞뒤 10분 여유)
const { stepKeyOf, stepAfter } = R   // 같은 과목 진도 순서 비교 (rules.js)
const SLOT_SEQ = ['morning', 'afternoon', 'evening']
function proposeMoves(today, items) {
  const busyByDay = new Map()
  const busyOf = (date) => {
    if (busyByDay.has(date)) return busyByDay.get(date)
    const { slots } = daySlots(date)
    const busy = []
    for (const it of Object.values(slots).flat()) {
      if (it.status === 'moved') continue
      if (it.kind === 'fixed' && it.start) busy.push([new Date(it.start).getTime(), new Date(it.end || it.start).getTime() + (it.end ? 0 : 3600000)])
      else if (it.kind === 'task') { const r = windowRange(date, it.window); if (r) busy.push(r) }
    }
    busyByDay.set(date, busy)
    return busy
  }
  const fmt = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
  const out = []
  for (const it of items) {
    const need = (windowMinutes(it.window) || 60) * 60000
    const order = [it.slot, ...['morning', 'afternoon', 'evening'].filter(x => x !== it.slot)]
    // 같은 과목 뒤 단계(예: 6번 뒤의 7~8번)가 있는 첫 칸보다 늦게 놓지 않음
    const me = stepKeyOf(it.title, it.subject)
    let limit = null
    for (let k = 1; k <= 6 && me && !limit; k++) {
      const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k)
      const date = localDate(d), { slots } = daySlots(date)
      for (const sl of SLOT_SEQ) if (!limit && (slots[sl] || []).some(x => x.kind === 'task' && x.id !== it.id && x.status !== 'moved' && stepAfter(me, stepKeyOf(x.title, x.subject)))) limit = { date, i: SLOT_SEQ.indexOf(sl) }
    }
    let found = null
    for (let pass = 0; pass < 2 && !found; pass++)
    for (let k = 1; k <= 6 && !found; k++) {
      const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k)
      const date = localDate(d)
      const busy = busyOf(date)
      for (const slot of order) {
        if (pass === 0 && limit && (date > limit.date || (date === limit.date && SLOT_SEQ.indexOf(slot) > limit.i))) continue
        const base = d.getTime()
        let t = base + SLOT_HOURS[slot][0] * 3600000
        const end = base + SLOT_HOURS[slot][1] * 3600000
        const gap = 10 * 60000
        const sorted = busy.filter(([a, b]) => b > t && a < end).sort((x, y) => x[0] - y[0])
        for (const [a, b] of [...sorted, [end + gap, end + gap]]) {
          if (a - gap - t >= need) break
          t = Math.max(t, b + gap)
        }
        t = Math.ceil(t / (5 * 60000)) * 5 * 60000   // 5분 단위
        if (t + need <= end) {
          found = { to: date, slot, window: `${fmt(t)}~${fmt(t + need)}` }
          busy.push([t, t + need])
          break
        }
      }
    }
    out.push({ item: it, ...(found || { to: null }) })
  }
  return out
}
// ── ④ 밤 변경안: 밀린 일 중 목표 영향이 큰 것 하나 → 같은 진도 묶음을 순서대로 다음 칸부터 채움 (누르기 전엔 안 바꿈) ──
const SLOT_ORDER = { morning: 0, afternoon: 1, evening: 2 }
function slotKey(date, slot) { return `${date}#${SLOT_ORDER[slot]}` }
function reflowProposal(today) {
  const st = loadState(), del = st.planDeleted || {}, una = st.planUnassigned || {}, prog = st.planProgress || {}
  const goals = goalStatus(today)
  if (!goals.length) return null
  const gById = Object.fromEntries(goals.map(g => [g.goalId, g]))
  // 오늘까지(지난 7일 포함) 못 한, 목표 걸린 할 일 후보
  const cands = []
  for (let k = -7; k <= 0; k++) {
    const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k)
    const date = localDate(d)
    for (const it of Object.values(daySlots(date).slots).flat()) {
      if (it.kind !== 'task' || it.done || it.status === 'moved' || !it.goalId || !gById[it.goalId]) continue
      const key = `${it.weekId}:${it.id}`
      if (del[key] || una[key]) continue
      cands.push({ ...it, at: date, remaining: remainingMin(it) || it.estimatedMinutes || 30, pushes: (prog[key] || {}).pushes || 0 })
    }
  }
  if (!cands.length) return null
  // 영향 큰 순: 목표 부족분 → 목표일 가까움 → 우선순위 → 진도 앞
  const pr = (p) => ({ P1: 0, P2: 1, P3: 2 }[p] ?? 3)
  cands.sort((a, b) => (gById[b.goalId].shortMin - gById[a.goalId].shortMin) || gById[a.goalId].targetDate.localeCompare(gById[b.goalId].targetDate) || (pr(a.priority) - pr(b.priority)) || ((a.seq ?? 0) - (b.seq ?? 0)))
  const x = cands[0], g = gById[x.goalId]
  const others = cands.length - 1
  // 내일부터 목표일+7일까지, 이 묶음(같은 sequenceId, 없으면 같은 목표)의 할 일과 칸
  const sameGroup = (it) => it.kind === 'task' && !it.done && it.status !== 'moved' && !del[`${it.weekId}:${it.id}`] && !una[`${it.weekId}:${it.id}`] &&
    (x.sequenceId ? it.sequenceId === x.sequenceId : it.goalId === x.goalId)
  const slotsList = []   // [{date, slot, cap, items}]
  const reserves = []
  const lastDate = (() => { const d = new Date(g.targetDate + 'T00:00:00'); d.setDate(d.getDate() + 7); return localDate(d) })()
  for (let k = 1; ; k++) {
    const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k)
    const date = localDate(d)
    if (date > lastDate) break
    const { plan, slots } = daySlots(date)
    const ss = studySlotsOf(plan, date)
    for (const slot of ['morning', 'afternoon', 'evening']) {
      const mine = (slots[slot] || []).filter(sameGroup)
      if (ss[slot] && ss[slot].reserve && date <= g.targetDate) {
        const used = (slots[slot] || []).filter(it => it.kind === 'task' && !it.done && it.status !== 'moved').reduce((a, it) => a + (remainingMin(it) || 0), 0)
        if (ss[slot].minutes - used > 0) reserves.push({ date, slot, cap: ss[slot].minutes - used, cap0: ss[slot].minutes - used, reserve: true, items: [] })
      }
      if (!mine.length) continue
      // 이 묶음이 이 칸에서 쓰기로 한 분 = 원래 놓인 할 일들의 분 (다른 과목 몫은 그대로)
      const cap = mine.reduce((a, it) => a + (remainingMin(it) || it.estimatedMinutes || 30), 0)
      slotsList.push({ date, slot, cap, items: mine.map(it => ({ ...it, remaining: remainingMin(it) || it.estimatedMinutes || 30 })) })
    }
  }
  // 순서대로 줄 세우기: 밀린 일 x 먼저, 그다음 원래 순서
  // 오늘까지 못 한 같은 묶음 할 일(x 포함)을 진도 순서대로 먼저, 그다음 앞으로 잡힌 것들
  const missed = cands.filter(c => x.sequenceId ? c.sequenceId === x.sequenceId : c.goalId === x.goalId)
  const bySeq = (a, b) => ((a.seq ?? 0) - (b.seq ?? 0)) || String(a.at || a.date).localeCompare(String(b.at || b.date))
  const queue = [...missed.sort(bySeq), ...slotsList.flatMap(sl => sl.items).sort(bySeq)]
  const placed = [], overflow = []
  const bins = slotsList.map(sl => ({ ...sl, left: sl.cap, got: [] }))
  let bi = 0
  for (const it of queue) {
    while (bi < bins.length && bins[bi].left < it.remaining && bins[bi].got.length) bi++   // 안 들어가면 다음 칸 (빈 칸이면 넘쳐도 넣음)
    if (bi >= bins.length) { overflow.push(it); continue }
    const b = bins[bi]
    b.got.push(it); b.left -= it.remaining
    placed.push({ item: it, to: { date: b.date, slot: b.slot } })
  }
  // 넘친 건 목표일 전 예비 칸에
  const reserveUsed = []
  for (const it of [...overflow]) {
    const r = reserves.find(rv => rv.cap >= it.remaining)
    if (!r) continue
    r.cap -= it.remaining
    overflow.splice(overflow.indexOf(it), 1)
    placed.push({ item: it, to: { date: r.date, slot: r.slot }, reserve: true }); reserveUsed.push(it.id)
  }
  const moves = placed.filter(p => !(p.item.date === p.to.date && p.item.slot === p.to.slot) || missed.some(m => m.id === p.item.id))
    .map(p => ({ id: p.item.id, weekId: p.item.weekId, title: p.item.title, minutes: p.item.remaining, from: { date: p.item.at || p.item.date, slot: p.item.slot }, to: p.to, reserve: !!p.reserve, item: p.item }))
  // 실제 부족 분 = 목표일까지 줄 선 할 일 분 − 목표일까지 칸 분(예비 칸 포함). 어디까지 밀리는지는 late로 따로
  const capToTarget = slotsList.filter(sl => sl.date <= g.targetDate).reduce((a, sl) => a + sl.cap, 0) + reserves.reduce((a, r) => a + (r.cap0 ?? 0), 0)
  const needToTarget = queue.filter(it => (it.at || it.date) <= g.targetDate || missed.includes(it)).reduce((a, it) => a + it.remaining, 0)
  const lateMin = Math.max(0, needToTarget - capToTarget)
  const late = [...overflow, ...placed.filter(p => p.to.date > g.targetDate).map(p => p.item)]
  return { item: { ...x, remaining: x.remaining }, goal: { goalId: g.goalId, title: g.title, targetDate: g.targetDate }, moves, overflow: overflow.map(o => ({ id: o.id, title: o.title, minutes: o.remaining })),
    lateMin, lateUntil: late.length ? late[late.length - 1].title : null, pushes: x.pushes, others, reserveUsed: reserveUsed.length > 0 }
}
// 변경안 적용 (사용자가 [이대로] 눌렀을 때만)
ipcMain.handle('plan-reflow-apply', async (event, prop) => {
  if (!prop || !Array.isArray(prop.moves)) return { ok: false }
  for (const m of prop.moves) {
    const it = m.item
    if (!it || !WEEK_RE.test(it.weekId || '')) continue
    const st = loadState()
    st.planMoves = st.planMoves || {}
    const key = `${it.weekId}:${it.id}`
    const from = st.planMoves[key]?.from || it.date
    st.planMoves[key] = { from, fromSlot: it.slot, to: m.to.date, slot: m.to.slot, window: null, movedAt: new Date().toISOString(), start: null, end: null, at: null,
      item: { id: it.id, weekId: it.weekId, kind: 'task', title: it.title, detail: it.detail || '', tag: it.tag || '', notionBlockId: it.notionBlockId || '', date: from, test: !!it.test,
        goalId: it.goalId || '', subject: it.subject || '', sequenceId: it.sequenceId || '', seq: it.seq ?? null, estimatedMinutes: it.estimatedMinutes || null, priority: it.priority || null } }
    if (it.id === prop.item.id) { st.planProgress = st.planProgress || {}; st.planProgress[key] = { ...(st.planProgress[key] || {}), remainingMinutes: prop.item.remaining, pushes: ((st.planProgress[key] || {}).pushes || 0) + 1 } }
    saveState(st)
    writePlanReceipt('plan-move', it, { kind: 'task', from: { date: from, slot: it.slot }, to: { date: m.to.date, slot: m.to.slot }, minutes: m.minutes, reason: 'reflow' })
  }
  return { ok: true }
})
// 미배정 (일요일에 닷이 다시 넣음)
ipcMain.handle('plan-unassign', (event, it) => {
  if (!it || !WEEK_RE.test(it.weekId || '')) return { ok: false }
  const st = loadState()
  st.planUnassigned = st.planUnassigned || {}
  st.planUnassigned[`${it.weekId}:${it.id}`] = { title: it.title, minutes: it.remaining || null, at: new Date().toISOString() }
  saveState(st)
  writePlanReceipt('plan-unassign', it, { remainingMinutes: it.remaining || null })
  return { ok: true }
})
// 범위 나누기: 앞부분은 변경안 자리, 뒷부분은 미배정으로
ipcMain.handle('plan-split', (event, { item, firstMinutes, to }) => {
  if (!item || !WEEK_RE.test(item.weekId || '')) return { ok: false }
  const rest = Math.max(5, (item.remaining || 0) - firstMinutes)
  const st = loadState()
  const key = `${item.weekId}:${item.id}`
  st.planProgress = st.planProgress || {}
  st.planProgress[key] = { ...(st.planProgress[key] || {}), remainingMinutes: firstMinutes, split: true }
  st.planUnassigned = st.planUnassigned || {}
  st.planUnassigned[`${key}#rest`] = { title: `${item.title} (뒷부분)`, minutes: rest, at: new Date().toISOString(), splitOf: key }
  saveState(st)
  writePlanReceipt('plan-split', item, { parts: [{ title: `${item.title} (앞부분)`, minutes: firstMinutes, to: to || null }, { title: `${item.title} (뒷부분)`, minutes: rest, to: null }] })
  return { ok: true }
})
function writePlanReceipt(action, it, extra) {
  const config = loadConfig()
  if (!config.mailboxFolder) return
  const dir = path.join(config.mailboxFolder, 'receipts')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const receiptId = `${action}-${it.weekId}-${String(it.id).replace(/[^\w-]/g, '_').slice(0, 50)}-${Date.now()}`
  const r = { schemaVersion: 1, kind: 'receipt', receiptId, action, weekId: it.weekId, planItemId: it.id, title: str(it.title, 200), ...extra, test: !!it.test, actedAt: new Date().toISOString() }
  const fp = path.join(dir, `receipt--${receiptId}.json`)
  try { fs.writeFileSync(fp + '.tmp', JSON.stringify(r, null, 2)); fs.renameSync(fp + '.tmp', fp) } catch {}
}
ipcMain.handle('plan-unassigned-list', () => Object.entries(loadState().planUnassigned || {}).map(([k, v]) => ({ key: k, ...v })))

// 밤 마무리: 오늘 계획 달성 + 못 한 일과 옮길 자리 제안
// 밤 넘기기: 오늘 못 한 범위(주간·닷 하루 계획) 중 내일부터 계획에 아직 없는 것 → receipts plan-handoff (날짜별 파일 하나를 덮어씀)
function handoffItems(date) {
  const { slots } = daySlots(date)
  const dp = resolvedDayPlan(date)
  const d1 = new Date(date + 'T00:00:00'); d1.setDate(d1.getDate() + 1)
  const cover = planCover(localDate(d1))
  const out = []
  const add = (it, extra) => {
    if (coveredBy(it, cover)) return
    out.push({ weekId: it.weekId, planItemId: it.id, title: it.title, remainingTitle: it.restTitle || it.title, numbers: it.restNums || null, doneNumbers: it.doneNums && it.doneNums.length ? it.doneNums : null,
      remainingMinutes: remainingMin(it) || null, subject: it.subject || subjectIdOf(it) || null, goalId: it.goalId || null, fromSlot: it.slot || null, notionBlockId: it.notionBlockId || null, ...extra })
  }
  for (const it of Object.values(slots).flat()) {
    if (it.kind !== 'task' || it.done || it.status === 'moved') continue
    if (!it.superseded) add(it, { source: 'weekly' })
    else if (it.checkRest && it.checkRest.length) add({ ...it, restNums: it.checkRest }, { source: 'weekly', numbers: it.checkRest, remainingTitle: it.restTitle, unconfirmed: true })   // 했는지 아직 모름
  }
  if (dp) for (const sl of Object.values(dp.slots || {})) for (const it of sl.must || []) if (!it.done) add(it, { source: 'dayplan' })
  return out
}
function writeHandoff(date) {
  const items = handoffItems(date)
  const st = loadState(); st.handoffSent = st.handoffSent || {}
  const sig = JSON.stringify(items)
  if (st.handoffSent[date] === sig) return items
  const config = loadConfig()
  if (config.mailboxFolder) {
    const dir = path.join(config.mailboxFolder, 'receipts')
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const r = { schemaVersion: 1, kind: 'receipt', receiptId: `handoff-${date}`, action: 'plan-handoff', date, items, note: '내일 이후 배치는 닷이 정해 줘. 완료한 번호는 빼고 남은 번호만 보냄', actedAt: new Date().toISOString() }
    const fp = path.join(dir, `receipt--handoff-${date}.json`)
    try { fs.writeFileSync(fp + '.tmp', JSON.stringify(r, null, 2)); fs.renameSync(fp + '.tmp', fp) } catch (err) { console.error('넘기기 영수증 실패:', err) }
  }
  st.handoffSent[date] = sig
  for (const k of Object.keys(st.handoffSent)) if (k < localDate(new Date(Date.now() - 14 * 864e5))) delete st.handoffSent[k]
  saveState(st)
  return items
}
ipcMain.handle('plan-wrapup', (event, date) => {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : localDate()
  const { slots } = daySlots(today)
  const all = Object.values(slots).flat().filter(it => it.kind !== 'fixed' && it.status !== 'moved')
  const dp = resolvedDayPlan(today)
  const musts = dp ? Object.values(dp.slots || {}).flatMap(v => v.must || []) : []
  const tasks = [...all.filter(it => !it.superseded), ...musts]   // 하루 계획이 대체한 주간 할 일은 하루 계획 쪽으로 셈
  const left = all.filter(it => !it.done && it.kind === 'task' && !it.superseded).map(it => it.restTitle ? { ...it, title: it.restTitle } : it)   // 일부만 했으면 남은 번호만
  const checks = all.filter(it => it.superseded && !it.done && it.checkRest && it.checkRest.length).map(it => ({ item: it, nums: it.checkRest, title: it.restTitle }))
  const reflow = null   // 두기가 진도를 쪼개 옮기는 변경안은 끔 (닷이 다음 날 계획을 짬 — reflowProposal은 남겨 둠)
  // 목표 데이터가 있으면 변경안 하나만, 없으면(예전 확정본) 지금처럼 빈 시간 제안
  const handoff = writeHandoff(today)   // 내일 이후 배치는 닷이 — 두기는 남은 범위·예상 시간만 넘김 (proposeMoves는 안 씀)
  return { ok: true, date: today, total: tasks.length, done: tasks.filter(it => it.done).length, reflow, checks, proposals: [], handoff, leftCount: left.length }
})
// 지금 할 일: 지금 칸(없으면 그다음 칸)의 안 한 할 일
ipcMain.handle('plan-now', () => {   // 열품타 과목 추천용 — '다음에 할 공부'와 같은 결과
  const n = nextStudy(localDate())
  return n ? { ok: true, slot: n.slot, item: n.item, now: n.slot === R.slotOfHour(new Date().getHours()) } : { ok: true, item: null }
})
// ── 오늘 안 이어 하기: 지난 칸(오전·낮)에 못 한 할 일을 지금 칸에 이어 할지 한 번 묻기. 승인하면 오늘 칸만 옮김 ──
function carryCandidate(at) {
  const now = at ? new Date(at) : new Date(), today = localDate(now), nowH = now.getHours() + now.getMinutes() / 60
  const cur = nowH < 12 ? null : R.studySlotAt(nowH)
  if (!cur) return null
  const { plan, slots } = daySlots(today)
  if (!plan) return null
  const st = loadState()
  for (const from of ['morning', 'afternoon']) {
    if (SLOT_HOURS[from][1] > nowH || from === cur) continue
    const key = `${today}:carry:${from}`
    if ((st.planNudge || {})[key]) continue
    const items = (slots[from] || []).filter(it => it.kind === 'task' && !it.done && !it.superseded && it.status !== 'moved')
    if (!items.length) continue
    return { kind: 'carry', key, fromSlot: from, toSlot: cur, date: today, items: items.map(it => ({ ...it, shown: it.restTitle || it.title })) }
  }
  return null
}
setInterval(() => {
  if (!mainWin || studyActive) return
  const c = carryCandidate()
  if (!c) return
  const st = loadState(); st.planNudge = st.planNudge || {}; st.planNudge[c.key] = { shown: true }; saveState(st)
  sendToRenderer('plan-nudge', c)
}, 2 * 60 * 1000)
// ── ② 낮 알림: 지금 칸을 놓치면 목표가 밀리는 할 일 하나 (칸마다 최대 한 번, [20분 뒤]면 한 번 더) ──
function nudgeCandidate(at) {
  const now = at ? new Date(at) : new Date(), today = localDate(now), nowH = now.getHours() + now.getMinutes() / 60
  const slot = R.studySlotAt(nowH)
  if (!slot) return null
  const st = loadState()
  const key = `${today}:${slot}`
  const nd = (st.planNudge || {})[key] || {}
  if (nd.shown && !(nd.snoozeUntil && Date.now() >= new Date(nd.snoozeUntil).getTime() && !nd.snoozeShown)) return null
  if (nd.snoozeUntil && Date.now() < new Date(nd.snoozeUntil).getTime()) return null
  const { plan, slots } = daySlots(today)
  if (!plan) return null
  // 수업·근로·이동 중(고정 일정 앞뒤 15분)이면 안 띄움
  const t = now.getTime()
  if (Object.values(slots).flat().some(it => it.kind === 'fixed' && !it.studyOk && it.start && t >= new Date(it.start).getTime() - 15 * 60000 && t <= new Date(it.end || it.start).getTime() + 15 * 60000)) return null
  const ss = studySlotsOf(plan, today)[slot]
  if (!ss) return null
  const [h0, h1] = SLOT_HOURS[slot]
  const slotLeft = Math.round(Math.min(ss.minutes, (h1 - nowH) * 60))
  const progress = st.planProgress || {}
  const goals = goalStatus(today)
  for (const it of slots[slot] || []) {
    if (it.kind !== 'task' || it.done || it.status === 'moved' || !it.goalId) continue
    if (progress[`${it.weekId}:${it.id}`]) continue   // 이미 시작한 기록이 있으면 안 챙김
    const g = goals.find(x => x.goalId === it.goalId)
    if (!g) continue
    const rem = remainingMin(it) || 30
    // 이 칸을 놓치면: 잡아 둔 칸에서 이 칸 몫(이 할 일 분)만큼 빠짐 → 그래도 여유가 있으면 안 챙김
    if (g.needMin - (g.capMin - Math.min(rem, slotLeft)) <= 0) continue
    return { key, item: it, slot, slotLeft, remaining: rem, goalTitle: g.title, tight: slotLeft < rem }
  }
  return null
}
setInterval(() => {
  if (!mainWin || studyActive) return
  const c = nudgeCandidate()
  if (!c) return
  const st = loadState()
  st.planNudge = st.planNudge || {}
  const nd = st.planNudge[c.key] || {}
  if (nd.shown) nd.snoozeShown = true; else nd.shown = true
  st.planNudge[c.key] = nd
  for (const k of Object.keys(st.planNudge)) if (k < localDate(new Date(Date.now() - 3 * 864e5))) delete st.planNudge[k]
  saveState(st)
  sendToRenderer('plan-nudge', c)
}, 2 * 60 * 1000)
// ── ① 공부할 시간 알림: 계획한 공부할 시간이 시작되고 5분 지나도 공부를 안 하면 한 번 (10분 뒤 한 번 더 / 오늘은 쉴래) ──
// 시작 시각 = 그 시간대 공부 할 일의 시간(window) 중 가장 이른 것 → 없으면 시간대 시작(그때 수업·근로 중이면 끝난 뒤)
function studyStartCandidate(at) {
  const cur = studyTimeNow(at)
  if (!cur) return null
  const t = at ? new Date(at).getTime() : Date.now()
  const names = loadConfig().yptSubjectNames || []
  const sj = cur.item.subject || R.subjectOfTitle(cur.item.title) || ''
  const exam = sj ? examWeek().find(x => x.subject === sj) || null : null
  if (t < cur.start + (exam ? 0 : 5) * 60000) return null   // 시험 주간 과목이면 시작하자마자
  const st = (loadState().studyStartAsk || {})[cur.key] || {}
  if (st.skip || st.done) return null
  if (st.shown && !(st.snoozeUntil && t >= new Date(st.snoozeUntil).getTime() && !st.snoozeShown)) return null
  if (st.snoozeUntil && t < new Date(st.snoozeUntil).getTime()) return null
  return { kind: 'start', key: cur.key, slot: cur.slot, item: { ...cur.item, subject: sj || cur.item.subject }, startAt: new Date(cur.start).toISOString(), exam }
}
// ── 지금 할 공부: '다음에 할 공부' 카드 · 공부할 시간 알림 · 열품타 추천이 모두 이 순서를 씀 ──
// 닷 하루 계획이 있으면: 안 한 필수 계획(닷 첫 할 일 먼저, 그다음 칸 순서) → 안 한 추가 할 일. 완료는 실제 기록 판정 그대로
// 닷 하루 계획이 없으면: 주간 할 일 중 안 한 것 (오늘이면 지금 칸부터)
function studyQueue(date, at) {
  const now = at ? new Date(at) : new Date(), h = now.getHours() + now.getMinutes() / 60
  const dp = resolvedDayPlan(date)
  const { plan, slots } = daySlots(date)
  const list = []
  let ftAt = ''
  if (dp) {
    const pick = (kind) => R.SLOT_KEYS.flatMap(k => ((dp.slots[k] || {})[kind] || []).filter(x => !x.done).map(x => ({ item: x, slot: k, must: kind === 'must' })))
    const musts = pick('must'), ft = dp.firstTask
    const i = ft ? musts.findIndex(m => subjectIdOf({ subject: m.item.subject, title: m.item.title }) === subjectIdOf({ subject: ft.subject }) && (!ft.slot || m.slot === ft.slot)) : -1
    if (i >= 0) { const [m] = musts.splice(i, 1); musts.unshift(m); ftAt = (String(ft.text || '').match(/(\d{1,2}(?::\d{2})?\s*시(?:\s*\d{1,2}\s*분)?|\d{1,2}:\d{2})/) || [])[1] || ''; m.first = true }
    list.push(...musts, ...pick('extra'))
  }
  const from = date === localDate(now) ? R.slotsFrom(h) : R.SLOT_KEYS
  for (const k of R.SLOT_KEYS) for (const it of slots[k] || []) {
    if (it.kind !== 'task' || it.done || it.superseded || it.status === 'moved') continue
    list.push({ item: it, slot: k, weekly: true, later: from.includes(k) })
  }
  return { plan, dp, list, ftAt }
}
function nextStudy(date, at) {
  const q = studyQueue(date, at)
  const m = q.dp ? q.list.find(x => x.must) : q.list.find(x => x.later)
  if (!m) return null
  const it = m.item
  return { text: it.title, at: m.first ? q.ftAt : '', subject: it.subject || '', slot: m.slot, item: it, est: it.minutes || it.estimatedMinutes || 0 }
}
// 지금이 계획한 공부할 시간인지: { key, slot, item, start } (수업·근로 중, 예비 시간, 계획 없음이면 null)
function studyTimeNow(at) {
  const now = at ? new Date(at) : new Date(), t = now.getTime(), today = localDate(now)
  const nowH = now.getHours() + now.getMinutes() / 60
  const slot = R.studySlotAt(nowH)
  if (!slot) return null
  const { plan, slots } = daySlots(today)
  if (!plan && !dayPlanFor(today)) return null
  const fixed = Object.values(slots).flat().filter(it => it.kind === 'fixed' && !it.studyOk && it.start && it.status !== 'moved')
  if (fixed.some(it => t >= new Date(it.start).getTime() - 15 * 60000 && t <= new Date(it.end || it.start).getTime() + 15 * 60000)) return null
  const q = studyQueue(today, at)   // 카드와 같은 순서 (닷 하루 계획에서 이미 한 것은 빠짐)
  const tasks = (slots[slot] || []).filter(it => it.kind === 'task' && !it.done && it.status !== 'moved' && it.subject)
  const ss = plan ? studySlotsOf(plan, today)[slot] : null
  const hit = q.list.find(x => x.slot === slot && !x.weekly && x.item.subject) || q.list.find(x => x.slot === slot && x.weekly && x.item.subject)
  const item = hit ? hit.item : null
  if (!item || (ss && ss.reserve)) return null
  const base = new Date(today + 'T00:00:00').getTime()
  let start = base + SLOT_HOURS[slot][0] * 3600000
  const starts = tasks.map(it => windowRange(today, it.window)).filter(Boolean).map(r => r[0])
  if (starts.length) start = Math.min(...starts)
  else for (const f of fixed.sort((a, b) => new Date(a.start) - new Date(b.start))) {
    const fs0 = new Date(f.start).getTime(), fe = new Date(f.end || f.start).getTime()
    if (fs0 <= start + 10 * 60000 && fe > start) start = fe + 10 * 60000
  }
  if (t < start) return null
  return { key: `${today}:${slot}`, slot, item, start }
}
setInterval(() => {
  if (!mainWin || studyActive) return
  const c = studyStartCandidate()
  if (!c) return
  const st = loadState()
  st.studyStartAsk = st.studyStartAsk || {}
  const a = st.studyStartAsk[c.key] || {}
  if (a.shown) a.snoozeShown = true; else a.shown = true
  st.studyStartAsk[c.key] = a
  st.planNudge = st.planNudge || {}; st.planNudge[c.key] = { ...(st.planNudge[c.key] || {}), shown: true }   // 같은 시간대 목표 알림과 겹치지 않게
  for (const k of Object.keys(st.studyStartAsk)) if (k < localDate(new Date(Date.now() - 3 * 864e5))) delete st.studyStartAsk[k]
  saveState(st)
  sendToRenderer('plan-nudge', c)
}, 60 * 1000)
ipcMain.on('study-start-answer', (event, { key, answer }) => {
  const st = loadState()
  st.studyStartAsk = st.studyStartAsk || {}
  const a = st.studyStartAsk[key] || { shown: true }
  if (answer === 'snooze') { a.snoozeUntil = new Date(Date.now() + 10 * 60000).toISOString(); a.snoozeShown = false }
  else if (answer === 'skip') a.skip = true
  else a.done = true
  st.studyStartAsk[key] = a
  saveState(st)
})
ipcMain.handle('study-start-peek', (event, at) => studyStartCandidate(at))   // 점검용
ipcMain.handle('plan-nudge-peek', (event, at) => nudgeCandidate(at))   // 점검용: 지금 알림 대상 (기록 안 함)
ipcMain.on('plan-nudge-snooze', (event, { key, minutes }) => {
  const st = loadState()
  st.planNudge = st.planNudge || {}
  st.planNudge[key] = { ...(st.planNudge[key] || {}), shown: true, snoozeUntil: new Date(Date.now() + (minutes || 20) * 60000).toISOString(), snoozeShown: false }
  saveState(st)
})
// ── ③ 진행 기록: 멈출 때 고른 진행 정도와 남은 분 (receipts plan-progress) ──
ipcMain.handle('plan-progress', (event, it) => {
  if (!it || !WEEK_RE.test(it.weekId || '') || typeof it.id !== 'string') return { ok: false }
  const st = loadState()
  st.planProgress = st.planProgress || {}
  const key = `${it.weekId}:${it.id}`
  const prev = st.planProgress[key] || {}
  st.planProgress[key] = { progress: it.progress, remainingMinutes: Math.max(0, Math.round(it.remainingMinutes || 0)),
    studiedMinutes: (prev.studiedMinutes || 0) + Math.max(0, Math.round(it.studiedMinutes || 0)), pushes: prev.pushes || 0, at: new Date().toISOString() }
  saveState(st)
  const config = loadConfig()
  if (config.mailboxFolder) {
    const dir = path.join(config.mailboxFolder, 'receipts')
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const receiptId = `prog-${it.weekId}-${String(it.id).replace(/[^\w-]/g, '_').slice(0, 60)}-${Date.now()}`
    const r = { schemaVersion: 1, kind: 'receipt', receiptId, action: 'plan-progress', weekId: it.weekId, planItemId: it.id, title: str(it.title, 200),
      progress: it.progress, studiedMinutes: Math.round(it.studiedMinutes || 0), remainingMinutes: st.planProgress[key].remainingMinutes, test: !!it.test, actedAt: new Date().toISOString() }
    const fp = path.join(dir, `receipt--${receiptId}.json`)
    try { fs.writeFileSync(fp + '.tmp', JSON.stringify(r, null, 2)); fs.renameSync(fp + '.tmp', fp) } catch {}
  }
  return { ok: true }
})
// ── 하루 계획 카드 3시간마다 (기본 9~23시, 설정에서 수정) — 공부 중에도. 직접 열면 그때부터 다시 셈 ──
function planCardCfg() { const c = loadConfig().planCard || {}; return { start: Number.isFinite(c.start) ? c.start : 9, end: Number.isFinite(c.end) ? c.end : 23, every: Number.isFinite(c.every) ? c.every : 3, enabled: c.enabled !== false } }
ipcMain.handle('plan-card-get', () => planCardCfg())
ipcMain.handle('plan-card-set', (event, v) => {
  const c = loadConfig()
  const n = (x, lo, hi, d) => { const k = Math.round(Number(x)); return Number.isFinite(k) && k >= lo && k <= hi ? k : d }
  const cur = planCardCfg()
  c.planCard = { start: n(v.start, 0, 23, cur.start), end: n(v.end, 1, 24, cur.end), every: n(v.every, 1, 12, cur.every), enabled: v.enabled !== false }
  if (c.planCard.end <= c.planCard.start) c.planCard.end = Math.min(24, c.planCard.start + 1)
  saveConfig(c)
  return planCardCfg()
})
ipcMain.on('plan-card-shown', () => { const st = loadState(); st.planCardShownAt = new Date().toISOString(); saveState(st) })
setInterval(() => {
  if (!mainWin) return
  const cfg = planCardCfg()
  if (!cfg.enabled) return
  const now = new Date(), h = now.getHours() + now.getMinutes() / 60
  if (h < cfg.start || h >= cfg.end) return
  const st = loadState()
  const last = st.planCardShownAt ? new Date(st.planCardShownAt).getTime() : 0
  // 시간대 시작 직후 첫 번째는 바로, 그다음부터 every시간마다
  const startToday = new Date(now); startToday.setHours(Math.floor(cfg.start), 0, 0, 0)
  if (last >= startToday.getTime() && now.getTime() - last < cfg.every * 3600000) return
  if (!findPlanFor(localDate(now)) && !readDayPlanFile(localDate(now))) return
  sendToRenderer('plan-card-time')
}, 60 * 1000)

// 지금 수업·근로·이동 중인지 (studyOk 아닌 고정 일정 앞뒤 15분) — [공부 시작] 판단용
ipcMain.handle('busy-now', () => {
  const t = Date.now()
  const { slots } = daySlots(localDate())
  const f = Object.values(slots).flat().find(it => it.kind === 'fixed' && !it.studyOk && it.start && t >= new Date(it.start).getTime() - 15 * 60000 && t <= new Date(it.end || it.start).getTime() + 15 * 60000)
  return f ? { busy: true, title: f.title, end: f.end || f.start } : { busy: false }
})
// 다음 고정 일정까지 남은 분 (마저 하기 판단용)
ipcMain.handle('plan-next-fixed', () => {
  const t = Date.now()
  const { slots } = daySlots(localDate())
  const next = Object.values(slots).flat().filter(it => it.kind === 'fixed' && it.start && new Date(it.start).getTime() > t).map(it => new Date(it.start).getTime()).sort((a, b) => a - b)[0]
  return { minutes: next ? Math.round((next - t) / 60000) : null }
})

// 밤 11시 한 번 (오늘 계획이 있을 때)
setInterval(async () => {
  const now = new Date()
  if (now.getHours() !== 23 || !mainWin) return
  const today = localDate(now)
  if ((loadState().wrapupShown || {})[today]) return
  try { writeHandoff(today) } catch (err) { console.error('넘기기 실패:', err) }   // 카드를 못 봐도 닷은 예약 시각에 읽음
  const eve = examWeek(today).filter(x => x.dday === 1)
  const { plan } = daySlots(today)
  if (!plan && !eve.length) return
  const state = loadState()   // 위에서 다른 저장이 끝난 뒤에 읽음
  state.wrapupShown = { ...(state.wrapupShown || {}), [today]: true }
  for (const k of Object.keys(state.wrapupShown)) if (k < localDate(new Date(Date.now() - 14 * 864e5))) delete state.wrapupShown[k]
  saveState(state)
  if (eve.length) {   // 내일 시험이면 밤 마무리 대신 시험 카드
    const wr = await weekReport()
    sendToRenderer('exam-eve', eve.map(x => ({ ...x, weekMinutes: wr && wr.subjects[x.subject] ? wr.subjects[x.subject].actualMinutes : null, left: (() => { const s = subjectSummary(today).find(y => y.subject === x.subject); return s && s.left > 0 ? s.left : 0 })() })))
    return
  }
  sendToRenderer('plan-wrapup-time', today)
}, 60 * 1000)

// 이름 바꾸기: 두기에 저장하고 receipts(plan-rename)로 닷에게 — 노션 글자는 닷이 고침
ipcMain.handle('plan-rename', (event, it) => {
  const title = str(it && it.newTitle, 200).trim()
  if (!it || !WEEK_RE.test(it.weekId || '') || typeof it.id !== 'string' || !title) return { ok: false }
  const state = loadState()
  state.planRenames = state.planRenames || {}
  state.planRenames[`${it.weekId}:${it.id}`] = title
  saveState(state)
  const config = loadConfig()
  if (config.mailboxFolder) {
    const dir = path.join(config.mailboxFolder, 'receipts')
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const receiptId = `ren-${it.weekId}-${String(it.id).replace(/[^\w-]/g, '_').slice(0, 60)}-${Date.now()}`
    const r = { schemaVersion: 1, kind: 'receipt', receiptId, action: 'plan-rename', weekId: it.weekId, planItemId: it.id, date: str(it.date, 10), slot: it.slot || null,
      itemKind: it.kind || 'task', oldTitle: str(it.title, 200), newTitle: title, notionBlockId: it.notionBlockId || null, test: !!it.test, actedAt: new Date().toISOString() }
    const fp = path.join(dir, `receipt--${receiptId}.json`)
    try { fs.writeFileSync(fp + '.tmp', JSON.stringify(r, null, 2)); fs.renameSync(fp + '.tmp', fp) } catch (err) { console.error('이름 영수증 실패:', err) }
  }
  return { ok: true }
})

// 삭제: 두기에서 빼고 receipts(plan-delete)로 닷에게 — 노션에서 지우는 건 닷이
ipcMain.handle('plan-delete', (event, it) => {
  if (!it || !WEEK_RE.test(it.weekId || '') || typeof it.id !== 'string') return { ok: false }
  const state = loadState()
  state.planDeleted = state.planDeleted || {}
  state.planDeleted[`${it.weekId}:${it.id}`] = new Date().toISOString()
  saveState(state)
  const config = loadConfig()
  if (config.mailboxFolder) {
    const dir = path.join(config.mailboxFolder, 'receipts')
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const receiptId = `del-${it.weekId}-${String(it.id).replace(/[^\w-]/g, '_').slice(0, 60)}-${Date.now()}`
    const r = { schemaVersion: 1, kind: 'receipt', receiptId, action: 'plan-delete', weekId: it.weekId, planItemId: it.id, title: str(it.title, 200),
      date: str(it.date, 10), slot: it.slot || null, itemKind: it.kind || 'task', notionBlockId: it.notionBlockId || null, test: !!it.test, actedAt: new Date().toISOString() }
    const fp = path.join(dir, `receipt--${receiptId}.json`)
    try { fs.writeFileSync(fp + '.tmp', JSON.stringify(r, null, 2)); fs.renameSync(fp + '.tmp', fp) } catch (err) { console.error('삭제 영수증 실패:', err) }
  }
  return { ok: true }
})

// 확정본 도착 알림 — "아씨! 다음주 계획표가 도착했어요" (웅/아니 고를 때까지 안 사라짐). 같은 주가 다시 오면(수정본) 한 번 더
function checkWeeklyPlanArrival(inboxPath = inboxDir()) {
  if (!mainWin || !inboxPath) return
  let files
  try { files = fs.readdirSync(inboxPath).filter(f => f.startsWith('weekly--') && f.endsWith('.json')) } catch { return }
  const state = loadState()
  const seen = state.planSeen || {}
  const today = localDate()
  for (const f of files.sort()) {
    let p
    try { p = readWeeklyPlan(JSON.parse(fs.readFileSync(path.join(inboxPath, f), 'utf8')), {}) } catch { continue }
    if (!p || !p.confirmedAt || p.test) continue
    const end = new Date(p.weekStart + 'T00:00:00'); end.setDate(end.getDate() + 7)
    if (localDate(end) <= today) continue   // 지난 주는 안 알림
    if (seen[p.weekId] && !R.isLater(p.confirmedAt, seen[p.weekId])) continue
    sendToRenderer('weekly-plan-arrived', { weekId: p.weekId, weekStart: p.weekStart, confirmedAt: p.confirmedAt, revised: !!seen[p.weekId], started: p.weekStart <= today })
    return
  }
}
ipcMain.on('weekly-plan-ack', (event, { weekId, confirmedAt }) => {
  if (!WEEK_RE.test(weekId || '') || !validDate(confirmedAt)) return
  const state = loadState()
  state.planSeen = state.planSeen || {}
  state.planSeen[weekId] = confirmedAt
  saveState(state)
})
// 노션 체크박스(to_do 블록) — 닷이 확정본에 notionBlockId를 넣어 주면 두기가 직접 읽고 체크 (Internal Integration, 무료)
function notionTimeout(pr, ms = 5000) { return Promise.race([pr, new Promise(r => setTimeout(() => r({ object: 'error', code: 'timeout' }), ms))]) }
function notionErr(r) { return r && r.object === 'error' ? (r.code === 'object_not_found' ? 'not_shared' : r.code === 'unauthorized' ? 'bad_token' : r.code || 'error') : null }
async function syncNotionChecks(items) {
  const token = loadConfig().notionToken
  const linked = items.filter(it => it.notionBlockId)
  if (!linked.length) return null
  if (!token) return 'no_token'
  let err = null
  await Promise.all(linked.map(async it => {
    try {
      const r = await notionTimeout(notionRequest('GET', `blocks/${it.notionBlockId}`, null, token))
      const e = notionErr(r)
      if (e) { err = err || e; return }
      if (r.type === 'to_do' && r.to_do) { it.done = !!r.to_do.checked; it.notionChecked = it.done }   // 노션에서 체크/해제한 것도 그대로
    } catch { err = err || 'network' }
  }))
  // 노션 체크 = 실제 기록 (번호 범위가 있는 할 일). 해제하면 그 할 일이 넣은 기록만 뺌 — 다른 체크로 생긴 기록은 그대로
  const st = loadState(); let changed = false
  for (const it of linked) {
    if (it.notionChecked === undefined) continue
    const ref = stepRef(it), key = `${it.weekId}:${it.id}`
    if (!ref) continue
    if (it.notionChecked) changed = addRecords(st, ref, ref.nums, key) || changed
    else changed = dropRecords(st, ref, key) || changed
    st.recordsFromDone = st.recordsFromDone || {}
    if (!st.recordsFromDone[key]) { st.recordsFromDone[key] = true; changed = true }
  }
  if (changed) saveState(st)
  return err
}
// 하루 계획 체크 → receipts에 plan-done (닷이 노션 해당 칸에 반영)
ipcMain.handle('plan-check', async (event, it) => {
  if (!it || !WEEK_RE.test(it.weekId || '') || typeof it.id !== 'string') return { ok: false }
  if (planPreview && planPreview.weekId === it.weekId) { (planPreview._done = planPreview._done || {})[it.id] = true; return { ok: true, notion: 'preview' } }
  // 1) 노션 체크박스 직접 체크
  let notion = 'no_block'
  const nb = String(it.notionBlockId || '').replace(/-/g, '')
  if (/^[0-9a-f]{32}$/i.test(nb)) {
    const token = loadConfig().notionToken
    if (!token) notion = 'no_token'
    else if (TEST_DIR) notion = 'test_skip'   // 개발 테스트: 노션엔 안 씀
    else {
      try {
        const r = await notionTimeout(notionRequest('PATCH', `blocks/${nb}`, { to_do: { checked: true } }, token))
        notion = notionErr(r) || (r.to_do && r.to_do.checked ? 'checked' : 'error')
      } catch { notion = 'network' }
    }
  }
  // 2) 두기 기록 + receipts (노션 반영 결과도 같이 — 실패했으면 닷이 대신 반영)
  const state = loadState()
  state.planDone = state.planDone || {}
  state.planDone[`${it.weekId}:${it.id}`] = new Date().toISOString()
  const ref = stepRef({ ...it, title: str(it.title, 200) })   // 번호 범위가 있으면 실제 기록에도
  if (ref) { addRecords(state, ref, ref.nums, `${it.weekId}:${it.id}`); state.recordsFromDone = state.recordsFromDone || {}; state.recordsFromDone[`${it.weekId}:${it.id}`] = true }
  saveState(state)
  const config = loadConfig()
  if (!config.mailboxFolder) { if (it.date) { try { await syncDerivedDone(it.date, { checkedItemId: it.id }) } catch {} } return { ok: true, notion } }
  const dir = path.join(config.mailboxFolder, 'receipts')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const receiptId = `plan-${it.weekId}-${String(it.id).replace(/[^\w-]/g, '_').slice(0, 60)}-${Date.now()}`
  const r = { schemaVersion: 1, kind: 'receipt', receiptId, action: 'plan-done', weekId: it.weekId, planItemId: it.id, date: str(it.date, 10), title: str(it.title, 200),
    notionBlockId: nb || null, notionUpdated: notion === 'checked', test: !!it.test, actedAt: new Date().toISOString() }
  const fp = path.join(dir, `receipt--${receiptId}.json`)
  try { fs.writeFileSync(fp + '.tmp', JSON.stringify(r, null, 2)); fs.renameSync(fp + '.tmp', fp) } catch (err) { console.error('계획 영수증 실패:', err) }
  if (it.date && /^\d{4}-\d{2}-\d{2}$/.test(it.date)) { try { await syncDerivedDone(it.date, { checkedItemId: it.id }) } catch (err) { console.error('연결 체크 실패:', err) } }
  return { ok: true, notion }
})
ipcMain.handle('plan-settings-get', () => ({ ...planSettings(), notionDefault: PLAN_NOTION_DEFAULT }))
ipcMain.handle('plan-settings-set', (event, next) => {
  const c = loadConfig()
  const d = dotUrl(next && next.dotUrl), n = notionUrl(next && next.notionUrl)
  c.plan = { dotUrl: d, notionUrl: n }
  saveConfig(c)
  return { ...planSettings(), notionDefault: PLAN_NOTION_DEFAULT, badDot: !!(next && next.dotUrl) && !d, badNotion: !!(next && next.notionUrl) && !n }
})
// 테스트 데이터 (우편함엔 안 씀): 초안 알림 / 확정본
function planSample() {
  const mon = new Date(); mon.setHours(0, 0, 0, 0); mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7))
  const day = (k) => { const d = new Date(mon); d.setDate(d.getDate() + k); return d }
  const iso = (k, h, m = 0) => { const d = day(k); d.setHours(h, m, 0, 0); return d.toISOString() }
  const ds = (k) => localDate(day(k))
  const days = {}
  for (let k = 0; k < 7; k++) days[ds(k)] = { fixed: [], deadlines: [], morning: [], afternoon: [], evening: [] }
  for (const k of [0, 2]) days[ds(k)].fixed.push({ id: `logic-${k}`, start: iso(k, 9), end: iso(k, 10, 15), title: '논리회로', tag: '수업', location: '공학관 301' })
  for (const k of [0, 1, 3]) days[ds(k)].fixed.push({ id: `work-${k}`, start: iso(k, 13), end: iso(k, 15), title: '학생지원팀 근로', tag: '근로' })
  days[ds(0)].fixed.push({ id: 'gym-0', start: iso(0, 19, 30), end: iso(0, 20, 30), title: '헬스', tag: '개인 일정' })
  days[ds(0)].deadlines.push({ id: 'ai-hw3', at: iso(0, 23, 59), title: '인공지능개론 과제 3 제출', tag: '수업' })
  days[ds(0)].morning.push({ id: 'nlp-review', title: '자연어처리 복습', tag: '공부' })
  days[ds(0)].afternoon.push({ id: 'ai-hw3-work', title: '인공지능개론 과제 3', tag: '공부' }, { id: 'lab-fig', title: '랩미팅 그림 정리', tag: '학교' })
  days[ds(0)].evening.push({ id: 'oss-2', title: '오픈소스 특강 Part 2', tag: '공부' })
  days[ds(1)].morning.push({ id: 'logic-hw', title: '논리회로 과제 풀기', tag: '공부' })
  days[ds(1)].evening.push({ id: 'lab-prep', title: '랩미팅 발표 연습', tag: '학교' })
  days[ds(5)].morning.push({ id: 'library', title: '도서관 책 반납', tag: '개인 일정' })
  days[ds(5)].deadlines.push({ id: 'mosazain', at: iso(5, 23, 59), title: '모사재인 지원서', tag: '개인 일정' })
  days[ds(6)].afternoon.push({ id: 'weekly-review', title: '다음 주 계획 검토', tag: '계획' })
  const y = mon.getFullYear(), wk = isoWeek(mon)
  return { schemaVersion: 1, kind: 'weekly-plan', weekId: `${y}-W${String(wk).padStart(2, '0')}`, weekStart: ds(0), test: true, confirmedAt: new Date().toISOString(), days }
}
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
  const dn = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - dn)
  return Math.ceil(((t - new Date(Date.UTC(t.getUTCFullYear(), 0, 1))) / 86400000 + 1) / 7)
}
ipcMain.on('plan-preview', (event, kind) => {
  if (kind === 'draft') {
    sendToRenderer('weekly-draft', withPlanLinks({ weekId: '2026-W49', weekStart: '2026-11-30', notionUrl: '', dotUrl: '', preview: true, test: true }))
  } else {
    planPreview = planSample()
    sendToRenderer('plan-open', localDate())
  }
})

// ── 오늘 브리핑 — 로그인·잠금 해제 때 오늘 날짜 것이 있으면 하루 한 번. 아직 없으면 도착할 때까지 지켜봄 ──
function localDate(d = new Date()) { return R.ymd(d) }   // rules.js
// 같은 할 일(taskId)의 최신 알림 — 브리핑의 챙길 일에서 미루기·완료를 같은 기록으로 남기려고 찾음
function latestNotificationFor(inboxPath, taskId) {
  let best = null
  try {
    for (const file of fs.readdirSync(inboxPath)) {
      if (!file.startsWith('notification--') || !file.endsWith('.json')) continue
      try {
        const n = normalizeNotification(JSON.parse(fs.readFileSync(path.join(inboxPath, file), 'utf8')))
        if (n && n.taskId === taskId && (!best || new Date(n.createdAt) > new Date(best.createdAt))) best = n
      } catch {}
    }
  } catch {}
  return best
}

// 브리핑: 오늘 일정(events, 시간순)과 챙길 일(items). 챙길 일은 완료·미루기 상태를 붙여서 보냄
function readBriefing(inboxPath, date) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(inboxPath, `briefing--${date}.json`), 'utf8'))
    if (d.kind !== 'briefing' || d.schemaVersion !== 1 || d.date !== date) return null
    const state = loadState()
    const now = new Date()
    const items = (Array.isArray(d.items) ? d.items : []).map(it => {
      const taskId = str(it.taskId, 120)
      const n = taskId ? latestNotificationFor(inboxPath, taskId) : null
      const snoozedUntil = taskId && state.snoozed[taskId] && new Date(state.snoozed[taskId]) > now ? state.snoozed[taskId] : null
      return {
        taskId, notificationId: n ? n.notificationId : '', test: n ? n.test : d.test === true,
        done: (!!taskId && state.completed.includes(taskId)) || ((state.briefingChecked || {})[date] || []).includes(str(it.title)), snoozedUntil,
        added: (state.added || {})[taskId || 'brief:' + str(it.title)] || null, suggest: normalizeSuggest(it.suggest),
        type: ['recommendation', 'event'].includes(it.type) ? it.type : 'task',
        start: validDate(it.start), end: validDate(it.end), location: str(it.location, 80),
        priority: PRIORITIES.has(it.priority) ? it.priority : null,
        title: str(it.title), detail: str(it.detail, 500), tag: str(it.tag, 40), source: str(it.source, 40),
        dueAt: validDate(it.dueAt), url: safeUrl(it.url) || urlInText(it.detail, it.title), ...planFields(it)
      }
    }).filter(it => it.title && !(it.taskId && ((state.dismissed || []).includes(it.taskId) || (state.archived || {})[it.taskId])))   // 관심 없음·보관한 건 브리핑에서 뺌
    const events = (Array.isArray(d.events) ? d.events : []).map(ev => ({
      start: validDate(ev.start), end: validDate(ev.end), allDay: ev.allDay === true,
      title: str(ev.title), location: str(ev.location, 80), tag: str(ev.tag || ev.calendar, 40)
    })).filter(ev => ev.title && (ev.start || ev.allDay))
      .sort((a, b) => (a.allDay ? 0 : new Date(a.start).getTime()) - (b.allDay ? 0 : new Date(b.start).getTime()))
    return { date, test: d.test === true, text: str(d.text, 300), events, items }
  } catch { return null }
}
let briefingWantedDate = null
function inboxDir() {
  const folder = loadConfig().mailboxFolder
  return folder ? path.join(folder, 'inbox') : null
}
function checkBriefing(inboxPath = inboxDir()) {
  const today = localDate()
  if (!inboxPath || briefingWantedDate !== today) return
  const b = readBriefing(inboxPath, today)
  if (!b) return
  const st = loadState()
  st.briefingShownDate = today
  saveState(st)
  briefingWantedDate = null
  sendToRenderer('mailbox-briefing', { briefing: b, auto: true })
}
function wantBriefing() {
  const today = localDate()
  if (loadState().briefingShownDate === today) return
  briefingWantedDate = today
  checkBriefing()
}
function showTodayBriefing() {
  const dir = inboxDir()
  const b = dir ? readBriefing(dir, localDate()) : null
  if (b) sendToRenderer('mailbox-briefing', { briefing: b, auto: false })
  else sendToRenderer('mailbox-no-briefing')
}

// Drive가 아직 안 열렸으면 우편함 폴더가 생길 때까지 1분마다 다시 확인
let mailboxRetry = null
function startMailboxWatcher(mailboxFolder) {
  if (mailboxWatcher) { mailboxWatcher.close(); mailboxWatcher = null }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  if (mailboxRetry) { clearTimeout(mailboxRetry); mailboxRetry = null }
  const inboxPath = path.join(mailboxFolder, 'inbox')
  if (!fs.existsSync(inboxPath)) {
    mailboxRetry = setTimeout(() => startMailboxWatcher(mailboxFolder), 60 * 1000)
    return
  }
  checkInbox(inboxPath)
  try { mailboxWatcher = fs.watch(inboxPath, () => checkInbox(inboxPath)) } catch {}
  pollTimer = setInterval(() => checkInbox(inboxPath), 5 * 60 * 1000)
}
function recheckInbox() {
  const dir = inboxDir()
  if (dir && fs.existsSync(dir)) checkInbox(dir)
}

// 창을 만드는 함수
// 창이 이미 닫혔거나 새로고침된 뒤에 도착한 결과는 버림 (보내다 앱 전체가 죽는 것 방지)
function sendToRenderer(channel, data) {
  if (!mainWin || mainWin.isDestroyed() || mainWin.webContents.isDestroyed()) return
  try { mainWin.webContents.send(channel, data) } catch (err) { console.error('[ipc] 전송 실패:', channel, err.message) }
}

// 두기는 하나만 — 이미 켜져 있으면 새로 켜진 쪽은 바로 종료
if (!app.requestSingleInstanceLock()) app.exit(0)

// 창 크기는 고정 — 두기는 가운데 아래, 좌우엔 수첩/노트북, 위쪽엔 말풍선·입력창이 들어갈 자리.
// 크기를 바꾸면 다시 그려지기 전 한 프레임 동안 두기가 튀어서 아예 바꾸지 않음
const WIN_WIDTH = 320
const WIN_HEIGHT = 720   // 위쪽은 클릭 통과 — 브리핑 카드가 잘리지 않게 넉넉히
const CHAR_HEIGHT = 160

function savedWindowPosition() {
  const pos = loadConfig().winPos
  if (!pos) return {}
  const bottom = pos.bottom ?? pos.y + 260  // 예전(높이 260) 저장값 호환
  const visible = screen.getAllDisplays().some(d => {
    const b = d.bounds
    return pos.x + WIN_WIDTH / 2 >= b.x && pos.x + WIN_WIDTH / 2 <= b.x + b.width && bottom > b.y && bottom - CHAR_HEIGHT < b.y + b.height
  })
  return visible ? { x: pos.x, y: bottom - WIN_HEIGHT } : {}
}

// 투명한 곳에서는 클릭·드롭을 뒤 앱으로 넘기고, 두기·말풍선·입력창 위에서만 받음.
// 커서 위치를 직접 확인하므로 Finder에서 사진을 끌고 들어올 때도 두기 위에 오면 받게 됨
let ignoringMouse = false
function setIgnoreMouse(ignore) {
  if (!mainWin || mainWin.isDestroyed() || ignore === ignoringMouse) return
  ignoringMouse = ignore
  mainWin.setIgnoreMouseEvents(ignore, { forward: true })
}
function startHitTestLoop() {
  setInterval(() => {
    if (!mainWin || mainWin.isDestroyed()) return
    const p = screen.getCursorScreenPoint()
    const b = mainWin.getBounds()
    const inside = p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height
    if (!inside) { setIgnoreMouse(true); return }
    sendToRenderer('hit-test', { x: p.x - b.x, y: p.y - b.y })
  }, 50)
}
ipcMain.on('hit-result', (event, solid) => setIgnoreMouse(!solid))

function createWindow() {
  // 새 창 생성 — 옵션으로 크기와 설정을 지정
  const win = new BrowserWindow({
    width: WIN_WIDTH,
    height: WIN_HEIGHT,
    ...savedWindowPosition(),
    frame: false,           // 창 테두리(제목표시줄, 닫기버튼) 제거
    transparent: true,      // 창 배경 투명하게
    alwaysOnTop: true,      // 다른 창 위에 항상 고정
    resizable: false,       // 크기 고정
    enableLargerThanScreen: true,   // 창 위쪽이 메뉴 막대 위·화면 밖으로 나가도 macOS가 끌어내리지 않게
    hasShadow: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  })

  win.webContents.on('console-message', (e) => {
    const msg = String(e.message)
    if (msg.startsWith('[drop]') || msg.startsWith('[drag]')) console.log(msg)
  })
  win.loadFile('index.html')
  // 'screen-saver'(1000)는 macOS 드래그 창(500)보다 높아서 파일 드롭이 뒤 창으로 통과함 → 101 사용
  win.setAlwaysOnTop(true, 'pop-up-menu')
  // 모든 가상 데스크탑(Spaces)에 항상 표시
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  mainWin = win
  win.on('closed', () => focusPile?.gate.clear())
  win.webContents.on('render-process-gone', () => focusPile?.gate.clear())
}

// 앱이 준비되면 창을 만든다
// 'ready' 이벤트: Electron이 완전히 로드됐을 때 발생
app.whenReady().then(() => {
  scheduleProgressFile(5000)
  setTimeout(() => { archiveOldReceipts(); archiveOldInbox() }, 60000)
  createWindow()
  focusPile = createFocusPile({ getMain: () => mainWin, runYpt, notice: text => sendToRenderer('focus-pile-notice', text) })
  startHitTestLoop()
  screen.on('display-removed', rescueIfOffscreen)
  screen.on('display-metrics-changed', rescueIfOffscreen)
  const config = loadConfig()
  mainWin.webContents.once('did-finish-load', () => { wantBriefing(); recheckInbox() })
  powerMonitor.on('unlock-screen', () => { wantBriefing(); recheckInbox() })
  powerMonitor.on('resume', () => recheckInbox())
  refreshCalendars(false)
  setInterval(() => refreshCalendars(false), 30 * 60 * 1000)
  // 로그인 시 자동 시작 (설정 창에서 끌 수 있음) — 개발용 실행(npm start)은 등록하지 않음
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: config.openAtLogin !== false })
  if (config.mailboxFolder) startMailboxWatcher(config.mailboxFolder)
})

let appQuitting = false
app.on('before-quit', () => { appQuitting = true; focusPile?.shutdown() })
ipcMain.on('quit-app', () => app.quit())

ipcMain.on('drag-window', (event, { dx, dy }) => {
  if (!mainWin) return
  const [x, y] = mainWin.getPosition()
  const [w, h] = mainWin.getSize()
  // 창 위쪽은 화면 밖일 수 있어서 두기 몸 위치로 화면을 고름
  const display = screen.getDisplayNearestPoint({ x: x + Math.round(w / 2), y: y + h - CHAR_HEIGHT / 2 })
  const sb = display.bounds
  // 위로는 두기 몸 중심이 화면 맨 위에 닿을 때까지(위쪽 숨기기에 붙일 수 있게), 아래로는 머리 40px은 보이게
  const minY = sb.y - CHAR_HEIGHT / 2 - (h - CHAR_HEIGHT)
  const maxY = sb.y + sb.height - 40 - (h - CHAR_HEIGHT)
  const newX = Math.round(x + dx)
  const newY = Math.min(Math.max(Math.round(y + dy), minY), maxY)
  mainWin.setBounds({ x: newX, y: newY, width: w, height: h })
  clearTimeout(savePosTimer)
  savePosTimer = setTimeout(() => {
    if (!mainWin) return
    const [sx, sy] = mainWin.getPosition()
    const [, sh] = mainWin.getSize()
    const c = loadConfig()
    c.winPos = { x: sx, bottom: sy + sh }
    saveConfig(c)
  }, 500)
})
let savePosTimer = null

function archiveCount() { const n = Object.keys(loadState().archived || {}).length; return n ? ` (${n})` : '' }
// 네이티브 우클릭 메뉴
ipcMain.on('show-context-menu', (event, opts = {}) => {
  const menu = new Menu()
  if (opts.studying) {
    menu.append(new MenuItem({ label: '⏹ 중지', click: () => event.sender.send('ypt-menu', 'stop') }))
    menu.append(new MenuItem({ label: '🔁 과목 변경', click: () => event.sender.send('ypt-menu', 'change') }))
    const fgc = focusGuardConfig()
    if (fgc.enabled && (fgc.sites.length || fgc.apps.length)) {
      const names = fgc.sites.map(d => ({ youtube: '유튜브', instagram: '인스타' }[d.split('.')[0]] || d.split('.')[0])).join('·')
      menu.append(new MenuItem({ label: '🎬 허용 모드 (이번 공부만)', type: 'checkbox', checked: guardAllowSites,
        click: (item) => { guardAllowSites = item.checked; if (item.checked) guardUsage.clear(); event.sender.send('focus-allow-changed', { on: item.checked }) } }))
    }
    menu.append(new MenuItem({ label: '📋 오늘 브리핑', click: showTodayBriefing }))
    menu.append(new MenuItem({ label: `🗂 보관함${archiveCount()}`, click: showArchive }))
    if (focusPile && mainWin && event.sender === mainWin.webContents) {
      menu.append(new MenuItem({ label: '📖 공부로 돌아가기', click: () => focusPile.backToStudy() }))
    }
    menu.append(new MenuItem({ type: 'separator' }))
  }
  menu.append(new MenuItem({ label: '🧧 액막이 두기', click: () => event.sender.send('play-dugi-motion', 'A5') }))
  menu.append(new MenuItem({ label: '🍠 고구마 두기', click: () => event.sender.send('play-dugi-motion', 'A4') }))
  menu.append(new MenuItem({ type: 'separator' }))
  if (!opts.studying) menu.append(new MenuItem({ label: '📋 오늘 브리핑', click: showTodayBriefing }))
  if (!opts.studying) menu.append(new MenuItem({ label: `🗂 보관함${archiveCount()}`, click: showArchive }))
  if (!opts.studying) menu.append(new MenuItem({ label: '📅 다음 주 초안 열기', click: reopenWeeklyDraft }))
  if (!opts.studying) menu.append(new MenuItem({ label: '🌙 오늘 마무리', click: () => sendToRenderer('plan-wrapup-time', localDate()) }))
  if (!opts.studying) menu.append(new MenuItem({ label: '📊 이번 주 기록 보내기', click: () => sendToRenderer('week-report-time') }))
  menu.append(new MenuItem({ label: '⚙️ 설정…', click: openSettings }))
  menu.append(new MenuItem({ label: '❓ 도움말', click: openHelp }))
  menu.append(new MenuItem({ type: 'separator' }))
  menu.append(new MenuItem({ label: '종료', click: () => app.quit() }))
  menu.popup({ window: BrowserWindow.fromWebContents(event.sender) })
})

// 도움말 창 — 탭(책갈피)으로 기능별 사용법
let helpWin = null
function openHelp() {
  if (helpWin && !helpWin.isDestroyed()) { helpWin.show(); helpWin.focus(); return }
  helpWin = new BrowserWindow({ width: 560, height: 720, minWidth: 460, minHeight: 480, title: '두기 도움말', titleBarStyle: 'hiddenInset', backgroundColor: '#ffffff', webPreferences: { contextIsolation: true } })
  helpWin.loadFile('help.html')
  helpWin.on('closed', () => { helpWin = null })
  app.focus({ steal: true })
}

ipcMain.on('open-help', () => openHelp())

// 설정 창 — 우편함·노션·열품타 색상·자동 실행을 한 곳에서
let settingsWin = null
function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show()
    settingsWin.focus()
    return
  }
  settingsWin = new BrowserWindow({
    width: 460,
    height: 640,
    title: '두기 설정',
    titleBarStyle: 'hiddenInset',
    vibrancy: 'under-window',
    visualEffectState: 'active',
    backgroundColor: '#00000000',
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  })
  settingsWin.loadFile('settings.html')
  settingsWin.on('closed', () => { settingsWin = null })
  app.focus({ steal: true })
}

// ── 가장자리 숨기기 — 놓은 두기 몸 중심과 사용 가능 영역(메뉴 막대·Dock 제외) 가장자리 사이 거리로 판단 ──
// 좌우·아래: 가장자리 22 안쪽이거나 넘어섰으면 붙음 (손으로 끝까지 밀어 넣어도 붙게)
// 위: 몸 중심이 메뉴 막대 아랫선에 닿거나 넘어가야 붙음 (머리만 메뉴 막대에 걸쳐 두는 건 그대로 둘 수 있게)
const EDGE_SNAP = require(path.join(__dirname, 'assets', 'edge', 'edge-motion.js')).config.snap
ipcMain.handle('edge-check', (event, { px, py, cx, cy }) => {
  const d = screen.getDisplayNearestPoint({ x: Math.round(px), y: Math.round(py) })
  const wa = d.workArea
  const inside = {
    left: cx - wa.x,
    right: wa.x + wa.width - cx,
    bottom: wa.y + wa.height - cy,
    top: cy - wa.y
  }
  const limit = { left: EDGE_SNAP, right: EDGE_SNAP, bottom: EDGE_SNAP, top: 0 }
  const near = Object.entries(inside).filter(([k, v]) => v <= limit[k]).sort((a, b) => (a[1] - limit[a[0]]) - (b[1] - limit[b[0]]))
  return { side: near.length ? near[0][0] : null, workArea: wa }
})
ipcMain.handle('set-window-pos', (event, { x, y }) => {
  if (!mainWin || mainWin.isDestroyed()) return
  mainWin.setBounds({ x: Math.round(x), y: Math.round(y), width: WIN_WIDTH, height: WIN_HEIGHT })
})
// 두기가 있던 모니터가 빠지면 기본 화면 안쪽으로 데려오고 숨기기를 풂
function rescueIfOffscreen() {
  if (!mainWin || mainWin.isDestroyed()) return
  const b = mainWin.getBounds()
  const body = { x: b.x + b.width / 2, y: b.y + b.height - CHAR_HEIGHT / 2 }
  const onScreen = screen.getAllDisplays().some(d => {
    const r = d.bounds
    return body.x >= r.x && body.x < r.x + r.width && body.y >= r.y && body.y < r.y + r.height
  })
  if (onScreen) return
  const wa = screen.getPrimaryDisplay().workArea
  mainWin.setBounds({ x: Math.round(wa.x + wa.width - WIN_WIDTH - 40), y: Math.round(wa.y + wa.height - WIN_HEIGHT - 40), width: WIN_WIDTH, height: WIN_HEIGHT })
  sendToRenderer('edge-reset')
}

ipcMain.on('open-settings', openSettings)
// 스포이드: 다른 창 색을 집으려면 화면 기록 권한 필요 — 상태 확인 / 요청(맥이 목록에 두기를 올리고 허용 창을 띄움) + 시스템 설정 열기
ipcMain.handle('screen-access', () => ({ status: systemPreferences.getMediaAccessStatus('screen') }))
ipcMain.handle('screen-access-request', async () => {
  try { await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }) } catch {}
  const status = systemPreferences.getMediaAccessStatus('screen')
  if (status !== 'granted') shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
  return { status }
})

function broadcast(channel, data) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(channel, data)
  }
}

ipcMain.handle('get-login-item', () => loadConfig().openAtLogin !== false)
ipcMain.handle('set-login-item', (event, on) => {
  const c = loadConfig(); c.openAtLogin = !!on; saveConfig(c)
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!on })
  return !!on
})

// 우편함 폴더 선택
ipcMain.handle('select-mailbox-folder', async () => {
  const parent = BrowserWindow.getFocusedWindow() || mainWin
  const result = await dialog.showOpenDialog(parent, {
    properties: ['openDirectory'],
    title: '두기 우편함 상위 폴더 선택 (inbox·receipts가 들어있는 폴더)'
  })
  if (result.canceled) return null
  const folder = result.filePaths[0]
  const config = loadConfig()
  config.mailboxFolder = folder
  saveConfig(config)
  startMailboxWatcher(folder)
  return folder
})

ipcMain.handle('get-mailbox-folder', () => loadConfig().mailboxFolder || null)

// 영수증 쓰기
ipcMain.on('write-receipt', (event, { notificationId, taskId, action, snoozeUntil, test, extra }) => {
  writeReceipt({ notificationId, taskId, action, snoozeUntil, test, extra })
})
function writeReceipt({ notificationId, taskId, action, snoozeUntil, test, extra }) {
  const config = loadConfig()
  if (!config.mailboxFolder) return
  const receiptsPath = path.join(config.mailboxFolder, 'receipts')
  try { fs.mkdirSync(receiptsPath, { recursive: true }) } catch {}

  const receiptId = `${notificationId}-${action}-${Date.now()}`
  const receipt = { schemaVersion: 1, kind: 'receipt', receiptId, notificationId, taskId, test: !!test, action, actedAt: new Date().toISOString() }
  if (action === 'snoozed') receipt.snoozeUntil = snoozeUntil || new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
  if (action === 'added' && extra) Object.assign(receipt, { addedTo: extra.addedTo, remindAt: extra.remindAt || null, alsoNotify: !!extra.alsoNotify })

  const finalPath = path.join(receiptsPath, `receipt--${receiptId}.json`)
  const tmpPath = finalPath + '.tmp'
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(receipt, null, 2))
    fs.renameSync(tmpPath, finalPath)
  } catch (err) {
    console.error('영수증 쓰기 실패:', err)
    return
  }

  const state = loadState()
  if (action !== 'snoozed' && action !== 'added') state.seen[notificationId] = true
  if (action === 'completed') {
    if (!state.completed.includes(taskId)) state.completed.push(taskId)
    delete state.snoozed[taskId]
    const linked = (state.added || {})[taskId]
    if (linked && linked.id && linked.type !== 'event') runCalendars('reminder-complete', linked.id)   // 미리알림도 완료 (캘린더 일정은 체크가 없음)
  } else if (action === 'dismissed') {
    state.dismissed = state.dismissed || []
    if (taskId && !state.dismissed.includes(taskId)) state.dismissed.push(taskId)
    if (state.dismissed.length > 500) state.dismissed = state.dismissed.slice(-500)
    if (state.archived) delete state.archived[taskId]
    delete state.snoozed[taskId]
  } else if (action === 'snoozed') {
    state.snoozed[taskId] = receipt.snoozeUntil
  }
  saveState(state)
}

// ── 보관함 — 나중에 다시 볼 알림(공고 등). 내 일정이 아니라 브리핑·캘린더와 따로. + 로 추가하거나 버리면 빠짐 ──
function archiveList() {
  const state = loadState()
  const a = state.archived || {}
  const now = Date.now()
  let changed = false
  for (const [k, v] of Object.entries(a)) {   // 마감 지나고 일주일이면 정리
    const end = v.item.dueAt
    if (end && now - new Date(end).getTime() > 7 * 24 * 3600 * 1000) { delete a[k]; changed = true }
  }
  if (changed) { state.archived = a; saveState(state) }
  const due = (x) => (x.dueAt ? new Date(x.dueAt).getTime() : 9e15)
  return Object.values(a).map(v => ({ ...v.item, archived: true, savedAt: v.savedAt, past: !!(v.item.dueAt && new Date(v.item.dueAt).getTime() < now) }))
    .sort((x, y) => (Number(x.past) - Number(y.past)) || (due(x) - due(y)))
}
ipcMain.handle('archive-get', () => archiveList())
ipcMain.handle('mail-archive', (event, item) => {
  if (!item || typeof item.taskId !== 'string' || !item.taskId) return archiveList()
  const keep = ['notificationId', 'taskId', 'test', 'type', 'priority', 'title', 'detail', 'tag', 'source', 'dueAt', 'url', 'suggest', 'suggestedStartAt', 'estimatedMinutes', 'createdAt']
  const it = {}
  for (const k of keep) if (item[k] != null) it[k] = item[k]
  if (!it.dueAt && item.expiresAt) it.dueAt = item.expiresAt   // 공고는 보통 expiresAt이 마감
  const state = loadState()
  state.archived = state.archived || {}
  state.archived[item.taskId] = { item: it, savedAt: new Date().toISOString() }
  saveState(state)
  writeReceipt({ notificationId: item.notificationId, taskId: item.taskId, action: 'saved', test: item.test })
  return archiveList()
})
ipcMain.handle('archive-remove', (event, { taskId, discard }) => {
  const state = loadState()
  const v = (state.archived || {})[taskId]
  if (v) {
    delete state.archived[taskId]
    saveState(state)
    if (discard) writeReceipt({ notificationId: v.item.notificationId, taskId, action: 'dismissed', test: v.item.test })
  }
  return archiveList()
})
function showArchive() { sendToRenderer('show-archive', archiveList()) }

// 고르지 않고 카드를 닫은 알림 → 설정한 간격 뒤에 다시 알려 줌
const MAIL_DEFAULTS = { remind: '1h', remindHours: 3 }
function mailSettings() { return { ...MAIL_DEFAULTS, ...(loadConfig().mail || {}) } }
function remindUntil(cfg = mailSettings(), now = new Date()) {
  if (cfg.remind === '21') {
    const t = new Date(now); t.setHours(21, 0, 0, 0)
    if (t <= now) t.setDate(t.getDate() + 1)
    return t
  }
  const hours = cfg.remind === '24h' ? 24 : cfg.remind === 'custom' ? Math.max(0.25, Number(cfg.remindHours) || 3) : 1
  return new Date(now.getTime() + hours * 3600 * 1000)
}
ipcMain.on('mailbox-defer', (event, { notificationIds = [] }) => {
  const state = loadState()
  state.deferred = state.deferred || {}
  const until = remindUntil().toISOString()
  for (const id of notificationIds) if (typeof id === 'string') state.deferred[id] = until
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000   // 오래된 기록 정리
  for (const [id, t] of Object.entries(state.deferred)) if (new Date(t).getTime() < cutoff) delete state.deferred[id]
  saveState(state)
})
ipcMain.handle('mail-settings-get', () => mailSettings())
ipcMain.handle('mail-settings-set', (event, next) => {
  const c = loadConfig()
  const remind = ['1h', '21', '24h', 'custom'].includes(next.remind) ? next.remind : '1h'
  c.mail = { remind, remindHours: Math.min(168, Math.max(0.25, Number(next.remindHours) || 3)) }
  saveConfig(c)
  broadcast('mail-settings-changed', c.mail)
  return c.mail
})

// ── 알림 태그 — 맥 캘린더(구글 캘린더 연결됨)의 캘린더 이름·색. 체크한 것만 색 태그, 나머지는 회색 "기타" ──
function calendarTool() {
  const bin = path.join(__dirname, 'scripts', 'calendars')
  if (fs.existsSync(bin)) return Promise.resolve(bin)
  return new Promise(resolve => {
    execFile('swiftc', ['-O', path.join(__dirname, 'scripts', 'calendars.swift'), '-o', bin], { timeout: 180000 }, (err, so, se) => {
      if (err) { console.error('[calendar] 컴파일 실패:', se); resolve(null) } else resolve(bin)
    })
  })
}
async function runCalendars(cmd, ...extra) {
  const bin = await calendarTool()
  if (!bin) return { ok: false, error: 'helper_missing' }
  return new Promise(resolve => {
    execFile(bin, [cmd, ...extra], { timeout: 130000 }, (err, stdout) => {
      try { resolve(JSON.parse(String(stdout || '').trim().split('\n').pop())) } catch { resolve({ ok: false, error: 'helper_failed' }) }
    })
  })
}
// prompt=false면 이미 허용된 경우에만 읽음 (권한 창은 설정에서 직접 누를 때만)
async function refreshCalendars(prompt = false) {
  if (!prompt) {
    const st = await runCalendars('status')
    if (!st.ok || st.status !== 'granted') return { ok: false, error: st.status || st.error }
  }
  const res = await runCalendars('list')
  if (res.ok) {
    const c = loadConfig()
    c.tagCalendars = res.calendars
    saveConfig(c)
    broadcast('tags-changed', tagMap())
  }
  return res
}
// 화면에 쓰는 태그 표: { loaded, map: { 캘린더이름: { enabled, color } } } — 새로 생긴 캘린더는 기본 체크
function tagMap() {
  const c = loadConfig()
  const prefs = c.tagPrefs || {}
  const map = {}
  for (const cal of c.tagCalendars || []) {
    const p = prefs[cal.name] || {}
    map[cal.name] = { enabled: p.enabled !== false, color: p.color || cal.color, account: cal.account, writable: cal.writable !== '',
      // 분류별 저장 위치 (+ 누를 때 미리 고름): saveTo 'reminder'|'calendar', calendar 이름, reminderList 목록 id
      saveTo: p.saveTo === 'calendar' ? 'calendar' : p.saveTo === 'reminder' ? 'reminder' : '', calendar: p.calendar || '', reminderList: p.reminderList || '' }
  }
  return { loaded: Array.isArray(c.tagCalendars) && c.tagCalendars.length > 0, map }
}
ipcMain.handle('tags-get', async () => ({ ...tagMap(), status: (await runCalendars('status')).status || 'unknown' }))
ipcMain.handle('tags-load', async () => { const r = await refreshCalendars(true); return { ...r, ...tagMap() } })
ipcMain.handle('tags-set', (event, { name, enabled, color, saveTo, calendar, reminderList }) => {
  const c = loadConfig()
  c.tagPrefs = c.tagPrefs || {}
  const p = c.tagPrefs[name] || {}
  if (typeof enabled === 'boolean') p.enabled = enabled
  if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) p.color = color
  if (['reminder', 'calendar', ''].includes(saveTo)) p.saveTo = saveTo
  if (typeof calendar === 'string') p.calendar = calendar.slice(0, 120)
  if (typeof reminderList === 'string') p.reminderList = reminderList.slice(0, 200)
  c.tagPrefs[name] = p
  saveConfig(c)
  const m = tagMap()
  broadcast('tags-changed', m)
  return m
})

// ── 미리알림 — 할 일 줄의 + 로 저장(저장 ≠ 완료). 두기에서 체크하면 미리알림도 완료, 반대로 미리알림에서 체크하면 두기도 완료 ──
ipcMain.handle('reminder-lists', async (event, opts) => {
  if (opts && opts.prompt === false) {
    const st = await runCalendars('reminder-status', '[]')
    if (!st.ok) return st
  }
  return runCalendars('reminder-lists')
})
// 할 일 번호(taskId)가 없는 브리핑 줄의 체크 — 두기 안에만 날짜별로 기록 (일주일 지나면 정리)
ipcMain.on('briefing-check', (event, { date, title }) => {
  if (typeof date !== 'string' || typeof title !== 'string') return
  const state = loadState()
  state.briefingChecked = state.briefingChecked || {}
  const list = state.briefingChecked[date] || []
  if (!list.includes(title)) list.push(title)
  state.briefingChecked[date] = list
  const cutoff = localDate(new Date(Date.now() - 7 * 24 * 3600 * 1000))
  for (const d of Object.keys(state.briefingChecked)) if (d < cutoff) delete state.briefingChecked[d]
  saveState(state)
})
// target: 'reminder'(미리알림 목록 listId) | 'event'(설정에서 체크한 캘린더 이름 calendar, 끝 시각 endAt)
ipcMain.handle('reminder-add', async (event, { target = 'reminder', taskId, notificationId, test, title, dueAt, endAt, notes, url, listId, calendar, alsoNotify, preview, addKey }) => {
  if (preview) return { ok: true, preview: true, list: target === 'event' ? calendar : '미리알림' }
  const res = target === 'event'
    ? await runCalendars('event-add', JSON.stringify({ calendar, title, start: dueAt || null, end: endAt || null, notes: notes || '', url: url || '' }))
    : await runCalendars('reminder-add', JSON.stringify({ title, dueAt: dueAt || null, notes: notes || '', url: url || '', listId: listId || null }))
  if (!res.ok) return res
  const state = loadState()
  state.added = state.added || {}
  // taskId가 없는 브리핑 줄은 제목으로 기억 → 다음에 브리핑을 열어도 + 대신 "추가함"으로 보임
  const key = taskId || (typeof addKey === 'string' && addKey ? 'brief:' + addKey.slice(0, 500) : '')
  if (key) {
    state.added[key] = { type: target, id: res.id, list: res.list, dueAt: dueAt || null, alsoNotify: !!alsoNotify, at: new Date().toISOString() }
    saveState(state)
  }
  if (taskId && state.archived && state.archived[taskId]) { delete state.archived[taskId]; saveState(state) }
  if (taskId) {
    if (notificationId) writeReceipt({ notificationId, taskId, action: 'added', test, extra: { addedTo: target === 'event' ? 'calendar' : 'reminder', remindAt: dueAt || null, alsoNotify: !!alsoNotify } })
  }
  return { ...res, added: key ? state.added[key] : null }
})
// 카드를 열 때 미리알림 쪽에서 완료된 게 있는지 확인 → 두기에도 완료로
ipcMain.handle('reminder-sync', async (event, ids) => {
  if (!Array.isArray(ids) || !ids.length) return { ok: true, status: {} }
  return runCalendars('reminder-status', JSON.stringify(ids.filter(x => typeof x === 'string')))
})

// ── 미리보기 — 예시 데이터로 카드만 띄움 (Drive 우편함에는 쓰지 않음, 버튼을 눌러도 기록 안 함) ──
function previewTags() {
  const names = Object.entries(tagMap().map).filter(([, v]) => v.enabled).map(([k]) => k)
  return names.length >= 3 ? names : ['학교', '수업', '근로', '개인']
}
ipcMain.on('mail-preview', (event, kind) => {
  const t = previewTags()
  const at = (h, m = 0, addDays = 0) => { const d = new Date(); d.setDate(d.getDate() + addDays); d.setHours(h, m, 0, 0); return d.toISOString() }
  if (kind === 'briefing') {
    sendToRenderer('mailbox-briefing', { auto: false, briefing: { date: localDate(), preview: true,
      text: '오늘 할 일이 많네요... 급한 것만 8개예요. 하나씩 같이 해 봐요',
      events: [
        { start: at(9, 0), end: at(10, 15), title: '논리회로', location: '공학관 301', tag: t[1] },
        { start: at(13, 0), end: at(15, 0), title: '학생지원팀 근로', location: '본관 2층', tag: t[2] || t[0] },
        { start: at(19, 30), end: at(20, 30), title: '헬스', tag: t[3] || t[0] }
      ],
      items: [
        { taskId: 'preview-1', notificationId: 'preview-1', priority: 'P1', tag: t[1], title: '인공지능개론 과제 3 제출', suggest: { title: '인공지능개론 과제 3 제출하기' }, suggestedStartAt: at(21, 0), estimatedMinutes: 90, source: 'I-Class', dueAt: at(23, 59), url: 'https://example.com' },
        { taskId: 'preview-lecture', notificationId: 'preview-lecture', done: true, priority: 'P1', tag: t[1], title: '논리회로 7주차 강의 시청', source: 'I-Class', dueAt: at(23, 59, 1) },
        { priority: 'P1', tag: t[3] || t[0], title: '병원 예약 — 13:20 출발', source: 'calendar', dueAt: at(14, 0) },
        { priority: 'P2', tag: t[2] || t[0], title: '근로 시간표 제출', source: 'mail', dueAt: at(18, 0, 2) },
        { priority: 'P2', tag: t[0], title: 'I-Class 새 공지: 기말 범위', source: 'I-Class', url: 'https://example.com' },
        { priority: 'P2', tag: '동아리', title: '동아리 회비 입금', source: 'kakao' },
        { priority: 'P3', tag: t[3] || t[0], title: '택배 수령', source: 'mail' },
        { priority: 'P3', tag: t[0], title: '도서관 책 반납', source: 'calendar', dueAt: at(18, 0, 4) }
      ] } })
  } else {
    sendToRenderer('mailbox-notifications', [
      { notificationId: 'preview-1', taskId: 'preview-1', preview: true, priority: 'P1', tag: t[1], title: '인공지능개론 과제 3 제출', suggest: { title: '인공지능개론 과제 3 제출하기' }, suggestedStartAt: at(21, 0), estimatedMinutes: 90, detail: 'I-Class 과제 — 아직 제출 안 함, 오늘 마감이에요', source: 'I-Class', dueAt: at(23, 59), url: 'https://example.com', createdAt: new Date().toISOString() },
      { notificationId: 'preview-ev', taskId: 'preview-ev', preview: true, type: 'event', tag: t[0], title: '김도국 교수님 랩미팅', start: at(16, 30, 1), end: at(17, 30, 1), location: '하-305', source: 'mail', createdAt: new Date().toISOString() },
      { notificationId: 'preview-rec', taskId: 'preview-rec', preview: true, type: 'recommendation', priority: 'P3', title: '모사재인 AI 신사업 기획 인턴', detail: '서울 출근, 최소 한 달. ITGO 경험을 써볼 만해요', source: 'dot', dueAt: at(23, 59, 7), url: 'https://example.com', createdAt: new Date().toISOString() },
      { notificationId: 'preview-2', taskId: 'preview-2', preview: true, priority: 'P2', tag: t[2] || t[0], title: '근로 시간표 제출', detail: '학생지원팀 메일 — 다음 학기 근로 가능 시간 회신', source: 'mail', dueAt: at(18, 0, 2), createdAt: new Date().toISOString() },
      { notificationId: 'preview-3', taskId: 'preview-3', preview: true, priority: 'P2', tag: t[0], title: 'I-Class 새 공지: 기말고사 범위 안내', source: 'I-Class', url: 'https://example.com', createdAt: new Date().toISOString() }
    ])
  }
})

// 확인만 누른 경우 (말풍선 닫기, 완료 아님)
ipcMain.on('mark-seen', (event, { notificationId }) => {
  const state = loadState()
  state.seen[notificationId] = true
  saveState(state)
})

// PDF 처리 요청
// 잠자기 방지 — 뚜껑을 닫아도 안 자려면 pmset disablesleep(관리자 권한)만 가능.
// /etc/sudoers.d/dugi-sleep 규칙이 있으면 암호 없이(sudo -n), 없으면 관리자 암호 창으로 대체
function readSleepDisabled() {
  return new Promise(resolve => {
    exec("pmset -g | grep 'SleepDisabled' | awk '{print $2}'", (err, stdout) => resolve(stdout.trim() === '1'))
  })
}

function setSleepDisabled(on) {
  const v = on ? '1' : '0'
  return new Promise(resolve => {
    execFile('/usr/bin/sudo', ['-n', '/usr/bin/pmset', '-a', 'disablesleep', v], (err) => {
      if (!err) return resolve(true)
      exec(`osascript -e 'do shell script "/usr/bin/pmset -a disablesleep ${v}" with administrator privileges'`, (err2) => resolve(!err2))
    })
  })
}

ipcMain.handle('get-sleep-state', () => readSleepDisabled())

ipcMain.handle('toggle-sleep', async () => {
  const wasOn = await readSleepDisabled()
  const ok = await setSleepDisabled(!wasOn)
  if (!ok) return { success: false }
  const nowOn = await readSleepDisabled()
  return { success: nowOn !== wasOn, nowEnabled: nowOn }
})

// ── 열품타 연동 — scripts/ypt(접근성으로 열품타 화면을 읽고 누름) 호출 ──
function yptTool() {
  const bin = path.join(__dirname, 'scripts', 'ypt')
  if (fs.existsSync(bin)) return Promise.resolve(bin)
  return new Promise(resolve => {
    execFile('swiftc', ['-O', path.join(__dirname, 'scripts', 'ypt.swift'), '-o', bin], { timeout: 180000 }, (err, so, se) => {
      if (err) { console.error('[ypt] 컴파일 실패:', se); resolve(null) } else resolve(bin)
    })
  })
}

// 열품타 조작은 한 번에 하나씩 (시간 읽기가 중지 버튼 누르는 중에 끼어들지 않게)
let yptQueue = Promise.resolve()
function runYpt(args) {
  const job = yptQueue.then(async () => {
    const bin = await yptTool()
    if (!bin) return { ok: false, error: 'helper_missing' }
    return new Promise(resolve => {
      execFile(bin, args, { timeout: 30000 }, (err, stdout) => {
        const line = String(stdout || '').trim().split('\n').pop()
        let res
        try { res = JSON.parse(line) } catch { return resolve({ ok: false, error: err ? 'helper_failed' : 'bad_output' }) }
        // 공부 중 과목을 못 읽었으면 화면 글자 중 아는 과목 이름 찾기 (정확히 같은 것 → 포함된 것)
        if (res && res.running && !res.subject && Array.isArray(res.texts)) {
          const names = loadConfig().yptSubjectNames || []
          const t = res.texts.map(x => String(x).trim())
          res.subject = names.find(n => t.includes(n)) || names.find(n => t.some(x => x.includes(n))) || undefined
        }
        resolve(res)
      })
    })
  })
  yptQueue = job.catch(() => {})
  return job
}

// 목록을 읽을 때마다 과목 이름을 기억 — 설정 창의 색상 목록에 씀
function rememberSubjects(res) {
  if (res && res.ok && Array.isArray(res.subjects) && res.subjects.length) logStudySeconds(res.subjects)
  if (res && res.ok && Array.isArray(res.subjects) && res.subjects.length) {
    const c = loadConfig(); c.yptSubjectNames = res.subjects.map(s => s.name); saveConfig(c)
    // 시험 과목인지 아직 안 정한 과목이 있으면 한 번 물어보기
    const unset = c.yptSubjectNames.filter(n => !(c.examSubjects || {})[n])
    if (unset.length) setTimeout(() => sendToRenderer('exam-setup-needed', unset), 1500)
  }
  return res
}
// ── 다음 날 계획 (닷 제안 dayplan--) — 확정하면 다시 확인받기 전엔 안 바뀜 ──
function readDayPlanFile(date) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(inboxDir(), `dayplan--${date}.json`), 'utf8'))
    if (d.kind !== 'day-plan' || d.schemaVersion !== 1 || d.date !== date) return null
    const item = (x, slot, kind) => {
      const text = str(x && (x.text || x.title), 200); if (!text) return null
      const nb = str(x.notionBlockId, 40).replace(/-/g, '')
      return { id: str(x.id, 120) || `${date}-${slot}-${text.slice(0, 20)}`, weekId: str(d.weekId, 20), date, slot, kind: 'task', must: kind === 'must',
        title: text, subject: subj(x.subject) || R.subjectOfTitle(text), goalId: str(x.goalId, 60), estimatedMinutes: posMin(x.estimatedMinutes), notionBlockId: /^[0-9a-f]{32}$/i.test(nb) ? nb : '' }
    }
    const slots = {}
    for (const k of ['morning', 'afternoon', 'evening']) {
      const v = d.slots && d.slots[k]
      if (!v) continue
      slots[k] = { must: (Array.isArray(v.must) ? v.must : []).map(x => item(x, k, 'must')).filter(Boolean), extra: (Array.isArray(v.extra) ? v.extra : []).map(x => item(x, k, 'extra')).filter(Boolean) }
    }
    const ft = d.firstTask && typeof d.firstTask === 'object' ? { subject: subj(d.firstTask.subject), goalId: str(d.firstTask.goalId, 60), slot: ['morning', 'afternoon', 'evening'].includes(d.firstTask.slot) ? d.firstTask.slot : '', text: str(d.firstTask.text, 200) } : null
    const risks = (Array.isArray(d.risks) ? d.risks : []).map(r => ({ goalId: str(r.goalId, 60), milestone: str(r.milestone, 80), status: str(r.status, 20), behind: str(r.behind, 40),
      options: (Array.isArray(r.options) ? r.options : []).map(o => ({ optionId: str(o.optionId, 40), text: str(o.text, 160) })).filter(o => o.optionId && o.text) })).filter(r => r.options.length)
    return { date, weekId: str(d.weekId, 20), status: d.status === 'confirmed' ? 'confirmed' : 'proposed', revision: Number.isFinite(+d.revision) ? +d.revision : 1, createdAt: validDate(d.createdAt), firstTask: ft, slots, risks, note: str(d.note, 200) }
  } catch { return null }
}
// 화면에 보일 하루 계획: 확정한 게 있으면 그 확정본, 닷이 더 새 안을 보냈으면 '수정 제안'으로 표시만
function dayPlanFor(date) {
  const file = readDayPlanFile(date)
  const conf = (loadState().dayplanConfirmed || {})[date]
  if (conf && conf.snapshot) {
    // 예전에 확정해 둔 사본도 과목 이름은 지금 기준으로
    for (const sl of Object.values(conf.snapshot.slots || {})) for (const x of [...(sl.must || []), ...(sl.extra || [])]) x.subject = subj(x.subject) || R.subjectOfTitle(x.title)
    if (conf.snapshot.firstTask) conf.snapshot.firstTask.subject = subj(conf.snapshot.firstTask.subject)
    // 수정본: 번호가 더 크거나, 번호가 같거나 작아도 더 나중에 만든 다른 내용이면 (닷이 번호를 다시 1부터 써도 놓치지 않게)
    const pending = file && (file.revision > conf.revision || (R.isLater(file.createdAt, conf.snapshot.createdAt) && JSON.stringify(file.slots) !== JSON.stringify(conf.snapshot.slots))) ? file : null
    return { ...conf.snapshot, status: 'confirmed', pendingRevision: pending ? pending.revision : null }
  }
  if (!file) return null
  return { ...file, status: file.status === 'confirmed' ? 'confirmed' : 'proposed', pendingRevision: null }
}
// ── 실제 공부 기록 (계획과 분리) ──
// 계획(주간 확정본·닷 하루 계획)은 '하려던 것', 기록(studyRecords)은 '실제로 한 번호'.
// 번호 범위가 있는 할 일의 완료는 항상 기록에서 계산 → 화면·채팅·밤 마무리·지난날 남은 일이 같은 결과를 읽음
// 기록 키: 과목 ID(공백 뺀 과목 이름) | 강의 자료 ID(05강 → 5강, 10주차-1 → 10w-1) → 번호별 { at, from }
const { stepRangeOf, subjectIdOf } = R   // 이름 읽기 규칙 (rules.js)
function stepRef(it) {   // { sid, unit, nums } — 번호 범위가 없는 할 일(L16, 복습 등)은 null → 예전처럼 체크 여부로만 판단
  if (!it || it.kind === 'fixed' || it.kind === 'deadline') return null
  const r = stepRangeOf(it.title), sid = r && subjectIdOf(it)
  if (!r || !sid || r.b < r.a || r.b - r.a > 30) return null
  return { sid, unit: r.unit, nums: Array.from({ length: r.b - r.a + 1 }, (_, i) => r.a + i) }
}
function recordsOf(st, ref) { return (st.studyRecords || {})[`${ref.sid}|${ref.unit}`] || {} }
function addRecords(st, ref, nums, from) {
  st.studyRecords = st.studyRecords || {}
  const k = `${ref.sid}|${ref.unit}`, u = st.studyRecords[k] = st.studyRecords[k] || {}
  let changed = false
  for (const n of nums) if (ref.nums.includes(n) && !u[n]) { u[n] = { at: new Date().toISOString(), from }; changed = true }
  return changed
}
function dropRecords(st, ref, from) {
  const u = recordsOf(st, ref); let changed = false
  for (const n of Object.keys(u)) if (u[n].from === from) { delete u[n]; changed = true }
  return changed
}
function rangeTitle(it, nums) {
  const unit = String(it.title).match(/\d{1,2}\s*(?:강|주차(?:-\d+)?)|L\s*\d{1,2}(?:\s*[·,]\s*\d{1,2})*/)
  if (!unit || !nums.length) return ''
  const run = nums.length > 1 && nums[nums.length - 1] - nums[0] === nums.length - 1
  return `${String(it.title).slice(0, unit.index).trim()} ${unit[0]} ${run ? `${nums[0]}~${nums[nums.length - 1]}` : nums.join('·')}번`
}
function applyRenames(items) {
  const rn = loadState().planRenames || {}
  for (const it of items) { const t = rn[`${it.weekId}:${it.id}`]; if (t) it.title = t }
}
// 닷 하루 계획 필수 계획 ↔ 주간 할 일 연결: 같은 과목에서 범위가 겹치면(단위가 달라 못 비교하면 같은 칸) 하루 계획이 대체(superseded)
function dayplanLinksFor(date, w, dp) {
  if (!dp || !w || w.kind !== 'task' || w.dpMust || String(w.id).startsWith('d')) return []
  const musts = Object.entries(dp.slots || {}).flatMap(([k, v]) => (v.must || []).map(x => ({ ...x, slot: k })))
  const wr = stepRangeOf(w.title)
  return musts.filter(x => {
    if (!x.subject || !(R.sameSubject(w.subject, x.subject) || R.subjectOfTitle(w.title) === x.subject)) return false
    const xr = stepRangeOf(x.title)
    if (wr && xr && wr.unit === xr.unit) return xr.a <= wr.b && wr.a <= xr.b
    return x.slot === (w.relocate || w.slot)
  })
}
// 하나의 판정기: 기록으로 완료·남은 번호를 정하고, 하루 계획이 대체한 주간 할 일은 '했는지 확인할 번호'(checkRest)만 따로 남김
//  · 하루 계획이 덮는 번호는 하루 계획 체크로, 안 덮는 번호(예: 7~8 중 7)는 밤 마무리에서 물어봄 — 자동 완료 안 함
//  · 예전 체크(planDone)·부분 확인(planPartDone)은 처음 한 번 기록으로 옮김
function resolvePlan(date, items, dp) {
  applyRenames(items)
  const st = loadState(), pdone = st.planDone || {}, part = st.planPartDone || {}
  st.recordsFromDone = st.recordsFromDone || {}
  let changed = false
  const refs = new Map()
  for (const it of items) {
    const ref = stepRef(it); if (!ref) continue
    refs.set(it, ref)
    const key = `${it.weekId}:${it.id}`
    if (pdone[key] && !st.recordsFromDone[key]) { addRecords(st, ref, ref.nums, key); st.recordsFromDone[key] = true; changed = true }
    if (part[key] && !st.recordsFromDone[`part:${key}`]) { addRecords(st, ref, part[key], `part:${key}`); st.recordsFromDone[`part:${key}`] = true; changed = true }
  }
  if (changed) saveState(st)
  for (const it of items) {
    const ref = refs.get(it)
    if (ref) {
      const rec = recordsOf(st, ref)
      it.doneNums = ref.nums.filter(n => rec[n]); it.restNums = ref.nums.filter(n => !rec[n])
      it.done = !it.restNums.length
      it.restTitle = it.doneNums.length && it.restNums.length ? rangeTitle(it, it.restNums) : ''
    }
    const links = dp ? dayplanLinksFor(date, it, dp) : []
    if (!links.length) continue
    it.dpLinked = links.map(x => x.id); it.superseded = true
    if (it.done || !ref) continue
    const lr = links.map(x => stepRangeOf(x.title))
    if (lr.some(r => !r || r.unit !== ref.unit)) continue   // 단위가 달라 비교 못 하면 물어볼 번호도 못 정함
    const planned = new Set(lr.flatMap(r => Array.from({ length: r.b - r.a + 1 }, (_, i) => r.a + i)))
    it.checkRest = it.restNums.filter(n => !planned.has(n))
    it.restTitle = it.checkRest.length ? rangeTitle(it, it.checkRest) : ''
  }
}
// 화면에 보일 하루 계획(필수·추가 할 일 완료도 같은 판정기로)
function resolvedDayPlan(date) {
  const dp = dayPlanFor(date)
  if (!dp) return null
  const pdone = loadState().planDone || {}
  const items = Object.values(dp.slots || {}).flatMap(sl => [...(sl.must || []), ...(sl.extra || [])])
  for (const it of items) { it.dpMust = true; it.done = !!pdone[`${it.weekId}:${it.id}`] }
  resolvePlan(date, items, null)
  return dp
}
// 기록으로 끝난 걸로 바뀐 할 일(주간·하루 계획): 두기 완료 표시 + 노션 체크 + receipts plan-done (이미 한 건 다시 안 보냄)
async function syncDerivedDone(date, via) {
  const token = loadConfig().notionToken
  for (let k = -7; k <= 7; k++) {
    const d = new Date(date + 'T00:00:00'); d.setDate(d.getDate() + k)
    const day = localDate(d)
    const dp = resolvedDayPlan(day)
    const items = [...Object.values(daySlots(day).slots).flat(), ...(dp ? Object.values(dp.slots).flatMap(sl => [...(sl.must || []), ...(sl.extra || [])]) : [])]
    for (const w of items) {
      const key = `${w.weekId}:${w.id}`
      if (w.kind !== 'task' || !w.done || !w.doneNums || (loadState().planDone || {})[key]) continue
      let notionUpdated = false
      const nb = String(w.notionBlockId || '').replace(/-/g, '')
      if (/^[0-9a-f]{32}$/i.test(nb) && token && !TEST_DIR) {
        try { const r = await notionTimeout(notionRequest('PATCH', `blocks/${nb}`, { to_do: { checked: true } }, token)); notionUpdated = !notionErr(r) && !!(r.to_do && r.to_do.checked) } catch {}
      }
      const st = loadState(); st.planDone = st.planDone || {}; st.planDone[key] = new Date().toISOString()
      st.recordsFromDone = st.recordsFromDone || {}; st.recordsFromDone[key] = true; saveState(st)
      writePlanReceipt('plan-done', w, { date: w.date || day, notionBlockId: nb || null, notionUpdated, via: { records: true, numbers: w.doneNums, dayplanItemIds: w.dpLinked || null, ...via } })
    }
  }
  if ((loadState().handoffSent || {})[date]) writeHandoff(date)   // 밤에 넘긴 뒤 체크·확인하면 넘긴 목록도 고침
}
// 밤 마무리 '했는지 확인': 했어요 → 그 번호를 기록에 넣음(주간 할 일 전체가 끝났으면 체크), 아직 → 닷에게 남은 번호로 알림
ipcMain.handle('plan-part', async (event, { item, nums, did }) => {
  if (!item || !WEEK_RE.test(item.weekId || '') || typeof item.id !== 'string' || !Array.isArray(nums)) return { ok: false }
  const ns = nums.map(Number).filter(n => Number.isInteger(n) && n > 0 && n < 100)
  if (!ns.length) return { ok: false }
  const key = `${item.weekId}:${item.id}`
  const ref = stepRef({ ...item, title: str(item.title, 200) })
  if (did && ref) { const st = loadState(); addRecords(st, ref, ns, `part:${key}`); saveState(st) }
  writePlanReceipt(did ? 'plan-part-done' : 'plan-part-left', item, { date: str(item.date, 10), slot: item.slot || null, numbers: ns, partTitle: str(item.restTitle, 200), notionBlockId: item.notionBlockId || null })
  if (did && item.date) { try { await syncDerivedDone(item.date, { partNumbers: ns }) } catch {} }
  return { ok: true }
})
ipcMain.handle('dayplan-confirm', (event, { date, useRevision }) => {
  const file = readDayPlanFile(date)
  if (!file) return { ok: false }
  const st = loadState()
  st.dayplanConfirmed = st.dayplanConfirmed || {}
  st.dayplanConfirmed[date] = { revision: file.revision, at: new Date().toISOString(), snapshot: file }
  for (const k of Object.keys(st.dayplanConfirmed)) if (k < localDate(new Date(Date.now() - 14 * 864e5))) delete st.dayplanConfirmed[k]
  saveState(st)
  writePlanReceipt('dayplan-confirm', { weekId: file.weekId, id: date, title: date }, { date, revision: file.revision })
  return { ok: true }
})
ipcMain.handle('dayplan-choice', (event, { date, goalId, optionId, text }) => {
  writePlanReceipt('dayplan-choice', { weekId: '', id: `${date}-${goalId}`, title: text || optionId }, { date, goalId, optionId })
  const st = loadState(); st.dayplanChoices = st.dayplanChoices || {}; st.dayplanChoices[`${date}:${goalId}`] = optionId; saveState(st)
  return { ok: true }
})
// 과목별 진도 요약: 완료한 범위 · 다음 중간 목표까지 남은 것 · 시험 날짜
function subjectSummary(date) {
  const st = loadState(), c = loadConfig()
  const out = []
  const seen = new Set()
  for (let k = -7; k <= 7; k++) {
    const d = new Date(date + 'T00:00:00'); d.setDate(d.getDate() + k)
    const p = findPlanFor(localDate(d))
    if (!p) continue
    let raw = null
    try { raw = JSON.parse(fs.readFileSync(path.join(inboxDir(), `weekly--${p.weekId}.json`), 'utf8')) } catch {}
    const exams = ((raw && Array.isArray(raw.exams)) ? raw.exams : []).map(e => ({ ...e, subject: subj(e.subject) }))
    for (const g of ((raw && raw.goals) || []).map(g => ({ ...g, subject: subj(g.subject) }))) {
      if (!g.subject || seen.has(g.subject)) continue
      seen.add(g.subject)
      const steps = Array.isArray(g.steps) ? g.steps.filter(x => typeof x === 'string') : []
      const norm = (t) => String(t || '').replace(/\s|까지/g, '')
      const last = (st.lastProgress || {})[g.subject]
      const textIdx = last ? steps.reduce((acc, x, i) => (norm(last.doneThrough).includes(norm(x)) ? i : acc), -1) : -1
      const startIdx = Math.max(0, steps.indexOf(g.startFrom))
      // 단계 완료: 번호가 있는 단계(05강 8번)는 실제 기록으로, 번호로 못 읽는 단계(L16 2번, 5장-1)만 손으로 적은 진도 글로
      const isDone = steps.map((x, i) => { const ref = stepRef({ kind: 'task', title: `${g.subject} ${x}`, subject: g.subject }); if (ref) { const rec = recordsOf(st, ref); return ref.nums.every(n => rec[n]) } return i <= textIdx })
      let nextIdx = steps.findIndex((x, i) => i >= startIdx && !isDone[i])
      if (nextIdx < 0) nextIdx = steps.length
      const doneIdx = nextIdx - 1   // 시작 지점부터 빈틈없이 끝낸 데까지
      const doneLabel = doneIdx >= startIdx ? `${steps[doneIdx]}까지` : (last && textIdx < 0 ? last.doneThrough : null)
      const ms = (Array.isArray(g.milestones) ? g.milestones : []).filter(m => m && m.date >= date).sort((a, b) => a.date.localeCompare(b.date))[0]
        || { date: g.targetDate, through: steps[steps.length - 1], title: g.title }
      const msIdx = steps.indexOf(ms.through)
      const left = msIdx >= 0 ? msIdx - doneIdx : null
      // 계획상 오늘까지 와 있어야 할 곳: 이번 주 시작 지점 ~ 중간 목표를 날짜로 고르게
      const span = Math.max(1, (new Date(ms.date) - new Date(p.weekStart)) / 864e5)
      const passed = Math.min(1, Math.max(0, (new Date(date) - new Date(p.weekStart)) / 864e5 / span))
      const expected = msIdx >= 0 ? startIdx - 1 + Math.round((msIdx - startIdx + 1) * passed) : null
      const exCfg = (c.examSubjects || {})[g.subject] || {}
      const exam = exams.find(e => e.subject === g.subject) || null
      out.push({ subject: g.subject, goalId: g.goalId, goalTitle: g.title, weekId: p.weekId, steps,
        done: doneLabel, doneRange: doneIdx >= startIdx && steps[startIdx] ? `${steps[startIdx]} ~ ${steps[doneIdx]}` : doneLabel,
        milestone: { date: ms.date, through: ms.through, title: ms.title || '' }, left,
        pace: left === null ? 'unknown' : left <= 0 ? 'ahead' : doneIdx >= expected ? 'ontrack' : 'behind',
        nextStep: nextIdx < steps.length ? steps[nextIdx] : null,
        examDate: (exam && exam.examDate) || exCfg.examDate || '', examName: (exam && exam.examName) || exCfg.examName || '',
        phases: exam && Array.isArray(exam.phases) ? exam.phases.map(ph => ({ title: str(ph.title, 30), start: ph.start, end: ph.end, goalId: ph.goalId || '' })) : [] })
    }
  }
  return out
}

// ── 진도 기록: 공부 멈출 때 "어디까지 했어욥?" (글자 하나) → receipts study-progress. 할 일 완료와 별개 ──
function subjectGoals(subject) {
  const out = []
  for (let k = -7; k <= 7; k++) {
    const d = new Date(); d.setDate(d.getDate() + k)
    const p = findPlanFor(localDate(d))
    if (!p) continue
    for (const g of p.goals || []) if (g.subject === subject && !out.some(x => x.goalId === g.goalId)) out.push({ ...g, weekId: p.weekId })
  }
  return out
}
ipcMain.handle('progress-info', (event, subject) => {
  const name = str(subject, 60)
  const c = loadConfig(), st = loadState()
  const goals = subjectGoals(name)
  const raw = []   // 주간 확정본의 steps (진도 추천용)
  for (let k = -7; k <= 7; k++) {
    const d = new Date(); d.setDate(d.getDate() + k)
    const p = findPlanFor(localDate(d))
    if (!p) continue
    const rawPlan = (() => { try { return JSON.parse(fs.readFileSync(path.join(inboxDir(), `weekly--${p.weekId}.json`), 'utf8')) } catch { return null } })()
    for (const g of (rawPlan && rawPlan.goals) || []) if (R.sameSubject(g.subject, name) && Array.isArray(g.steps)) for (const x of g.steps) if (typeof x === 'string' && !raw.includes(x)) raw.push(x)
  }
  const last = (st.lastProgress || {})[name] || null
  return { subject: name, target: !!((c.examSubjects || {})[name] || {}).exam || goals.length > 0, steps: raw, last, goalId: goals[0] ? goals[0].goalId : null, weekId: goals[0] ? goals[0].weekId : '',
    today: todayGoalFor(name, raw, last) }
})
// 오늘 이 과목 목표: 닷 하루 계획 '오늘 꼭 할 범위' → 없으면 주간 계획의 오늘 할 일. 진도 목록(steps)에서 위치도 찾음
const normStep = (t) => String(t || '').replace(/\s|까지/g, '')
// 글에서 진도 위치 찾기: ① 진도 이름이 통째로 들어 있으면 그것(가장 뒤) ② 아니면 '·' 앞 머리("05강 8번", "L16 2~4번"→"L16 4번")로 — 같은 머리가 여럿이면 첫 번째
function stepIndexIn(text, steps) {
  const parts = Array.isArray(text) ? text : String(text || '').split(/\s*[,/]\s*|\n/)
  let best = -1
  for (const part of parts) {
    const t = normStep(part)
    if (!t) continue
    let idx = -1
    steps.forEach((x, i) => { if (x && t.includes(normStep(x))) idx = i })
    if (idx < 0) {
      const rawHead = String(part).split('·')[0].trim(), head = normStep(rawHead)
      const m = rawHead.match(/^(.*?\s)(\d+)\s*~\s*(\d+)\s*번/)   // "L16 2~4번" → "L16 4번" (앞에 띄어쓰기 있는 범위만)
      const end = m ? normStep(`${m[1]}${m[3]}번`) : head
      for (const key of [end, head]) {
        const i = steps.findIndex(x => x && normStep(String(x).split('·')[0]) === key)
        if (i >= 0) { idx = i; break }
      }
      if (idx < 0) steps.forEach((x, i) => { const h = normStep(String(x).split('·')[0]); if (h && end && (end.includes(h) || h.includes(end)) && idx < 0) idx = i })
    }
    best = Math.max(best, idx)
  }
  return best
}
function todayGoalFor(name, steps, last, date) {
  if (!name) return null
  const today = date || localDate()
  let titles = []
  const dp = dayPlanFor(today)
  if (dp) titles = Object.values(dp.slots || {}).flatMap(sl => sl.must || []).filter(x => x.subject === name).map(x => x.title)
  if (!titles.length) {
    const { slots } = daySlots(today)
    titles = Object.values(slots).flat().filter(it => it.kind === 'task' && it.status !== 'moved' && (it.subject === name || (!it.subject && String(it.title).includes(name)))).map(it => String(it.title).replace(name, '').trim())
  }
  if (!titles.length) return null
  const goal = titles[titles.length - 1]
  const targetIdx = stepIndexIn(titles, steps)
  const lastIdx = last ? stepIndexIn(last.doneThrough, steps) : -1
  // 알약에 보일 짧은 목표: 진도 목록에서 찾았으면 그 진도("05강 8번 · 적응적 옵티마이저까지"), 아니면 '·' 앞 머리
  const label = targetIdx >= 0 ? `${steps[targetIdx]}까지` : String(goal).split('·')[0].trim()
  return { goal: label, detail: goal, targetIdx, lastIdx, left: targetIdx >= 0 ? steps.slice(lastIdx + 1, targetIdx + 1) : [] }
}
ipcMain.handle('today-goal-peek', async (event, { subject, date }) => { const info = await HANDLERS['progress-info'](null, subject); return todayGoalFor(subject, info.steps, info.last, date) })   // 점검용
ipcMain.handle('step-index', (event, { text, steps }) => stepIndexIn(text, Array.isArray(steps) ? steps : []))
ipcMain.handle('study-progress', (event, r) => {
  const subject = str(r && r.subject, 60), done = str(r && r.doneThrough, 80)
  if (!subject) return { ok: false }
  const st = loadState()
  st.progressPending = st.progressPending || {}
  if (!done) {   // [나중에] — 밤 마무리에서 한 번만 다시
    st.progressPending[subject] = { studiedMinutes: Math.round(r.studiedMinutes || 0), studyStartedAt: r.studyStartedAt || null, at: new Date().toISOString() }
    saveState(st)
    return { ok: true, later: true }
  }
  delete st.progressPending[subject]
  st.lastProgress = st.lastProgress || {}
  st.lastProgress[subject] = { doneThrough: done, recordedAt: new Date().toISOString() }
  saveState(st)
  writePlanReceipt('study-progress', { weekId: str(r.weekId, 20), id: subject, title: subject }, {
    goalId: r.goalId || null, subject, doneThrough: done, studiedMinutes: Math.round(r.studiedMinutes || 0),
    studyStartedAt: r.studyStartedAt || null, recordedAt: new Date().toISOString(), askedAt: r.askedAt === 'wrapup' ? 'wrapup' : 'stop' })
  return { ok: true }
})
ipcMain.handle('progress-pending', () => Object.entries(loadState().progressPending || {}).map(([subject, v]) => ({ subject, ...v })))
ipcMain.on('progress-pending-drop', (event, subject) => { const st = loadState(); if (st.progressPending) { delete st.progressPending[subject]; saveState(st) } })

// ── 시험 과목 (로드맵은 시험 과목만) — 설정 안 한 과목만 묻고, 설정에서 언제든 수정. 바뀌면 닷에게 subject-setup ──
ipcMain.handle('exam-subjects-get', () => {
  const c = loadConfig()
  return { names: c.yptSubjectNames || [], map: c.examSubjects || {} }
})
ipcMain.handle('exam-subjects-set', (event, list) => {
  if (!Array.isArray(list)) return { ok: false }
  const c = loadConfig()
  c.examSubjects = c.examSubjects || {}
  for (const x of list) {
    const name = str(x && x.name, 60)
    if (!name) continue
    const prev = c.examSubjects[name] || {}
    const next = { exam: !!x.exam, examDate: /^\d{4}-\d{2}-\d{2}$/.test(x.examDate || '') ? x.examDate : '', examName: str(x.examName, 30) || prev.examName || '', setAt: new Date().toISOString() }
    c.examSubjects[name] = next
    if (prev.exam !== next.exam || prev.examDate !== next.examDate) {
      writePlanReceipt('subject-setup', { weekId: '', id: name, title: name }, { subject: name, exam: next.exam, examDate: next.examDate || null, examName: next.examName || null, updatedAt: next.setAt })
    }
  }
  saveConfig(c)
  broadcast('exam-subjects-changed', { names: c.yptSubjectNames || [], map: c.examSubjects })
  return { ok: true, map: c.examSubjects }
})
async function readStudyStatus(event, launch) {
  const gate = ownedStudyGate(event), token = gate?.mark()
  // Startup observation never launches YPT or builds a missing native helper.
  if (!launch && !fs.existsSync(path.join(__dirname, 'scripts', 'ypt'))) return { ok: false, error: 'helper_missing' }
  const res = await runYpt(launch ? ['status', '--launch'] : ['status'])
  if (gate) gate.adopt(token, res)
  return launch ? rememberSubjects(res) : res
}
ipcMain.handle('ypt-list', event => readStudyStatus(event, true))
// 두기를 더블클릭·[공부 시작]처럼 직접 누른 때: 내려져 있거나 다른 데스크톱이면 창을 데려와서 읽음
ipcMain.handle('ypt-list-pull', async event => {
  const gate = ownedStudyGate(event), token = gate?.mark()
  const res = await runYpt(['status', '--launch', '--pull'])
  yptLog('list-pull', res)
  if (gate) gate.adopt(token, res)
  return rememberSubjects(res)
})
ipcMain.handle('ypt-existing', event => {
  if (!mainWin || mainWin.isDestroyed() || event.sender !== mainWin.webContents) return { ok: false }
  return readStudyStatus(event, false)
})
function ownedStudyGate(event) {
  return mainWin && !mainWin.isDestroyed() && event.sender === mainWin.webContents
    ? focusPile?.gate : null
}
ipcMain.handle('ypt-start', async (event, name) => {
  const gate = ownedStudyGate(event), token = gate?.begin('start')
  const res = await runYpt(['start', name])
  gate?.finish(token, 'start', res)
  return res
})
ipcMain.handle('ypt-stop', async (event) => {
  const gate = ownedStudyGate(event), token = gate?.begin('stop')
  const res = await runYpt(['stop'])
  yptLog('stop', res)
  gate?.finish(token, 'stop', res)
  return rememberSubjects(res)
})
// 열품타 확인 기록 — 공부가 저절로 끝났을 때 원인을 보려고 (~/Library/Logs/Dugi/ypt.log, 1MB 넘으면 새로)
function yptLog(kind, res) {
  try {
    const dir = path.join(app.getPath('home'), 'Library', 'Logs', 'Dugi')
    fs.mkdirSync(dir, { recursive: true })
    const f = path.join(dir, 'ypt.log')
    try { if (fs.statSync(f).size > 1024 * 1024) fs.renameSync(f, f + '.1') } catch {}
    const front = lastFrontApp ? ` front=${lastFrontApp}` : ''
    fs.appendFileSync(f, `${new Date().toISOString()} ${kind} ok=${res && res.ok} running=${res && res.running} err=${res && res.error || ''} focus=${res && res.focus || ''}${front}\n`)
  } catch {}
}
let lastFrontApp = ''
ipcMain.handle('ypt-focus', async (event) => {
  const gate = ownedStudyGate(event), token = gate?.mark()
  const res = await runYpt(['focus'])
  yptLog('poll', res)
  gate?.poll(token, res)
  return res
})
ipcMain.handle('ypt-known-subjects', () => loadConfig().yptSubjectNames || [])

// ── 집중 모드 감시 — 공부 중 금지 앱·사이트를 설정한 분 넘게 쓰면 두기가 알리고(닫기·머리 떨어뜨리기 선택) ──
const FOCUS_DEFAULTS = { enabled: false, minutes: 5, autoClose: true, dropHeads: true, apps: [], sites: [] }
const GUARD_TICK_SEC = 5
function focusGuardConfig() { return { ...FOCUS_DEFAULTS, ...(loadConfig().focusGuard || {}) } }

function focusTool() {
  const bin = path.join(__dirname, 'scripts', 'focusguard')
  if (fs.existsSync(bin)) return Promise.resolve(bin)
  return new Promise(resolve => {
    execFile('swiftc', ['-O', path.join(__dirname, 'scripts', 'focusguard.swift'), '-o', bin], { timeout: 180000 }, (err, so, se) => {
      if (err) { console.error('[focus] 컴파일 실패:', se); resolve(null) } else resolve(bin)
    })
  })
}
async function runFocus(args) {
  const bin = await focusTool()
  if (!bin) return { ok: false, error: 'helper_missing' }
  return new Promise(resolve => {
    execFile(bin, args, { timeout: 15000 }, (err, stdout) => {
      try { resolve(JSON.parse(String(stdout || '').trim().split('\n').pop())) } catch { resolve({ ok: false, error: 'helper_failed' }) }
    })
  })
}

// "https://www.youtube.com/watch?v=…" → "youtube.com"
function siteHost(text) {
  return String(text || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:\s]/)[0]
}
function matchGuardTarget(cfg, front) {
  const app = cfg.apps.find(a => a.bundleId === front.bundleId)
  if (app) return { key: 'app:' + app.bundleId, label: app.name, kind: 'app', bundleId: app.bundleId }
  const host = front.url ? siteHost(front.url) : ''
  const site = host && cfg.sites.find(d => host === d || host.endsWith('.' + d))
  if (site) return { key: 'site:' + site, label: site, kind: 'site', bundleId: front.bundleId }
  // 독의 웹 앱인데 주소를 못 읽었으면 앱 이름으로: "YouTube" ↔ youtube.com
  if (front.webApp) {   // 주소가 블록 목록에 없더라도 앱 이름이 맞으면
    const name = String(front.name || '').toLowerCase().replace(/[^a-z0-9가-힣]/g, '')
    const byName = name && cfg.sites.find(d => d.split('.')[0].replace(/[^a-z0-9]/g, '') === name)
    if (byName) return { key: 'site:' + byName, label: byName, kind: 'webapp', bundleId: front.bundleId }
  }
  return null
}

let studyActive = false
const guardUsage = new Map()   // 대상별로 이번 공부 중 맨 앞에서 쓴 초
let guardBusy = false
let guardActing = false
let guardLast = null   // 마지막 확인 결과 (설정 창·점검용)
let guardPrevTick = null   // 직전 확인 { key, at }
let guardAllowSites = false   // 허용 모드 (열품타 허용앱처럼) — 켜면 설정한 앱·사이트 모두 안 끔. 이번 공부 동안만, 공부 끝나면 꺼짐
function siteWords(cfg) { return [...new Set(cfg.sites.map(d => d.split('.')[0]).filter(Boolean))] }   // youtube.com → youtube (탭 제목에서 찾음)
ipcMain.on('focus-allow', (event, on) => { guardAllowSites = !!on; if (on) guardUsage.clear() })
let studyStartedAt = 0
ipcMain.on('study-active', (event, on) => {
  if (on && !studyActive) studyStartedAt = Date.now()
  studyActive = !!on
  if (!studyActive) { guardUsage.clear(); guardAllowSites = false }
})

async function guardAct(target, cfg) {
  guardActing = true
  try {
    sendToRenderer('focus-guard', { label: target.label, minutes: cfg.minutes, close: cfg.autoClose })
    if (cfg.dropHeads && focusPile) void focusPile.testDrop({ silent: true })
    if (!cfg.autoClose) return
    await new Promise(r => setTimeout(r, 5000))
    // 5초 안에 다른 데로 옮겼으면 닫지 않음
    if (!studyActive || guardAllowSites) return
    let res
    if (target.kind === 'sites') {   // 허용 모드가 아니면 최소화(⌘M)한 창만 빼고 유튜브·인스타 탭·웹 앱 창을 전부 닫음
      if (guardAllowSites) return
      res = await runFocus(['close', JSON.stringify(siteWords(cfg))])
    } else {
      const now = await runFocus(['front'])   // 앱: 5초 안에 다른 데로 옮겼으면 닫지 않음
      const still = now.ok ? matchGuardTarget(cfg, now) : null
      if (!still || still.key !== target.key) return
      res = await runFocus(['quit', target.bundleId])
    }
    sendToRenderer('focus-guard-done', { label: target.label, ok: !!res.ok, pending: !!res.pending })
  } finally { guardActing = false }
}

setInterval(async () => {
  if (true) return   // 2026-11-30: 공부 중 딴짓도 다이너마이트가 맡음 (아래 ② 참고). 옛 감시는 남겨만 둠
  if (!studyActive || guardBusy || guardActing || guardAllowSites) return   // 허용 모드면 아무것도 안 셈
  const cfg = focusGuardConfig()
  if (!cfg.enabled || (!cfg.apps.length && !cfg.sites.length)) return
  guardBusy = true
  try {
    const front = await runFocus(['front'])
    if (front && front.ok) lastFrontApp = front.bundleId || ''
    let target = front.ok ? matchGuardTarget({ ...cfg, sites: [] }, front) : null   // 앱은 맨 앞일 때만
    if (!target && cfg.sites.length && !guardAllowSites) {   // 사이트는 맨 앞 탭이 아니어도: 최소화 안 한 창의 열린 탭 전부
      const sc = await runFocus(['scan', JSON.stringify(siteWords(cfg))])
      if (sc.ok && sc.hits && sc.hits.length) {
        const label = [...new Set(sc.hits.map(h => { const t = h.title.toLowerCase(); return siteWords(cfg).find(w => t.includes(w)) }).filter(Boolean))]
          .map(w => ({ youtube: '유튜브', instagram: '인스타' }[w] || w)).join('·')
        target = { key: 'sites', kind: 'sites', label: `${label} 탭`, hits: sc.hits.length }
      }
    }
    guardLast = { at: Date.now(), front: front.ok ? { name: front.name, bundleId: front.bundleId, host: front.url ? siteHost(front.url) : null } : { error: front.error }, target: target && target.label }
    const now = Date.now()
    const prev = guardPrevTick
    guardPrevTick = target ? { key: target.key, at: now } : null
    if (!front.ok) return
    if (!target) return
    // 실제로 흐른 시간만큼 (확인이 오래 걸리는 웹 앱도 제대로 세게). 직전 확인도 같은 대상일 때만, 한 번에 최대 15초
    const step = prev && prev.key === target.key ? Math.min(15, Math.max(1, (now - prev.at) / 1000)) : GUARD_TICK_SEC
    const used = (guardUsage.get(target.key) || 0) + step
    guardUsage.set(target.key, used)
    if (used >= cfg.minutes * 60) {
      guardUsage.set(target.key, 0)
      void guardAct(target, cfg)
    }
  } finally { guardBusy = false }
}, GUARD_TICK_SEC * 1000)

ipcMain.handle('focus-guard-get', () => focusGuardConfig())
ipcMain.handle('focus-guard-scan', () => runFocus(['scan', JSON.stringify(siteWords(focusGuardConfig()))]))   // 점검용: 지금 잡히는 탭 (읽기만)
ipcMain.handle('focus-guard-status', () => ({ studyActive, allowSites: guardAllowSites, last: guardLast, usage: Object.fromEntries(guardUsage) }))
ipcMain.handle('focus-guard-set', (event, next) => {
  const c = loadConfig()
  const sites = [...new Set((next.sites || []).map(siteHost).filter(d => d.includes('.')))]
  const apps = (next.apps || []).filter(a => a && a.bundleId && a.name)
  const minutes = Math.min(240, Math.max(1, Math.round(Number(next.minutes) || FOCUS_DEFAULTS.minutes)))
  c.focusGuard = { enabled: !!next.enabled, autoClose: !!next.autoClose, dropHeads: !!next.dropHeads, minutes, apps, sites }
  saveConfig(c)
  return c.focusGuard
})
// 금지할 앱 고르기 — 응용 프로그램 폴더에서 .app 선택 → 이름과 번들 ID
ipcMain.handle('focus-guard-pick-app', async () => {
  const parent = BrowserWindow.getFocusedWindow() || undefined
  const r = await dialog.showOpenDialog(parent, {
    title: '집중할 때 막을 앱 고르기', defaultPath: '/Applications', buttonLabel: '추가',
    properties: ['openFile', 'multiSelections'], filters: [{ name: '앱', extensions: ['app'] }]
  })
  if (r.canceled) return []
  return r.filePaths.map(p => {
    let bundleId = ''
    try { bundleId = require('child_process').execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(p, 'Contents', 'Info.plist')]).toString().trim() } catch {}
    return { name: path.basename(p, '.app'), bundleId }
  }).filter(a => a.bundleId && a.bundleId !== 'com.minju.dugi' && a.bundleId !== 'com.pallo.passionTimerScoped')
})

// 과목 색상 — 열품타 접근성 정보엔 색이 없어서 두기에서 직접 고른 색을 설정 파일에 저장
ipcMain.handle('ypt-colors', () => loadConfig().yptColors || {})
ipcMain.handle('ypt-color-set', (event, { name, color }) => {
  const c = loadConfig()
  c.yptColors = { ...(c.yptColors || {}), [name]: color }
  saveConfig(c)
  broadcast('ypt-colors-changed', c.yptColors)
  return c.yptColors
})

// 블로그 사진 파일 피커 (Finder 레이어 문제 대신 네이티브 다이얼로그)
ipcMain.handle('open-image-picker', async () => {
  // 부모 창 없이 띄움 — 작은 투명 창에 시트로 붙으면 창 위치가 틀어짐
  const result = await dialog.showOpenDialog({
    title: '블로그에 쓸 사진을 선택해욥!',
    buttonLabel: '전송',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '이미지', extensions: ['jpg', 'jpeg', 'png', 'heic', 'heif', 'webp', 'gif'] }]
  })
  return result.canceled ? [] : result.filePaths
})

// 밝기 최소화 — DisplayServices로 내장 디스플레이 밝기를 직접 0으로 (키 입력 흉내 X)
function brightnessTool() {
  const bin = path.join(__dirname, 'scripts', 'brightness')
  if (fs.existsSync(bin)) return Promise.resolve(bin)
  return new Promise(resolve => {
    execFile('swiftc', ['-O', path.join(__dirname, 'scripts', 'brightness.swift'), '-o', bin], { timeout: 120000 }, (err, so, se) => {
      if (err) { console.error('[brightness] 컴파일 실패:', se); resolve(null) } else resolve(bin)
    })
  })
}

ipcMain.handle('minimize-brightness', async () => {
  const bin = await brightnessTool()
  if (!bin) return false
  return new Promise(resolve => {
    execFile(bin, ['set', '0'], { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) { console.error('[brightness] 실패:', stderr); resolve(false) } else resolve(true)
    })
  })
})

let currentPdfChild = null
let currentBlogChild = null

// ── Notion API ────────────────────────────────────────
const NOTION_PILGI_DB  = '1b29a53e2cb7815da8a6eb17f7c80803'
const NOTION_GANGI_DB  = '1b29a53e2cb7816b8d92d3883ff1140f'
const NOTION_SEMESTER  = '1b29a53e2cb7816c8430f7f42ce3f3e3'
const DEFAULT_SUBJECTS = [
  { name: '자연어처리',         pageId: '3ce9a53e-2cb7-80b4-b509-fd831f0afe44' },
  { name: '인공지능공학개론',   pageId: '3ce9a53e-2cb7-8006-8ce7-f0480a548edc' },
  { name: '오픈소스응용프로그래밍', pageId: '3ce9a53e-2cb7-8094-a009-e5c7c929e1b4' },
  { name: '논리회로',           pageId: '3ce9a53e-2cb7-8074-8568-d0b7d7964d9d' },
  { name: '실전산학프로젝트',   pageId: '3ce9a53e-2cb7-806f-9ab6-c6cde4779b32' }
]

function notionRequest(method, endpoint, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined
    const options = {
      hostname: 'api.notion.com',
      path: `/v1/${endpoint}`,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})
      }
    }
    const req = https.request(options, (res) => {
      let buf = ''
      res.on('data', c => { buf += c })
      res.on('end', () => {
        try { resolve(JSON.parse(buf)) }
        catch { resolve({ object: 'error', message: 'parse error' }) }
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

function parseInlineRt(text) {
  const result = []
  let rem = text
  while (rem.length > 0) {
    let m
    if ((m = rem.match(/^\$([^$\n]+)\$/))) {
      result.push({ type: 'equation', equation: { expression: m[1] } })
      rem = rem.slice(m[0].length); continue
    }
    if ((m = rem.match(/^\*\*(.+?)\*\*/))) {
      result.push({ type: 'text', text: { content: m[1] }, annotations: { bold: true } })
      rem = rem.slice(m[0].length); continue
    }
    if ((m = rem.match(/^\*(.+?)\*/))) {
      result.push({ type: 'text', text: { content: m[1] }, annotations: { italic: true } })
      rem = rem.slice(m[0].length); continue
    }
    if ((m = rem.match(/^`([^`]+)`/))) {
      result.push({ type: 'text', text: { content: m[1] }, annotations: { code: true } })
      rem = rem.slice(m[0].length); continue
    }
    const next = rem.search(/\*\*|\*|`|\$/)
    if (next <= 0) {
      result.push(...chunkText(next < 0 ? rem : rem[0]))
      rem = next < 0 ? '' : rem.slice(1)
    } else {
      result.push(...chunkText(rem.slice(0, next)))
      rem = rem.slice(next)
    }
  }
  return result.length ? result : [{ type: 'text', text: { content: '' } }]
}

// 노션이 받는 코드 언어 이름으로 (cpp → c++ 등). 모르면 plain text — 모르는 이름이면 노션이 페이지 전체를 거절함
const NOTION_LANGS = new Set(['abap','arduino','bash','basic','c','clojure','coffeescript','c++','c#','css','dart','diff','docker','elixir','elm','erlang','flow','fortran','f#','gherkin','glsl','go','graphql','groovy','haskell','html','java','javascript','json','julia','kotlin','latex','less','lisp','livescript','lua','makefile','markdown','markup','matlab','mermaid','nix','objective-c','ocaml','pascal','perl','php','plain text','powershell','prolog','protobuf','python','r','reason','ruby','rust','sass','scala','scheme','scss','shell','sql','swift','typescript','vb.net','verilog','vhdl','visual basic','webassembly','xml','yaml','java/c/c++/c#'])
const LANG_ALIAS = { cpp: 'c++', cc: 'c++', 'c++17': 'c++', cxx: 'c++', h: 'c', hpp: 'c++', cs: 'c#', csharp: 'c#', js: 'javascript', jsx: 'javascript', mjs: 'javascript', node: 'javascript',
  ts: 'typescript', tsx: 'typescript', py: 'python', python3: 'python', sh: 'shell', zsh: 'shell', console: 'shell', terminal: 'shell', yml: 'yaml', md: 'markdown',
  objc: 'objective-c', kt: 'kotlin', rb: 'ruby', rs: 'rust', golang: 'go', text: 'plain text', txt: 'plain text', plaintext: 'plain text', plain: 'plain text', tex: 'latex', dockerfile: 'docker', vb: 'visual basic', pseudo: 'plain text', pseudocode: 'plain text', uml: 'plain text', plantuml: 'plain text' }
function notionLang(l) {
  const k = String(l || '').trim().toLowerCase().split(/\s+/)[0]
  if (!k) return 'plain text'
  const v = LANG_ALIAS[k] || k
  return NOTION_LANGS.has(v) ? v : 'plain text'
}
// 노션 글자 칸은 2000자까지 — 넘으면 나눠서
function chunkText(t) {
  const out = []
  for (let i = 0; i < t.length; i += 2000) out.push({ type: 'text', text: { content: t.slice(i, i + 2000) } })
  return out.length ? out : [{ type: 'text', text: { content: '' } }]
}
function mdToNotionBlocks(md) {
  const blocks = []
  const lines = md.split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '$$') {
      const expr = []; i++
      while (i < lines.length && lines[i].trim() !== '$$') { expr.push(lines[i]); i++ }
      blocks.push({ type: 'equation', equation: { expression: expr.join('\n') } })
      i++; continue
    }
    if (/^\$\$.+\$\$$/.test(line.trim())) {
      blocks.push({ type: 'equation', equation: { expression: line.trim().slice(2, -2).trim() } })
      i++; continue
    }
    if (line.startsWith('```')) {
      const lang = notionLang(line.slice(3).trim())
      const codeLines = []; i++
      while (i < lines.length && !lines[i].startsWith('```')) { codeLines.push(lines[i]); i++ }
      blocks.push({ type: 'code', code: { rich_text: chunkText(codeLines.join('\n')), language: lang } })
      i++; continue
    }
    if (line.startsWith('#### ') || line.startsWith('### ')) {
      const lvl = line.startsWith('#### ') ? 5 : 4
      blocks.push({ type: 'heading_3', heading_3: { rich_text: parseInlineRt(line.slice(lvl)) } })
      i++; continue
    }
    if (line.startsWith('## ')) { blocks.push({ type: 'heading_2', heading_2: { rich_text: parseInlineRt(line.slice(3)) } }); i++; continue }
    if (line.startsWith('# '))  { blocks.push({ type: 'heading_1', heading_1: { rich_text: parseInlineRt(line.slice(2)) } }); i++; continue }
    if (/^[-*] /.test(line)) { blocks.push({ type: 'bulleted_list_item', bulleted_list_item: { rich_text: parseInlineRt(line.slice(2)) } }); i++; continue }
    const numM = line.match(/^(\d+)\. (.+)/)
    if (numM) { blocks.push({ type: 'numbered_list_item', numbered_list_item: { rich_text: parseInlineRt(numM[2]) } }); i++; continue }
    if (line.trim().startsWith('|') && line.includes('|')) {
      const tLines = []
      while (i < lines.length && lines[i].trim().startsWith('|')) { tLines.push(lines[i]); i++ }
      const rows = tLines.map(r => r.split('|').slice(1, -1).map(c => c.trim()))
      const dataRows = rows.filter(r => !r.every(c => /^[-: ]+$/.test(c)))
      const hasSep = rows.some(r => r.every(c => /^[-: ]+$/.test(c)))
      if (dataRows.length > 0) {
        blocks.push({ type: 'table', table: { table_width: dataRows[0].length, has_column_header: hasSep, has_row_header: false,
          children: dataRows.map(row => ({ type: 'table_row', table_row: { cells: row.map(c => parseInlineRt(c)) } })) } })
      }
      continue
    }
    if (/^---+$/.test(line.trim())) { blocks.push({ type: 'divider', divider: {} }); i++; continue }
    if (!line.trim()) { i++; continue }
    blocks.push({ type: 'paragraph', paragraph: { rich_text: parseInlineRt(line) } })
    i++
  }
  return blocks
}

ipcMain.handle('get-notion-token', () => loadConfig().notionToken || null)
ipcMain.handle('save-notion-token', (event, token) => {
  const c = loadConfig(); c.notionToken = token.trim(); saveConfig(c)
  return true
})
ipcMain.handle('get-notion-subjects', () => {
  return loadConfig().notionSubjects || DEFAULT_SUBJECTS
})

ipcMain.handle('fetch-notion-subjects', async () => {
  const config = loadConfig()
  const token = config.notionToken
  if (!token) return { success: false, error: 'no_token' }
  const result = await notionRequest('POST', `databases/${NOTION_GANGI_DB}/query`, {
    filter: { property: '메인 페이지', relation: { contains: NOTION_SEMESTER } },
    sorts: [{ property: '강의명', direction: 'ascending' }]
  }, token)
  if (result.object === 'error') return { success: false, error: result.message }
  const subjects = (result.results || []).map(p => ({
    name: p.properties?.강의명?.title?.[0]?.plain_text || '(이름 없음)',
    pageId: p.id
  })).filter(s => s.name !== '(이름 없음)')
  if (subjects.length > 0) {
    const c = loadConfig(); c.notionSubjects = subjects; saveConfig(c)
  }
  return { success: true, subjects: subjects.length > 0 ? subjects : DEFAULT_SUBJECTS }
})

// 못 올린 노트 정리: 성공하면 md를 휴지통으로 (실패하면 남겨 두고 다음에 다시)
function settleNote(outputPath, uploaded) {
  if (!outputPath) return
  const st = loadState()
  st.pendingNotes = (st.pendingNotes || []).filter(n => n.outputPath !== outputPath)
  saveState(st)
  if (uploaded) shell.trashItem(outputPath).catch(() => {})
}
ipcMain.on('note-skip', (event, outputPath) => settleNote(outputPath, false))   // 노션 건너뛰기 — 파일은 남김
// 켤 때: 끊긴 PDF 작업 / 정리는 됐는데 못 올린 노트
ipcMain.handle('note-resume-get', () => {
  const st = loadState()
  const job = st.pdfJob && (st.pdfJob.pdfPaths || []).every(p => fs.existsSync(p)) ? st.pdfJob : null
  const pending = (st.pendingNotes || []).filter(n => fs.existsSync(n.outputPath)).map(n => {
    const folder = path.basename(path.dirname(n.outputPath))
    return { ...n, folder, markdownContent: fs.readFileSync(n.outputPath, 'utf8') }
  })
  if (!job && st.pdfJob) { delete st.pdfJob; saveState(st) }
  return { job, pending }
})
ipcMain.handle('create-notion-note', async (event, { subjectPageId, title, markdownContent, outputPath }) => {
  const config = loadConfig()
  const token = config.notionToken
  if (!token) return { success: false, error: 'no_token' }
  const today = new Date().toISOString().split('T')[0]
  const blocks = mdToNotionBlocks(markdownContent)
  const result = await notionRequest('POST', 'pages', {
    parent: { database_id: NOTION_PILGI_DB },
    properties: {
      '제목': { title: [{ type: 'text', text: { content: title } }] },
      '강의명': { relation: [{ id: subjectPageId }] },
      '날짜': { date: { start: today } }
    },
    children: blocks.slice(0, 100)
  }, token)
  if (result.object === 'error') return { success: false, error: result.message }
  const pageId = result.id
  for (let i = 100; i < blocks.length; i += 100) {
    const r = await notionRequest('PATCH', `blocks/${pageId}/children`, { children: blocks.slice(i, i + 100) }, token)
    if (r.object === 'error') return { success: false, error: r.message, partial: true, url: result.url }
  }
  settleNote(outputPath, true)
  return { success: true, url: result.url, id: pageId }
})

ipcMain.handle('open-url', (event, url) => { shell.openExternal(url) })

ipcMain.handle('cancel-pdf', () => {
  { const st = loadState(); delete st.pdfJob; saveState(st) }   // 직접 취소한 건 이어하지 않음
  if (currentPdfChild) {
    currentPdfChild.kill()
    currentPdfChild = null
  }
})

ipcMain.handle('cancel-blog', () => {
  const child = currentBlogChild
  currentBlogChild = null
  blogSession = null
  if (child) child.kill()
})

ipcMain.on('process-pdfs', (event, pdfPaths) => {
  const t = (label) => console.log(`[PDF] ${label} @ ${new Date().toISOString()}`)
  t(`시작 — 파일 ${pdfPaths.length}개: ${pdfPaths.map(p => path.basename(p)).join(', ')}`)

  const promptFile = path.join(__dirname, 'docs', '전과목_강의노트_양식.md')
  const prompt = fs.readFileSync(promptFile, 'utf8')
  const pdfList = pdfPaths.map(p => `- ${p}`).join('\n')
  const fullPrompt = `아래 경로의 PDF 파일을 Read 도구로 읽고, 다음 양식에 따라 강의노트를 작성해줘.\n\n# 작성 양식\n${prompt}\n\n# PDF 파일 경로\n${pdfList}`

  const outputDir = path.dirname(pdfPaths[0])
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const outputPath = path.join(outputDir, `lecture-note-${timestamp}.md`)
  { const st = loadState(); st.pdfJob = { pdfPaths, startedAt: new Date().toISOString() }; saveState(st) }   // 끊기면 다음에 켤 때 이어서

  const env = { ...process.env, ANTHROPIC_API_KEY: '' }
  delete env.CLAUDECODE

  const child = spawn(CLAUDE_BIN,
    ['-p', fullPrompt, '--allowedTools', 'Read',
     '--output-format', 'stream-json', '--verbose',
     '--model', 'claude-haiku-5-5'],
    { env }
  )
  currentPdfChild = child
  child.stdin.end()

  // 10분 타임아웃
  const timeout = setTimeout(() => {
    console.error('[PDF] 타임아웃 (10분) — 프로세스 종료')
    child.kill()
    sendToRenderer('process-error')
  }, 10 * 60 * 1000)

  const totalParts = pdfPaths.length
  let jsonBuf = ''
  let finalResult = ''
  let readCount = 0
  let textLineCount = 0
  let firstResponseLogged = false

  child.stdout.on('data', chunk => {
    jsonBuf += chunk.toString()
    const lines = jsonBuf.split('\n')
    jsonBuf = lines.pop()
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let ev
      try { ev = JSON.parse(trimmed) } catch { continue }
      if (!firstResponseLogged) {
        t('모델 첫 응답 수신')
        firstResponseLogged = true
      }
      if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block.type === 'tool_use') {
            readCount++
            t(`PDF 읽기 ${readCount}번째`)
            sendToRenderer('progress', `아씨, PDF 읽는 중이에욥!\n파트 ${readCount}/${totalParts} 읽는 중이에요`)
          }
          if (block.type === 'text' && block.text) {
            const newLines = (block.text.match(/\n/g) || []).length
            textLineCount += newLines
            if (textLineCount > 0 && textLineCount % 20 === 0) {
              sendToRenderer('progress', `아씨, 노트 쓰는 중이에욥!\n${textLineCount}줄 완성됐어요`)
            }
          }
        }
      }
      if (ev.type === 'result') {
        if (ev.subtype === 'success' || (!ev.is_error && ev.result)) {
          finalResult = ev.result || ''
        } else {
          console.error('[PDF] result 오류:', ev.subtype, ev.result)
        }
      }
    }
  })

  child.stderr.on('data', d => console.error('[claude stderr]', d.toString()))
  child.on('error', err => {
    clearTimeout(timeout)
    currentPdfChild = null
    console.error('[PDF] spawn 실패:', err.message)
    sendToRenderer('process-error')
  })

  child.on('close', code => {
    clearTimeout(timeout)
    currentPdfChild = null

    if (code !== 0 || !finalResult.trim()) {
      console.error(`[PDF] claude 종료 코드: ${code}, 결과 길이: ${finalResult.length}`)
      if (!appQuitting) { const st = loadState(); delete st.pdfJob; saveState(st) }   // 두기가 꺼지면서 끊긴 것만 다음에 이어서
      sendToRenderer('process-error')
      return
    }

    t('MD 저장 시작')
    fs.writeFileSync(outputPath, finalResult)
    t(`MD 저장 완료 — ${outputPath}`)

    const noteTitle = path.basename(pdfPaths[0], '.pdf')
    { const st = loadState(); delete st.pdfJob; st.pendingNotes = [...(st.pendingNotes || []).filter(n => n.outputPath !== outputPath), { outputPath, title: noteTitle, createdAt: new Date().toISOString() }]; saveState(st) }
    sendToRenderer('process-done', { outputPath, title: noteTitle, markdownContent: finalResult })
  })
})

let blogSession = null  // { sessionId, outputDir, timestamp, totalImages }

const BLOG_QUESTION_PREFIX = 'QUESTION:'

function buildBlogPrompt(imagePaths, memo) {
  const refs = ['ref1.htm', 'ref2.html', 'ref3.html'].map(f => path.join(__dirname, 'docs', 'private', 'blog-references', f))
  return `너는 사용자의 네이버 블로그 맛집 후기를 대신 작성하는 도구야.

먼저 아래 레퍼런스 HTML 3개를 Read 도구로 모두 읽어서 형식·문체·구조·이모지 사용 패턴을 완전히 파악해.
그 다음 사진 파일들을 Read 도구로 읽어서 메뉴·분위기·디테일을 파악하고,
사용자가 자유롭게 적은 메모를 바탕으로 발행 가능한 HTML을 만들어줘.

# 레퍼런스 HTML 경로 (Read 도구로 읽을 것)
${refs.map(r => `- ${r}`).join('\n')}

# 사진 파일 경로 (Read 도구로 읽을 것)
${imagePaths.map(p => `- ${p}`).join('\n')}

# 사용자 메모 (줄글 — 가게 이름, 메뉴, 가격, 동행, 분위기, 별점 등이 섞여 있을 수 있음)
${memo || '(메모 없음 — 사진만 보고 작성)'}

# 레퍼런스 사용 범위 (가장 중요)
- 레퍼런스 HTML은 형식·문체·구조·이모지 패턴만 참고하는 견본이야. 레퍼런스에 나온 가게 이름·메뉴·가격·맛 평가·분위기·위치·동행 같은 내용은 절대 가져오지 마.
- 이번 글의 사실 정보는 오직 이번 사진 + 이번 메모 + 사용자 답변에서만 가져와.

# 정보 확인 — 빠진 게 있으면 쓰기 전에 물어봐
아래 항목을 이번 사진·메모·답변에서 찾아봐.
- 가게 이름 / 지역(위치) / 먹은 메뉴 / 메뉴별 맛 평가 / 가게 분위기 / 누구랑 갔는지 / 총평(재방문 의향·별점 등)
사진으로 확실히 알 수 있는 건(예: 메뉴 생김새, 인테리어) 사진으로 채워도 돼.
사진과 메모 어디에서도 알 수 없는 항목이 하나라도 있으면, HTML을 쓰지 말고
"${BLOG_QUESTION_PREFIX} 질문" 형식으로 빠진 항목을 한 번에 모아서 물어보고 멈춰.
- 질문에는 빠진 정보만 물어봐 — 파일을 읽은 과정, 레퍼런스 얘기 같은 작업 설명은 쓰지 마
- 질문은 두기 말투로 짧고 친근하게, 끝은 "~요"와 "~욥"을 섞어서 (예: "${BLOG_QUESTION_PREFIX} 아씨, 메뉴 이름이랑 맛이 어땠는지, 분위기는 어땠는지 알려줘욥!")
- 가격 합계·1인당 금액처럼 계산으로 나오는 건 묻지 말고 직접 계산해
- 사용자가 이미 답했거나 "모르겠어/빼고 써"라고 한 항목은 다시 묻지 말고 그 내용을 빼고 써

# 작성 규칙
1. 메모와 답변에서 가게 이름·위치·메뉴·가격·동행·분위기·평가·재방문 의향 등을 알아서 골라내서 레퍼런스 구조의 알맞은 자리에 넣어
2. 레퍼런스 HTML의 <style> 태그 내용 그대로 복사 사용
3. 섹션 순서, 마크업 구조, 문체, 이모지 사용, 말투 패턴을 레퍼런스에서 그대로 추출 — 임의로 새 클래스/태그/이모지/표현 추가 금지
4. 사진 자리는 [사진: 구체적 가이드] 한 줄만 — <img> 태그·base64·URL 절대 금지
5. 확인 안 된 정보 추측·창작 금지 — 모르는 정보는 해당 문장을 빼고 써
6. 과장 표현 금지 (강력 추천, 무조건 가보세요 등 금지)
7. <title>에는 가게 이름을 넣어
8. 물어볼 게 없으면 완성된 단일 HTML 문서만 출력 (<!DOCTYPE html>부터 </html>까지) — 다른 설명, 주석, 코드블록 없이 HTML만`
}

function runBlogClaude(event, prompt, resumeId) {
  const t = (label) => console.log(`[Blog] ${label} @ ${new Date().toISOString()}`)
  const env = { ...process.env, ANTHROPIC_API_KEY: '' }
  delete env.CLAUDECODE

  const args = ['-p', prompt, '--allowedTools', 'Read',
    '--output-format', 'stream-json', '--verbose',
    '--model', 'claude-haiku-5-5']
  if (resumeId) args.push('--resume', resumeId)

  const child = spawn(CLAUDE_BIN, args, { env })
  currentBlogChild = child
  child.stdin.end()

  const timeout = setTimeout(() => {
    console.error('[Blog] 타임아웃 (15분)')
    child.kill()
  }, 15 * 60 * 1000)

  const totalImages = blogSession.totalImages
  let jsonBuf = ''
  let finalResult = ''
  let readCount = 0
  let textLineCount = 0

  child.stdout.on('data', chunk => {
    jsonBuf += chunk.toString()
    const lines = jsonBuf.split('\n')
    jsonBuf = lines.pop()
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let ev
      try { ev = JSON.parse(trimmed) } catch { continue }

      if (ev.session_id && blogSession) blogSession.sessionId = ev.session_id

      if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block.type === 'tool_use') {
            readCount++
            if (!resumeId && readCount <= 3) {
              t(`레퍼런스 ${readCount}/3 읽기`)
              sendToRenderer('blog-progress', `아씨, 레퍼런스 분석 중이에욥!\n참고자료 ${readCount}/3 읽는 중이에요`)
            } else {
              const imgIdx = Math.min(readCount - (resumeId ? 0 : 3), totalImages)
              t(`사진 ${imgIdx}번째 읽기`)
              sendToRenderer('blog-progress', `아씨, 사진 보는 중이에욥!\n사진 ${imgIdx}/${totalImages} 분석 중이에요`)
            }
          }
          if (block.type === 'text' && block.text) {
            textLineCount += (block.text.match(/\n/g) || []).length
            if (textLineCount > 0 && textLineCount % 15 === 0) {
              sendToRenderer('blog-progress', `아씨, 블로그 쓰는 중이에욥!\n${textLineCount}줄 완성됐어요`)
            }
          }
        }
      }
      if (ev.type === 'result') {
        if (ev.subtype === 'success' || (!ev.is_error && ev.result)) finalResult = ev.result || ''
        else console.error('[Blog] result 오류:', ev.subtype, ev.result)
      }
    }
  })

  child.stderr.on('data', d => console.error('[blog stderr]', d.toString()))
  child.on('error', err => {
    clearTimeout(timeout)
    currentBlogChild = null
    console.error('[Blog] spawn 실패:', err.message)
    blogSession = null
    sendToRenderer('blog-error')
  })

  child.on('close', code => {
    clearTimeout(timeout)
    if (currentBlogChild !== child) return  // 취소됨
    currentBlogChild = null

    const result = finalResult.trim()
    if (code !== 0 || !result) {
      console.error(`[Blog] claude 종료 코드: ${code}, 결과 길이: ${finalResult.length}`)
      blogSession = null
      sendToRenderer('blog-error')
      return
    }

    const qIdx = result.indexOf(BLOG_QUESTION_PREFIX)
    if (qIdx !== -1 && !/<html/i.test(result)) {
      const question = result.slice(qIdx + BLOG_QUESTION_PREFIX.length).trim()
      t(`추가 질문: ${question}`)
      sendToRenderer('blog-question', { question })
      return
    }

    let html = result
    const htmlMatch = html.match(/```html\n?([\s\S]*?)```/i) || html.match(/```\n?([\s\S]*?)```/)
    if (htmlMatch) html = htmlMatch[1].trim()

    const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i)
    const name = (titleMatch ? titleMatch[1].trim() : '') || '맛집'
    const safeName = name.replace(/[/\\:*?"<>|\n]/g, '_').slice(0, 40)
    const outputPath = path.join(blogSession.outputDir, `blog-${safeName}-${blogSession.timestamp}.html`)

    fs.writeFileSync(outputPath, html)
    t(`완료 — ${outputPath}`)
    blogSession = null
    sendToRenderer('blog-done', { outputPath })
  })
}

ipcMain.on('process-blog', (event, { imagePaths, memo }) => {
  console.log(`[Blog] 시작 — 이미지 ${imagePaths.length}개`)
  blogSession = {
    sessionId: null,
    outputDir: path.dirname(imagePaths[0]),
    timestamp: new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19),
    totalImages: imagePaths.length
  }
  runBlogClaude(event, buildBlogPrompt(imagePaths, memo), null)
})

ipcMain.on('blog-answer', (event, { answer }) => {
  if (!blogSession || !blogSession.sessionId) { sendToRenderer('blog-error'); return }
  const prompt = `사용자 답변: ${answer || '모르겠어. 모르는 정보는 빼고 작성해줘.'}\n\n답변을 반영해. 답변에도 없고 아직 한 번도 묻지 않은 항목이 남았으면 다시 ${BLOG_QUESTION_PREFIX} 형식으로 물어보고, 아니면 규칙대로 완성된 HTML만 출력해. 레퍼런스의 내용은 여전히 가져오지 마.`
  runBlogClaude(event, prompt, blogSession.sessionId)
})

// 모든 창이 닫히면 앱을 종료한다 (macOS 제외)
// macOS는 창을 닫아도 앱이 살아있는 게 일반적이라 예외 처리
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})


// ── 두기 채팅: 꾹 누르기 / 메뉴 💬 ──────────────────────────
// 두기가 가진 자료(앞뒤 계획·진도·보관함·두기 메모)만 넘겨 claude -p(구독)로 대답. 바꾸는 일은 제안만 하고 [웅]을 눌러야 실행.
const SLOT_KO = R.SLOT_KO, WK_KO = R.WEEK_KO   // rules.js
function memoPath() { const c = loadConfig(); return c.mailboxFolder ? path.join(c.mailboxFolder, '두기-메모.md') : null }
function hm(x) { return R.hm(x) }   // rules.js
let chatRefs = {}   // 대답에서 고른 할 일 번호 → 실제 항목
// ── 진도 공유 파일 (우편함/shared/진도-현황.md) — 일반 지피티 등이 드라이브에서 읽음 ──
// · 한 방향: 두기가 만들기만 하고 다시 읽지 않음 (다른 프로그램이 고쳐도 두기 판단엔 영향 없음)
// · 파일 하나를 덮어씀 (receipts처럼 쌓이지 않음) · 닷이 읽는 inbox/receipts와 다른 폴더
// · 내용은 화면·채팅·밤 마무리와 같은 판정기(daySlots·resolvedDayPlan·기록)에서 — 노션 확인 없이(네트워크 안 씀)
// · 상태가 저장되면 10초 모아서 한 번, 그리고 30분마다(날짜·지난 일정 바뀜). 내용이 같으면 안 씀
function planStatusKo(it) {
  return it.done ? '완료' : !it.superseded && it.restTitle ? `${it.doneNums.join('·')}번은 함 · 남은 건 ${it.restTitle}`
    : it.superseded ? `닷 하루 계획이 대신함${it.checkRest && it.checkRest.length ? ` · ${it.restTitle}만 했는지 확인 필요` : ''}`
    : it.status === 'past' ? '지난 일정' : it.status === 'overdue' ? '마감 지남' : it.status === 'missed' ? '못 함' : ''
}
// 확정 시험 범위: 닷 주간 확정본 exams[].scope / scopeStatus ('confirmed'만 확정, 없으면 미확정)
function examScopeLines(today) {
  const best = {}
  try {
    for (const f of fs.readdirSync(inboxDir())) {
      if (!f.startsWith('weekly--') || !f.endsWith('.json')) continue
      let raw = null
      try { raw = JSON.parse(fs.readFileSync(path.join(inboxDir(), f), 'utf8')) } catch { continue }
      for (const e0 of (raw && Array.isArray(raw.exams) ? raw.exams : [])) {
        const e = e0 && { ...e0, subject: subj(e0.subject) }
        if (!e || !e.subject) continue
        const at = String(raw.confirmedAt || '')
        if (!best[e.subject] || R.isLater(at, best[e.subject].at)) best[e.subject] = { ...e, at }
      }
    }
  } catch {}
  for (const [name, v] of Object.entries(loadConfig().examSubjects || {})) if (v && v.exam && !best[name]) best[name] = { subject: name, examName: v.examName, examDate: v.examDate }
  const rows = Object.values(best).filter(e => !e.examDate || e.examDate >= today).sort((a, b) => String(a.examDate).localeCompare(String(b.examDate)))
  if (!rows.length) return []
  const lines = ['\n## 확정 시험 범위']
  for (const e of rows) {
    const scope = Array.isArray(e.scope) ? e.scope.map(x => str(x, 80)).filter(Boolean).join(', ') : str(e.scope, 300)
    const ok = scope && e.scopeStatus === 'confirmed'
    lines.push(`- ${e.subject} ${e.examName || '시험'}${e.examDate ? ` ${e.examDate}` : ''}: ${scope ? `${scope}${ok ? ' (확정)' : ' (미확정)'}` : '범위 미확정'}`)
  }
  return lines
}
function recordLines() {   // 실제로 끝낸 번호 (계획과 별개인 기록)
  try {
    const rec = Object.entries(loadState().studyRecords || {}).map(([k, u]) => [k, Object.keys(u).map(Number).sort((a, b) => a - b)]).filter(([, ns]) => ns.length)
    if (!rec.length) return []
    return ['\n## 실제로 끝낸 번호 (기록)', ...rec.slice(-30).map(([k, ns]) => { const [sid, unit] = k.split('|'); return `- ${sid} ${unit.replace('w', '주차')} ${ns.join('·')}번` })]
  } catch { return [] }
}
function subjectLines(today) {
  try {
    const subs = subjectSummary(today)
    if (!subs.length) return []
    return ['\n## 과목 진도 (계획 대비)', ...subs.map(s => `- ${s.subject}: 목표 ${s.goalTitle} · 한 데까지 ${s.done || '기록 없음'} · 다음 ${s.nextStep || '-'} · 중간 목표 ${s.milestone.date} ${s.milestone.through || ''} · ${({ ahead: '앞서 있음', ontrack: '순조로움', behind: '조금 밀림', unknown: '' })[s.pace]}${s.examDate ? ` · 시험 ${s.examDate}` : ''}`)]
  } catch { return [] }
}
function progressSections(today) { return [...examScopeLines(today), ...recordLines(), ...subjectLines(today)] }   // 채팅 맥락에도 같은 내용
function progressFileText() {
  const today = localDate(), lines = []
  lines.push('# 공부 진도 현황', '', '> 두기가 자동으로 만드는 읽기 전용 요약이에요. 여기를 고쳐도 반영되지 않아요 — 완료는 두기에서 체크하고, 계획 변경은 닷에게.')
  lines.push(...examScopeLines(today), ...recordLines())
  lines.push('\n# 계획')
  for (const [k, label] of [[0, '오늘'], [1, '내일']]) {
    const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k)
    const date = localDate(d), rows = []
    for (const [slot, items] of Object.entries(daySlots(date).slots)) for (const it of items) {
      if (it.status === 'moved' || it.kind === 'fixed') continue
      const st = planStatusKo(it)
      rows.push(`- ${SLOT_KO[slot] || slot} · ${it.kind === 'deadline' ? '마감 ' : ''}${it.title}${st ? ` — ${st}` : ''}`)
    }
    const dp = resolvedDayPlan(date)
    const must = dp ? Object.entries(dp.slots || {}).flatMap(([slot, sl]) => (sl.must || []).map(x => `- ${SLOT_KO[slot] || slot} · ${x.title}${x.done ? ' — 완료' : ''}`)) : []
    if (!rows.length && !must.length) continue
    lines.push(`\n## ${label} ${date} (${WK_KO[d.getDay()]})`, ...rows)
    if (must.length) lines.push(`\n### 닷 하루 계획(${dp.status === 'confirmed' ? '확정' : '제안'}) 꼭 할 범위`, ...must)
  }
  const left = leftoverItems(today).filter(it => !it.done)   // 화면의 '미배정'과 같은 기준
  if (left.length) lines.push('\n## 미배정 (닷 계획 기다리는 중)', ...left.map(it => `- ${it.title} (원래 ${it.fromLabel})${it.minutes || it.estimatedMinutes ? ` · 약 ${it.minutes || it.estimatedMinutes}분` : ''}`))
  try {
    const gs = goalStatus(today)
    if (gs.length) { lines.push('\n## 목표 여유'); for (const g of gs) lines.push(`- ${g.title} (${g.targetDate}까지): 남은 공부 ${g.needMin}분 / 계획된 칸 ${g.capMin}분${g.shortMin ? ` · ${g.shortMin}분 모자람` : ' · 여유 있음'}`) }
  } catch {}
  lines.push(...subjectLines(today))
  const unk = R.unknownSubjects()
  if (unk.length) lines.push('\n## 모르는 과목 이름', `- ${unk.join(', ')} — 열품타 과목과 이름이 달라요. 닷에게 같은 이름을 써 달라고 하거나 설정 subjectAliases에 별칭을 넣어 주세요`)
  return lines.join('\n') + '\n'
}
// receipts 정리: 두기가 쓴 영수증 중 14일 지난 건 receipts/archive/로 옮김 (지우지 않음 — 닷이 읽는 폴더만 가볍게)
function archiveOldReceipts() {
  const folder = loadConfig().mailboxFolder
  if (!folder) return
  const dir = path.join(folder, 'receipts'), arch = path.join(dir, 'archive'), cut = Date.now() - 14 * 864e5
  let n = 0
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith('receipt--') || !f.endsWith('.json')) continue
      const fp = path.join(dir, f)
      try { if (fs.statSync(fp).mtimeMs < cut) { fs.mkdirSync(arch, { recursive: true }); fs.renameSync(fp, path.join(arch, f)); n++ } } catch {}
    }
  } catch {}
  if (n) console.log(`영수증 ${n}개를 archive로 옮김`)
}
// inbox 정리: 닷이 보낸 파일 중 끝난 게 확실한 것만 inbox/archive/로 옮김 (지우지 않음). 두기가 5분마다 다시 읽는 양을 줄임
//  · 알림: 기한이 하루 넘게 지났거나, 처리(봤음·완료·관심 없음)한 지 14일 넘은 것 — 옮긴 알림의 '봤음' 기록도 정리
//  · 브리핑·하루 계획: 14일 지난 날짜 · 주간 확정본·초안: 끝난 지 3주 지난 주
function archiveOldInbox() {
  const dir = inboxDir()
  if (!dir) return
  const arch = path.join(dir, 'archive'), now = Date.now(), DAY = 864e5
  const st = loadState(), seen = st.seen || {}, done = new Set([...(st.completed || []), ...(st.dismissed || [])])
  const old14 = localDate(new Date(now - 14 * DAY)), old21 = localDate(new Date(now - 21 * DAY))
  const dropSeen = []
  let n = 0
  const move = (f) => { try { fs.mkdirSync(arch, { recursive: true }); fs.renameSync(path.join(dir, f), path.join(arch, f)); n++; return true } catch { return false } }
  let files = []
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')) } catch { return }
  for (const f of files) {
    let d = null
    try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { continue }   // 읽다 만 파일(동기화 중)은 건드리지 않음
    if (f.startsWith('notification--')) {
      const expired = d.expiresAt && R.ts(d.expiresAt) && R.ts(d.expiresAt) < now - DAY
      const handled = (d.notificationId && seen[d.notificationId]) || (d.taskId && done.has(d.taskId))
      const old = R.ts(d.createdAt) && R.ts(d.createdAt) < now - 14 * DAY
      if ((expired || (handled && old)) && move(f) && d.notificationId) dropSeen.push(d.notificationId)
    } else if (f.startsWith('briefing--') || f.startsWith('dayplan--')) {
      const date = (f.match(/--(\d{4}-\d{2}-\d{2})\.json$/) || [])[1]
      if (date && date < old14) move(f)
    } else if (f.startsWith('weekly--') || f.startsWith('weekly-draft--')) {
      const start = /^\d{4}-\d{2}-\d{2}$/.test(d.weekStart || '') ? d.weekStart : null
      if (!start) continue
      const end = new Date(start + 'T00:00:00'); end.setDate(end.getDate() + 7)
      if (localDate(end) < old21) move(f)
    }
  }
  if (dropSeen.length) { const s2 = loadState(); for (const id of dropSeen) if (s2.seen) delete s2.seen[id]; saveState(s2) }
  if (n) console.log(`우편함 파일 ${n}개를 inbox/archive로 옮김`)
}
setInterval(() => { archiveOldReceipts(); archiveOldInbox() }, 6 * 3600e3)
var progressTimer = null, progressBuilding = false, progressAgain = false, progressLast = ''   // var: 맨 처음 저장 때도 쓸 수 있게
function scheduleProgressFile(delay = 10000) {
  if (progressBuilding) { progressAgain = true; return }   // 만드는 중 생긴 저장(예전 체크를 기록으로 옮김 등)은 끝난 뒤 한 번 더
  clearTimeout(progressTimer)
  progressTimer = setTimeout(writeProgressFile, delay)
}
function writeProgressFile() {
  const folder = loadConfig().mailboxFolder
  if (!folder) return
  progressBuilding = true
  try {
    const body = progressFileText()
    if (body === progressLast) return
    const dir = path.join(folder, 'shared'), fp = path.join(dir, '진도-현황.md')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '.진도-현황.tmp'), body.replace('# 공부 진도 현황\n', `# 공부 진도 현황\n\n갱신: ${localDate()} ${hm(new Date())}\n`))
    fs.renameSync(path.join(dir, '.진도-현황.tmp'), fp)
    progressLast = body
  } catch (err) { console.error('진도 공유 파일 실패:', err) }
  finally { progressBuilding = false; if (progressAgain) { progressAgain = false; scheduleProgressFile(2000) } }
}
setInterval(() => scheduleProgressFile(0), 30 * 60 * 1000)
async function chatContext() {
  chatRefs = {}
  const lines = []
  const now = new Date(), today = localDate()
  lines.push(`지금: ${today} (${WK_KO[now.getDay()]}) ${hm(now)}`)
  let n = 0
  for (let k = -1; k <= 7; k++) {
    const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k)
    const date = localDate(d)
    let r = null
    try { r = await HANDLERS['plan-day'](null, date) } catch {}
    const plan = r && r.plan
    if (!plan) continue
    const rows = []
    for (const [slot, items] of Object.entries(plan.slots || {})) {
      for (const it of items) {
        if (it.status === 'moved') continue
        const ref = `t${++n}`; chatRefs[ref] = { ...it, date, fromSlot: slot }
        const time = it.start ? `${hm(it.start)}~${hm(it.end)}` : it.at ? `마감 ${hm(it.at)}` : it.window || ''
        const st = planStatusKo(it)
        rows.push(`  [${ref}] ${SLOT_KO[slot] || slot} · ${it.kind === 'fixed' ? '일정' : it.kind === 'deadline' ? '마감' : '할 일'} · ${it.title}${it.subject ? ` (과목 ${it.subject})` : ''}${time ? ` · ${time}` : ''}${it.minutes ? ` · 약 ${it.minutes}분` : ''}${st ? ` · ${st}` : ''}${it.studyOk ? ' · 공부 가능' : ''}`)
      }
    }
    for (const it of plan.leftovers || []) { const ref = `t${++n}`; chatRefs[ref] = { ...it, date: it.date || date, fromSlot: it.slot || 'morning' }; rows.push(`  [${ref}] 지난날 남은 일 · ${it.title} (원래 ${it.fromLabel})`) }
    const dp = plan.dayplan
    if (dp && k >= 0) {
      const must = Object.values(dp.slots || {}).flatMap(sl => sl.must || []).map(x => x.title).filter(Boolean)
      if (must.length) rows.push(`  닷 하루 계획(${dp.status === 'confirmed' ? '확정' : '제안'}) 꼭 할 범위: ${must.join(', ')}`)
    }
    if (rows.length) lines.push(`\n## ${date} (${WK_KO[d.getDay()]})${k === 0 ? ' 오늘' : k === -1 ? ' 어제' : k === 1 ? ' 내일' : ''}`, ...rows)
  }
  lines.push(...progressSections(today))   // 진도 공유 파일과 같은 내용
  try {
    const arch = archiveList().filter(x => !x.past).slice(0, 12)
    if (arch.length) { lines.push('\n## 보관함'); for (const a of arch) lines.push(`- ${a.title || a.text || ''}${a.dueAt ? ` · 마감 ${localDate(new Date(a.dueAt))} ${hm(a.dueAt)}` : ''}`) }
  } catch {}
  try {
    const mp = memoPath()
    if (mp && fs.existsSync(mp)) { const m = fs.readFileSync(mp, 'utf8').trim().split('\n').slice(-30).join('\n'); if (m) lines.push('\n## 두기 메모 (전에 들은 말)', m) }
  } catch {}
  return lines.join('\n')
}
const CHAT_RULES = `너는 맥 바탕화면 비서 캐릭터 "두기"다. 사용자(민주)와 짧게 대화한다.
말투: 한국어, 첫 줄은 "아씨,"로 시작하는 한 문장 요약, 끝은 "~요"를 기본으로 하고 신나거나 귀여운 한두 군데만 "~욥"(예: "끝냈어욥!", "~할까욥?"). 매 문장 욥은 금지. 마크다운(*, #, -) 쓰지 마.
reply 형식(줄바꿈 \n으로, 읽기 쉽게):
- 첫 줄: 한 문장 요약 (예: "아씨, 오늘 남은 건 2개예욥!")
- 여러 개를 알려 줄 땐 묶음 이름을 [저녁]처럼 한 줄에 쓰고, 그 아래 항목을 한 줄에 하나씩 "· 이름 · 시간/분량" 꼴로 짧게 (· 뒤 정보는 '18:00~21:00', '약 15분'처럼 12자 이내, 괄호 설명 넣지 마)
- 마지막 줄(필요할 때만): 한 문장 조언이나 질문
- 전체 8줄 이내, 한 줄은 짧게. 이미 끝난 일은 "끝낸 것" 묶음에 한 줄로 몰거나 생략
- 바꾸는 제안이면 reply는 "아씨, ○○을 12/2(수) 오전으로 옮길까욥?" 한 줄이면 충분 (자세한 건 actions에)
아래 '두기 자료'에 있는 것만 사실로 말한다. [t3] 같은 번호는 actions에만 쓰고 reply에는 절대 쓰지 마.  없는 건 모른다고 말한다. 도구는 쓰지 마.
할 수 있는 일(사용자가 원할 때만 actions로 제안, 실제 실행은 사용자가 [웅]을 눌러야 됨):
- move: 할 일·일정을 다른 날짜/칸으로 옮기기 {"type":"move","ref":"t3","to":"YYYY-MM-DD","slot":"morning|afternoon|evening"}
- delete: 계획에서 빼기 {"type":"delete","ref":"t3"}
- check: 완료 체크 {"type":"check","ref":"t3"}
- study: 열품타 공부 시작 {"type":"study","subject":"과목 이름","ref":"t3(있으면)"}
계획을 새로 짜거나 우선순위를 고민하는 등 판단이 필요한 얘기는 직접 정하지 말고 닷(주간 계획 담당 AI)과 얘기하자고 하며 toDot을 true로.
사용자가 앞으로 계획에 참고할 사실(약속, 컨디션, 어려운 단원, 선호 등)을 말하면 memo에 한 줄로 적는다(없으면 null).
'지난날 남은 일'은 오늘 생긴 게 아니라 지난 날짜에 못 끝낸 할 일이다. 말할 때도 '지난날 남은 일'이라고 부르고, 오늘 할 일과 섞지 마.
반드시 JSON 하나만 출력: {"reply":"...","actions":[],"memo":null,"toDot":false}`
let chatChild = null
ipcMain.handle('chat-ask', async (event, { history, text }) => {
  if (typeof text !== 'string' || !text.trim()) return { ok: false }
  if (chatChild) { try { chatChild.kill() } catch {} chatChild = null }
  const ctx = await chatContext()
  const hist = (Array.isArray(history) ? history : []).slice(-12).map(m => `${m.role === 'user' ? '민주' : '두기'}: ${str(m.text, 600)}`).join('\n')
  const prompt = `${CHAT_RULES}\n\n# 두기 자료\n${ctx}\n\n# 지금까지 대화\n${hist || '(없음)'}\n\n민주: ${text.trim().slice(0, 1000)}\n\nJSON:`
  const env = { ...process.env, ANTHROPIC_API_KEY: '' }
  delete env.CLAUDECODE
  const cwd = path.join(app.getPath('userData'), 'chat')
  try { fs.mkdirSync(cwd, { recursive: true }) } catch {}
  return await new Promise((resolve) => {
    const child = spawn(CLAUDE_BIN, ['-p', '--output-format', 'json', '--model', 'claude-haiku-5-5',
      '--disallowedTools', 'Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task', 'NotebookEdit'], { env, cwd })
    chatChild = child
    let out = '', err = ''
    const timer = setTimeout(() => { try { child.kill() } catch {} }, 90 * 1000)
    child.stdout.on('data', c => { out += c })
    child.stderr.on('data', c => { err += c })
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, error: 'spawn' }) })
    child.on('close', () => {
      clearTimeout(timer)
      if (chatChild === child) chatChild = null
      let result = ''
      try { result = JSON.parse(out).result || '' } catch { result = out }
      const m = String(result).match(/\{[\s\S]*\}/)
      let j = null
      try { j = m ? JSON.parse(m[0]) : null } catch {}
      if (!j || typeof j.reply !== 'string') return resolve(result.trim() ? { ok: true, reply: String(result).trim().slice(0, 800), actions: [] } : { ok: false, error: err.slice(0, 200) || 'empty' })
      const actions = (Array.isArray(j.actions) ? j.actions : []).filter(a => a && ['move', 'delete', 'check', 'study'].includes(a.type)).slice(0, 5).map(a => {
        const it = chatRefs[a.ref] || null
        const label = a.type === 'study' ? `열품타 ${a.subject || (it && it.subject) || ''} 공부 시작`
          : !it ? null
          : a.type === 'move' ? `'${it.title}' → ${md(a.to || '')} ${SLOT_KO[a.slot] || ''}`
          : a.type === 'delete' ? `'${it.title}' 계획에서 빼기` : `'${it.title}' 완료 체크`
        if (!label || (a.type === 'move' && (!/^\d{4}-\d{2}-\d{2}$/.test(a.to || '') || !SLOT_KO[a.slot]))) return null
        return { type: a.type, ref: a.ref || '', to: a.to || '', slot: a.slot || '', subject: str(a.subject || (it && it.subject) || '', 60), title: it ? it.title : '', label }
      }).filter(Boolean)
      if (typeof j.memo === 'string' && j.memo.trim()) {
        const mp = memoPath()
        if (mp && !TEST_DIR) try { fs.appendFileSync(mp, `${fs.existsSync(mp) ? '' : '# 두기 메모 — 두기 채팅에서 들은 말 (닷이 계획 짤 때 참고)\n\n'}- ${localDate()} ${hm(new Date())} ${j.memo.trim().replace(/\n/g, ' ').slice(0, 200)}\n`) } catch {}
      }
      resolve({ ok: true, reply: j.reply.trim().slice(0, 800), actions, memo: typeof j.memo === 'string' && j.memo.trim() ? j.memo.trim().slice(0, 200) : null, toDot: j.toDot === true })
    })
    child.stdin.end(prompt)
  })
})
ipcMain.handle('chat-apply', async (event, a) => {
  const it = a && chatRefs[a.ref]
  if (!a || (!it && a.type !== 'study')) return { ok: false }
  if (a.type === 'move') return HANDLERS['plan-move'](null, { ...it, to: a.to, slot: a.slot, fromSlot: it.fromSlot, date: it.date })
  if (a.type === 'delete') return HANDLERS['plan-delete'](null, it)
  if (a.type === 'check') return HANDLERS['plan-check'](null, it)
  return { ok: true, study: { subject: a.subject, title: it ? it.title : a.subject } }
})
ipcMain.on('chat-cancel', () => { if (chatChild) { try { chatChild.kill() } catch {} chatChild = null } })
// [닷 열기]: 나눈 얘기 요약을 복사하고 설정의 닷 대화를 염
ipcMain.handle('chat-to-dot', (event, history) => {
  const { clipboard } = require('electron')
  const rows = (Array.isArray(history) ? history : []).slice(-10).map(m => `- ${m.role === 'user' ? '나' : '두기'}: ${str(m.text, 300).replace(/\n/g, ' ')}`)
  clipboard.writeText(`두기랑 나눈 얘기 (${localDate()} ${hm(new Date())})\n${rows.join('\n')}\n\n이거 보고 같이 정해줘.`)
  const u = planSettings().dotUrl
  if (u) shell.openExternal(u)
  return { ok: true, opened: !!u }
})


// ── ② 딴짓 다이너마이트: 공부할 시간인데 공부 안 하고 딴짓(집중 모드에 등록한 앱·사이트)이 맨 앞이면 허용 시간이 줄어듦 ──
// 다른 데로 가면 멈춤, 0이 되면 두기가 폭파 → 그 앱·사이트 닫기. 허용 시간은 공부할 시간마다 새로. '오늘은 쉴래'면 그 시간엔 안 셈
// 허용 시간은 집중 모드의 '이만큼 넘게 쓰면 반응' 분을 같이 씀 (설정 한 곳)
function dynamiteCfg() { const d = loadConfig().dynamite || {}, m = +focusGuardConfig().minutes; return { enabled: d.enabled !== false, minutes: Number.isFinite(m) && m > 0 ? m : 15, nagEvery: Number.isFinite(d.nagEvery) ? d.nagEvery : 2 } }
ipcMain.handle('dynamite-get', () => dynamiteCfg())
ipcMain.handle('dynamite-set', (event, v) => {
  const c = loadConfig(), cur = dynamiteCfg()
  const n = (x, lo, hi, d) => { const k = Math.round(Number(x)); return Number.isFinite(k) && k >= lo && k <= hi ? k : d }
  c.dynamite = { enabled: v && v.enabled !== undefined ? !!v.enabled : cur.enabled, nagEvery: n(v && v.nagEvery, 1, 30, cur.nagEvery) }
  saveConfig(c)
  return dynamiteCfg()
})
const dyn = { key: '', used: 0, on: false, lastSeen: 0, prevAt: 0, target: null, busy: false, booming: false }
let dynTest = null   // 점검용: { until } 동안 공부할 시간으로 침
ipcMain.on('dynamite-test', (event, sec) => { dynTest = { until: Date.now() + (sec || 120) * 1000 }; dyn.key = 'test'; dyn.used = Math.max(0, dynamiteCfg().minutes * 60 - (sec || 120)) })
setInterval(async () => {
  if (!mainWin || dyn.busy || dyn.booming) return
  const cfg = dynamiteCfg(), fg = focusGuardConfig()
  // 공부 중(열품타)이면 그 공부 동안, 아니면 계획한 공부할 시간 동안. 허용 모드(🔓)면 안 셈
  const cur = studyActive ? { key: `study-${studyStartedAt}`, item: null, studying: true }
    : dynTest && Date.now() < dynTest.until ? { key: 'test', item: null } : studyTimeNow()
  const skipped = cur && !studyActive && ((loadState().studyStartAsk || {})[cur.key] || {}).skip
  if (!fg.enabled || (studyActive && guardAllowSites) || !cur || skipped || (!fg.apps.length && !fg.sites.length)) {   // 다이너마이트 끄면 전부 꺼짐
    if (dyn.on) { dyn.on = false; sendToRenderer('dynamite', { state: 'hide' }) }
    return
  }
  dyn.busy = true
  try {
    if (dyn.key !== cur.key) { dyn.key = cur.key; dyn.used = 0; dyn.prevAt = 0 }
    const front = await runFocus(['front'])
    if (front && front.ok) lastFrontApp = front.bundleId || ''
    let target = front && front.ok ? matchGuardTarget(fg, front) : null
    if (!target && fg.sites.length) {   // 맨 앞이 아니어도 옆 창에 띄워 둔 유튜브·인스타(최소화한 창은 빼고)
      const sc = await runFocus(['scan', JSON.stringify(siteWords(fg))])
      if (sc && sc.ok && sc.hits && sc.hits.length) {
        const label = [...new Set(sc.hits.map(h => { const t = String(h.title).toLowerCase(); return siteWords(fg).find(w => t.includes(w)) }).filter(Boolean))].map(w => ({ youtube: '유튜브', instagram: '인스타' }[w] || w)).join('·')
        target = { key: 'sites', kind: 'sites', label: label || '딴짓 사이트' }
      }
    }
    if (target && target.kind === 'site') target.label = { 'youtube.com': '유튜브', 'instagram.com': '인스타' }[target.label] || target.label
    if (target && target.kind === 'webapp') target.label = String(target.label).split('.')[0] === 'youtube' ? '유튜브' : String(target.label).split('.')[0] === 'instagram' ? '인스타' : target.label
    const now = Date.now(), total = cfg.minutes * 60
    if (!target) {
      dyn.prevAt = 0
      if (dyn.on && now - dyn.lastSeen > 20000) { dyn.on = false; sendToRenderer('dynamite', { state: 'hide' }) }
      else if (dyn.on) sendToRenderer('dynamite', { state: 'pause', remain: Math.max(0, Math.round(total - dyn.used)) })
      return
    }
    const step = dyn.prevAt ? Math.min(15, Math.max(1, (now - dyn.prevAt) / 1000)) : 0
    dyn.prevAt = now; dyn.lastSeen = now; dyn.target = target
    dynLogAdd(step, 0)
    const first = !dyn.on
    dyn.used += step; dyn.on = true
    const remain = Math.max(0, Math.round(total - dyn.used))
    sendToRenderer('dynamite', { state: first ? 'start' : 'tick', remain, total, used: Math.round(dyn.used), label: target.label, nagEvery: cfg.nagEvery, again: dyn.used > total, studying: !!cur.studying })
    if (remain <= 0) {
      dyn.booming = true
      sendToRenderer('dynamite', { state: 'boom', label: target.label, item: cur.item, studying: !!cur.studying })
      dynLogAdd(0, 1)
      if (fg.dropHeads && focusPile && studyActive) void focusPile.testDrop({ silent: true })
      await new Promise(r => setTimeout(r, 2600))   // 두기가 손잡이 누르는 동안
      let res = { ok: true }
      if (fg.autoClose !== false) {
        if (target.kind === 'app') res = await runFocus(['quit', target.bundleId])
        else res = await runFocus(['close', JSON.stringify(siteWords(fg))])
      }
      dyn.used = total - 30   // 다시 열면 30초 뒤 또 쾅
      dyn.on = false; dyn.prevAt = 0
      sendToRenderer('dynamite', { state: 'done', ok: !!(res && res.ok), label: target.label, item: cur.item, studying: !!cur.studying, closed: fg.autoClose !== false })
      dyn.booming = false
    }
  } finally { dyn.busy = false }
}, 3000)


// ── 하루 기록 (주간 기록용): 과목별 열품타 공부 초(그날 읽은 값 중 최대), 딴짓 초·폭발 횟수 ──
function logStudySeconds(subjects) {
  const st = loadState(), d = localDate()
  st.studyLog = st.studyLog || {}
  const day = st.studyLog[d] = st.studyLog[d] || {}
  let changed = false
  for (const x of subjects) { const v = Math.round(x.seconds || 0); if (x.name && v > (day[x.name] || 0)) { day[x.name] = v; changed = true } }
  if (!changed) return
  for (const k of Object.keys(st.studyLog)) if (k < localDate(new Date(Date.now() - 40 * 864e5))) delete st.studyLog[k]
  saveState(st)
}
const dynDay = { date: '', sec: 0, booms: 0, dirty: 0 }
function dynLogAdd(sec, booms) {
  const d = localDate()
  if (dynDay.date !== d) { flushDynLog(); dynDay.date = d; dynDay.sec = 0; dynDay.booms = 0 }
  dynDay.sec += sec; dynDay.booms += booms; dynDay.dirty++
  if (booms || dynDay.dirty >= 10) flushDynLog()
}
function flushDynLog() {
  if (!dynDay.date || !dynDay.dirty) return
  const st = loadState()
  st.dynLog = st.dynLog || {}
  const prev = st.dynLog[dynDay.date] || { sec: 0, booms: 0 }
  st.dynLog[dynDay.date] = { sec: prev.sec + dynDay.sec, booms: prev.booms + dynDay.booms }
  dynDay.sec = 0; dynDay.booms = 0; dynDay.dirty = 0
  saveState(st)
}
app.on('before-quit', flushDynLog)

// ── ② 주간 기록 → 닷 (일요일 저녁 8시에 요약 카드, [닷에게 보내기]를 눌러야 receipts weekly-report) ──
async function weekReport(weekId) {
  flushDynLog()
  const today = localDate()
  let p = null
  for (let k = 0; k >= -7 && !p; k--) { const d = new Date(today + 'T00:00:00'); d.setDate(d.getDate() + k); const q = findPlanFor(localDate(d)); if (q && (!weekId || q.weekId === weekId)) p = q }
  if (!p) return null
  const st = loadState(), dates = []
  for (let i = 0; i < 7; i++) { const d = new Date(p.weekStart + 'T00:00:00'); d.setDate(d.getDate() + i); dates.push(localDate(d)) }
  const names = loadConfig().yptSubjectNames || []
  const subjOf = (it) => it.subject || R.subjectOfTitle(it.title) || ''
  const subjects = {}, days = {}
  let total = 0, done = 0, moved = 0
  const ask = st.studyStartAsk || {}
  for (const date of dates) {
    let slots = daySlots(date).slots
    if (date <= today) { try { const r = await HANDLERS['plan-day'](null, date); if (r && r.plan) slots = r.plan.slots } catch {} }   // 노션에서 체크한 것까지
    const tasks = Object.values(slots).flat().filter(it => it.kind === 'task')
    const actual = (st.studyLog || {})[date] || {}
    const dl = (st.dynLog || {})[date] || { sec: 0, booms: 0 }
    days[date] = { studyMinutes: Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, Math.round(v / 60)])), tasksDone: 0, tasksTotal: 0,
      distractionMinutes: Math.round(dl.sec / 60), booms: dl.booms,
      studyTimeAsks: ['morning', 'afternoon', 'evening'].map(sl => { const a = ask[`${date}:${sl}`]; return a ? { slot: sl, answer: a.skip ? 'skip' : a.done ? 'start' : a.snoozeUntil ? 'snooze' : 'shown' } : null }).filter(Boolean) }
    for (const it of tasks) {
      if (it.status === 'moved') { moved++; continue }
      if (date > today) continue
      total++; days[date].tasksTotal++
      if (it.done) { done++; days[date].tasksDone++ }
      const sj = subjOf(it)
      if (sj) { subjects[sj] = subjects[sj] || { plannedMinutes: 0, actualMinutes: 0 }; subjects[sj].plannedMinutes += it.estimatedMinutes || windowMinutes(it.window) || 0 }
    }
    for (const [k, v] of Object.entries(actual)) { subjects[k] = subjects[k] || { plannedMinutes: 0, actualMinutes: 0 }; subjects[k].actualMinutes += Math.round(v / 60) }
  }
  for (const [k, v] of Object.entries(subjects)) { v.doneThrough = ((st.lastProgress || {})[k] || {}).doneThrough || null; if (!v.plannedMinutes && !v.actualMinutes) delete subjects[k] }
  const studyMin = Object.values(subjects).reduce((a, v) => a + v.actualMinutes, 0)
  const planMin = Object.values(subjects).reduce((a, v) => a + v.plannedMinutes, 0)
  const dist = dates.reduce((a, d) => a + (days[d].distractionMinutes || 0), 0), booms = dates.reduce((a, d) => a + (days[d].booms || 0), 0)
  return { weekId: p.weekId, weekStart: p.weekStart, test: p.test, studyMinutes: studyMin, plannedMinutes: planMin, ratio: planMin ? Math.round(studyMin / planMin * 100) : null,
    tasksDone: done, tasksTotal: total, moved, distractionMinutes: dist, booms, subjects, days, colors: loadConfig().yptColors || {} }
}
ipcMain.handle('week-report-get', (event, weekId) => weekReport(weekId))
ipcMain.handle('week-report-send', async (event, weekId) => {
  const r = await weekReport(weekId)
  if (!r) return { ok: false }
  const c = loadConfig()
  if (!c.mailboxFolder) return { ok: false, error: 'no_mailbox' }
  if (TEST_DIR) return { ok: true, test: true }
  const { colors, ...body } = r
  const dir = path.join(c.mailboxFolder, 'receipts')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const receiptId = `weekly-report-${r.weekId}-${Date.now()}`
  const out = { schemaVersion: 1, kind: 'receipt', receiptId, action: 'weekly-report', ...body, sentAt: new Date().toISOString() }
  const fp = path.join(dir, `receipt--${receiptId}.json`)
  try { fs.writeFileSync(fp + '.tmp', JSON.stringify(out, null, 2)); fs.renameSync(fp + '.tmp', fp) } catch { return { ok: false } }
  const st = loadState(); st.weekReportSent = { ...(st.weekReportSent || {}), [r.weekId]: new Date().toISOString() }; saveState(st)
  return { ok: true }
})
setInterval(async () => {   // 일요일 저녁 8시 이후 한 번
  const now = new Date()
  if (!mainWin || now.getDay() !== 0 || now.getHours() < 20 || studyActive) return
  const r = await weekReport()
  if (!r) return
  const st = loadState()
  if ((st.weekReportShown || {})[r.weekId] || (st.weekReportSent || {})[r.weekId]) return
  st.weekReportShown = { ...(st.weekReportShown || {}), [r.weekId]: new Date().toISOString() }
  saveState(st)
  sendToRenderer('week-report-time', r.weekId)
}, 60 * 1000)

// ── ⑤ 시험 주간: 시험 7일 전부터 그 과목 (D-day·지금 단계) ──
function examWeek(date) {
  const today = date || localDate()
  const out = []
  for (const s of subjectSummary(today)) {
    if (!s.examDate) continue
    const d = Math.round((new Date(s.examDate + 'T00:00:00') - new Date(today + 'T00:00:00')) / 864e5)
    if (d < 0 || d > 7) continue
    const ph = (s.phases || []).find(x => x.start <= today && today <= x.end)
    out.push({ subject: s.subject, examName: s.examName || '시험', examDate: s.examDate, dday: d, phase: ph ? ph.title : '', nextStep: s.nextStep || '', done: s.done || '' })
  }
  const c = loadConfig()   // 설정에서만 정한 시험(닷 계획에 없는 과목)
  for (const [name, v] of Object.entries(c.examSubjects || {})) {
    if (!v || !v.exam || !v.examDate || out.some(x => x.subject === name)) continue
    const d = Math.round((new Date(v.examDate + 'T00:00:00') - new Date(today + 'T00:00:00')) / 864e5)
    if (d >= 0 && d <= 7) out.push({ subject: name, examName: v.examName || '시험', examDate: v.examDate, dday: d, phase: '', nextStep: '', done: ((loadState().lastProgress || {})[name] || {}).doneThrough || '' })
  }
  return out.sort((a, b) => a.dday - b.dday)
}
ipcMain.handle('exam-week', (event, date) => examWeek(date))
