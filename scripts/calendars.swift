import EventKit
import AppKit

// 맥 캘린더·미리알림 도우미 — 결과는 JSON 한 줄. 일정 내용은 읽지 않음
//   calendars status                 → 캘린더 권한 상태만 (권한 창 안 띄움)
//   calendars list                   → 캘린더 목록(이름·색). 권한이 없으면 macOS 권한 창
//   calendars reminder-lists         → 미리알림 목록들. 권한이 없으면 macOS 권한 창
//   calendars reminder-add '<json>'  → 미리알림 추가 {title, dueAt?, notes?, listId?, url?} (같은 제목·시각이 있으면 duplicate)
//   calendars reminder-status '<json 배열>' → 두기가 넣은 미리알림들의 완료 여부
//   calendars reminder-complete <id> → 미리알림 완료 처리
//   calendars event-add '<json>'     → 캘린더 일정 추가 {calendar(이름), title, start?, end?, notes?, url?}
//                                      시각 없으면 종일, 끝 없으면 30분. 시작 시각에 알림. 같은 제목·시작이 있으면 duplicate
let args = CommandLine.arguments
let store = EKEventStore()

func out(_ d: [String: Any]) -> Never {
    print(String(data: try! JSONSerialization.data(withJSONObject: d), encoding: .utf8)!)
    exit(0)
}

func statusName() -> String {
    switch EKEventStore.authorizationStatus(for: .event) {
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .writeOnly: return "writeOnly"
    case .fullAccess, .authorized: return "granted"
    @unknown default: return "unknown"
    }
}

func hex(_ c: CGColor?) -> String {
    guard let c, let rgb = NSColor(cgColor: c)?.usingColorSpace(.sRGB) else { return "#888888" }
    return String(format: "#%02x%02x%02x", Int(rgb.redComponent * 255), Int(rgb.greenComponent * 255), Int(rgb.blueComponent * 255))
}

let cmd = args.count > 1 ? args[1] : "status"
if cmd == "status" { out(["ok": true, "status": statusName()]) }

// ── 미리알림 ──
func reminderStatus() -> String {
    switch EKEventStore.authorizationStatus(for: .reminder) {
    case .notDetermined: return "notDetermined"
    case .fullAccess, .authorized: return "granted"
    case .writeOnly: return "writeOnly"
    case .denied: return "denied"
    case .restricted: return "restricted"
    @unknown default: return "unknown"
    }
}
func ensureReminders() {
    if reminderStatus() == "notDetermined" {
        let sem = DispatchSemaphore(value: 0)
        store.requestFullAccessToReminders { _, _ in sem.signal() }
        _ = sem.wait(timeout: .now() + 120)
    }
    if reminderStatus() != "granted" { out(["ok": false, "error": "reminders_" + reminderStatus()]) }
}
func json(_ s: String) -> Any? { try? JSONSerialization.jsonObject(with: Data(s.utf8)) }
let iso = ISO8601DateFormatter()
iso.formatOptions = [.withInternetDateTime]
func parseDate(_ v: Any?) -> Date? {
    guard let s = v as? String else { return nil }
    if let d = iso.date(from: s) { return d }
    let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.date(from: s)
}
func fetchReminders(_ cals: [EKCalendar]?) -> [EKReminder] {
    let sem = DispatchSemaphore(value: 0)
    var found: [EKReminder] = []
    store.fetchReminders(matching: store.predicateForReminders(in: cals)) { r in found = r ?? []; sem.signal() }
    _ = sem.wait(timeout: .now() + 20)
    return found
}

if cmd == "reminder-lists" {
    ensureReminders()
    let def = store.defaultCalendarForNewReminders()?.calendarIdentifier
    let lists = store.calendars(for: .reminder).map { ["id": $0.calendarIdentifier, "name": $0.title, "color": hex($0.cgColor), "default": $0.calendarIdentifier == def ? "1" : ""] }
    out(["ok": true, "lists": lists])
}

if cmd == "reminder-add" {
    ensureReminders()
    guard args.count > 2, let d = json(args[2]) as? [String: Any], let title = d["title"] as? String, !title.isEmpty else { out(["ok": false, "error": "usage"]) }
    let cal = (d["listId"] as? String).flatMap { store.calendar(withIdentifier: $0) } ?? store.defaultCalendarForNewReminders()
    guard let cal else { out(["ok": false, "error": "no_list"]) }
    let due = parseDate(d["dueAt"])
    // 중복: 같은 목록에 같은 제목의 안 끝난 미리알림이 같은 시각(±1분, 또는 둘 다 시각 없음)으로 있으면 추가 안 함
    let dup = fetchReminders([cal]).first { r in
        guard !r.isCompleted, r.title == title else { return false }
        let rd = r.dueDateComponents.flatMap { Calendar.current.date(from: $0) }
        if let due, let rd { return abs(rd.timeIntervalSince(due)) < 60 }
        return due == nil && rd == nil
    }
    if let dup { out(["ok": true, "duplicate": true, "id": dup.calendarItemIdentifier, "list": cal.title]) }
    let r = EKReminder(eventStore: store)
    r.title = title
    r.calendar = cal
    if let notes = d["notes"] as? String, !notes.isEmpty { r.notes = notes }
    if let u = d["url"] as? String, let url = URL(string: u), ["http", "https"].contains(url.scheme ?? "") { r.url = url }
    if let due {
        r.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: due)
        r.addAlarm(EKAlarm(absoluteDate: due))
    }
    do { try store.save(r, commit: true) } catch { out(["ok": false, "error": "save_failed"]) }
    out(["ok": true, "id": r.calendarItemIdentifier, "list": cal.title])
}

if cmd == "reminder-status" {
    if reminderStatus() != "granted" { out(["ok": false, "error": "reminders_" + reminderStatus()]) }
    let ids = (args.count > 2 ? json(args[2]) as? [String] : nil) ?? []
    var res: [String: String] = [:]
    for id in ids {
        guard let r = store.calendarItem(withIdentifier: id) as? EKReminder else { res[id] = "missing"; continue }
        res[id] = r.isCompleted ? "completed" : "open"
    }
    out(["ok": true, "status": res])
}

if cmd == "reminder-complete" {
    if reminderStatus() != "granted" { out(["ok": false, "error": "reminders_" + reminderStatus()]) }
    guard args.count > 2, let r = store.calendarItem(withIdentifier: args[2]) as? EKReminder else { out(["ok": false, "error": "missing"]) }
    if !r.isCompleted {
        r.isCompleted = true
        do { try store.save(r, commit: true) } catch { out(["ok": false, "error": "save_failed"]) }
    }
    out(["ok": true])
}

if cmd == "event-add" {
    if statusName() != "granted" { out(["ok": false, "error": "calendar_" + statusName()]) }
    guard args.count > 2, let d = json(args[2]) as? [String: Any], let title = d["title"] as? String, !title.isEmpty,
          let name = d["calendar"] as? String else { out(["ok": false, "error": "usage"]) }
    guard let cal = store.calendars(for: .event).first(where: { $0.title == name && $0.allowsContentModifications }) else { out(["ok": false, "error": "no_calendar"]) }
    let start = parseDate(d["start"])
    let allDay = start == nil
    let s0 = start ?? Calendar.current.startOfDay(for: Date())
    let e0 = parseDate(d["end"]).flatMap { $0 > s0 ? $0 : nil } ?? (allDay ? s0.addingTimeInterval(86400) : s0.addingTimeInterval(30 * 60))
    let dup = store.events(matching: store.predicateForEvents(withStart: s0.addingTimeInterval(-60), end: e0.addingTimeInterval(60), calendars: [cal]))
        .first { $0.title == title && abs($0.startDate.timeIntervalSince(s0)) < 60 }
    if let dup { out(["ok": true, "duplicate": true, "id": dup.eventIdentifier ?? "", "list": cal.title]) }
    let ev = EKEvent(eventStore: store)
    ev.calendar = cal
    ev.title = title
    ev.isAllDay = allDay
    ev.startDate = s0
    ev.endDate = e0
    if let notes = d["notes"] as? String, !notes.isEmpty { ev.notes = notes }
    if let u = d["url"] as? String, let url = URL(string: u), ["http", "https"].contains(url.scheme ?? "") { ev.url = url }
    if !allDay { ev.addAlarm(EKAlarm(relativeOffset: 0)) }
    do { try store.save(ev, span: .thisEvent, commit: true) } catch { out(["ok": false, "error": "save_failed"]) }
    out(["ok": true, "id": ev.eventIdentifier ?? "", "list": cal.title])
}

if statusName() == "notDetermined" {
    let sem = DispatchSemaphore(value: 0)
    store.requestFullAccessToEvents { _, _ in sem.signal() }
    _ = sem.wait(timeout: .now() + 120)
}
guard statusName() == "granted" else { out(["ok": false, "error": statusName()]) }

var seen = Set<String>()
var list: [[String: String]] = []
for cal in store.calendars(for: .event).sorted(by: { $0.title.localizedCompare($1.title) == .orderedAscending }) {
    guard !seen.contains(cal.title) else { continue }
    seen.insert(cal.title)
    list.append(["name": cal.title, "color": hex(cal.cgColor), "account": cal.source.title, "writable": cal.allowsContentModifications ? "1" : ""])
}
out(["ok": true, "calendars": list])
