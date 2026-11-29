import EventKit
import AppKit

// 맥 캘린더의 캘린더 목록(이름·색)만 읽음 — 일정 내용은 읽지 않음. 결과는 JSON 한 줄
//   calendars status  → 권한 상태만 (권한 창 안 띄움)
//   calendars list    → 권한이 없으면 macOS 권한 창을 띄우고, 허용되면 목록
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
    list.append(["name": cal.title, "color": hex(cal.cgColor), "account": cal.source.title])
}
out(["ok": true, "calendars": list])
