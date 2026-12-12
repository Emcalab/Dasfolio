#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export DASFOLIO_FRONTEND_DIST="$ROOT_DIR/frontend/dist"

exec "$ROOT_DIR/backend/.venv/bin/python" -m dasfolio.cli serve "$@"
