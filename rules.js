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

// ── 할 일 이름 읽기: 과목 + 강의 자료(단위) + 번호 ──
// 과목과 상관없는 일반 규칙. 단위 = 숫자 + (강·장·주차·차시·단원·과) [-부분], 또는 L숫자. 그 뒤 번호 쓰는 방식:
//  · "05강 7~8번" → 5강 [7,8] · "10주차-1 2~4번" → 10w-1 [2,3,4] · "L18·19 1~4번" → L18·19 [1..4]
//  · "2강 2-3~2-4" (절 번호) → 2강 [3,4]  (앞 숫자가 강 번호와 다르면 단위가 2강-앞숫자)
//  · "5장-1·2" (장의 절) → 5장 [1,2]
//  · 번호 없이 자료 통째로: "13주차-1 RAG", "14주차-1·2" → 그 단위 [0] (0 = 통째로)
// 결과: { unit, nums, a, b } (a·b = 가장 작은·큰 번호)
const UNIT_WORDS = '강|장|주차|차시|단원|과'
const LIST = String.raw`\d{1,2}(?:\s*[·,]\s*\d{1,2})*`
const listOf = (x) => String(x).split(/\s*[·,]\s*/).map(Number)
const rangeOf = (a, b) => { const out = []; for (let n = +a; n <= +(b == null ? a : b) && out.length < 40; n++) out.push(n); return out }
function stepRangeOf(title) {
  const t = String(title || '')
  const m = t.match(new RegExp(String.raw`(?:^|[^\d\w])(${LIST})\s*(${UNIT_WORDS})(?:\s*-\s*(${LIST}))?(?![가-힣])`)) || null
  const l = !m && t.match(new RegExp(String.raw`(?:^|[^A-Za-z])L\s*(${LIST})(?![\d])`))
  if (!m && !l) return null
  const at = (m || l).index + (m || l)[0].length, rest = t.slice(at)
  const word = m ? m[2] : 'L', main = m ? m[1].replace(/\s/g, '') : l[1].replace(/\s/g, ''), part = m && m[3] ? m[3].replace(/\s/g, '') : ''
  const base = m ? `${main.split(/[·,]/).map(Number).join('·')}${word === '주차' ? 'w' : word}` : `L${main.replace(/,/g, '·')}`
  let unit = base, nums = null
  const bun = rest.match(/^\s*(\d{1,2})(?:\s*~\s*(\d{1,2}))?\s*번/)                       // a~b번
  const sec = rest.match(/^\s*(\d{1,2})\s*-\s*(\d{1,2})(?:\s*~\s*(?:(\d{1,2})\s*-\s*)?(\d{1,2}))?(?![\d])/)   // A-B~A-C
  if (bun) { unit = part ? `${base}-${part}` : base; nums = rangeOf(bun[1], bun[2]) }
  else if (sec) { unit = (part ? `${base}-${part}` : base) + (+sec[1] === +main.split(/[·,]/)[0] ? '' : `-${+sec[1]}`); nums = rangeOf(sec[2], sec[4] || sec[2]) }
  else if (part && word === '장') { unit = base; nums = listOf(part) }                     // 5장-1·2 = 5장의 1·2절
  else { unit = part ? `${base}-${part}` : base; nums = [0] }                               // 번호 없음 = 통째로
  if (!nums.length) return null
  const pass = passOf(t)
  if (pass) unit += `#${pass}`   // 처음 공부와 복습·문제풀이·총정리는 따로 기록 (5장-1 1회독 ≠ 5장-1 점검)
  return { unit, nums, a: Math.min(...nums), b: Math.max(...nums), start: (m || l).index, pass }
}
// 다시 보는 공부인지: 이름 앞부분(' · ' 앞)에 있는 말로만 판단 — 설명에 '복습'이 들어 있어도 처음 공부로 봄
function passOf(title) {
  const head = String(title || '').split(/\s+·\s+/)[0]
  if (/문제\s*풀이|기출|연습\s*문제/.test(head)) return '문제풀이'
  if (/총\s*정리|최종\s*정리/.test(head)) return '총정리'
  if (/점검|복습|다시\s*보기|재독|[2-9]\s*회독/.test(head)) return '복습'
  return ''
}
// 기록·확인에 쓸 이름: unitLabel('10w-1', [2,3]) → "10주차-1 2~3번", ('5장', [1,2]) → "5장-1·2", ('13w-1', [0]) → "13주차-1"
function unitLabel(unit, nums) {
  const [u0, pass] = String(unit).split('#')
  const label = unitLabel0(u0, nums)
  return pass ? `${label} ${pass}` : label
}
function unitLabel0(unit, nums) {
  const u = String(unit).replace(/^([\d·]+)w/, '$1주차')
  const ns = (nums || []).filter(n => n !== 0)
  if (!ns.length) return u
  const run = ns.length > 1 && ns[ns.length - 1] - ns[0] === ns.length - 1
  if (/장$/.test(u)) return `${u}-${ns.join('·')}`
  return `${u} ${run ? `${ns[0]}~${ns[ns.length - 1]}` : ns.join('·')}번`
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
  if (!s) { const r = stepRangeOf(it && it.title); s = r ? String(it.title).slice(0, r.start).trim() : '' }
  return canonSubject(s).replace(/\s+/g, '')
}
// 같은 과목 진도 순서 비교용: { subj, k: [강, 부분, 번호] }
function stepKeyOf(title, subject) {
  const r = stepRangeOf(title)
  if (!r) return null
  const part = r.unit.match(/-(\d+)/)
  return { subj: subjectIdOf({ title, subject }), k: [+r.unit.match(/\d+/)[0], part ? +part[1] : 0, r.a] }
}
function stepAfter(a, b) {   // b가 a보다 뒤 단계?
  if (!a || !b || !a.subj || a.subj !== b.subj) return false
  for (let i = 0; i < 3; i++) if (b.k[i] !== a.k[i]) return b.k[i] > a.k[i]
  return false
}

module.exports = { unitLabel, passOf, SLOT_KO, WEEK_KO, ymd, hm, splitTitle, setSubjects, canonSubject, sameSubject, subjectOfTitle, unknownSubjects, SLOT_KEYS, SLOT_BOUNDS, STUDY_HOURS, slotOfHour, slotOfTime, studySlotAt, slotsFrom, ts, isLater, stepRangeOf, subjectIdOf, stepKeyOf, stepAfter }
