// Electron에서 필요한 도구 두 개를 가져온다
// app: 앱 전체의 생명주기 관리 (켜기/끄기)
// BrowserWindow: 창을 만드는 도구
const { app, BrowserWindow, ipcMain, Menu, MenuItem, dialog } = require('electron')
const { execFile, exec } = require('child_process')
const path = require('path')
const fs = require('fs')
const os = require('os')
const http = require('http')
const { marked } = require('marked')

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

function checkInbox(inboxPath) {
  if (!mainWin) return
  const state = loadState()
  const now = new Date()
  let files
  try { files = fs.readdirSync(inboxPath) } catch { return }

  const pending = []
  for (const file of files) {
    if (!file.startsWith('notification--') || !file.endsWith('.json')) continue
    try {
      const data = JSON.parse(fs.readFileSync(path.join(inboxPath, file), 'utf8'))
      if (data.schemaVersion !== 1 || data.kind !== 'notification') continue
      if (data.expiresAt && new Date(data.expiresAt) < now) continue
      if (state.completed.includes(data.taskId)) continue
      if (state.snoozed[data.taskId] && new Date(state.snoozed[data.taskId]) > now) continue
      if (state.seen[data.notificationId]) continue
      pending.push(data)
    } catch { continue }
  }
  if (pending.length > 0) mainWin.webContents.send('mailbox-notifications', pending)
}

function startMailboxWatcher(mailboxFolder) {
  if (mailboxWatcher) { mailboxWatcher.close(); mailboxWatcher = null }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  const inboxPath = path.join(mailboxFolder, 'inbox')
  if (!fs.existsSync(inboxPath)) return
  checkInbox(inboxPath)
  mailboxWatcher = fs.watch(inboxPath, () => checkInbox(inboxPath))
  pollTimer = setInterval(() => checkInbox(inboxPath), 5 * 60 * 1000)
}

// 창을 만드는 함수
function createWindow() {
  // 새 창 생성 — 옵션으로 크기와 설정을 지정
  const win = new BrowserWindow({
    width: 180,
    height: 220,
    frame: false,           // 창 테두리(제목표시줄, 닫기버튼) 제거
    transparent: true,      // 창 배경 투명하게
    alwaysOnTop: true,      // 다른 창 위에 항상 고정
    resizable: false,       // 크기 고정
    hasShadow: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  })

  win.loadFile('index.html')
  mainWin = win
}

// 앱이 준비되면 창을 만든다
// 'ready' 이벤트: Electron이 완전히 로드됐을 때 발생
app.whenReady().then(() => {
  createWindow()
  const config = loadConfig()
  if (config.mailboxFolder) startMailboxWatcher(config.mailboxFolder)
})

ipcMain.on('quit-app', () => app.quit())

// 네이티브 우클릭 메뉴
ipcMain.on('show-context-menu', (event) => {
  const menu = new Menu()
  menu.append(new MenuItem({ label: '우편함 폴더 설정', click: () => event.sender.send('open-mailbox-settings') }))
  menu.append(new MenuItem({ type: 'separator' }))
  menu.append(new MenuItem({ label: '종료', click: () => app.quit() }))
  menu.popup({ window: BrowserWindow.fromWebContents(event.sender) })
})

// 우편함 폴더 선택
ipcMain.handle('select-mailbox-folder', async () => {
  const result = await dialog.showOpenDialog(mainWin, {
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

// 창 높이 조절 (알림 표시 시)
ipcMain.on('resize-window', (event, height) => {
  if (mainWin) mainWin.setSize(180, height)
})

// 영수증 쓰기
ipcMain.on('write-receipt', (event, { notificationId, taskId, action, snoozeUntil, test }) => {
  const config = loadConfig()
  if (!config.mailboxFolder) return
  const receiptsPath = path.join(config.mailboxFolder, 'receipts')
  try { fs.mkdirSync(receiptsPath, { recursive: true }) } catch {}

  const receiptId = `${notificationId}-${action}-${Date.now()}`
  const receipt = { schemaVersion: 1, kind: 'receipt', receiptId, notificationId, taskId, test: !!test, action, actedAt: new Date().toISOString() }
  if (action === 'snoozed') receipt.snoozeUntil = snoozeUntil || new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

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
  state.seen[notificationId] = true
  if (action === 'completed') {
    if (!state.completed.includes(taskId)) state.completed.push(taskId)
    delete state.snoozed[taskId]
  } else if (action === 'snoozed') {
    state.snoozed[taskId] = receipt.snoozeUntil
  }
  saveState(state)
})

// 확인만 누른 경우 (말풍선 닫기, 완료 아님)
ipcMain.on('mark-seen', (event, { notificationId }) => {
  const state = loadState()
  state.seen[notificationId] = true
  saveState(state)
})

// PDF 처리 요청
ipcMain.on('process-pdfs', (event, pdfPaths) => {
  const promptFile = path.join(__dirname, 'docs', '전과목_강의노트_양식.md')
  const prompt = fs.readFileSync(promptFile, 'utf8')

  // PDF 경로 목록을 claude -p에 넘길 프롬프트로 조합
  const pdfList = pdfPaths.map(p => `- ${p}`).join('\n')
  const fullPrompt = `아래 경로의 PDF 파일을 Read 도구로 읽고, 다음 양식에 따라 강의노트를 작성해줘.\n\n# 작성 양식\n${prompt}\n\n# PDF 파일 경로\n${pdfList}`

  // 출력 파일 경로 (PDF와 같은 폴더에 저장)
  const outputDir = path.dirname(pdfPaths[0])
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const outputPath = path.join(outputDir, `lecture-note-${timestamp}.md`)

  // ANTHROPIC_API_KEY를 비워서 API 과금 방지 (구독 계정으로 실행)
  const env = { ...process.env, ANTHROPIC_API_KEY: '' }
  delete env.CLAUDECODE

  // 시간 기반 가짜 진행률 (claude -p는 실시간 진행률 미제공)
  const steps = [
    { pct: 10, msg: '아씨, PDF 받았어욥!\n지금 10% 진행했어욥' },
    { pct: 25, msg: '아씨, 열심히 읽는 중이에욥\n지금 25% 진행했어욥' },
    { pct: 45, msg: '아씨, 반쯤 왔어욥!\n지금 45% 진행했어욥' },
    { pct: 65, msg: '아씨, 거의 다 읽었어욥\n지금 65% 진행했어욥' },
    { pct: 80, msg: '아씨, 정리하는 중이에욥\n지금 80% 진행했어욥' },
  ]
  const delays = [0, 8000, 20000, 35000, 50000]
  const progressTimers = steps.map((s, i) =>
    setTimeout(() => event.reply('progress', s.msg), delays[i])
  )

  execFile(require('path').join(require('os').homedir(), '.local', 'bin', 'claude'), ['-p', fullPrompt, '--allowedTools', 'Read'], { env, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
    progressTimers.forEach(t => clearTimeout(t))

    if (err) {
      console.error('claude 실행 오류:', err)
      event.reply('process-error')
      return
    }

    event.reply('progress', '아씨, 100% 됐어욥!\n페이퍼스튜디오로 보낼게욥~')

    // markdown 파일 저장 (PDF와 같은 폴더)
    fs.writeFileSync(outputPath, stdout)

    // markdown → HTML 변환 후 Paper Studio로 전송
    const bodyHtml = marked.parse(stdout)
    const title = path.basename(pdfPaths[0], '.pdf')
    const fullHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${title}</title></head><body><div class="page-body">${bodyHtml}</div></body></html>`

    // 임시 HTTP 서버: Paper Studio가 HTML을 한 번 가져가면 자동 종료
    const server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(fullHtml)
      server.close()
    })
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      const paperStudioUrl = `https://paper-studio-kappa.vercel.app/?import-from=http://127.0.0.1:${port}`
      exec(`open "${paperStudioUrl}"`)
    })

    event.reply('process-done', outputPath)
  })
})

// 모든 창이 닫히면 앱을 종료한다 (macOS 제외)
// macOS는 창을 닫아도 앱이 살아있는 게 일반적이라 예외 처리
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
