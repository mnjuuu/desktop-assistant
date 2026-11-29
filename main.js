// Electron에서 필요한 도구 두 개를 가져온다
// app: 앱 전체의 생명주기 관리 (켜기/끄기)
// BrowserWindow: 창을 만드는 도구
const { app, BrowserWindow, ipcMain, Menu, MenuItem, dialog, shell, screen, powerMonitor } = require('electron')
const { execFile, exec, spawn } = require('child_process')
const path = require('path')
const fs = require('fs')
const os = require('os')
const https = require('https')
const { createOverlay: createFocusPile } = require('./focus-pile/main-overlay')
let focusPile = null


// ── 설정 및 메일박스 상태 ──────────────────────────────
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json')
const STATE_PATH  = path.join(app.getPath('userData'), 'mailbox-state.json')

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) } catch { return {} }
}
function saveConfig(c) { fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2)) }

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) }
  catch { return { seen: {}, completed: [], snoozed: {} } }
}
function saveState(s) { fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)) }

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
    notificationId, taskId, test: d.test === true, type: d.type === 'recommendation' ? 'recommendation' : 'task',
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
}

// ── 오늘 브리핑 — 로그인·잠금 해제 때 오늘 날짜 것이 있으면 하루 한 번. 아직 없으면 도착할 때까지 지켜봄 ──
function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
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
        type: it.type === 'recommendation' ? 'recommendation' : 'task',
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

app.on('before-quit', () => focusPile?.shutdown())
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
  menu.append(new MenuItem({ label: '⚙️ 설정…', click: openSettings }))
  menu.append(new MenuItem({ type: 'separator' }))
  menu.append(new MenuItem({ label: '종료', click: () => app.quit() }))
  menu.popup({ window: BrowserWindow.fromWebContents(event.sender) })
})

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
        try { resolve(JSON.parse(line)) } catch { resolve({ ok: false, error: err ? 'helper_failed' : 'bad_output' }) }
      })
    })
  })
  yptQueue = job.catch(() => {})
  return job
}

// 목록을 읽을 때마다 과목 이름을 기억 — 설정 창의 색상 목록에 씀
function rememberSubjects(res) {
  if (res && res.ok && Array.isArray(res.subjects) && res.subjects.length) {
    const c = loadConfig(); c.yptSubjectNames = res.subjects.map(s => s.name); saveConfig(c)
  }
  return res
}
async function readStudyStatus(event, launch) {
  const gate = ownedStudyGate(event), token = gate?.mark()
  // Startup observation never launches YPT or builds a missing native helper.
  if (!launch && !fs.existsSync(path.join(__dirname, 'scripts', 'ypt'))) return { ok: false, error: 'helper_missing' }
  const res = await runYpt(launch ? ['status', '--launch'] : ['status'])
  if (gate) gate.adopt(token, res)
  return launch ? rememberSubjects(res) : res
}
ipcMain.handle('ypt-list', event => readStudyStatus(event, true))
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
  gate?.finish(token, 'stop', res)
  return rememberSubjects(res)
})
ipcMain.handle('ypt-focus', async (event) => {
  const gate = ownedStudyGate(event), token = gate?.mark()
  const res = await runYpt(['focus'])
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
  return null
}

let studyActive = false
const guardUsage = new Map()   // 대상별로 이번 공부 중 맨 앞에서 쓴 초
let guardBusy = false
let guardActing = false
let guardLast = null   // 마지막 확인 결과 (설정 창·점검용)
ipcMain.on('study-active', (event, on) => {
  studyActive = !!on
  if (!studyActive) guardUsage.clear()
})

async function guardAct(target, cfg) {
  guardActing = true
  try {
    sendToRenderer('focus-guard', { label: target.label, minutes: cfg.minutes, close: cfg.autoClose })
    if (cfg.dropHeads && focusPile) void focusPile.testDrop({ silent: true })
    if (!cfg.autoClose) return
    await new Promise(r => setTimeout(r, 5000))
    // 5초 안에 다른 데로 옮겼으면 닫지 않음
    const now = await runFocus(['front'])
    const still = now.ok ? matchGuardTarget(cfg, now) : null
    if (!studyActive || !still || still.key !== target.key) return
    const res = target.kind === 'app'
      ? await runFocus(['quit', target.bundleId])
      : await runFocus(['close-tab', target.bundleId])
    sendToRenderer('focus-guard-done', { label: target.label, ok: !!res.ok, pending: !!res.pending })
  } finally { guardActing = false }
}

setInterval(async () => {
  if (!studyActive || guardBusy || guardActing) return
  const cfg = focusGuardConfig()
  if (!cfg.enabled || (!cfg.apps.length && !cfg.sites.length)) return
  guardBusy = true
  try {
    const front = await runFocus(['front'])
    const target = front.ok ? matchGuardTarget(cfg, front) : null
    guardLast = { at: Date.now(), front: front.ok ? { name: front.name, bundleId: front.bundleId, host: front.url ? siteHost(front.url) : null } : { error: front.error }, target: target && target.label }
    if (!front.ok) return
    if (!target) return
    const used = (guardUsage.get(target.key) || 0) + GUARD_TICK_SEC
    guardUsage.set(target.key, used)
    if (used >= cfg.minutes * 60) {
      guardUsage.set(target.key, 0)
      void guardAct(target, cfg)
    }
  } finally { guardBusy = false }
}, GUARD_TICK_SEC * 1000)

ipcMain.handle('focus-guard-get', () => focusGuardConfig())
ipcMain.handle('focus-guard-status', () => ({ studyActive, last: guardLast, usage: Object.fromEntries(guardUsage) }))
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
      result.push({ type: 'text', text: { content: next < 0 ? rem : rem[0] } })
      rem = next < 0 ? '' : rem.slice(1)
    } else {
      result.push({ type: 'text', text: { content: rem.slice(0, next) } })
      rem = rem.slice(next)
    }
  }
  return result.length ? result : [{ type: 'text', text: { content: '' } }]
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
      const lang = line.slice(3).trim() || 'plain text'
      const codeLines = []; i++
      while (i < lines.length && !lines[i].startsWith('```')) { codeLines.push(lines[i]); i++ }
      blocks.push({ type: 'code', code: { rich_text: [{ type: 'text', text: { content: codeLines.join('\n').slice(0, 2000) } }], language: lang.toLowerCase() } })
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

ipcMain.handle('create-notion-note', async (event, { subjectPageId, title, markdownContent }) => {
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
    await notionRequest('PATCH', `blocks/${pageId}/children`, { children: blocks.slice(i, i + 100) }, token)
  }
  return { success: true, url: result.url, id: pageId }
})

ipcMain.handle('open-url', (event, url) => { shell.openExternal(url) })

ipcMain.handle('cancel-pdf', () => {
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

  const env = { ...process.env, ANTHROPIC_API_KEY: '' }
  delete env.CLAUDECODE

  const child = spawn(require('path').join(require('os').homedir(), '.local', 'bin', 'claude'),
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
            sendToRenderer('progress', `아씨, PDF 읽는 중이에욥!\n파트 ${readCount}/${totalParts} 읽는 중이에욥`)
          }
          if (block.type === 'text' && block.text) {
            const newLines = (block.text.match(/\n/g) || []).length
            textLineCount += newLines
            if (textLineCount > 0 && textLineCount % 20 === 0) {
              sendToRenderer('progress', `아씨, 노트 쓰는 중이에욥!\n${textLineCount}줄 완성됐어욥`)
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
      sendToRenderer('process-error')
      return
    }

    t('MD 저장 시작')
    fs.writeFileSync(outputPath, finalResult)
    t(`MD 저장 완료 — ${outputPath}`)

    const noteTitle = path.basename(pdfPaths[0], '.pdf')
    sendToRenderer('process-done', { outputPath, title: noteTitle, markdownContent: finalResult })
  })
})

let blogSession = null  // { sessionId, outputDir, timestamp, totalImages }

const BLOG_QUESTION_PREFIX = 'QUESTION:'

function buildBlogPrompt(imagePaths, memo) {
  const refs = ['ref1.htm', 'ref2.html', 'ref3.html'].map(f => path.join(__dirname, 'docs', 'blog-references', f))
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
- 질문은 두기 말투로 짧고 친근하게, 끝은 "~욥" (예: "${BLOG_QUESTION_PREFIX} 아씨, 메뉴 이름이랑 맛이 어땠는지, 분위기는 어땠는지 알려줘욥!")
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

  const child = spawn(require('path').join(require('os').homedir(), '.local', 'bin', 'claude'), args, { env })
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
              sendToRenderer('blog-progress', `아씨, 레퍼런스 분석 중이에욥!\n참고자료 ${readCount}/3 읽는 중이에욥`)
            } else {
              const imgIdx = Math.min(readCount - (resumeId ? 0 : 3), totalImages)
              t(`사진 ${imgIdx}번째 읽기`)
              sendToRenderer('blog-progress', `아씨, 사진 보는 중이에욥!\n사진 ${imgIdx}/${totalImages} 분석 중이에욥`)
            }
          }
          if (block.type === 'text' && block.text) {
            textLineCount += (block.text.match(/\n/g) || []).length
            if (textLineCount > 0 && textLineCount % 15 === 0) {
              sendToRenderer('blog-progress', `아씨, 블로그 쓰는 중이에욥!\n${textLineCount}줄 완성됐어욥`)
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
