#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Dasfolio"
VERSION="${DASFOLIO_VERSION:-0.1.0}"
DIST_DIR="$ROOT_DIR/dist"
SRC_APP="$DIST_DIR/$APP_NAME.app"
DMG_STAGING="$DIST_DIR/dmg-staging"
DMG_NAME="$APP_NAME-$VERSION-macos-arm64.dmg"
DMG_PATH="$DIST_DIR/$DMG_NAME"
SHA_PATH="$DMG_PATH.sha256"

# Always build standalone (zero hardcoded local paths) for distributable DMG
DASFOLIO_VERSION="$VERSION" "$ROOT_DIR/scripts/build_app.sh"

echo "==> Creating drag-to-Applications DMG ($DMG_NAME)..."
rm -rf "$DMG_STAGING" "$DMG_PATH" "$SHA_PATH"
mkdir -p "$DMG_STAGING"
cp -R "$SRC_APP" "$DMG_STAGING/"
ln -s /Applications "$DMG_STAGING/Applications"

hdiutil create \
  -volname "$APP_NAME $VERSION" \
  -srcfolder "$DMG_STAGING" \
  -ov \
  -format UDZO \
  "$DMG_PATH" >/dev/null

rm -rf "$DMG_STAGING"
(cd "$DIST_DIR" && shasum -a 256 "$DMG_NAME" > "$DMG_NAME.sha256")
echo "==> Created installer DMG: $DMG_PATH"
echo "==> SHA-256 checksum: $(cat "$SHA_PATH")"
