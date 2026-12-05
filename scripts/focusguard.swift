import Cocoa
import ApplicationServices

// 집중 모드 도우미 — 결과는 JSON 한 줄. 손쉬운 사용 권한만 사용 (브라우저 자동화 권한 X)
//   focusguard front                → 맨 앞 앱 {bundleId, name, windows(화면에 보이는 창 수)} + 브라우저면 주소창의 url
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

// ── 화면에 실제로 보이는지: 지금 화면의 일반 창(앞→뒤 순서)으로 가려진 정도를 계산 ──
struct CGWin { let pid: pid_t; let rect: CGRect }
let screenWins: [CGWin] = {
    let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
    return list.compactMap { w in
        guard (w[kCGWindowLayer as String] as? Int) == 0, ((w[kCGWindowAlpha as String] as? Double) ?? 1) > 0.05,
              let pid = w[kCGWindowOwnerPID as String] as? pid_t,
              let b = w[kCGWindowBounds as String] as? [String: Any], let r = CGRect(dictionaryRepresentation: b as CFDictionary),
              r.width > 80, r.height > 80 else { return nil }
        return CGWin(pid: pid, rect: r)
    }
}()
let screenRects: [CGRect] = NSScreen.screens.map { s in
    let h = NSScreen.screens.first?.frame.height ?? s.frame.height
    return CGRect(x: s.frame.minX, y: h - s.frame.maxY, width: s.frame.width, height: s.frame.height)
}
// 그 창이 화면에 보이는 비율 (0~1). 다른 데스크톱·숨긴 앱·최소화 창은 목록에 없어서 0
func visibleFraction(pid: pid_t, frame: CGRect) -> Double {
    guard let i = screenWins.firstIndex(where: { $0.pid == pid && abs($0.rect.minX - frame.minX) < 4 && abs($0.rect.minY - frame.minY) < 4 && abs($0.rect.width - frame.width) < 8 }) else { return 0 }
    let r = screenWins[i].rect, above = screenWins[..<i].filter { $0.pid != pid }.map { $0.rect }
    var seen = 0, total = 0
    for gx in 0..<12 { for gy in 0..<12 {
        let p = CGPoint(x: r.minX + r.width * (Double(gx) + 0.5) / 12, y: r.minY + r.height * (Double(gy) + 0.5) / 12)
        guard screenRects.contains(where: { $0.contains(p) }) else { continue }
        total += 1
        if !above.contains(where: { $0.contains(p) }) { seen += 1 }
    } }
    return total == 0 ? 0 : Double(seen) / Double(total)
}
func shown(_ pid: pid_t, _ win: AXUIElement) -> Bool { visibleFraction(pid: pid, frame: frameOf(win)) >= 0.25 }
func selectedTab(_ t: AXUIElement) -> Bool { boolAttr(t, "AXSelected") || ((attr(t, kAXValueAttribute) as? Int) ?? 0) == 1 }

// ── 열린 탭 전부 보기: 최소화(⌘M)하지 않은 브라우저 창의 탭 제목 + 독 웹 앱 창 ──
//   scan '["youtube","instagram"]'  → 제목에 단어가 들어간 탭·웹 앱 창 중 화면에 보이는 것 (지금 탭 + 1/4 넘게 안 가려진 창)
//   close '["youtube","instagram"]' → 그 탭·창을 전부 닫음 (최소화한 창은 그대로)
struct Hit { let pid: pid_t; let bundle: String; let kind: String; let title: String; let win: AXUIElement; let tab: AXUIElement? }
func boolAttr(_ e: AXUIElement, _ n: String) -> Bool { (attr(e, n) as? Bool) ?? false }
func tabsOf(_ win: AXUIElement) -> [AXUIElement] {
    var found: [AXUIElement] = []
    var queue: [(AXUIElement, Int)] = [(win, 0)]
    var visited = 0
    while !queue.isEmpty && visited < 1500 {
        let (e, depth) = queue.removeFirst()
        visited += 1
        let role = str(e, kAXRoleAttribute)
        if role == "AXTabGroup" {
            for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] where ["AXRadioButton", "AXTab"].contains(str(c, kAXRoleAttribute)) { found.append(c) }
            if !found.isEmpty { return found }
        }
        if role == "AXWebArea" { continue }   // 웹 페이지 속은 안 봄
        if depth < 10 { for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { queue.append((c, depth + 1)) } }
    }
    return found
}
func scanHits(_ words: [String], onlyVisible: Bool = false) -> [Hit] {
    var hits: [Hit] = []
    let has = { (t: String) -> Bool in let l = t.lowercased(); return words.contains { l.contains($0) } }
    for app in NSWorkspace.shared.runningApplications {
        let b = app.bundleIdentifier ?? ""
        let web = isWebApp(b)
        guard browsers.contains(b) || web else { continue }
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        for w in (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
            if boolAttr(w, kAXMinimizedAttribute) { continue }   // ⌘M으로 내려 둔 창은 건드리지 않음
            if onlyVisible && !shown(app.processIdentifier, w) { continue }   // 셀 때는 화면에 보이는 창만 (다른 창 뒤에 가려졌으면 안 셈)
            if web {
                let name = app.localizedName ?? ""
                if has(name) || has(str(w, kAXTitleAttribute)) { hits.append(Hit(pid: app.processIdentifier, bundle: b, kind: "webapp", title: name, win: w, tab: nil)) }
                continue
            }
            let tabs = tabsOf(w)
            if tabs.isEmpty {
                let t = str(w, kAXTitleAttribute)
                if has(t) { hits.append(Hit(pid: app.processIdentifier, bundle: b, kind: "window", title: t, win: w, tab: nil)) }
            }
            for t in tabs {
                if onlyVisible && !selectedTab(t) { continue }   // 셀 때는 지금 보고 있는 탭만 (뒤쪽 탭은 안 셈)
                let title = [str(t, kAXTitleAttribute), str(t, kAXDescriptionAttribute), str(t, "AXHelp")].first { !$0.isEmpty } ?? ""
                if has(title) { hits.append(Hit(pid: app.processIdentifier, bundle: b, kind: "tab", title: title, win: w, tab: t)) }
            }
        }
    }
    return hits
}
func pressEl(_ e: AXUIElement) -> Bool { AXUIElementPerformAction(e, kAXPressAction as CFString) == .success }
func cmdKey(_ pid: pid_t, _ key: CGKeyCode) {
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: key, keyDown: true), up = CGEvent(keyboardEventSource: src, virtualKey: key, keyDown: false)
    down?.flags = .maskCommand; up?.flags = .maskCommand
    down?.postToPid(pid); up?.postToPid(pid)
}
func closeHit(_ h: Hit) -> Bool {
    if let tab = h.tab {
        // 탭 안의 닫기(✕) 버튼이 있으면 그걸, 없으면 그 탭을 고르고 창을 앞으로 해서 ⌘W
        var queue: [(AXUIElement, Int)] = [(tab, 0)]
        while !queue.isEmpty {   // 탭 안쪽(몇 단계 아래)의 닫기 버튼
            let (e, d) = queue.removeFirst()
            let label = (str(e, kAXDescriptionAttribute) + " " + str(e, kAXTitleAttribute) + " " + str(e, "AXHelp")).lowercased()
            if d > 0, str(e, kAXRoleAttribute) == "AXButton", label.contains("닫기") || label.contains("close"), pressEl(e) { return true }   // 소리(음소거) 버튼은 누르지 않게
            if d < 4 { for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { queue.append((c, d + 1)) } }
        }
        // 없으면: 그 탭 고르고 → 그 창 앞으로 → 브라우저 잠깐 앞으로 → ⌘W → 원래 앱으로
        let prev = NSWorkspace.shared.frontmostApplication
        _ = pressEl(tab)
        AXUIElementPerformAction(h.win, kAXRaiseAction as CFString)
        NSRunningApplication(processIdentifier: h.pid)?.activate()
        usleep(400_000)
        cmdKey(h.pid, 0x0D)
        usleep(300_000)
        if let prev, prev.processIdentifier != h.pid { prev.activate() }
        return true
    }
    if let close = attr(h.win, kAXCloseButtonAttribute) as! AXUIElement?, pressEl(close) { return true }
    AXUIElementPerformAction(h.win, kAXRaiseAction as CFString)
    usleep(250_000)
    cmdKey(h.pid, 0x0D)
    return true
}

let cmd = args.count > 1 ? args[1] : "front"
switch cmd {
case "front":
    guard let app = NSWorkspace.shared.frontmostApplication else { fail("no_front") }
    let bundle = app.bundleIdentifier ?? ""
    var d: [String: Any] = ["ok": true, "bundleId": bundle, "name": app.localizedName ?? bundle]
    d["windows"] = screenWins.filter { $0.pid == app.processIdentifier }.count   // 0이면 창 없이 앱만 맨 앞 (창을 다 닫은 웹 앱 등)
    if browsers.contains(bundle), let url = addressBarURL(pid: app.processIdentifier) ?? webAreaURL(pid: app.processIdentifier), !url.isEmpty { d["url"] = url }
    else if isWebApp(bundle) {
        d["webApp"] = true
        if let url = webAreaURL(pid: app.processIdentifier), !url.isEmpty { d["url"] = url }
    }
    out(d)

case "scan", "close":
    let words = ((args.count > 2 ? (try? JSONSerialization.jsonObject(with: Data(args[2].utf8))) as? [String] : nil) ?? []).map { $0.lowercased() }.filter { !$0.isEmpty }
    guard !words.isEmpty else { fail("usage") }
    let hits = scanHits(words, onlyVisible: cmd == "scan")
    let list = hits.map { ["bundleId": $0.bundle, "kind": $0.kind, "title": $0.title] }
    if cmd == "scan" { out(["ok": true, "hits": list]) }
    var closed = 0
    for h in hits.reversed() { if closeHit(h) { closed += 1; usleep(200_000) } }
    out(["ok": true, "closed": closed, "hits": list])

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
