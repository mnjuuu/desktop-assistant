import CoreGraphics
import Foundation

// 사용법: brightness get | brightness set <0.0~1.0>
// DisplayServices(macOS 내장 비공개 프레임워크)로 내장 디스플레이 밝기를 직접 설정 — 키 입력 흉내가 아니라 권한 불필요
typealias GetFn = @convention(c) (CGDirectDisplayID, UnsafeMutablePointer<Float>) -> Int32
typealias SetFn = @convention(c) (CGDirectDisplayID, Float) -> Int32

guard let handle = dlopen("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices", RTLD_NOW),
      let getSym = dlsym(handle, "DisplayServicesGetBrightness"),
      let setSym = dlsym(handle, "DisplayServicesSetBrightness") else {
    FileHandle.standardError.write("DisplayServices 로드 실패\n".data(using: .utf8)!)
    exit(2)
}
let getBrightness = unsafeBitCast(getSym, to: GetFn.self)
let setBrightness = unsafeBitCast(setSym, to: SetFn.self)

var count: UInt32 = 0
CGGetOnlineDisplayList(0, nil, &count)
var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
CGGetOnlineDisplayList(count, &displays, &count)
let builtIn = displays.filter { CGDisplayIsBuiltin($0) != 0 }
let targets = builtIn.isEmpty ? [CGMainDisplayID()] : builtIn

let args = CommandLine.arguments
if args.count >= 2 && args[1] == "get" {
    var value: Float = -1
    _ = getBrightness(targets[0], &value)
    print(value)
} else if args.count >= 3 && args[1] == "set", let value = Float(args[2]) {
    var ok = true
    for d in targets where setBrightness(d, max(0, min(1, value))) != 0 { ok = false }
    print(ok ? "ok" : "fail")
    exit(ok ? 0 : 1)
} else {
    FileHandle.standardError.write("usage: brightness get | set <0~1>\n".data(using: .utf8)!)
    exit(64)
}
