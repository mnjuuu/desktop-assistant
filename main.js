// Electron에서 필요한 도구 두 개를 가져온다
// app: 앱 전체의 생명주기 관리 (켜기/끄기)
// BrowserWindow: 창을 만드는 도구
const { app, BrowserWindow, ipcMain } = require('electron')

// 창을 만드는 함수
function createWindow() {
  // 새 창 생성 — 옵션으로 크기와 설정을 지정
  const win = new BrowserWindow({
    width: 160,
    height: 200,
    frame: false,           // 창 테두리(제목표시줄, 닫기버튼) 제거
    transparent: true,      // 창 배경 투명하게
    alwaysOnTop: true,      // 다른 창 위에 항상 고정
    resizable: false,       // 크기 고정
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  })

  // 이 창에 index.html을 불러온다
  win.loadFile('index.html')
}

// 앱이 준비되면 창을 만든다
// 'ready' 이벤트: Electron이 완전히 로드됐을 때 발생
app.whenReady().then(createWindow)

// index.html에서 'quit-app' 메시지가 오면 앱을 종료한다
ipcMain.on('quit-app', () => app.quit())

// 모든 창이 닫히면 앱을 종료한다 (macOS 제외)
// macOS는 창을 닫아도 앱이 살아있는 게 일반적이라 예외 처리
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
