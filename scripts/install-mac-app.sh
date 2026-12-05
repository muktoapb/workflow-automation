#!/usr/bin/env bash
# Builds ~/Applications/MuktoOS.app: a native window around the local server.
# Needs Xcode Command Line Tools (xcode-select --install), not Xcode.
set -euo pipefail
cd "$(dirname "$0")/.."
PROJECT="$(pwd)"
APP="$HOME/Applications/MuktoOS.app"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node not found on PATH" >&2; exit 1; }
command -v swiftc >/dev/null || { echo "swiftc not found: run xcode-select --install" >&2; exit 1; }
command -v claude >/dev/null || echo "note: claude CLI not on PATH; AI features need it (and one 'claude' login)." >&2

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

node scripts/make-icons.js "$WORK/AppIcon.iconset" >/dev/null
iconutil -c icns "$WORK/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
# Apps opened from Finder get an empty PATH: store project, node and PATH here.
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>MuktoOS</string>
  <key>CFBundleDisplayName</key><string>MuktoOS</string>
  <key>CFBundleIdentifier</key><string>local.muktoos</string>
  <key>CFBundleExecutable</key><string>MuktoOS</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSDocumentsFolderUsageDescription</key><string>MuktoOS and the AI it runs work on your project folders, which are in Documents.</string>
  <key>NSDesktopFolderUsageDescription</key><string>In a "This Mac" chat, the AI works on files on your Desktop when you ask it to.</string>
  <key>NSDownloadsFolderUsageDescription</key><string>In a "This Mac" chat, the AI saves and finds files in Downloads when you ask it to.</string>
  <key>NSAppleEventsUsageDescription</key><string>In a "This Mac" chat, the AI can control another app (for example your browser) when you ask it to.</string>
  <key>MuktoOSProjectPath</key><string>$(xml "$PROJECT")</string>
  <key>MuktoOSNodePath</key><string>$(xml "$NODE")</string>
  <key>MuktoOSPath</key><string>$(xml "$PATH")</string>
</dict></plist>
PLIST

swiftc -O -target "$(uname -m)-apple-macos12.0" -o "$APP/Contents/MacOS/MuktoOS" scripts/mac/main.swift
codesign --force --sign - "$APP" >/dev/null # ad-hoc signature; notifications need one
echo "Installed $APP"
