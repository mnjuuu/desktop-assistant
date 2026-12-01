// 두기 공통 규칙 — 본체(main.js)와 화면(index.html)이 같이 씀. 시간·순서·이름 읽기 규칙은 여기만 고친다
'use strict'

// ── 시간 ──
const SLOT_KEYS = ['morning', 'afternoon', 'evening']
// 칸 경계: 하루를 셋으로 (화면 표시 · 지난 칸 · 일정이 어느 칸인지)
const SLOT_BOUNDS = { morning: [0, 12], afternoon: [12, 18], evening: [18, 24] }
// 공부에 쓰는 시간: 알림·남은 공부 칸 계산용 (8시 전, 23시 이후엔 알림·계산 안 함)
const STUDY_HOURS = { morning: [8, 12], afternoon: [12, 18], evening: [18, 23] }
function slotOfHour(h) { return h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening' }
function slotOfTime(x) { const d = new Date(x); return slotOfHour(d.getHours() + d.getMinutes() / 60) }
function studySlotAt(h) { return h < STUDY_HOURS.morning[0] || h >= STUDY_HOURS.evening[1] ? null : slotOfHour(h) }   // 알림 시간대 안의 지금 칸
function slotsFrom(h) { return SLOT_KEYS.slice(SLOT_KEYS.indexOf(slotOfHour(h))) }   // 지금 칸부터 남은 칸
// 시각 비교는 글자가 아니라 실제 시각으로 (2026-12-01T03:00Z 와 2026-12-01T12:00+09:00 는 같은 때)
function ts(x) { const t = Date.parse(x || ''); return Number.isFinite(t) ? t : 0 }
function isLater(a, b) { return ts(a) > ts(b) }

// ── 할 일 이름 읽기: 과목 + 강의 자료 + 번호 ──
// "인공지능개론 05강 7~8번" → { unit: '5강', a: 7, b: 8 } · "자연어처리 10주차-1 2~4번" → '10w-1' · "자연어처리 L16 2~4번" → 'L16'
function stepRangeOf(title) {
  const m = String(title || '').match(/(\d{1,2})\s*(강|주차(?:-\d+)?)\s*(\d{1,2})(?:\s*~\s*(\d{1,2}))?\s*번/)
  if (m) return { unit: `${+m[1]}${m[2].replace(/^주차/, 'w')}`, a: +m[3], b: +(m[4] || m[3]) }
  const l = String(title || '').match(/L\s*(\d{1,2}(?:\s*[·,]\s*\d{1,2})*)\s+(\d{1,2})(?:\s*~\s*(\d{1,2}))?\s*번/)
  return l ? { unit: `L${l[1].replace(/\s/g, '').replace(/,/g, '·')}`, a: +l[2], b: +(l[3] || l[2]) } : null
}
function subjectIdOf(it) {   // 공백 뺀 과목 이름 (과목 칸이 없으면 제목 앞부분)
  let s = String((it && it.subject) || '')
  if (!s) { const m = String((it && it.title) || '').match(/^(.*?)\s*(?:\d{1,2}\s*(?:강|주차)|L\s*\d)/); s = m ? m[1] : '' }
  return s.replace(/\s+/g, '')
}
// 같은 과목 진도 순서 비교용: { subj, k: [강, 부분, 번호] }
function stepKeyOf(title, subject) {
  const r = stepRangeOf(title)
  if (!r) return null
  const part = r.unit.match(/w-(\d+)/)
  return { subj: subjectIdOf({ title, subject }), k: [+r.unit.match(/\d+/)[0], part ? +part[1] : 0, r.a] }
}
function stepAfter(a, b) {   // b가 a보다 뒤 단계?
  if (!a || !b || !a.subj || a.subj !== b.subj) return false
  for (let i = 0; i < 3; i++) if (b.k[i] !== a.k[i]) return b.k[i] > a.k[i]
  return false
}

module.exports = { SLOT_KEYS, SLOT_BOUNDS, STUDY_HOURS, slotOfHour, slotOfTime, studySlotAt, slotsFrom, ts, isLater, stepRangeOf, subjectIdOf, stepKeyOf, stepAfter }
