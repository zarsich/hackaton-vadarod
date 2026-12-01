#!/bin/zsh
set -eu
cd -- "${0:A:h}"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
if [[ ! -x "$DEVELOPER_DIR/usr/bin/xcodebuild" ]]; then
  echo "Установите Xcode и компонент iOS Simulator."
  exit 1
fi
if ! curl --noproxy '*' -fsS --max-time 3 http://127.0.0.1:4317/api/workspace >/dev/null; then
  (cd .. && npm start) &
  server_pid=$!
  trap 'kill "$server_pid" 2>/dev/null || true' EXIT
  for attempt in {1..20}; do
    if curl --noproxy '*' -fsS --max-time 1 http://127.0.0.1:4317/api/workspace >/dev/null 2>&1; then break; fi
    sleep 1
  done
fi
device=$(xcrun simctl list devices available --json | python3 -c '
import json,sys
groups=json.load(sys.stdin)["devices"]
def version(key): return tuple(int(x) for x in key.rsplit("iOS-",1)[-1].split("-") if x.isdigit())
phones=[d for key in sorted((k for k in groups if ".iOS-" in k),key=version,reverse=True) for d in groups[key] if d.get("deviceTypeIdentifier","").split(".")[-1].startswith("iPhone-")]
print(next((d["udid"] for d in phones if d["state"]=="Booted"),phones[0]["udid"] if phones else ""))
')
if [[ -z "$device" ]]; then
  echo "Добавьте runtime iOS в Xcode → Settings → Components и создайте симулятор iPhone."
  exit 1
fi
xcrun simctl bootstatus "$device" -b
xcodebuild -project Saldo.xcodeproj -scheme Saldo -configuration Debug -destination "id=$device" -derivedDataPath "$PWD/build/iOS" build
xcrun simctl install "$device" "$PWD/build/iOS/Build/Products/Debug-iphonesimulator/Saldo.app"
open -a "$DEVELOPER_DIR/Applications/Simulator.app" --args -CurrentDeviceUDID "$device"
xcrun simctl launch "$device" local.saldo.mobile
if [[ -n "${server_pid:-}" ]]; then wait "$server_pid"; fi
