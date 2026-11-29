'use strict'
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { BrowserWindow, ipcMain, screen, powerMonitor } = require('electron')
const { createStudyGate } = require('./study-gate')
const TOP = 396, WIDTH = 496   // 쌓임 공간 480×380 + 여백
const CHANNELS = { session:'dugi-pile:session', cue:'dugi-pile:cue', focus:'dugi-pile:focus', hit:'dugi-pile:hit', hitReply:'dugi-pile:hit-reply', occupancy:'dugi-pile:occupancy' }
function pointInside(p,b) {return p.x>=b.x&&p.y>=b.y&&p.x<b.x+b.width&&p.y<b.y+b.height}
function createOverlay({ getMain, runYpt, notice }) {
  let win = null, lastNotice = 0, ignored = true, stopped = false, hitSeq = 0
  let generation = 0, requested = false, ready = null
  function frontOwned(event) {
    return win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame
  }
  function send(channel, payload) {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    try { win.webContents.send(channel, payload) } catch {}
  }
  function ignore(value) {
    if (ignored === value || !win || win.isDestroyed()) return
    ignored = value
    if (value) win.setIgnoreMouseEvents(true, { forward: true })
    else win.setIgnoreMouseEvents(false)
  }
  function close() {
    if (win && !win.isDestroyed()) { ignore(true); win.hide() }
  }
  const gate = createStudyGate({ onChange(id) {
    ++generation
    send(CHANNELS.session, id)
    if (!id) close()
  } })
  const timing = setInterval(() => gate.expire(), 500)
  timing.unref?.()
  function position() {
    if (!win || win.isDestroyed()) return
    const main = getMain()
    const point = main && !main.isDestroyed() ? (() => {
      const b = main.getBounds()
      return { x: Math.round(b.x+b.width/2), y: b.y+b.height-45 }
    })() : screen.getCursorScreenPoint()
    const work = screen.getDisplayNearestPoint(point).workArea
    const width = Math.min(WIDTH, Math.max(1,work.width-16)), height = Math.min(TOP,Math.max(1,work.height-16))
    // Prefer the corner farthest from Dugi's normal character/menu, not a full-screen overlay.
    const x = point.x>(work.x+work.width/2)?work.x+8:work.x+work.width-width-8
    const y = work.y+work.height-height-8
    win.setBounds({ x,y,width,height })
  }
  function ensure() {
    if (stopped) return Promise.resolve(null)
    if (win && !win.isDestroyed()) return ready ?? Promise.resolve(win)
    const child = new BrowserWindow({ width: WIDTH, height: TOP, show: false, frame: false, transparent: true,
      focusable: false, skipTaskbar: true, resizable: false, hasShadow: false, alwaysOnTop: true,
      webPreferences: { preload:path.join(__dirname,'overlay-preload.js'), nodeIntegration:false, contextIsolation:true, sandbox:true, backgroundThrottling:false } })
    win = child
    ignored = false
    ignore(true)
    child.setAlwaysOnTop(true, 'floating')
    child.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    child.webContents.setWindowOpenHandler(() => ({ action:'deny' }))
    child.webContents.on('will-navigate', e => e.preventDefault())
    child.on('closed', () => { if(win===child){win=null;ready=null} })
    position()
    ready = child.loadFile(path.join(__dirname,'overlay.html')).then(() => { ready = null; return child }).catch(() => {
      if (!child.isDestroyed()) child.destroy()
      return null
    })
    return ready
  }
  function occupancy(event, { present, id } = {}) {
    if (!frontOwned(event))return
    if (present!==true || !id || id !== gate.current()) { close(); return }
    if (!win.isVisible()){position();win.showInactive()}
  }
  function hit(event, { seq, solid } = {}) {
    if (!frontOwned(event) || seq !== hitSeq || !win.isVisible() || !gate.current())return
    ignore(solid!==true)
  }
  ipcMain.on(CHANNELS.occupancy, occupancy)
  ipcMain.on(CHANNELS.hitReply, hit)
  const mouse = setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible())return
    const p=screen.getCursorScreenPoint(), b=win.getBounds(), seq=++hitSeq
    if (!pointInside(p,b)) { ignore(true); return }
    send(CHANNELS.hit,{x:p.x-b.x,y:p.y-b.y,seq})
  }, 32)
  mouse.unref?.()
  const pause=()=>gate.pause()
  powerMonitor.on('suspend', pause)
  powerMonitor.on('lock-screen', pause)
  screen.on('display-removed', position)
  screen.on('display-metrics-changed', position)
  function say(s){if(quiet)return;if(Date.now()-lastNotice>600){lastNotice=Date.now();notice(s)}}
  let quiet=false
  // silent: 집중 모드 감시가 부를 때처럼 사용자가 직접 누른 게 아니면 실패해도 말하지 않음
  async function testDrop({ silent = false } = {}) {
    if (stopped || requested) return
    quiet=silent
    const before=gate.current()
    if (!before){say('아씨, 두기에서 열품타 공부를 먼저 시작해줘욥!');return}
    requested = true
    try {
      const marker=gate.mark(), res=await runYpt(['focus'])
      gate.poll(marker,res)
      if (stopped || before!==gate.current()){
        if(!stopped)say(res?.error==='ypt_hidden' ? '아씨, 열품타가 다른 데스크톱에 있어서 공부 중인지 못 봐욥.'
          : res?.error==='no_elements' ? '아씨, 열품타가 잠들어 있어욥. 열품타 창을 한 번 눌러줘욥.'
          : '아씨, 열품타가 공부 중인지 확인할 수 없어욥.')
        return
      }
      const g=generation, child=await ensure()
      if(!child){say('아씨, 쌓임 창을 못 열었어욥.');return}
      if(stopped || g!==generation || before!==gate.current())return
      send(CHANNELS.session,before)
      send(CHANNELS.cue,{ sessionId:before,eventId:randomUUID(),type:'continue' })
    } catch { if(!stopped)say('아씨, 쌓임 테스트를 못 했어욥.') }
    finally { requested=false }
  }
  function backToStudy() {
    const id=gate.current()
    if(id)send(CHANNELS.focus,id)
  }
  function shutdown() {
    if(stopped)return
    stopped=true
    clearInterval(timing);clearInterval(mouse)
    gate.clear()
    ipcMain.removeListener(CHANNELS.occupancy,occupancy)
    ipcMain.removeListener(CHANNELS.hitReply,hit)
    powerMonitor.removeListener('suspend',pause);powerMonitor.removeListener('lock-screen',pause)
    screen.removeListener('display-removed',position);screen.removeListener('display-metrics-changed',position)
    if(win&&!win.isDestroyed())win.destroy()
  }
  return { gate,testDrop,backToStudy,shutdown }
}
module.exports={ createOverlay }
