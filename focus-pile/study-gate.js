'use strict'
const { randomUUID } = require('node:crypto')

// The helper is authoritative; never assume the renderer's animation is the YPT state.
// 열품타를 잠깐 못 보는 경우(다른 데스크톱·잠듦)는 "모름"이라, 마지막 확인 뒤 unknownGraceMs까지는 공부 중으로 둠
function createStudyGate({ now = Date.now, leaseMs = 8000, unknownGraceMs = 30 * 60 * 1000, randomId = randomUUID, onChange = () => {} } = {}) {
  let epoch = 0, id = null, busy = false, validUntil = 0, sent = null, confirmedAt = 0
  const current = () => id && !busy && now() < validUntil ? id : null
  function publish() {
    const next = current()
    if (next !== sent) {
      sent = next
      onChange(next)
    }
  }
  function invalidate() { validUntil = 0; publish() }
  return {
    current,
    expire: publish,
    adopt(token, result) {
      if (epoch !== token || busy || result?.ok !== true || result.running !== true) return false
      if (!id) id = randomId()
      confirmedAt = now()
      validUntil = now() + leaseMs
      publish()
      return true
    },
    mark: () => epoch,
    begin(action) {
      ++epoch
      busy = true
      if (action === 'start') id = null
      invalidate()
      return epoch
    },
    finish(token, action, result) {
      if (epoch !== token) return
      busy = false
      if (action === 'start' && result?.ok === true && result.running !== false) {
        id = randomId(); confirmedAt = now(); validUntil = now() + leaseMs
      } else if (action === 'stop' && (result?.ok || result?.error === 'not_running')) {
        id = null; validUntil = 0
      }
      publish()
    },
    poll(token, result) {
      if (epoch !== token || busy || !id) return
      if (result?.ok === true && result.running === true) { confirmedAt = now(); validUntil = now() + leaseMs }
      else if (result?.ok === true) validUntil = 0                       // 멈춘 게 확인됨
      else if (now() - confirmedAt < unknownGraceMs) validUntil = now() + leaseMs   // 모름 → 유지
      else validUntil = 0
      publish()
    },
    clear() { ++epoch; id = null; busy = false; invalidate() },
    pause() { ++epoch; busy = false; invalidate() }
  }
}
module.exports = { createStudyGate }
