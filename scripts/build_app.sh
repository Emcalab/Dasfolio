#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_BUNDLE="$ROOT_DIR/dist/Dasfolio.app"
CONTENTS="$APP_BUNDLE/Contents"
VERSION="${DASFOLIO_VERSION:-1.2.1}"
DEV_MODE=false

for arg in "$@"; do
  case "$arg" in
    --dev)
      DEV_MODE=true
      ;;
  esac
done

echo "==> 1. Generating AppIcon.icns and web favicon..."
"$ROOT_DIR/backend/.venv/bin/python" "$ROOT_DIR/scripts/generate_icon.py" \
  "$ROOT_DIR/app/AppIcon.icns" \
  "$ROOT_DIR/frontend/public/icon.png"

echo "==> 2. Building React Web UI..."
NPM_BIN="$(command -v npm || true)"
if [ -z "$NPM_BIN" ] && [ -x /opt/homebrew/bin/npm ]; then
  NPM_BIN="/opt/homebrew/bin/npm"
elif [ -z "$NPM_BIN" ] && [ -x /usr/local/bin/npm ]; then
  NPM_BIN="/usr/local/bin/npm"
fi
if [ -z "$NPM_BIN" ]; then
  echo "ERROR: npm not found in PATH, /opt/homebrew/bin, or /usr/local/bin" >&2
  exit 1
fi
"$NPM_BIN" --prefix "$ROOT_DIR/frontend" run build

echo "==> 3. Preparing Dasfolio.app bundle structure (version $VERSION, dev=$DEV_MODE)..."
rm -rf "$APP_BUNDLE"
mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"
cp "$ROOT_DIR/app/AppIcon.icns" "$CONTENTS/Resources/AppIcon.icns"
cp "$ROOT_DIR/app/MenuBarIcon.png" "$CONTENTS/Resources/MenuBarIcon.png"

echo "==> 4. Embedding standalone frontend & backend resources..."
mkdir -p "$CONTENTS/Resources/frontend" "$CONTENTS/Resources/backend"
cp -R "$ROOT_DIR/frontend/dist" "$CONTENTS/Resources/frontend/dist"
rsync -a --exclude '__pycache__' --exclude '*.pyc' --exclude '.DS_Store' \
  "$ROOT_DIR/backend/dasfolio" "$CONTENTS/Resources/backend/"
cp "$ROOT_DIR/backend/pyproject.toml" "$CONTENTS/Resources/backend/pyproject.toml"
cp "$ROOT_DIR/backend/uv.lock" "$CONTENTS/Resources/backend/uv.lock"

echo "==> 5. Compiling native Swift launcher & Apple Vision pet helper (Apple Silicon arm64, macOS 13.0+)..."
/usr/bin/swiftc \
  -O \
  -target arm64-apple-macos13.0 \
  -framework Cocoa \
  -framework CoreImage \
  -framework WebKit \
  "$ROOT_DIR/app/Sources/DasfolioApp.swift" \
  -o "$CONTENTS/MacOS/Dasfolio"

/usr/bin/swiftc \
  -O \
  -target arm64-apple-macos13.0 \
  -framework Foundation \
  -framework CoreGraphics \
  -framework CoreML \
  -framework ImageIO \
  -framework Vision \
  "$ROOT_DIR/app/Sources/PetVisionHelper.swift" \
  -o "$CONTENTS/MacOS/DasfolioPetVision"

echo "==> 6. Writing Info.plist..."
LOCK_HASH="$(shasum -a 256 "$ROOT_DIR/backend/uv.lock" | awk '{print substr($1,1,16)}')"
DEV_ROOT_XML=""
if [ "$DEV_MODE" = true ]; then
  DEV_ROOT_XML="  <key>DasfolioProjectRoot</key>
  <string>$ROOT_DIR</string>"
fi

cat > "$CONTENTS/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Dasfolio</string>
  <key>CFBundleDisplayName</key>
  <string>Dasfolio</string>
  <key>CFBundleIdentifier</key>
  <string>com.dasfolio.app</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>CFBundleShortVersionString</key>
  <string>$VERSION</string>
  <key>CFBundleExecutable</key>
  <string>Dasfolio</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>DasfolioLockHash</key>
  <string>$LOCK_HASH</string>
$DEV_ROOT_XML
</dict>
</plist>
EOF

if [ "$DEV_MODE" = false ]; then
  if grep -q "/Users/" "$CONTENTS/Info.plist"; then
    echo "ERROR: Standalone Info.plist must not contain local /Users/ paths!" >&2
    exit 1
  fi
fi

echo "==> 7. Ad-hoc code signing Dasfolio.app..."
/usr/bin/codesign --force --sign - "$CONTENTS/MacOS/DasfolioPetVision"
/usr/bin/codesign --force --deep --sign - "$APP_BUNDLE"

echo ""
echo "✓ Built successfully: $APP_BUNDLE"
echo "  Run via Finder / Spotlight, or copy to /Applications:"
echo "    cp -R \"$APP_BUNDLE\" /Applications/Dasfolio.app"
