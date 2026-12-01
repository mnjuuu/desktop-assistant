// 계획 흐름 테스트: 주간·하루 계획이 앱에 뜨고, 체크·진도·밤 마무리가 다음 날로 이어지는 길
// 실행: npm test   (임시 폴더의 가짜 우편함만 씀 — 실제 우편함·노션·설치된 두기는 안 건드림)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('./helpers/load-main.cjs')

const D = loadMain()
const WEEK = '2030-W10', D1 = '2030-03-05', D2 = '2030-03-06'
const BLOCK = 'a'.repeat(32)
const iso = (min) => new Date(Date.now() + min * 60000).toISOString()

function weekly(confirmedAt, over = {}) {
  return { schemaVersion: 1, kind: 'weekly-plan', weekId: WEEK, weekStart: '2030-03-04', confirmedAt,
    days: {
      [D1]: { morning: [{ id: 'w-ai-1', title: '인공지능개론 05강 7~8번', notionBlockId: BLOCK }], afternoon: [], evening: [{ id: 'w-ai-0', title: '인공지능개론 05강 6번' }] },
      [D2]: { morning: [{ id: 'w-ai-2', title: '인공지능개론 05강 9~10번' }], afternoon: [], evening: [] },
      ...over,
    } }
}
function dayplan(revision, createdAt, text = '인공지능개론 05강 8~10번') {
  return { schemaVersion: 1, kind: 'day-plan', date: D1, weekId: WEEK, status: 'proposed', revision, createdAt,
    slots: { morning: { must: [{ id: 'd-ai-1', subject: '인공지능개론', text }], extra: [] } } }
}
const items = (r) => Object.values(r.plan.slots).flat()
const find = (r, id) => items(r).find(x => x.id === id)

test('하루 계획 [확정]은 화면에서 본 수정본만 확정한다 (그사이 새 수정본이 와도 옛것/새것을 몰래 확정하지 않음)', async () => {
  D.reset()
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  D.writeInbox(`dayplan--${D1}.json`, dayplan(2, iso(-60)))
  const shown = (await D.invoke('plan-day', D1)).plan.dayplan
  assert.equal(shown.revision, 2)
  D.writeInbox(`dayplan--${D1}.json`, dayplan(3, iso(-1), '인공지능개론 05강 9~10번'))   // 누르기 직전에 닷 새 수정본 도착
  const r = await D.invoke('dayplan-confirm', { date: D1, useRevision: shown.revision, useCreatedAt: shown.createdAt })
  assert.equal(r.ok, false, '본 적 없는 수정본(3)을 확정하면 안 됨')
  assert.notEqual(D.dayPlanFor(D1).status, 'confirmed')
  const seen = (await D.invoke('plan-day', D1)).plan.dayplan
  const r2 = await D.invoke('dayplan-confirm', { date: D1, useRevision: seen.revision, useCreatedAt: seen.createdAt })   // 새로 보고 누르면 확정
  assert.equal(r2.ok, true)
  assert.equal(D.dayPlanFor(D1).revision, 3)
})

test('확정한 하루 계획은 닷 새 수정본이 와도 바로 바뀌지 않고 수정 제안으로만 뜬다', async () => {
  D.reset()
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  const dpCreated = iso(-60)
  D.writeInbox(`dayplan--${D1}.json`, dayplan(2, dpCreated))
  assert.equal((await D.invoke('dayplan-confirm', { date: D1, useRevision: 2, useCreatedAt: dpCreated })).ok, true)
  D.writeInbox(`dayplan--${D1}.json`, dayplan(3, iso(-1), '인공지능개론 05강 9~10번'))
  const dp = (await D.invoke('plan-day', D1)).plan.dayplan
  assert.equal(dp.revision, 2)
  assert.equal(dp.pendingRevision, 3)
  assert.match(dp.slots.morning.must[0].title, /8~10번/)
})

test('노션 읽기가 두기 체크보다 옛 상태면 두기에서 한 체크가 사라지지 않는다', async () => {
  D.reset({ notionToken: 'test-token' })
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  await D.invoke('plan-check', { ...find(await D.invoke('plan-day', D1), 'w-ai-1'), date: D1 })
  // 노션 쓰기가 실패해서 노션엔 아직 체크 전 (마지막 수정이 두기 체크보다 이전)
  D.setNotion(async () => ({ object: 'block', type: 'to_do', to_do: { checked: false }, last_edited_time: '2001-01-01T00:00:00.000Z' }))
  const it = find(await D.invoke('plan-day', D1), 'w-ai-1')
  assert.equal(it.done, true, '두기 체크가 노션 옛 상태로 덮이면 안 됨')
})

test('노션에서 두기 체크 뒤에 체크를 풀면 풀린 걸로 본다', async () => {
  D.reset({ notionToken: 'test-token' })
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  await D.invoke('plan-check', { ...find(await D.invoke('plan-day', D1), 'w-ai-1'), date: D1 })
  D.setNotion(async () => ({ object: 'block', type: 'to_do', to_do: { checked: false }, last_edited_time: iso(5) }))
  const it = find(await D.invoke('plan-day', D1), 'w-ai-1')
  assert.equal(it.done, false)
})

test('새 주간 확정본이 와도 체크·이름 바꾸기·당일 이동(더 나중의 수동 변경)은 유지된다', async () => {
  D.reset()
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  let r = await D.invoke('plan-day', D1)
  await D.invoke('plan-check', { ...find(r, 'w-ai-0'), date: D1 })
  await D.invoke('plan-rename', { ...find(r, 'w-ai-1'), date: D1, newTitle: '인공지능개론 05강 7번' })
  await D.invoke('plan-move', { ...find(r, 'w-ai-0'), date: D1, fromSlot: 'evening', to: D1, slot: 'afternoon', window: '' })
  // 닷 새 확정본: 확정 시각은 사용자가 옮기기 전, 6번은 원래 자리 그대로
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-30)))
  r = await D.invoke('plan-day', D1)
  assert.equal(r.plan.slots.afternoon.some(x => x.id === 'w-ai-0'), true, '오늘 옮긴 자리 유지')
  assert.equal(find(r, 'w-ai-0').done, true, '체크 유지')
  assert.equal(find(r, 'w-ai-1').title, '인공지능개론 05강 7번', '바꾼 이름 유지')
  // 새 확정본이 6번을 다른 날로 보냈으면: 더 나중에 옮긴 쪽을 두고 고르라고 물음 (몰래 덮지 않음)
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-20), { [D1]: { morning: [{ id: 'w-ai-1', title: '인공지능개론 05강 7~8번', notionBlockId: BLOCK }], afternoon: [], evening: [] }, [D2]: { morning: [{ id: 'w-ai-0', title: '인공지능개론 05강 6번' }, { id: 'w-ai-2', title: '인공지능개론 05강 9~10번' }], afternoon: [], evening: [] } }))
  r = await D.invoke('plan-day', D1)
  assert.equal(r.plan.conflicts.length, 1)
  assert.equal(r.plan.slots.afternoon.some(x => x.id === 'w-ai-0'), true, '고르기 전엔 내가 옮긴 대로')
})

test('오늘 체크 → 밤 넘기기에는 남은 번호만, 이미 한 번호는 다음 날 계획에서도 완료', async () => {
  D.reset()
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  const dpCreated = iso(-60)
  D.writeInbox(`dayplan--${D1}.json`, dayplan(1, dpCreated))
  await D.invoke('dayplan-confirm', { date: D1, useRevision: 1, useCreatedAt: dpCreated })
  const must = (await D.invoke('plan-day', D1)).plan.dayplan.slots.morning.must[0]
  await D.invoke('plan-check', { ...must, date: D1 })                       // 8~10번 끝
  const w = await D.invoke('plan-wrapup', D1)
  assert.deepEqual(w.checks.map(c => c.nums), [[7]], '7~8 중 하루 계획이 안 덮은 7번만 확인')
  const titles = w.handoff.map(x => x.remainingTitle)
  assert.ok(titles.some(t => /6번/.test(t)), '못 한 6번은 넘김')
  assert.ok(!titles.some(t => /8~10번|9~10번/.test(t)), '한 번호는 안 넘김')
  assert.equal(find(await D.invoke('plan-day', D2), 'w-ai-2').done, true, '다음 날 9~10번은 이미 완료')
})

test('영수증을 못 썼으면 닷에게 보냈다고 하지 않는다 (sent: false)', async () => {
  D.reset()
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  const dpCreated = iso(-60)
  D.writeInbox(`dayplan--${D1}.json`, dayplan(1, dpCreated))
  const r = await D.invoke('plan-day', D1)
  D.breakReceipts()
  const mv = await D.invoke('plan-move', { ...find(r, 'w-ai-0'), date: D1, fromSlot: 'evening', to: D1, slot: 'afternoon', window: '' })
  assert.equal(mv.ok, true); assert.equal(mv.sent, false, '옮기기')
  const rn = await D.invoke('plan-rename', { ...find(r, 'w-ai-1'), date: D1, newTitle: '인공지능개론 05강 7번' })
  assert.equal(rn.ok, true); assert.equal(rn.sent, false, '이름 바꾸기')
  const ck = await D.invoke('plan-check', { ...find(r, 'w-ai-0'), date: D1 })
  assert.equal(ck.ok, true); assert.equal(ck.sent, false, '체크')
  const cf = await D.invoke('dayplan-confirm', { date: D1, useRevision: 1, useCreatedAt: dpCreated })
  assert.equal(cf.ok, true); assert.equal(cf.sent, false, '하루 계획 확정')
  D.fixReceipts()
  const mv2 = await D.invoke('plan-move', { ...find(r, 'w-ai-0'), date: D1, fromSlot: 'afternoon', to: D1, slot: 'evening', window: '' })
  assert.equal(mv2.sent, true)
})

test('밤 넘기기를 못 썼으면 다음 번에 다시 쓴다 (못 쓴 걸 보낸 걸로 기억하지 않음)', async () => {
  D.reset()
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  D.breakReceipts()
  const w1 = await D.invoke('plan-wrapup', D1)
  assert.equal(w1.handoffSent, false)
  D.fixReceipts()
  const w2 = await D.invoke('plan-wrapup', D1)
  assert.equal(w2.handoffSent, true)
  assert.equal(D.receipts().filter(x => x.action === 'plan-handoff').length, 1)
})

// ── 닷 패치(두기-계획-점검-패치)에서 옮긴 상황들 ──
test('닷이 수정본 번호를 다시 써도(번호 같고 내용·작성 시각 다름) 본 적 없는 내용을 확정하지 않고, 확정 전 새 내용을 볼 수 있다', async () => {
  D.reset()
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  const c1 = iso(-60)
  D.writeInbox(`dayplan--${D1}.json`, dayplan(1, c1))
  assert.equal((await D.invoke('dayplan-confirm', { date: D1, useRevision: 1, useCreatedAt: c1 })).ok, true)
  const c2 = iso(-5)
  D.writeInbox(`dayplan--${D1}.json`, dayplan(1, c2, '인공지능개론 06강 1~2번'))
  const dp = (await D.invoke('plan-day', D1)).plan.dayplan
  assert.match(dp.slots.morning.must[0].title, /05강 8~10번/, '확정본은 그대로')
  assert.ok(dp.pendingPlan, '수정 제안 내용을 확정 전에 볼 수 있어야 함')
  assert.match(dp.pendingPlan.slots.morning.must[0].title, /06강 1~2번/)
  assert.equal((await D.invoke('dayplan-confirm', { date: D1, useRevision: 1, useCreatedAt: c1 })).ok, false, '옛 작성 시각으로는 새 내용을 확정 못 함')
  assert.equal((await D.invoke('dayplan-confirm', { date: D1, useRevision: dp.pendingRevision, useCreatedAt: dp.pendingPlan.createdAt })).ok, true)
  assert.match(D.dayPlanFor(D1).slots.morning.must[0].title, /06강 1~2번/)
})

test('상태 저장이 실패하면 확정했다고 하지 않고 영수증도 안 쓴다', async () => {
  D.reset()
  const c1 = iso(-60)
  D.writeInbox(`dayplan--${D1}.json`, dayplan(1, c1))
  const fs = require('fs'), path = require('path'), sp = path.join(D.dir, 'mailbox-state.json')
  fs.rmSync(sp, { force: true }); fs.mkdirSync(sp)          // 상태 파일 자리에 폴더 → 저장 실패
  try {
    const r = await D.invoke('dayplan-confirm', { date: D1, useRevision: 1, useCreatedAt: c1 })
    assert.equal(r.ok, false)
    assert.equal(D.receipts().filter(x => x.action === 'dayplan-confirm').length, 0)
  } finally { fs.rmSync(sp, { recursive: true, force: true }); fs.writeFileSync(sp, '{}') }
})

test('밤 넘기기 파일이 없어졌으면(같은 내용이어도) 다시 쓴다', async () => {
  D.reset()
  D.writeInbox(`weekly--${WEEK}.json`, weekly(iso(-120)))
  assert.equal((await D.invoke('plan-wrapup', D1)).handoffSent, true)
  const fs = require('fs'), path = require('path')
  fs.rmSync(path.join(D.mailbox, 'receipts', `receipt--handoff-${D1}.json`))
  assert.equal((await D.invoke('plan-wrapup', D1)).handoffSent, true)
  assert.equal(D.receipts().filter(x => x.action === 'plan-handoff').length, 1)
})

test('같은 과목·같은 칸이어도 다른 자료나 복습은 주간 할 일을 가리지 않는다', async () => {
  D.reset()
  const day = { morning: [], afternoon: [{ id: 'w-nlp', title: '자연어처리 10주차-1 2번' }], evening: [] }
  D.writeInbox(`weekly--${WEEK}.json`, { ...weekly(iso(-120)), days: { [D1]: day } })
  const dpWith = (text) => ({ schemaVersion: 1, kind: 'day-plan', date: D1, weekId: WEEK, status: 'proposed', revision: 1, createdAt: iso(-60),
    slots: { afternoon: { must: [{ id: 'd-nlp', subject: '자연어처리', text }], extra: [] } } })
  for (const [text, hidden] of [['자연어처리 10주차-2 2번', false], ['자연어처리 10주차-1 2번 복습', false], ['자연어처리 10주차-1 2번 · 설명', true]]) {
    D.writeInbox(`dayplan--${D1}.json`, dpWith(text))
    const it = find(await D.invoke('plan-day', D1), 'w-nlp')
    assert.equal(!!it.superseded, hidden, text)
  }
})
