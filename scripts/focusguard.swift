import Cocoa
import ApplicationServices

// 집중 모드 도우미 — 결과는 JSON 한 줄. 손쉬운 사용 권한만 사용 (브라우저 자동화 권한 X)
//   focusguard front                → 맨 앞 앱 {bundleId, name} + 브라우저면 주소창의 url
//   focusguard quit <bundleId>      → 그 앱에 일반 종료 요청 (저장 안 한 문서가 있으면 앱이 물어봄)
//   focusguard close-tab <bundleId> → 그 앱이 맨 앞일 때만 ⌘W로 지금 탭 닫기
let args = CommandLine.arguments

func out(_ d: [String: Any]) -> Never {
    print(String(data: try! JSONSerialization.data(withJSONObject: d), encoding: .utf8)!)
    exit(0)
}
func fail(_ code: String) -> Never { out(["ok": false, "error": code]) }

guard AXIsProcessTrusted() else { fail("no_permission") }

let browsers: Set<String> = [
    "com.apple.Safari", "com.google.Chrome", "com.microsoft.edgemac", "com.brave.Browser",
    "com.naver.Whale", "company.thebrowser.Browser", "org.mozilla.firefox", "com.operasoftware.Opera",
    "com.vivaldi.Vivaldi"
]

func attr(_ e: AXUIElement, _ n: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(e, n as CFString, &v) == .success ? v : nil
}
func str(_ e: AXUIElement, _ n: String) -> String { (attr(e, n) as? String) ?? "" }
func frameOf(_ e: AXUIElement) -> CGRect {
    var p = CGPoint.zero, s = CGSize.zero
    if let v = attr(e, kAXPositionAttribute) { AXValueGetValue(v as! AXValue, .cgPoint, &p) }
    if let v = attr(e, kAXSizeAttribute) { AXValueGetValue(v as! AXValue, .cgSize, &s) }
    return CGRect(origin: p, size: s)
}

// 브라우저 주소창 찾기: Safari는 고유 ID, 그 외는 창 위쪽에 있는 주소처럼 생긴 글자 칸
func addressBarURL(pid: pid_t) -> String? {
    let app = AXUIElementCreateApplication(pid)
    guard let win = attr(app, kAXFocusedWindowAttribute) as! AXUIElement? else { return nil }
    let top = frameOf(win).minY
    var queue: [(AXUIElement, Int)] = [(win, 0)]
    var fallback: String?
    var visited = 0
    while !queue.isEmpty && visited < 1500 {
        let (e, depth) = queue.removeFirst()
        visited += 1
        if str(e, kAXRoleAttribute) == "AXTextField" {
            let value = str(e, kAXValueAttribute)
            if str(e, "AXIdentifier") == "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD" { return value }
            let desc = str(e, kAXDescriptionAttribute)
            if ["Address and search bar", "주소 및 검색창", "주소창"].contains(desc) { return value }
            if fallback == nil, frameOf(e).minY < top + 140, value.contains("."), !value.contains(" ") { fallback = value }
        }
        if depth < 14 {
            for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { queue.append((c, depth + 1)) }
        }
    }
    return fallback
}

// 독에 추가한 웹 앱(사파리 웹 앱·크롬/엣지 앱): 주소창이 없어서 웹 화면(AXWebArea)의 AXURL을 읽음
func isWebApp(_ b: String) -> Bool {
    b.hasPrefix("com.apple.Safari.WebApp") || b.hasPrefix("com.google.Chrome.app.") || b.hasPrefix("com.microsoft.edgemac.app.") || b.hasPrefix("com.brave.Browser.app.")
}
func webAreaURL(pid: pid_t) -> String? {
    let app = AXUIElementCreateApplication(pid)
    guard let win = attr(app, kAXFocusedWindowAttribute) as! AXUIElement? else { return nil }
    var queue: [(AXUIElement, Int)] = [(win, 0)]
    var visited = 0
    while !queue.isEmpty && visited < 800 {
        let (e, depth) = queue.removeFirst()
        visited += 1
        if str(e, kAXRoleAttribute) == "AXWebArea" {
            if let u = attr(e, "AXURL") { return (u as? URL)?.absoluteString ?? (u as? String) }
        }
        if depth < 12 { for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { queue.append((c, depth + 1)) } }
    }
    return nil
}

let cmd = args.count > 1 ? args[1] : "front"
switch cmd {
case "front":
    guard let app = NSWorkspace.shared.frontmostApplication else { fail("no_front") }
    let bundle = app.bundleIdentifier ?? ""
    var d: [String: Any] = ["ok": true, "bundleId": bundle, "name": app.localizedName ?? bundle]
    if browsers.contains(bundle), let url = addressBarURL(pid: app.processIdentifier) ?? webAreaURL(pid: app.processIdentifier), !url.isEmpty { d["url"] = url }
    else if isWebApp(bundle) {
        d["webApp"] = true
        if let url = webAreaURL(pid: app.processIdentifier), !url.isEmpty { d["url"] = url }
    }
    out(d)

case "quit":
    guard args.count > 2 else { fail("usage") }
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: args[2])
    if apps.isEmpty { out(["ok": true, "closed": false]) }
    apps.forEach { $0.terminate() }
    for _ in 0..<20 {
        if apps.allSatisfy({ $0.isTerminated }) { out(["ok": true, "closed": true]) }
        usleep(200_000)
    }
    out(["ok": true, "closed": false, "pending": true])   // 저장할지 묻는 중일 수 있음

case "close-tab":
    guard args.count > 2 else { fail("usage") }
    guard let app = NSWorkspace.shared.frontmostApplication, app.bundleIdentifier == args[2] else { fail("not_front") }
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: 0x0D, keyDown: true)   // W
    let up = CGEvent(keyboardEventSource: src, virtualKey: 0x0D, keyDown: false)
    down?.flags = .maskCommand
    up?.flags = .maskCommand
    down?.postToPid(app.processIdentifier)
    up?.postToPid(app.processIdentifier)
    out(["ok": true, "closed": true])

default:
    fail("usage")
}
