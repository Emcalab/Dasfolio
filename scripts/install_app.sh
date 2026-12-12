#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Dasfolio"
SRC_APP="$ROOT_DIR/dist/$APP_NAME.app"
DEST_APP="/Applications/$APP_NAME.app"

"$ROOT_DIR/scripts/build_app.sh" --dev

echo "==> Stopping existing $APP_NAME (if running)..."
pkill -x "$APP_NAME" 2>/dev/null || true
pkill -f "dasfolio.cli serve" 2>/dev/null || true
sleep 0.5

echo "==> Installing to $DEST_APP..."
rm -rf "$DEST_APP"
cp -R "$SRC_APP" "$DEST_APP"

echo "==> Launching $DEST_APP..."
open "$DEST_APP"
echo "==> Installed! You can uninstall anytime by dragging /Applications/$APP_NAME.app to the Trash."
