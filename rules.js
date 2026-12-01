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

// ── 날짜·시각 표시 ──
const SLOT_KO = { morning: '오전', afternoon: '낮', evening: '저녁' }
const WEEK_KO = ['일', '월', '화', '수', '목', '금', '토']
const pad2 = (n) => String(n).padStart(2, '0')
function ymd(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` }   // 이 컴퓨터 시간 기준 날짜
function hm(x) { if (!x) return ''; const d = x instanceof Date ? x : new Date(x); return isNaN(d) ? '' : `${pad2(d.getHours())}:${pad2(d.getMinutes())}` }
// 긴 할 일 이름 → 과목+범위(head)와 설명(detail). "05강 8~10번 · 5강 마무리…" → head "인공지능개론 05강 8~10번"
function splitTitle(title, subject) {
  const parts = String(title || '').split(/\s+·\s+/).filter(Boolean)
  let i = parts.findIndex(x => /\d\s*번/.test(x)); if (i < 0) i = 0
  let head = parts[i] || String(title || '')
  if (subject && !head.replace(/\s+/g, '').includes(String(subject).replace(/\s+/g, ''))) head = `${subject} ${head}`
  return { head, detail: parts.filter((_, k) => k !== i).join(' · ') }
}

// ── 할 일 이름 읽기: 과목 + 강의 자료 + 번호 ──
// "인공지능개론 05강 7~8번" → { unit: '5강', a: 7, b: 8 } · "자연어처리 10주차-1 2~4번" → '10w-1' · "자연어처리 L16 2~4번" → 'L16'
function stepRangeOf(title) {
  const m = String(title || '').match(/(\d{1,2})\s*(강|주차(?:-\d+)?)\s*(\d{1,2})(?:\s*~\s*(\d{1,2}))?\s*번/)
  if (m) return { unit: `${+m[1]}${m[2].replace(/^주차/, 'w')}`, a: +m[3], b: +(m[4] || m[3]) }
  const l = String(title || '').match(/L\s*(\d{1,2}(?:\s*[·,]\s*\d{1,2})*)\s+(\d{1,2})(?:\s*~\s*(\d{1,2}))?\s*번/)
  return l ? { unit: `L${l[1].replace(/\s/g, '').replace(/,/g, '·')}`, a: +l[2], b: +(l[3] || l[2]) } : null
}
// ── 과목 이름: 기준은 열품타 과목 목록. 닷 자료는 읽어 들일 때 한 번 기준 이름으로 바꿈 ──
// 순서: 띄어쓰기 빼고 같음 → 별칭(설정 subjectAliases) → 한쪽이 다른 쪽을 포함(하나로만 좁혀질 때). 못 찾으면 받은 이름 그대로(모르는 과목으로 기록)
const SUBJ = { known: [], aliases: {}, unknown: new Set() }
const normS = (x) => String(x || '').replace(/\s+/g, '').toLowerCase()
function setSubjects(known, aliases) {
  SUBJ.known = [...new Set((known || []).map(x => String(x || '').trim()).filter(Boolean))]
  SUBJ.aliases = aliases && typeof aliases === 'object' ? aliases : {}
}
function canonSubject(name) {
  const raw = String(name || '').trim(), n = normS(raw)
  if (!n) return ''
  const same = SUBJ.known.find(k => normS(k) === n)
  if (same) return same
  for (const [a, k] of Object.entries(SUBJ.aliases)) if (normS(a) === n && k) return String(k)
  const part = SUBJ.known.filter(k => { const kn = normS(k); return kn.length >= 2 && n.length >= 2 && (n.includes(kn) || kn.includes(n)) })
  if (part.length === 1) return part[0]
  const seq = (w, cs) => { let i = 0; for (const ch of w) if (ch === cs[i]) i++; return i >= cs.length }   // 오픈소스 ↔ 오소응 (앞 두 글자가 차례로)
  const sq = SUBJ.known.filter(k => k.length >= 2 && raw.length >= 2 && seq(raw, [...k].slice(0, 2)))
  if (sq.length === 1) return sq[0]
  if (SUBJ.known.length) SUBJ.unknown.add(raw)
  return raw
}
function sameSubject(a, b) { const x = canonSubject(a); return !!x && normS(x) === normS(canonSubject(b)) }
// 할 일 제목에서 과목 찾기: 과목 이름(또는 별칭)이 들어 있으면 가장 긴 것, 아니면 첫 낱말에 과목 앞 두 글자가 차례로 (오소응 ↔ 오픈소스)
function subjectOfTitle(title) {
  const t = normS(title)
  const hit = SUBJ.known.filter(k => normS(k).length >= 2 && t.includes(normS(k))).sort((a, b) => b.length - a.length)[0]
  if (hit) return hit
  for (const [a, k] of Object.entries(SUBJ.aliases)) if (normS(a).length >= 2 && t.includes(normS(a)) && k) return String(k)
  const first = String(title || '').trim().split(/\s+/)[0]
  const seq = (w, cs) => { let i = 0; for (const ch of w) if (ch === cs[i]) i++; return i >= cs.length }
  return SUBJ.known.find(k => k.length >= 2 && seq(first, [...k].slice(0, 2))) || ''
}
function unknownSubjects() { return [...SUBJ.unknown] }
function subjectIdOf(it) {   // 기록 키용: 기준 과목 이름에서 띄어쓰기만 뺀 것 (과목 칸이 없으면 제목 앞부분)
  let s = String((it && it.subject) || '')
  if (!s) { const m = String((it && it.title) || '').match(/^(.*?)\s*(?:\d{1,2}\s*(?:강|주차)|L\s*\d)/); s = m ? m[1] : '' }
  return canonSubject(s).replace(/\s+/g, '')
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

module.exports = { SLOT_KO, WEEK_KO, ymd, hm, splitTitle, setSubjects, canonSubject, sameSubject, subjectOfTitle, unknownSubjects, SLOT_KEYS, SLOT_BOUNDS, STUDY_HOURS, slotOfHour, slotOfTime, studySlotAt, slotsFrom, ts, isLater, stepRangeOf, subjectIdOf, stepKeyOf, stepAfter }
