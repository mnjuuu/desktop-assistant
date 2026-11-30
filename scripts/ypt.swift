import Cocoa
import ApplicationServices

// 열품타(iPad 앱, Flutter) 조작 도우미 — 접근성(AX) 요소를 읽고 누름. 결과는 JSON 한 줄.
// 사용: ypt status [--launch] | ypt start <과목> | ypt stop | ypt focus | ypt dump
// 열품타는 버튼에 이름이 없어서 화면 글자·위치로 찾음:
//   시작 = "과목\nH:MM:SS" 이름의 과목 줄, 실행 중 = "현재 집중" 글자, 정지 = "허용앱" 옆 맨 아래 넓은 줄

let YPT_BUNDLE = "com.pallo.passionTimerScoped"
let args = CommandLine.arguments

func out(_ d: [String: Any]) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: d)
    print(String(data: data, encoding: .utf8)!)
    exit(0)
}
func fail(_ code: String, _ extra: [String: Any] = [:]) -> Never {
    var d = extra; d["ok"] = false; d["error"] = code; out(d)
}

guard AXIsProcessTrusted() else { fail("no_permission") }

struct El {
    let ref: AXUIElement
    let role: String
    let label: String
    let frame: CGRect
    let canPress: Bool
}

func attr(_ el: AXUIElement, _ n: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(el, n as CFString, &v) == .success ? v : nil
}
func text(_ el: AXUIElement, _ n: String) -> String { (attr(el, n) as? String) ?? "" }
func frameOf(_ el: AXUIElement) -> CGRect {
    var p = CGPoint.zero, s = CGSize.zero
    if let v = attr(el, kAXPositionAttribute) { AXValueGetValue(v as! AXValue, .cgPoint, &p) }
    if let v = attr(el, kAXSizeAttribute) { AXValueGetValue(v as! AXValue, .cgSize, &s) }
    return CGRect(origin: p, size: s)
}

// 열품타를 앞으로 튀어나오지 않게 켬
func openYPT() -> NSRunningApplication? {
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: YPT_BUNDLE) else { return nil }
    let sem = DispatchSemaphore(value: 0)
    let config = NSWorkspace.OpenConfiguration()
    config.activates = false
    NSWorkspace.shared.openApplication(at: url, configuration: config) { _, _ in sem.signal() }
    _ = sem.wait(timeout: .now() + 10)
    for _ in 0..<30 {
        if let a = NSRunningApplication.runningApplications(withBundleIdentifier: YPT_BUNDLE).first { return a }
        usleep(300_000)
    }
    return nil
}

func yptApp(launch: Bool) -> NSRunningApplication? {
    if let a = NSRunningApplication.runningApplications(withBundleIdentifier: YPT_BUNDLE).first { return a }
    return launch ? openYPT() : nil
}

let launch = args.contains("--launch") || (args.count > 1 && args[1] == "start")
let userAction = args.contains("--pull") || (args.count > 1 && ["start", "stop"].contains(args[1]))   // 사용자가 직접 누른 때만 창을 끌어옴
let prevFront = NSWorkspace.shared.frontmostApplication   // 되살린 뒤 쓰던 앱으로 포커스를 돌려놓기
guard var app = yptApp(launch: launch) else { fail("ypt_not_running") }
var axApp = AXUIElementCreateApplication(app.processIdentifier)

// 열품타(아이패드 앱)는 창이 다른 데스크톱에 있거나 내려져 있으면 백그라운드로 멈춰서 화면 정보가 옛날 그대로고
// 누르기도 처리하지 않음 → 지금 데스크톱에 창이 보이고 화면 요소가 살아 있을 때만 읽고 누름
func onCurrentDesktop() -> Bool {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    return list.contains { ($0[kCGWindowOwnerPID as String] as? Int32) == app.processIdentifier && ($0[kCGWindowLayer as String] as? Int) == 0 }
}
func collect() -> (window: CGRect, els: [El])? {
    guard let wins = attr(axApp, kAXWindowsAttribute) as? [AXUIElement], let win = wins.first else { return nil }
    var els: [El] = []
    func walk(_ e: AXUIElement, _ depth: Int) {
        var names: CFArray?
        AXUIElementCopyActionNames(e, &names)
        let acts = (names as? [String]) ?? []
        let label = [text(e, kAXDescriptionAttribute), text(e, kAXTitleAttribute), text(e, kAXValueAttribute)].first { !$0.isEmpty } ?? ""
        els.append(El(ref: e, role: text(e, kAXRoleAttribute), label: label, frame: frameOf(e), canPress: acts.contains(kAXPressAction)))
        if depth > 30 { return }
        for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { walk(c, depth + 1) }
    }
    walk(win, 0)
    return (frameOf(win), els)
}

func labeledCount() -> Int {
    guard let c = collect() else { return 0 }
    return c.els.filter { $0.frame.minY > c.window.minY + 40 && !$0.label.isEmpty }.count
}

// 쓸 수 있는 상태(지금 데스크톱에 보이고 화면 요소가 살아 있음)가 될 때까지 기다림
func waitUsable(_ seconds: Double) -> Bool {
    let end = Date().addingTimeInterval(seconds)
    var nudged = false
    repeat {
        if onCurrentDesktop() {
            if labeledCount() >= 3 { return true }
            if !nudged {   // Flutter는 접근성 요청이 있어야 화면 요소를 만들어 줌
                nudged = true
                for n in ["AXEnhancedUserInterface", "AXManualAccessibility"] {
                    AXUIElementSetAttributeValue(axApp, n as CFString, kCFBooleanTrue)
                }
            }
        }
        usleep(300_000)
    } while Date() < end
    return false
}

// 창을 내렸다가 다시 올려서 지금 데스크톱으로 가져오고 앱을 깨움 (공부 중이어도 안전)
// ⌘M으로 내려져 있으면 올리기만 함. 아이패드 앱은 앞에 있어야 그리기·누르기를 처리해서(안 그러면 하얗게 멈춤) 잠깐 앞으로 꺼냄
func pullWindow() {
    defer { app.activate(options: []) }
    guard let w = (attr(axApp, kAXWindowsAttribute) as? [AXUIElement])?.first else {
        _ = openYPT(); return   // 켜져 있는데 창이 없으면 다시 열기(창 만들기)
    }
    if (attr(w, kAXMinimizedAttribute) as? Bool) == true {
        AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        return
    }
    AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
    usleep(700_000)
    let w2 = (attr(axApp, kAXWindowsAttribute) as? [AXUIElement])?.first ?? w
    AXUIElementSetAttributeValue(w2, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
}

// 껐다 켜기 — 타이머가 안 도는 게 분명할 때(새로 시작하려는 때)만
func relaunch() -> Bool {
    app.terminate()
    for _ in 0..<25 where !app.isTerminated { usleep(200_000) }
    if !app.isTerminated {   // 창 없이 멈춰 있으면 ⌘Q도 안 먹음 → 강제 종료
        app.forceTerminate()
        for _ in 0..<25 where !app.isTerminated { usleep(200_000) }
    }
    guard app.isTerminated, let fresh = openYPT() else { return false }
    app = fresh
    axApp = AXUIElementCreateApplication(fresh.processIdentifier)
    return true
}

func restoreFocus() {
    if let p = prevFront, p.bundleIdentifier != YPT_BUNDLE, !p.isTerminated { p.activate() }
}

// 창을 내렸다 올리면 열품타가 "앱을 나감"으로 보고 타이머를 멈출 수 있음 → 시작·정지처럼 사용자가 직접 누른 때만 끌어옴.
// 상태 읽기(status·focus — 3초마다 도는 확인 포함)는 안 보이면 그냥 ypt_hidden (공부 시간은 두기가 따로 셈)
var pulled = false
if args.count > 1, args[1] != "dump", !waitUsable(3) {
    guard userAction else { fail(onCurrentDesktop() ? "no_elements" : "ypt_hidden") }
    pullWindow()
    pulled = true
    var ok = waitUsable(5)
    if !ok && launch, relaunch() { app.activate(options: []); ok = waitUsable(10) }
    if !ok { restoreFocus(); fail(onCurrentDesktop() ? "no_elements" : "ypt_hidden") }
}
// 시작·정지는 누른 결과가 화면에 나올 때까지 열품타를 앞에 둠 (뒤에 있으면 하얗게 멈춰 "확인이 안 돼요"가 됨) → 끝나면 원래 앱으로
if args.count > 1, ["start", "stop"].contains(args[1]) {
    if !app.isActive { app.activate(options: []); usleep(400_000) }
}
func finish(_ d: [String: Any]) -> Never { restoreFocus(); out(d) }
func failBack(_ code: String, _ extra: [String: Any] = [:]) -> Never { restoreFocus(); fail(code, extra) }

func collectAwake() -> (window: CGRect, els: [El]) {
    for i in 0..<12 {
        if let c = collect(), c.els.filter({ $0.frame.minY > c.window.minY + 40 && !$0.label.isEmpty }).count >= 3 { return c }
        if i == 0 {
            for n in ["AXEnhancedUserInterface", "AXManualAccessibility"] {
                AXUIElementSetAttributeValue(axApp, n as CFString, kCFBooleanTrue)
            }
        }
        usleep(400_000)
    }
    if collect() == nil { fail("no_window") }
    fail("no_elements")
}

let timeRe = try! NSRegularExpression(pattern: "^\\d+:\\d{2}:\\d{2}$")
func isTime(_ s: String) -> Bool { timeRe.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil }
func seconds(_ s: String) -> Int? {
    let p = s.split(separator: ":").compactMap { Int($0) }
    return p.count == 3 ? p[0] * 3600 + p[1] * 60 + p[2] : nil
}
let decoys = Set((0...9).map { "\($0):\($0)\($0):\($0)\($0)" })

struct Screen {
    let els: [El]
    let mainMaxX: CGFloat           // 오른쪽 플래너 패널 시작 x (없으면 무한대)
    var main: [El] { els.filter { $0.frame.minX < mainMaxX } }
    var running: Bool { main.contains { $0.label.hasPrefix("현재 집중") } }
    var subjects: [(name: String, time: String, el: El)] {
        var seen = Set<String>(), res: [(String, String, El)] = []
        for e in main where e.canPress && e.frame.width > 300 {
            let lines = e.label.components(separatedBy: "\n")
            guard lines.count == 2, isTime(lines[1]), !lines[0].isEmpty, !seen.contains(lines[0]) else { continue }
            seen.insert(lines[0]); res.append((lines[0], lines[1], e))
        }
        return res
    }
    // 실행 화면의 "현재 집중" 시간: 숫자 회전 장식(0:00:00, 1:11:11 …)과 섞여 있어 진짜 값만 골라냄
    var focus: String? {
        guard let l = main.first(where: { $0.label.hasPrefix("현재 집중") }) else { return nil }
        let times = main.filter { e in
            let lines = e.label.components(separatedBy: "\n")
            return !lines.isEmpty && lines.allSatisfy(isTime) && e.frame.minY > l.frame.minY + 2
        }
        guard let rowY = times.map({ $0.frame.minY }).min() else { return nil }
        let lines = times.filter { abs($0.frame.minY - rowY) < 4 }.flatMap { $0.label.components(separatedBy: "\n") }
        var count: [String: Int] = [:]
        lines.forEach { count[$0, default: 0] += 1 }
        return lines.last { !decoys.contains($0) } ?? lines.last { count[$0]! >= 2 }
    }
    var runningSubject: String? {
        let names = Set(els.filter { $0.frame.minX >= mainMaxX && $0.role == "AXStaticText" && !$0.label.contains("\n") }.map { $0.label })
        return main.first { $0.role == "AXStaticText" && names.contains($0.label) }?.label
    }
    var stopButton: El? {
        let wide = main.filter { $0.canPress && $0.label.isEmpty && $0.role == "AXGenericElement" && $0.frame.width > 300 && $0.frame.height < 120 }
        if let allow = main.first(where: { $0.label == "허용앱" }) {
            return wide.filter { $0.frame.minY >= allow.frame.minY - 40 }.max { $0.frame.minY < $1.frame.minY }
        }
        return nil
    }
    // 실행 화면 오른쪽 위 이름 없는 버튼 = "그룹 보기 ↔ 시간 크게 보기" 전환 (그룹 보기엔 정지 줄이 없음)
    var viewToggle: El? {
        main.first { $0.role == "AXButton" && $0.label.isEmpty && $0.canPress && $0.frame.width < 50 && $0.frame.minY < (els.first?.frame.minY ?? 0) + 80 && $0.frame.minY > (els.first?.frame.minY ?? 0) + 30 }
    }
    // 이어서 시작할 때 뜨는 "N분 N초 휴식기록" 창 — 타이머는 이미 시작됐고 창만 덮고 있음
    var restNoRecord: El? {
        guard els.contains(where: { $0.label.hasSuffix("휴식기록") }) else { return nil }
        return els.first { $0.role == "AXButton" && $0.label == "기록안함" }
    }
}

func rawScreen() -> Screen {
    let c = collectAwake()
    let planner = c.els.first { $0.role == "AXGenericElement" && $0.frame.height > 500 && $0.label.range(of: "^\\d+\\. \\d+ \\(.\\)$", options: .regularExpression) != nil }
    return Screen(els: c.els, mainMaxX: planner?.frame.minX ?? .greatestFiniteMagnitude)
}

// 이어서 시작하면 열품타가 "N분 N초 휴식기록" 창을 조금 늦게 띄워 화면을 덮음 —
// 태그는 고르지 않고 "기록안함"으로 닫은 뒤 다시 읽음 (휴식 기록은 본인만 보는 정보)
var restDismissedCount = 0
var restLabel: String? = nil   // "12분 34초 휴식기록" → 두기가 "12분 34초 쉬고 왔어욥"으로 보여 줌
func screen() -> Screen {
    var s = rawScreen()
    for _ in 0..<3 {
        guard let b = s.restNoRecord else { break }
        if restLabel == nil, let l = s.els.first(where: { $0.label.hasSuffix("휴식기록") })?.label {
            restLabel = l.replacingOccurrences(of: "휴식기록", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard press(b) else { break }
        restDismissedCount += 1
        usleep(700_000)
        s = rawScreen()
    }
    return s
}

func subjectList(_ s: Screen) -> [[String: Any]] {
    s.subjects.map { ["name": $0.name, "time": $0.time, "seconds": seconds($0.time) ?? 0] }
}

func runningInfo(_ s: Screen) -> [String: Any] {
    var d: [String: Any] = ["ok": true, "running": true]
    if let f = s.focus { d["focus"] = f; d["focusSeconds"] = seconds(f) ?? 0 }
    if let n = s.runningSubject { d["subject"] = n }
    else {   // 오른쪽 목록이 안 보이면 공부 화면의 짧은 글자들을 넘겨서 두기가 아는 과목 이름과 맞춤
        d["texts"] = Array(Set(s.main.filter { $0.role == "AXStaticText" && !$0.label.isEmpty && !$0.label.contains("\n") && $0.label.count <= 30 && !isTime($0.label) }.map { $0.label })).prefix(40).map { $0 }
    }
    return d
}

func press(_ e: El) -> Bool { AXUIElementPerformAction(e.ref, kAXPressAction as CFString) == .success }

func waitFor(_ seconds: Double, _ cond: (Screen) -> Bool) -> Screen? {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end {
        usleep(300_000)
        let s = screen()
        if cond(s) { return s }
    }
    return nil
}

let cmd = args.count > 1 ? args[1] : "status"
switch cmd {
case "status", "focus":
    let s = screen()
    if pulled { restoreFocus() }
    if s.running { out(runningInfo(s)) }
    let subs = subjectList(s)
    if subs.isEmpty { fail("no_subjects") }
    out(["ok": true, "running": false, "subjects": subs])

case "start":
    guard args.count > 2 else { failBack("usage") }
    let name = args[2]
    let s = screen()
    if s.running { failBack("already_running", runningInfo(s)) }
    guard let row = s.subjects.first(where: { $0.name == name }) else { failBack("subject_not_found", ["subjects": subjectList(s)]) }
    guard press(row.el) else { failBack("press_failed") }
    guard var r = waitFor(8, { $0.running }) else { failBack("not_started") }
    // 휴식기록 창이 늦게 뜰 수 있어 1.5초 더 지켜보고(뜨면 screen()이 닫음) 실행 중인지 다시 확인
    if restDismissedCount == 0 {
        usleep(1_500_000)
        r = screen()
        guard r.running else { failBack("not_started") }
    }
    var d = runningInfo(r)
    d["restPopupDismissed"] = restDismissedCount > 0
    if let restLabel, !restLabel.isEmpty { d["rest"] = restLabel }
    if let sub = d["subject"] as? String, sub != name { failBack("wrong_subject", d) }
    d["subject"] = name
    d["before"] = row.time
    finish(d)

case "stop":
    let s = screen()
    if !s.running {
        // 목록 화면이 확인될 때만 "이미 멈춤", 아니면 상태를 모름
        if s.subjects.isEmpty { failBack("unknown_screen") }
        // 창을 끌어오는 사이 열품타가 스스로 멈췄으면 — 결과적으로 멈춘 것이므로 정상 정지로 알림
        if pulled { finish(["ok": true, "running": false, "stoppedByPull": true, "subjects": subjectList(s)]) }
        failBack("not_running", ["subjects": subjectList(s)])
    }
    var btn = s.stopButton
    if btn == nil, let toggle = s.viewToggle, press(toggle) {
        btn = waitFor(3, { $0.stopButton != nil })?.stopButton
    }
    guard let btn else { failBack("stop_button_not_found") }
    guard press(btn) else { failBack("press_failed") }
    guard let r = waitFor(6, { !$0.running && !$0.subjects.isEmpty }) else { failBack("stop_failed") }
    finish(["ok": true, "running": false, "subjects": subjectList(r)])

case "dump":
    let c = collectAwake()
    for (i, e) in c.els.enumerated() {
        print("#\(i) \(e.role) [\(e.label.replacingOccurrences(of: "\n", with: " / "))] (\(Int(e.frame.minX)),\(Int(e.frame.minY)) \(Int(e.frame.width))x\(Int(e.frame.height)))\(e.canPress ? " press" : "")")
    }

default:
    fail("usage")
}
