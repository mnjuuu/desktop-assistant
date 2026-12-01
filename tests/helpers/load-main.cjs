// 두기 본체(main.js)를 Electron 없이 불러오는 테스트 도구
// · 임시 폴더를 DUGI_TEST_DIR로 써서 실제 우편함·설정·상태 파일을 건드리지 않음 (설정 파일도 임시 폴더 안)
// · 노션 요청은 setNotion()으로 가짜 응답만 씀 (실제 노션에 안 붙음)
// · main.js 안의 setInterval·setTimeout은 테스트 프로세스가 끝나는 걸 막지 않게 unref
'use strict'
const Module = require('module')
const fs = require('fs')
const path = require('path')
const os = require('os')

const MAIN = path.join(__dirname, '..', '..', 'main.js')

function loadMain() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dugi-test-'))
  process.env.DUGI_TEST_DIR = dir
  const handlers = {}
  const stub = () => new Proxy(function () {}, {
    get: (t, k) => k === 'then' ? undefined
      : k === 'isPackaged' ? false
      : k === 'handle' ? ((n, f) => { handlers[n] = f })
      : k === 'requestSingleInstanceLock' ? () => true
      : k === 'whenReady' ? () => new Promise(() => {})
      : k === 'getPath' ? () => dir
      : stub(),
    apply: () => stub(), construct: () => stub(),
  })
  const origLoad = Module._load
  Module._load = function (req, ...a) { return req === 'electron' ? stub() : origLoad.call(this, req, ...a) }
  const si = global.setInterval, st = global.setTimeout
  global.setInterval = (...a) => { const t = si(...a); if (t && t.unref) t.unref(); return t }
  global.setTimeout = (...a) => { const t = st(...a); if (t && t.unref) t.unref(); return t }
  const m = new Module(MAIN, module)
  m.filename = MAIN
  m.paths = Module._nodeModulePaths(path.dirname(MAIN))
  const src = fs.readFileSync(MAIN, 'utf8') + `
module.exports = { loadState, saveState, dayPlanFor, writeHandoff, inboxDir,
  setNotion: (f) => { notionRequest = f } }`
  m._compile(src, MAIN)
  Module._load = origLoad
  const internals = m.exports

  const mailbox = path.join(dir, 'mailbox')
  const api = {
    dir, mailbox, handlers, ...internals,
    invoke: (name, arg) => handlers[name](null, arg),
    // 매 테스트 전에: 우편함·상태·설정을 비움
    reset(config = {}) {
      fs.rmSync(mailbox, { recursive: true, force: true })
      fs.mkdirSync(path.join(mailbox, 'inbox'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'mailbox-state.json'), '{}')
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config))
      internals.setNotion(() => Promise.resolve({ object: 'error', code: 'test_no_notion' }))
    },
    writeInbox(name, obj) { fs.writeFileSync(path.join(mailbox, 'inbox', name), JSON.stringify(obj)) },
    receipts() {
      const d = path.join(mailbox, 'receipts')
      try { return fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))) } catch { return [] }
    },
    // 영수증 폴더 자리에 파일을 둬서 쓰기 실패를 만듦
    breakReceipts() { fs.rmSync(path.join(mailbox, 'receipts'), { recursive: true, force: true }); fs.writeFileSync(path.join(mailbox, 'receipts'), 'x') },
    fixReceipts() { fs.rmSync(path.join(mailbox, 'receipts'), { recursive: true, force: true }) },
  }
  return api
}
module.exports = { loadMain }
