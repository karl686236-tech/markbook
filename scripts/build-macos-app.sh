#!/usr/bin/env bash
set -euo pipefail

# Creates a self-contained, ad-hoc-signed macOS .app from the current source.
# It embeds Node, production dependencies, the server/client bundles and Pandoc.
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_PATH="$PROJECT_ROOT/dist/macos/MarkBook.app"
CONTENTS="$APP_PATH/Contents"
RUNTIME="$CONTENTS/Resources/MarkBook"
STAGING="$(mktemp -d "${TMPDIR:-/tmp}/markbook-runtime.XXXXXX")"
cleanup() { rm -rf "$STAGING"; }
trap cleanup EXIT

NODE_BIN="${NODE_BIN:-$(command -v node)}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "Node.js 20.19 or newer is required to build the desktop app." >&2
  exit 1
fi

cd "$PROJECT_ROOT"
npm run build
rm -rf "$APP_PATH"
mkdir -p "$CONTENTS/MacOS" "$RUNTIME/server" "$RUNTIME/client" "$CONTENTS/Resources"

swiftc -parse-as-library desktop/macos/MarkBookApp.swift -framework AppKit -framework Foundation -framework WebKit -o "$CONTENTS/MacOS/MarkBook"
cp "$NODE_BIN" "$RUNTIME/node"
cp -R dist/server/. "$RUNTIME/server/"
cp -R dist/client/. "$RUNTIME/client/"

# The server bundle keeps runtime packages external. Install only production
# packages into the app instead of copying the development dependency tree.
cp package.json package-lock.json "$STAGING/"
(cd "$STAGING" && npm ci --omit=dev --no-audit --no-fund)
cp -R "$STAGING/node_modules" "$RUNTIME/node_modules"
if command -v pandoc >/dev/null 2>&1; then cp "$(command -v pandoc)" "$RUNTIME/pandoc"; fi

ICONSET="$STAGING/MarkBook.iconset"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" client/public/icon-512.png --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  doubled=$((size * 2))
  sips -z "$doubled" "$doubled" client/public/icon-512.png --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$CONTENTS/Resources/MarkBook.icns"

cat > "$CONTENTS/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleDisplayName</key><string>MarkBook · 文集</string>
  <key>CFBundleExecutable</key><string>MarkBook</string>
  <key>CFBundleIconFile</key><string>MarkBook</string>
  <key>CFBundleIdentifier</key><string>top.newzone.markbook</string>
  <key>CFBundleName</key><string>MarkBook</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST

codesign --force --deep --sign - "$APP_PATH"
echo "Desktop app built: $APP_PATH"
