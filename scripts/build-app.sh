#!/bin/bash
# 두기.app 만들기 — 프로젝트에 이미 있는 Electron.app에 두기 코드를 넣어 포장 (추가 설치 없음)
#   ./scripts/build-app.sh            → build/두기.app 생성
#   ./scripts/build-app.sh --install  → 생성 후 /Applications/두기.app 교체하고 실행
# 서명: 로그인 키체인의 자체 서명 인증서 "Dugi Local Code Signing"이 있으면 그걸로, 없으면 임시 서명(-).
#   같은 인증서로 서명해야 다시 빌드해도 macOS가 같은 앱으로 보고 손쉬운 사용 권한이 유지됨
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
OUT="$ROOT/build"
APP="$OUT/두기.app"
RES="$APP/Contents/Resources"
PLIST="$APP/Contents/Info.plist"
DEFAULT_SIGN_ID="-"
if security find-identity -p codesigning 2>/dev/null | grep -q "Dugi Local Code Signing"; then
  DEFAULT_SIGN_ID="Dugi Local Code Signing"
fi
SIGN_ID="${DUGI_SIGN_ID:-$DEFAULT_SIGN_ID}"
VERSION="$(node -p "require('./package.json').version")"

echo "1/6 도우미 프로그램 컴파일 (열품타, 밝기, 집중 모드)"
swiftc -O scripts/ypt.swift -o scripts/ypt
swiftc -O scripts/brightness.swift -o scripts/brightness
swiftc -O scripts/focusguard.swift -o scripts/focusguard
swiftc -O scripts/calendars.swift -o scripts/calendars

echo "2/6 Electron 복사"
rm -rf "$OUT"
mkdir -p "$OUT"
ditto node_modules/electron/dist/Electron.app "$APP"
rm -f "$RES/default_app.asar"

echo "3/6 두기 코드 넣기"
mkdir -p "$RES/app/scripts" "$RES/app/node_modules"
cp main.js rules.js index.html settings.html help.html package.json "$RES/app/"
ditto assets "$RES/app/assets"
ditto focus-pile "$RES/app/focus-pile"
ditto docs "$RES/app/docs"
cp scripts/ypt scripts/brightness scripts/focusguard scripts/calendars scripts/ypt.swift scripts/brightness.swift scripts/focusguard.swift scripts/calendars.swift "$RES/app/scripts/"
ditto node_modules/marked "$RES/app/node_modules/marked"
find "$RES/app" -name .DS_Store -delete

echo "4/6 앱 이름·아이콘"
# 실행 파일 이름이 Electron이면 개발용으로 판단(app.isPackaged=false)하므로 바꿈
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/Dugi"
/usr/libexec/PlistBuddy \
  -c "Set :CFBundleExecutable Dugi" \
  -c "Set :CFBundleName 두기" \
  -c "Set :CFBundleDisplayName 두기" \
  -c "Set :CFBundleIdentifier com.minju.dugi" \
  -c "Set :CFBundleShortVersionString $VERSION" \
  -c "Set :CFBundleVersion $VERSION" \
  -c "Set :CFBundleIconFile dugi.icns" \
  "$PLIST"
ICONSET="$OUT/dugi.iconset"
mkdir -p "$ICONSET"
SRC="assets/motions/A2_idle/$(ls assets/motions/A2_idle | grep -i '\.png$' | sort | head -1)"
for s in 16 32 128 256 512; do
  sips -z $s $s "$SRC" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  [ $d -le 512 ] && sips -z $d $d "$SRC" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
# 캘린더 권한 창에 보일 설명 (캘린더 이름·색만 읽음)
CAL_MSG="캘린더 이름과 색을 우편함 알림 태그로 쓰기 위해 읽어요. 일정 내용은 읽지 않아요."
for key in NSCalendarsUsageDescription NSCalendarsFullAccessUsageDescription; do
  /usr/libexec/PlistBuddy -c "Delete :$key" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :$key string $CAL_MSG" "$PLIST"
done
REM_MSG="할 일 줄의 + 버튼으로 고른 일만 미리알림에 넣고, 두기에서 체크하면 같이 완료해요."
for key in NSRemindersUsageDescription NSRemindersFullAccessUsageDescription; do
  /usr/libexec/PlistBuddy -c "Delete :$key" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :$key string $REM_MSG" "$PLIST"
done
iconutil -c icns "$ICONSET" -o "$RES/dugi.icns"
rm -rf "$ICONSET" "$RES/electron.icns"

echo "5/6 서명 ($SIGN_ID)"
codesign --force --deep --sign "$SIGN_ID" "$APP"
codesign --verify --deep "$APP"

echo "6/6 완료: $APP ($(du -sh "$APP" | cut -f1))"

if [ "${1:-}" = "--install" ]; then
  echo "설치: /Applications/두기.app 교체"
  osascript -e 'tell application id "com.minju.dugi" to quit' 2>/dev/null || true
  sleep 1
  rm -rf "/Applications/두기.app"
  ditto "$APP" "/Applications/두기.app"
  open "/Applications/두기.app"
fi
