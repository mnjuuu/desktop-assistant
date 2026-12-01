# 두기 우편함 v3 — 닷이 보내는 형식 (알림 카드 + 오늘 브리핑)

닷이 I-Class 새 공지, 마감 임박한 미시청 강의·미제출 과제, 일정 준비·이동, 중요 연락을 확인해서
기존 두기 우편함(Drive 동기화 폴더)의 `inbox/`에 파일로 넣어 줘. 두기는 받은 내용을 **보여 주기만** 하고
I-Class·메일에 직접 접속하지 않아. 응답(`receipts/`) 규칙과 파일 쓰기 규칙(파일당 1건, 추가 전용,
임시 파일 → 최종 이름)은 v1 그대로야.

## 1. 알림 — `inbox/notification--<notificationId>.json` (schemaVersion 2)

```json
{
  "schemaVersion": 2,
  "kind": "notification",
  "notificationId": "iclass-ai-hw3-20261130-1",
  "taskId": "iclass-ai-hw3",
  "test": false,
  "priority": "P1",
  "title": "인공지능개론 과제 3 제출",
  "tag": "수업",
  "source": "I-Class",
  "detail": "아직 제출 안 함, 오늘 마감이에요",
  "dueAt": "2026-11-30T23:59:00+09:00",
  "url": "https://...",
  "createdAt": "2026-11-30T09:00:00+09:00",
  "expiresAt": "2026-12-01T00:00:00+09:00"
}
```

| 칸 | 꼭? | 뜻 |
|---|---|---|
| `type` | 권장 | **`event`**(날짜·시간이 정해진 일정: `start`·`end`(ISO)·`location` 같이) / `task`(기본, 할 일, `dueAt`) / **`recommendation`** (대외활동·인턴·공모전처럼 dot이 추천하는 것). 추천은 완료 동그라미 없이 ✦로 보이고 [보관]·[관심 없음]만 있어. 일정은 그 캘린더(`tag`) 색 점과 [추가](캘린더로)·읽음·미루기, 할 일은 ○ 체크와 [추가](미리알림으로)·읽음·미루기·관심 없음 |
| `priority` | 필수 | `P1` 오늘 안에 꼭 / `P2` 이번 주 안에 / `P3` 여유 있을 때. 카드에서 P1 → P3, 같으면 마감 빠른 순 |
| `title` | 필수 | 할 일 한 줄 (25자 안팎 권장, 길면 …으로 줄임) |
| `tag` | 권장 | **맥·구글 캘린더 이름 그대로** (예: 수업, 근로, 개인). 두기 설정에서 체크한 캘린더만 색 태그, 나머지는 회색 "기타" |
| `source` | 필수 | 출처 짧게: `I-Class`, `mail`, `calendar`, `kakao` 등 |
| `detail` | 선택 | 펼쳤을 때 보이는 둘째 설명 (누가·무엇 — 평문) |
| `dueAt` | 선택 | 마감 시각, ISO 8601 + `+09:00`. 있을 때만 "오늘 23:59 마감"처럼 표시 |
| `url` | 선택 | 원문 링크. `https://`(또는 `http://`)만 표시 |
| `expiresAt` | 선택 | 지나면 표시 안 함 |

- `notificationId`는 알림 1건, `taskId`는 실제 할 일 1건 (v1과 같음). **같은 taskId를 다시 물을 땐 notificationId만 바꿔.** 두기는 같은 할 일의 최신 알림 하나만 보여 줘.
- 모든 글은 평문으로만 표시해 (HTML·마크다운 안 씀). 두기 말투가 필요하면 `detail`에 써 줘.
- v1(글 한 줄 `text`) 알림도 계속 받아. 그 경우 `text`가 카드의 할 일 줄로 보여.
- **링크가 있으면 꼭 `url` 칸에 넣어 줘** (v1이어도 `url` 칸 받아). 두기는 줄을 펼치면 "↗ 원문 열기"로 보여 주고, + 로 미리알림·캘린더에 넣을 때 URL 칸에 자동으로 넣어. `url`이 없으면 `text`·`detail` 안의 `https://` 주소를 찾아 써.

### 사용자가 고르는 것과 receipts

카드는 접힌 목록이야. 완료는 줄 왼쪽 동그라미 체크, 읽음·미루기는 줄을 눌러야 나와. **줄마다 하나를 골라야 그 줄이 사라져.**

| 버튼 | receipts `action` | 의미 |
|---|---|---|
| 읽음 | (기록 없음, 두기 안에서만 읽음 처리) | 이 알림은 확인함. 할 일 완료 아님 |
| ○ 체크 | `completed` (3초 되돌리기 뒤 기록) | 이 taskId는 더 묻지 마 |
| 미루기 | `snoozed` + `snoozeUntil` | 1시간 뒤 / 오늘 밤 9시 / 24시간 뒤 / 직접 고른 시각. 그때 같은 알림을 다시 띄워 |

| 관심 없음 | `dismissed` | 필요 없음. **이 taskId는 다시 보내지 마** (브리핑에도 넣지 마). 두기도 같은 taskId 알림은 안 띄워 |
| 보관 | `saved` | 나중에 다시 볼 것(공고 등). 사용자의 **보관함**으로 옮겨짐 — 일정·브리핑과 따로. **다시 묻지 말고, 마감 하루 전에만 한 번** 알려 줘 |

- 보관함에서 + 로 미리알림·캘린더에 넣으면 보관함에서 빠지고 `added` 영수증이 가. **버리기**를 누르면 `dismissed` (더 묻지 마). 마감(`dueAt`, 없으면 `expiresAt`) 지나고 일주일이면 두기가 알아서 정리해.
- 아무것도 고르지 않고 카드를 닫으면 receipts에 쓰지 않고, 두기가 사용자 설정 간격(기본 1시간 뒤) 후 다시 보여 줘.

## 2. 오늘 브리핑 — `inbox/briefing--YYYY-MM-DD.json`

```json
{
  "schemaVersion": 1,
  "kind": "briefing",
  "date": "2026-11-30",
  "test": false,
  "text": "오늘 할 일이 많네요... 급한 것만 8개예요. 하나씩 같이 해 봐요",
  "events": [
    { "start": "2026-11-30T09:00:00+09:00", "end": "2026-11-30T10:15:00+09:00", "title": "논리회로", "location": "공학관 301", "tag": "수업" },
    { "start": "2026-11-30T13:00:00+09:00", "end": "2026-11-30T15:00:00+09:00", "title": "학생지원팀 근로", "tag": "근로" },
    { "allDay": true, "title": "엄마 생신", "tag": "개인" }
  ],
  "items": [
    { "taskId": "iclass-ai-hw3", "priority": "P1", "title": "인공지능개론 과제 3 제출", "tag": "수업", "source": "I-Class", "dueAt": "2026-11-30T23:59:00+09:00", "url": "https://..." },
    { "priority": "P2", "title": "근로 시간표 제출", "tag": "근로", "source": "mail" }
  ],
  "createdAt": "2026-11-30T06:30:00+09:00"
}
```

- 파일 이름과 `date`는 **한국 시간 기준 그날 날짜**. 하루에 한 파일 (다시 보낼 땐 같은 이름으로 내용만 갱신해도 되고, 두기는 그날 한 번만 자동으로 띄움).
- `text`는 두기 말투로 닷이 써 줘. 두기는 문장을 만들지 않아.
- `items` 칸은 알림과 같아 (`priority`·`title`·`source` 필수, `tag`·`detail`·`dueAt`·`url` 선택). 개수 제한은 없고, 두기는 6줄까지 보여 주고 나머지는 "…외 N개 · 전체 보기".
- 카드는 두 구역이야. **오늘 일정**(`events`, 시간순)과 **챙길 일**(`items`).
- `events`: `start`·`end`(ISO, `+09:00`), `title` 필수, `location`·`tag`(캘린더 이름) 선택, 종일 일정은 `"allDay": true`. 지난 일정은 흐리게, 지금 하는 일정엔 "지금" 표시. 준비·이동 알림은 지금처럼 따로 알림으로 보내 줘.
- `items`에서 **완료·미루기를 누를 수 있게 하려면 `taskId`를 넣어 줘** (알림과 같은 taskId). 두기는 그 taskId의 최신 알림으로 receipts를 남기니까, 같은 taskId로 알림을 한 번은 보내 둬야 해. 브리핑과 알림 카드는 같은 기록을 써서 한쪽에서 완료하면 다른 쪽도 완료로 보여. 완료한 일은 다음 브리핑에 와도 ✓·취소선으로 남고 되살아나지 않아.
- 알림의 "읽음"은 그 알림만 닫는 거라, 할 일은 브리핑에 남고 다음 리마인드(새 notificationId)도 받아.
- 일정이 바뀌면 같은 날짜 파일을 갱신해 줘. 자동으로 뜨는 건 하루 한 번이지만, 우클릭 → "오늘 브리핑"은 열 때마다 최신 파일을 읽어.
- 두기가 띄우는 때: 맥 로그인(두기 시작)·잠금 해제 때 오늘 날짜 파일이 있으면 하루 한 번. 그때 아직 없으면 그날 도착하는 대로. **어제 날짜 파일은 자동으로 띄우지 않아.** 사용자가 우클릭 → "오늘 브리핑"으로 다시 볼 수 있어.

## 3. 미리알림·캘린더 제안 `suggest` (알림·브리핑 items 모두, 선택)

할 일 줄마다 두기 화면에 `+` 버튼이 있어. 누르면 저장 전 미리보기가 열리고, 사용자가 **미리알림**(체크리스트)이나
**캘린더 일정**(두기 설정에서 체크한, 쓰기 가능한 캘린더) 중 하나를 골라 저장해. 닷이 제안을 넣어 두면 미리 채워져.

```json
"suggest": { "type": "reminder", "title": "자연어처리 녹음 켜기", "remindAt": "2026-11-30T15:02:00+09:00" }
"suggest": { "type": "calendar", "calendar": "공부", "title": "랩미팅 자료 정리", "start": "2026-11-30T19:00:00+09:00", "end": "2026-11-30T20:00:00+09:00" }
```

- `type`: `reminder`(기본) 또는 `calendar`. `calendar`: 캘린더 이름 그대로 (없으면 사용자가 고름)
- `title`: 제목 (없으면 할 일 `title`)
- 시각: 할 일 줄(또는 `suggest` 안)의 **`suggestedStartAt`**(ISO, `+09:00`)이 있으면 그 시각으로 미리 채워. (`suggest.remindAt`도 같은 뜻으로 받아.) 없으면 **마감 `dueAt`**(안 지났을 때, v1 알림은 `expiresAt`)이 기본으로 들어가. 둘 다 없으면 비워 두고 사용자가 골라.
- **`estimatedMinutes`**(숫자, 분): 예상 소요 시간. 줄에 "⏱ 1시간 30분"으로 보이고, 캘린더 일정이면 끝 시각 = 시작 + 이 시간 (없으면 `end`, 그것도 없으면 30분)
- 저장 위치: 사용자가 두기 설정에서 분류(`tag`)마다 캘린더·미리알림 목록을 연결해 둬. +를 누르면 그 분류의 저장 위치가 미리 골라져 있어. `suggest.type`/`calendar`는 연결이 없을 때만 참고해.
- **한 곳에만 저장해.** 미리알림과 캘린더에 같은 할 일을 자동으로 같이 넣지 않아.
- 한 번 추가한 줄은 다음에 브리핑을 열어도 + 대신 "✓ 캘린더 '공부' 11/30 21:00에 추가함"처럼 보여 (`taskId`가 없는 줄은 제목으로 기억).
- 사용자가 제목·시각·목록을 바꿀 수 있고, **"dot·두기에서도 알리기"**를 고를 수 있어 (기본 켜짐 — 끄면 `alsoNotify: false`).
- 저장은 완료가 아니야. 줄은 남고, 완료는 동그라미 체크로 따로 해. 두기에서 체크하면 그 미리알림도 완료되고, 미리알림 앱에서 체크하면 다음에 카드를 열 때 두기도 완료로 기록해. (캘린더 일정은 완료 연동 없음)
- 같은 제목·같은 시각(±1분)이 이미 있으면 다시 넣지 않아.

저장하면 receipts에 이렇게 남겨:
```json
{ "schemaVersion": 1, "kind": "receipt", "receiptId": "...", "notificationId": "...", "taskId": "...", "test": false,
  "action": "added", "addedTo": "reminder",   // 또는 "calendar"
  "remindAt": "2026-11-30T15:02:00+09:00", "alsoNotify": false, "actedAt": "..." }
```
- `alsoNotify: false`면 그 시각엔 미리알림만 울려. **닷은 그 taskId의 같은 시각 알림을 보내지 마.** (두기도 그 시각 ±15분에 온 같은 할 일 알림은 띄우지 않아.)
- `added`는 읽음·완료와 따로야. 완료 여부는 `completed` 영수증으로만 판단해.

## 4. 표시 규칙 (참고)
- 공부 중엔 전화 모션으로 바로 알리고 공부로 돌아가. PDF·블로그 작업 중이거나 두기가 화면 가장자리에 숨어 있으면 끝나거나 꺼낸 뒤 알려.
- 테스트할 땐 `"test": true`로 보내. receipts에도 `test: true`가 그대로 붙어.

## 5. 주간 계획 — 일요일 초안 알림 + 확정본

노션 주간 양식은 **2026 계획표의 기존 버튼으로 다음 주차를 만들어서** 써 (새 양식 만들기·기존 주차 덮어쓰기 금지). 월~일 실제 날짜를 넣고 토요일 날짜는 파랑, 일요일은 빨강, 레이아웃은 그대로.
고정 일정은 정확한 시간, 공부·할 일은 시작 시각 없이 **오전(12시 전) / 낮(12~18시) / 저녁(18시 이후)** 칸에. 초안 작성·노션 반영은 닷이 해. 버튼 자동 실행이 안 되면 사용자에게 눌러 달라고 해.

### 5-1. 초안 알림 — `inbox/weekly-draft--2026-W49.json`

```json
{
  "schemaVersion": 1,
  "kind": "weekly-draft",
  "weekId": "2026-W49",
  "weekStart": "2026-11-30",
  "showAt": "2026-11-29T21:00:00+09:00",
  "notionUrl": "https://app.notion.com/p/<ê³íí íì´ì§>#<49주차 토글 블록 id>",
  "dotUrl": "https://chatgpt.com/c/<이 대화 id>",
  "test": false,
  "createdAt": "2026-11-29T20:40:00+09:00"
}
```
- `weekId`: ISO 주차(`YYYY-Www`), `weekStart`: 그 주 **월요일** 날짜.
- `showAt`: 두기가 띄울 시각(일요일 21:00). 일찍 넣어 둬도 그 전엔 안 띄우고, 두기가 꺼져 있었으면 켜질 때 띄워.
- 링크 두 개 (없으면 빼도 됨, 형식이 안 맞으면 두기가 버림):
  - `notionUrl`: **`https://` + `notion.so`/`notion.com`/`notion.site` 주소만**. 해당 주차 바로가기(블록 `#id` 붙인 것)가 제일 좋고, 없으면 두기가 2026 계획표 링크를 열어.
  - `dotUrl`: **`https://chatgpt.com/…`(또는 `chat.openai.com`)만**. 사용자가 두기 설정에 등록한 닷 대화 링크가 있으면 그게 우선.
- 두기 말: "아씨, 닷이 다음 주 일정 초안을 만들었대욥! 닷이랑 노션을 열어볼까요?" [웅] [지금은 안 열기]
  - [웅]: 닷 대화·노션 탭만 열어. **메시지를 보내거나 확정하지 않아.**
  - [지금은 안 열기]: 30분 뒤 / 1시간 뒤 / 직접 고른 시각에 다시 띄워. 우클릭 → "다음 주 초안 열기"로 언제든 다시 볼 수 있어.
- **확정은 사용자가 닷에게 "이번 주 확정"이라고 말한 뒤에만** 아래 확정본을 넣어.

### 5-2. 확정본 — `inbox/weekly--2026-W49.json`

```json
{
  "schemaVersion": 1,
  "kind": "weekly-plan",
  "weekId": "2026-W49",
  "weekStart": "2026-11-30",
  "confirmedAt": "2026-11-29T22:10:00+09:00",
  "notionUrl": "https://app.notion.com/p/<ê³íí íì´ì§>#<49주차 토글 블록 id>",
  "test": false,
  "days": {
    "2026-11-30": {
      "fixed": [
        { "id": "w49-mon-digital", "start": "2026-11-30T12:00:00+09:00", "end": "2026-11-30T15:00:00+09:00", "title": "디지털자산 수업", "tag": "수업", "location": "", "notionBlockId": "<to_do 블록 id>" },
        { "id": "w49-mon-lounge", "start": "2026-11-30T18:00:00+09:00", "end": "2026-11-30T21:00:00+09:00", "title": "라운지 근로", "tag": "근로", "notionBlockId": "<to_do 블록 id>" }
      ],
      "deadlines": [
        { "id": "w49-mon-ai-hw3", "at": "2026-11-30T23:59:00+09:00", "title": "인공지능개론 과제 3 제출", "tag": "수업", "notionBlockId": "<to_do 블록 id>" }
      ],
      "morning":   [ { "id": "w49-mon-nlp-review", "title": "자연어처리 복습", "tag": "공부", "notionBlockId": "<to_do 블록 id>" } ],
      "afternoon": [ { "id": "w49-mon-lab-fig", "title": "랩미팅 그림 정리", "tag": "학교", "notionBlockId": "<to_do 블록 id>" } ],
      "evening":   []
    },
    "2026-12-01": { "fixed": [], "deadlines": [], "morning": [], "afternoon": [], "evening": [] }
  }
}
```
- `days`: 월~일 7일, 키는 `YYYY-MM-DD`(한국 시간). 칸이 비면 빈 배열.
- `fixed`(고정 일정): `start`·`end` 필수(ISO `+09:00`). 두기가 시작 시각으로 오전/낮/저녁에 넣고 시간을 보여 줘. 체크 없음.
- `deadlines`(실제 마감): `at` 필수. 시간과 함께 "23:59 마감"으로 보이고 체크 가능.
- `morning`/`afternoon`/`evening`(할 일): **시각 없이** 칸에만. 체크 가능.
- `id`: 그 주 안에서 안 바뀌는 고유 값 (다시 보내도 같은 일은 같은 id).
- `notionBlockId`: 노션에서 그 항목의 **체크박스(to_do) 블록 id**. 있으면 두기가 노션 API(Internal Integration)로 직접 체크하고, 카드를 열 때 노션의 체크 상태도 읽어 와. 사용자는 계획표 페이지에 두기 통합을 연결해 둬야 해.
- 같은 주를 다시 보내면 `confirmedAt`이 최신인 걸 써. 추천 공고·보관함·브리핑과는 섞지 않아.

### 5-3. 하루 계획 체크 receipts

```json
{ "schemaVersion": 1, "kind": "receipt", "receiptId": "...", "action": "plan-done",
  "weekId": "2026-W49", "planItemId": "w49-mon-nlp-review", "date": "2026-11-30", "title": "자연어처리 복습",
  "notionBlockId": "...", "notionUpdated": true, "test": false, "actedAt": "..." }
```
- `notionUpdated: false`면 (블록 id 없음·연결 안 됨·실패) **닷이 노션에 대신 체크**해 줘.

### 5-4. 제목·상세 규칙 (확정본)
- `title`: **과목명 + 범위만, 15자 안팎(최대 20자)**. 예: `"인공지능개론 05강 7~8번"`, `"자연어처리 L17 1~4번"`. 길면 두기가 2줄까지만 보여 줘.
- `detail`: 나머지 설명. 줄을 누르면 펼쳐져. `suggestedWindow`(권장 시간 글자)도 같이 펼쳐져. 알림·고정 일정으로 바꾸지 않아.
- 할 일의 `url`은 넣어도 되지만 두기는 표시하지 않아.
- 초안 파일(`weekly-draft--`)엔 `days`를 넣지 않아도 돼 — 두기는 확정본만 보여 줘.

### 5-5. 확정본 도착 알림
- 새 확정본(또는 같은 주 `confirmedAt`이 더 최신인 수정본)이 오면 두기가 편지 들고 와서 "아씨! 다음주 계획표가 도착했어요 확인해볼까요?"(수정본이면 "계획표가 수정됐어요") — [웅]/[아니] 고를 때까지 안 사라져. `test: true`나 이미 지난 주는 안 알려.

### 5-6. 지난날 남은 일 · 옮기기 receipts
- 지난 날짜의 할 일은 그 날짜에 "미완료", 수업·근로는 "지난 일정", 체크 안 한 마감은 "마감 지남"으로 남아. **자동으로 옮기지 않아.**
- 오늘 카드 아래 "지난날 남은 일 N개"(지난 7일, 할 일만)에서 사용자가 골라 날짜(오늘~6일 뒤)·칸·권장 시간(비워 둘 수 있음)을 정해 옮겨. 원래 날짜엔 "12/3으로 이동"으로 남고 중복으로 안 떠.
- 옮기면 receipts에:
```json
{ "schemaVersion": 1, "kind": "receipt", "receiptId": "...", "action": "plan-move",
  "weekId": "2026-W49", "planItemId": "w49-mon-morning-1", "title": "랩미팅 그림·그래프",
  "from": { "date": "2026-11-30", "slot": "morning" }, "to": { "date": "2026-12-01", "slot": "evening" },
  "suggestedWindow": null, "notionBlockId": "...", "test": false, "actedAt": "..." }
```
- **노션에서 블록 위치를 옮기는 건 닷이 해 줘** (두기는 체크만 직접 해). 옮긴 항목 체크는 같은 `planItemId`·`notionBlockId`로 `plan-done`이 가.

### 5-7. 일정 고치기 (옮기기·삭제) receipts
- 하루 계획에서 줄을 누르면 [옮기기] [삭제]. 수업·근로·마감도 할 일처럼 옮기고 지울 수 있어 (옮길 때 시작·끝·마감 시각도 바꿀 수 있음). 단축키: 줄 고르고 ⌫ 삭제, ⌘X → 날짜 넘기고 칸 이름 누르고 ⌘V.
- 옮기기는 5-6의 `plan-move`와 같고 `kind`(task/fixed/deadline)와 바뀐 `start`·`end`·`at`(ISO)이 붙어.
- 삭제는 3초 되돌리기 뒤 receipts에:
```json
{ "schemaVersion": 1, "kind": "receipt", "receiptId": "...", "action": "plan-delete",
  "weekId": "2026-W49", "planItemId": "w49-wed-evening-2", "title": "논리회로 5장-1·2", "date": "2026-12-02", "slot": "evening",
  "itemKind": "task", "notionBlockId": "...", "test": false, "actedAt": "..." }
```
- **노션에서 지우기·옮기기는 닷이 해 줘.** 다음 확정본을 다시 보낼 땐 지운 항목은 빼고, 옮긴 항목은 새 날짜·칸에 넣어 줘 (같은 `id` 유지).


### 5-7-1. 이름 바꾸기 · 하루 계획과 주간 할 일 연결 receipts (2026-12-01)
- 하루 계획 칸에서 줄을 더블클릭해 이름을 바꾸면 `plan-rename` (`oldTitle`, `newTitle`). **노션 글자는 닷이 고쳐 줘.**
- 확정된 하루 계획(`dayplan--`)이 같은 날 같은 과목의 주간 할 일을 대체하면 두기는 그 주간 할 일을 '못 한 일'로 다시 옮기지 않아.
  - 범위가 겹치는 번호(예: 주간 7~8번 중 8번)는 하루 계획 체크로 판단.
  - 하루 계획이 안 덮은 번호(7번)는 밤 마무리에서 사용자에게 물어봄 → `plan-part-done` 또는 `plan-part-left` (`numbers: [7]`, `partTitle`).
  - 둘 다 끝난 게 확인됐을 때만 주간 할 일 `plan-done` (`via.dayplanItemIds`, `via.partNumbers`)과 노션 체크.
- **닷에게 부탁:** 하루 계획을 짤 때 같은 과목은 진도 순서대로, 못 한 앞 단계(예: 6번)를 빼먹지 말고 먼저 넣어 줘.

### 5-7-2. 계획과 실제 기록 분리 (2026-12-01)
- 두기는 이제 **실제로 한 번호**를 계획과 따로 기록해. 키는 `과목 + 강의 자료(05강, 10주차-1) + 번호`.
  - 기록이 생기는 때: 두기에서 체크, 노션 체크, 밤 마무리 '했어요'. 노션 체크를 풀면 그 할 일이 넣은 번호만 빠져.
- 번호 범위가 있는 할 일(`05강 7~8번`)은 **기록이 범위를 다 덮을 때만 완료**야. 어느 날·어느 계획에서 한 번호든 같이 셈.
  - 예: 오늘 하루 계획 `05강 8~10번`을 체크하면, 내일 주간 할 일 `05강 9~10번`도 끝난 걸로 보고 `plan-done`(`via.records: true`, `via.numbers: [9,10]`)과 노션 체크를 보내.
  - 일부만 한 할 일은 남은 번호로만 보여 줘(예: `05강 7번`). 옮길 때 `plan-move`의 `title`도 남은 번호야.
- 번호가 없는 할 일(`L16`, `복습`)은 예전처럼 체크 여부로만 판단.
- **닷에게 부탁:** 할 일 제목은 `과목 NN강 a~b번` 또는 `과목 N주차-N a~b번` 꼴로 써 줘. 그래야 두기가 번호를 맞춰 볼 수 있어.
  - 두기가 읽는 형식 (과목과 상관없는 일반 규칙): 단위 = 숫자 + `강·장·주차·차시·단원·과` [`-부분`] 또는 `L숫자`. 번호는 `a~b번`, 절 번호 `2-3~2-4`, 장의 절 `5장-1·2`, 번호 없으면 자료 통째로 (`13주차-1`).
  - 다시 보는 공부는 이름 앞부분에 `점검`·`복습`·`2회독`·`문제풀이`·`총정리`를 넣어 줘. 처음 공부와 따로 기록돼 (설명 ` · ` 뒤의 말은 안 봄).
  - **주간 확정본과 하루 계획에서 같은 강의는 같은 이름으로.** 예: 주간엔 `자연어처리 L16 2~5번`, 하루 계획엔 `자연어처리 10주차-1 2~4번`이면 두기는 다른 강의로 봐서 같은 범위를 두 번 세. 한쪽(`N주차-N`)으로 통일해 줘.
  - 하루 계획 `text`는 **`과목 범위`를 맨 앞에**, 설명은 ` · ` 뒤에 (예: `자연어처리 10주차-1 2~4번 · 특수 토큰 짧게 점검`). 두기는 앞부분만 보여 주고 설명은 눌러서 펼쳐.
- 두기는 우편함에 `shared/진도-현황.md`도 덮어써 (일반 지피티·클로드·닷이 같이 읽는 요약, 맨 위에 갱신 시각). **닷도 읽어도 돼. 다만 고치지는 마** — 두기는 이 파일을 다시 읽지 않아. 바꾸는 건 지금처럼 inbox(계획)·receipts(기록)로만.

### 5-7-3. 역할 나눔: 오늘은 두기, 내일 이후는 닷 (2026-12-01)
- **두기 — 오늘 안에서만 조정.** 오전·낮에 못 한 할 일은 그 칸이 끝난 뒤 한 번 "지금 칸에 이어 할까요?"라고 묻고, 승인하면 **오늘 칸만** 옮겨 → `plan-move` (`reason: "carry"`, 같은 날짜). 완료한 번호는 그대로.
- **두기는 내일 이후 칸에 자동으로 넣지 않아.** 밤(23시)에는 오늘 남은 범위만 넘겨 → `receipt--handoff-YYYY-MM-DD.json` (`action: "plan-handoff"`). **날짜별 파일 하나를 덮어써** (체크·확인으로 바뀌면 다시 씀).
  ```json
  { "schemaVersion": 1, "kind": "receipt", "receiptId": "handoff-2026-12-01", "action": "plan-handoff", "date": "2026-12-01",
    "items": [ { "weekId": "2026-W49", "planItemId": "w49-mon-evening-2", "title": "인공지능개론 05강 6번", "remainingTitle": "인공지능개론 05강 6번",
                 "numbers": [6], "doneNumbers": null, "remainingMinutes": 25, "subject": "인공지능개론", "goalId": "ai-1st", "fromSlot": "evening", "source": "weekly" },
               { "...": "...", "numbers": [7], "unconfirmed": true } ],
    "actedAt": "..." }
  ```
  - `source`: `weekly`(주간 할 일) / `dayplan`(하루 계획 필수). `unconfirmed: true`는 했는지 아직 모르는 번호 (밤 마무리에서 답하면 사라지거나 `plan-part-left`가 따로 감).
  - 내일 이후 계획에 이미 그 번호가 있으면 안 넘겨.
- **닷 — 내일 이후 범위와 우선순위.** 넘긴 남은 범위·실제로 끝낸 번호(receipts, 진도-현황)·내일 고정 일정을 보고 내일 할 범위를 짜 줘. **최신 기록을 못 읽었으면 예전 기록을 최신으로 가정해서 재배치하지 마.**
- 닷 계획이 아직 없으면 두기는 그 일을 **'미배정'**으로 보여 줘. 닷 계획(주간·하루)이 그 번호를 잡으면 미배정에서 사라져.
- **새 주간 확정본이 오면** 계획만 바뀌고 완료 기록은 그대로야. 사용자가 옮긴 일정은:
  - 새 계획이 원래 자리 그대로 → 사용자가 옮긴 대로 유지
  - 새 계획이 사용자가 옮긴 자리 → 정리 (닷이 반영함)
  - 새 계획의 `confirmedAt`이 옮긴 시각보다 나중 → 닷 계획대로
  - 옮긴 게 더 나중인데 자리가 다르면 → 사용자에게 확인. 결과는 `plan-conflict` (`keep: "plan"` / `"mine"`, `plan`, `mine` 자리)
- **확정 시험 범위**: 주간 확정본 `exams[]`에 `scope`(문자열이나 배열)와 `scopeStatus: "confirmed"`를 넣어 줘. 없거나 confirmed가 아니면 진도-현황에 '미확정'으로 보여 (논리회로는 미확정 그대로).
  ```json
  "exams": [ { "subject": "인공지능개론", "examName": "기말", "examDate": "2026-12-10", "scope": ["01강~08강"], "scopeStatus": "confirmed", "phases": [] } ]
  ```

### 5-7-4. 시간·순서 규칙 (2026-12-01)
- 칸 경계: 오전 = 12시 전, 낮 = 12–18시, 저녁 = 18시 이후. 알림과 남은 공부 시간 계산은 8시~23시만.
- 시각은 글자가 아니라 실제 시각으로 비교해. `+09:00`이든 `Z`든 괜찮지만 **시간대 표시는 꼭 붙여 줘.**
- 하루 계획 수정본: `revision`이 더 크거나, 번호가 같거나 작아도 **`createdAt`이 더 나중이고 내용이 다르면** 수정 제안으로 보여. 같은 내용을 다시 보내면 무시해.
- 두기는 14일 지난 영수증을 `receipts/archive/`로 옮겨 (지우지 않음). 오래된 기록이 필요하면 거기서 읽어 줘.
- 두기는 inbox에서도 끝난 게 확실한 파일만 `inbox/archive/`로 옮겨 (지우지 않음): 기한이 하루 넘게 지난 알림, 처리한 지 14일 넘은 알림, 14일 지난 브리핑·하루 계획, 끝난 지 3주 지난 주간 확정본·초안. 닷은 새 파일만 inbox에 쓰면 돼.
- **과목 이름 기준 = 열품타 과목 이름**(논리회로, 인공지능개론, 자연어처리, 오소응, 디지털자산 …). 다르게 보내도 두기가 맞춰 보지만(띄어쓰기 무시 → 별칭 → 포함 관계), 못 맞춘 이름은 진도-현황 '모르는 과목 이름'에 떠. **`subject`는 열품타 이름 그대로 써 줘.**

### 5-8. 목표 지키기 — 확정본에 더할 선택 항목 (없으면 두기는 지금처럼 표시만 해)
두기가 목표일(1회독·문제풀이 완료)을 지키도록 낮에 한 번 챙기고, 밤엔 밀린 일 하나의 변경안을 보여 주려고 써. **추측해서 넣지 말고 근거가 있을 때만** 넣어 줘.

```json
{
  "schemaVersion": 1, "kind": "weekly-plan", "weekId": "2026-W49", "weekStart": "2026-11-30", "confirmedAt": "...",
  "goals": [
    { "goalId": "ai-1st", "title": "인공지능개론 1회독", "targetDate": "2026-12-05" },
    { "goalId": "nlp-1st", "title": "자연어처리 1회독", "targetDate": "2026-12-04" }
  ],
  "days": {
    "2026-11-30": {
      "studySlots": {
        "morning":   { "minutes": 60 },
        "evening":   { "minutes": 40 }
      },
      "evening": [
        { "id": "w49-mon-evening-2", "title": "인공지능개론 05강 6번", "detail": "...",
          "goalId": "ai-1st", "subject": "인공지능개론", "sequenceId": "ai-lec05", "seq": 6,
          "estimatedMinutes": 25, "priority": "P1", "notionBlockId": "..." }
      ]
    },
    "2026-12-06": { "studySlots": { "afternoon": { "minutes": 60, "reserve": true } } }
  }
}
```

| 칸 | 어디 | 뜻 |
|---|---|---|
| `goals[]` | 맨 위 | `goalId`·`title`·`targetDate`(YYYY-MM-DD). 큰 목표만 (1회독 완료, 문제풀이 완료 등) |
| `studySlots` | 날짜마다 | 칸(`morning`/`afternoon`/`evening`)별 **공부에 쓸 수 있는 분**. 할 일을 옮겨도 칸 길이는 안 바뀜. 이동·식사·근로 중 틈·다른 일정 대비 시간·수면(목표 7.5시간, 최소 7시간)은 빼고 적어 줘 |
| `reserve: true` | studySlots 칸 | 사용자가 일부러 비워 둔 **예비 칸**. 밀린 일을 넣을 때만 씀 |
| `goalId` | 할 일 | 그 할 일이 속한 목표 (해당할 때만) |
| `subject` | 할 일 | **열품타 과목 이름 그대로** (예: 오소응, 인공지능개론). 낮 알림의 [지금 시작]이 이 과목으로 열품타를 켜 |
| `sequenceId` + `seq` | 할 일 | 순서가 있는 묶음만 (예: 같은 강의의 5.6 → 5.7). 밀 때 이 순서를 지켜. 과제 제출·독립 복습엔 넣지 마 |
| `estimatedMinutes` | 할 일 | 예상 분 |
| `priority` | 할 일 | `P1`~`P3` |
| `dueBy` + `dueKind` | 할 일 | 근거 있을 때만. `hard` = 실제 마감(두기가 절대 안 옮김) / `target` = 공부 목표일 |

두기가 하는 일과 receipts
- 하루 계획 맨 위: 목표마다 `인공지능개론 1회독 · 토 · 약 20분 부족` / `여유 있음`
- 낮: 이 칸을 놓치면 목표 여유가 없어지는 할 일이 시작 기록 없이 남았을 때 칸마다 한 번 [지금 시작]/[20분 뒤]/[이미 했어]
- 공부를 멈출 때 진행 정도([안 함]/[절반]/[거의]/[다 했어])를 묻고 남은 분은 실제 공부 시간으로 계산 → receipts `action: "plan-progress"` `{ weekId, planItemId, progress: "none"|"half"|"almost"|"done", studiedMinutes, remainingMinutes }`
- 밤: 밀린 일 중 영향 큰 것 하나만 변경안 → 사용자가 고른 대로 `plan-move` (5-6절) 또는 미배정 `action: "plan-unassign"` `{ weekId, planItemId, remainingMinutes }`. **미배정은 일요일 계획 때 다시 넣어 줘.** 범위를 나누면 `plan-split` `{ weekId, planItemId, parts: [{ title, minutes, to: { date, slot } | null }] }`
- 사용자가 누르기 전엔 아무것도 안 바꿔. `hard` 마감은 안 옮겨.

## 6. 진도 기록 → 다음 날 계획 (5-8을 대신함 · 2026-11-30 확정 방향)

**역할:** 두기는 공부가 끝날 때 실제로 어디까지 했는지만 기록해. 닷은 그 기록과 다음 날 수업·근로·이동, 이번 주 목표를 보고 **다음 날 계획을 제안**해. 두기는 진도를 칸마다 자동으로 쪼개거나 옮기지 않아.

### 6-0. 시험 과목 설정 — 두기 → 닷 (receipts)
열품타 과목을 불러올 때 처음 보는 과목이 있으면 두기가 한 번 물어봐: 시험 범위가 있는 과목인지, 시험 날짜. 설정에서 언제든 바꿀 수 있어. 바뀔 때마다:
```json
{ "schemaVersion": 1, "kind": "receipt", "receiptId": "...", "action": "subject-setup",
  "subject": "인공지능개론", "exam": true, "examDate": "2026-12-16", "examName": "기말", "updatedAt": "...", "test": false }
```
- `exam: false`면 로드맵에 안 나와 (예: 과제, 독서). `examDate: null`이면 날짜 미정.
- **닷은 시험 과목마다 범위와 단계(1회독·문제풀이·총정리 등)를 6-1 `exams`로 채워 보내 줘.** 두기는 범위를 정하지 않아.

### 6-1. 주간 확정본 `weekly--` — 큰 단위로 (칸마다 몇 번부터 몇 번까지는 안 정함)
```json
{
  "schemaVersion": 1, "kind": "weekly-plan", "weekId": "2026-W49", "weekStart": "2026-11-30", "confirmedAt": "...",
  "exams": [
    {
      "subject": "인공지능개론", "examName": "기말", "examDate": "2026-12-16",
      "phases": [
        { "phaseId": "ai-p1", "title": "1회독",   "start": "2026-11-30", "end": "2026-12-05", "goalId": "ai-1st" },
        { "phaseId": "ai-p2", "title": "문제풀이", "start": "2026-12-06", "end": "2026-12-12" },
        { "phaseId": "ai-p3", "title": "총정리",   "start": "2026-12-13", "end": "2026-12-15" }
      ]
    }
  ],
  "goals": [
    {
      "goalId": "ai-1st", "subject": "인공지능개론", "title": "인공지능개론 1회독", "targetDate": "2026-12-05",
      "steps": ["05강 5", "05강 6", "05강 7", "05강 8", "05강 9", "05강 10", "06강 1", "06강 2", "06강 3~8", "08강 1~4"],
      "startFrom": "05강 5",
      "milestones": [ { "date": "2026-12-03", "through": "05강 8", "title": "목요일까지 5.8" } ]
    }
  ],
  "days": {
    "2026-12-01": {
      "fixed": [ ... ], "deadlines": [ ... ],
      "subjectSlots": {
        "morning": [ { "subject": "인공지능개론", "goalId": "ai-1st", "minutes": 90 } ],
        "evening": [ { "subject": "자연어처리", "goalId": "nlp-1st", "minutes": 60 } ]
      }
    }
  }
}
```
| 칸 | 뜻 |
|---|---|
| `exams[]` | 시험 과목마다 **시험 전체 일정**. 로드맵 위 막대 — `phases`(큰 단계: 1회독·문제풀이·총정리…)를 기간 길이만큼 나눠 그리고, 지금 단계를 진하게. `examDate`로 D-day |
| `exams[].phases[].goalId` | 그 단계의 세부 진도(아래 `goals`)와 연결. 이번 주에 진행 중인 단계만 있으면 돼 |
| `goals[].subject` | **열품타 과목 이름 그대로** — 진도 기록·공부 시작을 이 과목으로 연결 |
| `goals[].steps` | 그 목표의 진도 단위를 **순서대로**. 다시 시작할 지점이 분명한 단위(소단원·문제 번호)로. 두기가 진도 입력 버튼과 로드맵 위치에 써 |
| `goals[].startFrom` | 이번 주 시작 지점 (`steps` 중 하나) |
| `goals[].milestones[]` | 중간 목표: `date`까지 `through`(steps 중 하나)까지 |
| `days[].fixed[].studyOk` | 그 고정 일정 중에도 공부할 수 있으면 `true` (예: 도서관 근로). 두기는 `studyOk`가 아닌 수업·근로·이동 중에만 [공부 시작] 타이머를 안 켜고 낮 알림도 안 띄워 |
| `days[].subjectSlots` | 어느 날 어느 칸에 어떤 과목을 몇 분 공부할지만. **범위는 안 적어** (다음 날 계획에서 정함) |
- 같은 과목을 하루 두 칸에 둬도 되지만, 그걸 이유로 한 날에 몰지 마.
- 기존 `morning/afternoon/evening` 할 일 배열도 계속 쓸 수 있어 (공부 외 할 일, 과제 제출 등).

### 6-2. 진도 기록 receipts — 두기 → 닷
열품타 공부를 멈추면 그 과목으로 "어디까지 했어욥?"을 물어 (넘기면 밤 마무리에서 한 번만 다시. 이미 남겼으면 안 물음). **기록이 없다고 안 했다고 보지 않고, 열품타 시간만 보고 완료로 보지 않아.**
```json
{ "schemaVersion": 1, "kind": "receipt", "receiptId": "...", "action": "study-progress",
  "weekId": "2026-W49", "goalId": "ai-1st", "subject": "인공지능개론",
  "doneThrough": "05강 7번까지",
  "studiedMinutes": 52, "studyStartedAt": "2026-12-01T09:05:00+09:00",
  "recordedAt": "2026-12-01T10:00:00+09:00", "askedAt": "stop", "test": false }
```
- `doneThrough`: 사용자가 **직접 적은 완료한 곳** 그대로 (예: "05강 7번까지"). 두기가 진도 목록(`steps`)에서 추천은 하지만 글자는 사용자가 정해. 다음에 어디서 시작할지는 닷이 판단해
- **부분 진도 기록은 할 일 완료와 별개**야. 할 일 완료는 ○ 체크(`plan-done`)로만 와
- `askedAt`: `stop`(공부 멈출 때) / `wrapup`(밤 마무리에서 다시 물을 때)
- `studiedMinutes`는 참고용 (완료 판단에 쓰지 마)

### 6-3. 다음 날 계획 — 닷 → 두기 `inbox/dayplan--2026-12-02.json`
밤 마무리 뒤에 오늘 마지막 진도·내일 고정 일정·이번 주 목표를 보고 보내 줘. 두기는 아침(그리고 하루 계획 카드)에서 보여 주고, **없으면 주간 확정본을 그대로 보여 줘.**
```json
{
  "schemaVersion": 1, "kind": "day-plan", "date": "2026-12-02", "weekId": "2026-W49", "status": "proposed", "revision": 1,
  "createdAt": "2026-12-01T23:20:00+09:00", "basedOn": ["<receiptId>", "..."],
  "firstTask": { "subject": "인공지능개론", "goalId": "ai-1st", "slot": "morning", "text": "AI 05강 8번 예제부터" },
  "slots": {
    "morning": {
      "must":  [ { "id": "d1202-ai-1", "subject": "인공지능개론", "goalId": "ai-1st", "text": "05강 8번 예제 ~ 9번", "estimatedMinutes": 60, "notionBlockId": "..." } ],
      "extra": [ { "id": "d1202-ai-2", "subject": "인공지능개론", "goalId": "ai-1st", "text": "05강 10번 개념만", "estimatedMinutes": 20 } ]
    },
    "evening": { "must": [ ... ], "extra": [ ... ] }
  },
  "risks": [
    { "goalId": "ai-1st", "milestone": "목요일까지 5.8", "status": "at-risk", "behind": "1단위",
      "options": [
        { "optionId": "r1", "text": "목요일 저녁 자연어처리 30분 → 인공지능개론으로" },
        { "optionId": "r2", "text": "중간 목표를 금요일까지로 미루기" } ] }
  ],
  "note": "근로가 길어서 저녁은 가볍게"
}
```
| 칸 | 뜻 |
|---|---|
| `status` / `revision` | `proposed`(제안) / `confirmed`(사용자가 확정). 두기에서 [확정]을 누르면 receipts `action: "dayplan-confirm"` `{ date, revision }`. **확정된 날은 닷이 새 안을 보내도 두기는 '수정 제안'으로만 보여 주고, 사용자가 다시 확정해야 바뀌어.** 새 안은 `revision`을 올려서 |
| `firstTask` | 아침에 두기가 "내일 첫 할 일: AI 05강 8번 예제부터"로 바로 보여 주고 [지금 시작]으로 열품타를 켬 |
| `slots[].must` / `extra` | **꼭 할 분량** / **여유 되면 더 할 분량**. 빈칸을 전부 채우지 말고, 수면은 7시간 반 목표·최소 7시간 |
| `risks[]` | 중간 목표가 위험할 때만. **주말에 자동으로 몰지 말고** 무엇을 옮길지 선택지로. 두기가 보여 주고 사용자가 고른 걸 receipts `action: "dayplan-choice"` `{ date, goalId, optionId }`로 돌려줘. 노션 반영은 닷이 |
- 이어 하기는 다시 시작할 지점이 분명할 때만 (`resumeFrom`이 있거나 `steps` 단위로 끝났을 때).
- 시간 연장은 자동으로 하지 마. 나중에 필요하면 실제 여유가 있는 칸만 최대 15분까지 사용자 승인 후.

## 7. 주간 실제 기록 — 두기가 보냄 (receipts `action: "weekly-report"`)

일요일 저녁 8시에 두기가 요약 카드를 보여 주고, 사용자가 **[닷에게 보내기]**를 누르면 `receipts/receipt--weekly-report-<weekId>-<숫자>.json`이 생겨. 닷은 다음 주 계획을 짜기 전에 가장 최근 것을 읽어 줘. 우클릭 "이번 주 기록 보내기"로 주중에 보낼 수도 있어서 같은 주에 여러 개일 수 있어(가장 늦은 `sentAt` 기준).

```json
{
  "schemaVersion": 1, "kind": "receipt", "action": "weekly-report",
  "receiptId": "weekly-report-2026-W49-1796100000000",
  "weekId": "2026-W49", "weekStart": "2026-11-30", "sentAt": "2026-12-06T20:12:00+09:00",
  "studyMinutes": 860, "plannedMinutes": 1195, "ratio": 72,
  "tasksDone": 13, "tasksTotal": 18, "moved": 4,
  "distractionMinutes": 47, "booms": 3,
  "subjects": {
    "인공지능개론": { "plannedMinutes": 360, "actualMinutes": 250, "doneThrough": "05강 9번까지" },
    "자연어처리": { "plannedMinutes": 390, "actualMinutes": 360, "doneThrough": "L18·19 5~8번까지" }
  },
  "days": {
    "2026-12-01": {
      "studyMinutes": { "인공지능개론": 70, "자연어처리": 85 },
      "tasksDone": 3, "tasksTotal": 4,
      "distractionMinutes": 12, "booms": 1,
      "studyTimeAsks": [ { "slot": "morning", "answer": "start" }, { "slot": "evening", "answer": "snooze" } ]
    }
  }
}
```

| 항목 | 뜻 |
| --- | --- |
| `studyMinutes` / `subjects[].actualMinutes` | 열품타 실제 공부 시간(두기가 하루에 읽은 값 중 최대). 열품타를 못 읽은 날은 빠질 수 있음 |
| `plannedMinutes` | 그 주 할 일의 `estimatedMinutes`(없으면 시간 범위) 합 — 지난 날짜만 |
| `ratio` | 실제 ÷ 계획 (%) |
| `tasksDone` / `tasksTotal` / `moved` | 오늘까지의 할 일 완료 수 / 전체 / 다른 날로 옮긴 수 |
| `distractionMinutes` / `booms` | 딴짓 다이너마이트가 센 시간 / 터진 횟수 (공부 중 + 계획한 공부할 시간) |
| `studyTimeAsks` | 공부할 시간 알림에 고른 것: `start` 시작 · `snooze` 10분 뒤 · `skip` 오늘은 쉴래 · `shown` 답 없음 |
| `doneThrough` | 그 과목 마지막 진도 기록 |

닷에게 부탁:
- `ratio`가 낮거나 `skip`·`snooze`가 많은 요일·시간대는 다음 주에 분량을 줄이거나 다른 시간대로.
- 계획 대비 실제가 크게 모자란 과목은 남은 진도와 시험 날짜(6-1 `exams`)를 보고 다음 주 목표를 다시 잡아 줘. 주말에 몰지 말 것.
- 이 기록은 숫자만 참고하고, 사용자를 탓하는 말은 쓰지 말 것.
