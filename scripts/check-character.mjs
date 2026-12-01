#!/usr/bin/env node
// 캐릭터 팩 점검표 (개발용 — 두기 앱 기능 아님)
// 사용: node scripts/check-character.mjs <id> [보이는 이름]
//   예) node scripts/check-character.mjs nunmeong 눈멍이
// 하는 일:
//   1. assets/characters/<id>/ 가 없으면 만들고 character.json { id, name } 을 씀
//   2. 두기(assets/) 기준으로 캐릭터가 나오는 그림 목록을 모아서, 새 캐릭터 폴더에 있는지·512×512·투명인지 확인
//   3. 결과를 터미널에 요약하고, GPT에게 넘길 요청서 assets/characters/<id>/TODO.md 를 새로 씀
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ASSETS = path.join(ROOT, 'assets')
const [id, nameArg] = process.argv.slice(2)
if (!id || !/^[a-z][a-z0-9-]{1,30}$/.test(id) || id === 'dugi') {
  console.error('사용: node scripts/check-character.mjs <영문-id> [보이는 이름]   예) nunmeong 눈멍이')
  process.exit(1)
}
const PACK = path.join(ASSETS, 'characters', id)
fs.mkdirSync(PACK, { recursive: true })
const cjPath = path.join(PACK, 'character.json')
let cj = {}
try { cj = JSON.parse(fs.readFileSync(cjPath, 'utf8')) } catch {}
cj = { id, name: nameArg || cj.name || id }
fs.writeFileSync(cjPath, JSON.stringify(cj, null, 2) + '\n')

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }
const walkPng = (dir, rel = '') => {
  const out = []
  let ents = []
  try { ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }) } catch { return out }
  for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    const r = path.join(rel, e.name)
    if (e.isDirectory()) out.push(...walkPng(dir, r))
    else if (/\.png$/i.test(e.name)) out.push(r)
  }
  return out
}
// PNG 머리에서 크기·투명 여부 읽기
function pngInfo(file) {
  try {
    const fd = fs.openSync(file, 'r'), b = Buffer.alloc(26)
    fs.readSync(fd, b, 0, 26, 0); fs.closeSync(fd)
    if (b.readUInt32BE(0) !== 0x89504e47) return { ok: false, why: 'PNG 아님' }
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20), ct = b[25]
    const why = []
    if (w !== 512 || h !== 512) why.push(`${w}×${h}`)
    if (ct !== 6 && ct !== 4) why.push('투명 배경 아님')
    return { ok: !why.length, why: why.join(', ') }
  } catch { return { ok: false, why: '읽기 실패' } }
}

// ── 필요한 그림 목록 (두기 기준) ──
const groups = []   // { key, title, note, items: [{ rel, label }] }
const base = readJson(path.join(ASSETS, 'manifest.json'))
const own = readJson(path.join(PACK, 'manifest.json'))
const seen = new Set()
const mGroup = { key: 'motions', title: '기본 모션', note: 'assets/manifest.json 의 모션. 프레임 수를 바꾸고 싶으면 이 폴더에 manifest.json을 두고 같은 id 모션의 frames·durationsMs만 적으면 돼요.', items: [] }
for (const m0 of base.motions) {
  const o = own && Array.isArray(own.motions) ? own.motions.find(x => x.id === m0.id) : null
  const m = { ...m0, ...(o || {}) }
  for (const f of m.frames || []) {
    const rel = path.join(m.folder, f)
    if (seen.has(rel)) continue
    seen.add(rel)
    mGroup.items.push({ rel, label: `${m.id} ${m.name || ''}`.trim(), motion: m })
  }
}
groups.push(mGroup)
const addWalk = (key, title, dir, note) => {
  const items = walkPng(path.join(ASSETS, dir)).map(r => path.join(dir, r)).filter(rel => !seen.has(rel))
  items.forEach(rel => seen.add(rel))
  groups.push({ key, title, note, items: items.map(rel => ({ rel, label: path.dirname(rel) })) })
}
addWalk('study', '공부 모션', 'study', 'assets/study/study-motion.json 순서대로 재생돼요.')
addWalk('weekly', '주간 리뷰', 'weekly-review/frames', '편지 읽기·쓰기·차 마시기 장면. 효과(김·구름·꽃)는 두기 것을 같이 써요.')
addWalk('edge', '화면 가장자리', 'edge', '화면 끝에 숨을 때 쓰는 그림.')

// ── 확인 ──
let total = 0, done = 0, bad = 0
const lines = []
for (const g of groups) {
  let gDone = 0
  for (const it of g.items) {
    const file = path.join(PACK, it.rel)
    if (fs.existsSync(file)) { const inf = pngInfo(file); it.state = inf.ok ? 'ok' : 'bad'; it.why = inf.why; if (inf.ok) gDone++; else bad++ }
    else it.state = 'missing'
  }
  total += g.items.length; done += gDone
  g.done = gDone
  lines.push(`  ${g.title.padEnd(8, ' ')} ${String(gDone).padStart(3)} / ${g.items.length}`)
}
console.log(`\n${cj.name} (${id}) 캐릭터 팩 — ${done} / ${total} 장 완성${bad ? `, 고칠 것 ${bad}장` : ''}`)
console.log(lines.join('\n'))
const badItems = groups.flatMap(g => g.items.filter(i => i.state === 'bad'))
if (badItems.length) { console.log('\n고칠 그림:'); for (const i of badItems.slice(0, 20)) console.log(`  ${i.rel} — ${i.why}`) }

// ── GPT 요청서 (TODO.md) ──
const md = []
md.push(`# ${cj.name} 캐릭터 팩 — 아직 필요한 그림`, '')
md.push(`> \`node scripts/check-character.mjs ${id}\` 가 만든 파일이에요. 그림을 넣고 다시 돌리면 새로 써져요. 완성 ${done} / ${total}장.`, '')
md.push('## 그림 규칙 (두기와 같음)', '')
md.push('- 512×512 PNG, **투명 배경**', '- 발바닥 가운데가 (256, 464) 근처에 오게 — 모든 프레임에서 같은 자리', '- 파일 이름·폴더는 아래 목록 그대로 (`assets/characters/' + id + '/` 아래)', '- 같은 장면의 두기 그림(`assets/` 아래 같은 경로)을 포즈 참고로 쓰면 돼요', '- 아직 없는 그림은 앱에서 이 캐릭터의 대기 그림(A2 첫 장)으로 대신 보여요 → **A2_idle부터** 만들면 바로 써 볼 수 있어요', '')
for (const g of groups) {
  const miss = g.items.filter(i => i.state !== 'ok')
  md.push(`## ${g.title} — ${g.done} / ${g.items.length}`, '', g.note, '')
  if (!miss.length) { md.push('다 있어요 ✓', ''); continue }
  let cur = ''
  for (const i of miss) {
    if (i.label !== cur) {
      cur = i.label
      const m = i.motion
      md.push('', `**${cur}**${m ? ` — ${(m.frames || []).length}장, ${m.fps || ''}fps${m.loop ? ', 반복' : ''}` : ''}`)
    }
    md.push(`- [ ] \`${i.rel}\`${i.state === 'bad' ? ` ⚠ ${i.why}` : ''}  (참고: \`assets/${i.rel}\`)`)
  }
  md.push('')
}
fs.writeFileSync(path.join(PACK, 'TODO.md'), md.join('\n'))
console.log(`\n요청서: assets/characters/${id}/TODO.md`)
