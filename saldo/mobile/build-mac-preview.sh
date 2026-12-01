#!/bin/zsh
set -eu
cd -- "${0:A:h}"
bundle="$PWD/build/Saldo Mobile.app"
resources="$bundle/Contents/Resources"
mkdir -p "$resources" "$bundle/Contents/MacOS"
xcrun swiftc -parse-as-library -swift-version 5 -module-cache-path "${TMPDIR:-/tmp}/saldo-native-module-cache" -o "$bundle/Contents/MacOS/Saldo" Saldo/*.swift
cp MacPreview.plist "$bundle/Contents/Info.plist"
cp Saldo/Orbit.png "$resources/"
# An ic10 element contains a 1024-pixel PNG.
python3 - "$resources/AppIcon.icns" <<'PYICON'
from pathlib import Path
from struct import pack
import sys
png = Path('Saldo/Assets.xcassets/AppIcon.appiconset/AppIcon.png').read_bytes()
element = b'ic10' + pack('>I', len(png) + 8) + png
Path(sys.argv[1]).write_bytes(b'icns' + pack('>I', len(element) + 8) + element)
PYICON
codesign --force --sign - "$bundle"
echo "$bundle"
