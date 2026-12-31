#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPORT_DIR="$ROOT_DIR/qa-artifacts"
REPORT_FILE="$REPORT_DIR/qa-report.md"
mkdir -p "$REPORT_DIR"

RUN_WEB_E2E=0
RUN_MOBILE_IOS=0
RUN_MOBILE_ANDROID=0

for arg in "$@"; do
  case "$arg" in
    --web-e2e) RUN_WEB_E2E=1 ;;
    --mobile-ios) RUN_MOBILE_IOS=1 ;;
    --mobile-android) RUN_MOBILE_ANDROID=1 ;;
    --all)
      RUN_WEB_E2E=1
      RUN_MOBILE_IOS=1
      RUN_MOBILE_ANDROID=1
      ;;
    *)
      echo "Unknown option: $arg"
      echo "Usage: $0 [--web-e2e] [--mobile-ios] [--mobile-android] [--all]"
      exit 2
      ;;
  esac
done

PASS_COUNT=0
FAIL_COUNT=0
SKIP_COUNT=0

cat > "$REPORT_FILE" <<EOF
# Dasfolio Automated QA Gate Report

- **Timestamp**: $(date -u +"%Y-%m-%dT%H:%M:%SZ")
- **Git Commit**: $(git -C "$ROOT_DIR" rev-parse --short HEAD)
- **Branch**: $(git -C "$ROOT_DIR" branch --show-current)

| Gate | Check | Status | Details |
| :--- | :--- | :---: | :--- |
EOF

record_result() {
  local gate="$1"
  local name="$2"
  local status="$3"
  local detail="$4"
  echo "| $gate | $name | **$status** | $detail |" >> "$REPORT_FILE"
  if [[ "$status" == "PASS" ]]; then
    PASS_COUNT=$((PASS_COUNT + 1))
  elif [[ "$status" == "FAIL" ]]; then
    FAIL_COUNT=$((FAIL_COUNT + 1))
  else
    SKIP_COUNT=$((SKIP_COUNT + 1))
  fi
}

echo "=== [Gate 1] Backend pytest ==="
if "$ROOT_DIR/backend/.venv/bin/pytest" -q "$ROOT_DIR/backend/tests/" > "$REPORT_DIR/backend_pytest.log" 2>&1; then
  summary="$(tail -n 1 "$REPORT_DIR/backend_pytest.log")"
  record_result "Gate 1" "Backend pytest" "PASS" "$summary"
else
  record_result "Gate 1" "Backend pytest" "FAIL" "See qa-artifacts/backend_pytest.log"
fi

echo "=== [Gate 1] Web vitest & build ==="
if (cd "$ROOT_DIR/frontend" && npx vitest run src/__tests__ && npm run build) > "$REPORT_DIR/frontend_check.log" 2>&1; then
  record_result "Gate 1" "Web vitest + vite build" "PASS" "All web unit tests & production build passed"
else
  record_result "Gate 1" "Web vitest + vite build" "FAIL" "See qa-artifacts/frontend_check.log"
fi

echo "=== [Gate 1] Mobile unit tests & TypeScript ==="
if (cd "$ROOT_DIR/mobile" && npm test && npx tsc --noEmit) > "$REPORT_DIR/mobile_check.log" 2>&1; then
  record_result "Gate 1" "Mobile npm test + tsc" "PASS" "All mobile unit tests & strict TS passed"
else
  record_result "Gate 1" "Mobile npm test + tsc" "FAIL" "See qa-artifacts/mobile_check.log"
fi

echo "=== [Gate 1] Mobile OpenAPI Contract Drift Check ==="
if "$ROOT_DIR/backend/.venv/bin/python" - "$ROOT_DIR" > "$REPORT_DIR/openapi_drift.log" 2>&1 <<'PY'
import json, os, sys, tempfile
from pathlib import Path

root = Path(sys.argv[1])
with tempfile.TemporaryDirectory() as td:
    os.environ["DASFOLIO_CONFIG_DIR"] = td
    os.environ["DASFOLIO_DISABLE_KEYCHAIN"] = "1"
    from dasfolio.app import create_app
    from dasfolio.mobile_app import create_mobile_app
    app = create_app(enable_mount_watcher=False)
    mapp = create_mobile_app(app.state.dasfolio)
    live_paths = set(mapp.openapi()["paths"].keys())
    spec_paths = set(json.loads((root / "packages/mobile-contracts/openapi.mobile.v1.json").read_text())["paths"].keys())
    missing = sorted(live_paths - spec_paths)
    extra = sorted(spec_paths - live_paths)
    if missing or extra:
        print("DRIFT missing_in_spec:", missing, "extra_in_spec:", extra)
        sys.exit(1)
    print(f"OPENAPI_IN_SYNC ({len(live_paths)} paths)")
PY
then
  summary="$(tail -n 1 "$REPORT_DIR/openapi_drift.log")"
  record_result "Gate 1" "Mobile OpenAPI Contract Sync" "PASS" "$summary"
else
  record_result "Gate 1" "Mobile OpenAPI Contract Sync" "FAIL" "$(tr '\n' '; ' < "$REPORT_DIR/openapi_drift.log")"
fi

if [[ "$(uname -s)" == "Darwin" ]] && command -v swiftc >/dev/null 2>&1; then
  echo "=== [Gate 1] macOS Swift Menu Bar App Typecheck ==="
  if swiftc -typecheck "$ROOT_DIR/app/Sources/DasfolioApp.swift" > "$REPORT_DIR/swift_typecheck.log" 2>&1; then
    record_result "Gate 1" "macOS Swift typecheck" "PASS" "DasfolioApp.swift compiled with 0 errors"
  else
    record_result "Gate 1" "macOS Swift typecheck" "FAIL" "See qa-artifacts/swift_typecheck.log"
  fi
fi

echo "=== [Gate 1] Mobile iOS & Android Store Readiness Check ==="
if "$ROOT_DIR/backend/.venv/bin/python" - "$ROOT_DIR" > "$REPORT_DIR/store_hygiene.log" 2>&1 <<'PY'
import json, sys
from pathlib import Path
from PIL import Image

root = Path(sys.argv[1])
app_json = json.loads((root / "mobile/app.json").read_text())
expo = app_json["expo"]
errors = []

# 1. Version & build numbers
if not expo.get("ios", {}).get("buildNumber"):
    errors.append("Missing expo.ios.buildNumber")
if not expo.get("android", {}).get("versionCode"):
    errors.append("Missing expo.android.versionCode")

# 2. iOS Privacy Manifest in app.json (CNG safe)
if not expo.get("ios", {}).get("privacyManifests"):
    errors.append("Missing expo.ios.privacyManifests in app.json")

# 3. Android blockedPermissions
blocked = set(expo.get("android", {}).get("blockedPermissions", []))
for perm in [
    "android.permission.RECORD_AUDIO",
    "android.permission.SYSTEM_ALERT_WINDOW",
    "android.permission.ACCESS_FINE_LOCATION",
    "android.permission.ACCESS_COARSE_LOCATION",
]:
    if perm not in blocked:
        errors.append(f"Android blockedPermissions missing {perm}")

# 4. expo-camera microphone disabled
for p in expo.get("plugins", []):
    if isinstance(p, list) and p[0] == "expo-camera":
        opts = p[1] if len(p) > 1 and isinstance(p[1], dict) else {}
        if opts.get("recordAudioAndroid") is not False:
            errors.append("expo-camera must set recordAudioAndroid: false")
        if opts.get("microphonePermission") is not False:
            errors.append("expo-camera must set microphonePermission: false")

# 5. App icon 1024x1024 opaque RGB
icon_path = root / "mobile" / expo.get("icon", "./assets/icon.png").lstrip("./")
with Image.open(icon_path) as im:
    if im.size[0] < 1024 or im.size[1] < 1024:
        errors.append(f"App icon must be >= 1024x1024, got {im.size}")
    if im.mode not in ("RGB",):
        errors.append(f"iOS App icon must be opaque RGB (no alpha), got mode={im.mode}")

# 6. Android adaptiveIcon foregroundImage & monochromeImage
adaptive = expo.get("android", {}).get("adaptiveIcon", {})
if not adaptive.get("foregroundImage"):
    errors.append("Missing android.adaptiveIcon.foregroundImage")
if not adaptive.get("monochromeImage"):
    errors.append("Missing android.adaptiveIcon.monochromeImage")

if errors:
    for e in errors:
        print("FAIL:", e)
    sys.exit(1)
print("STORE_HYGIENE_OK")
PY
then
  record_result "Gate 1" "iOS & Android Store Hygiene" "PASS" "Icons, permissions, privacyManifests, versions OK"
else
  record_result "Gate 1" "iOS & Android Store Hygiene" "FAIL" "$(tr '\n' '; ' < "$REPORT_DIR/store_hygiene.log")"
fi

if [[ "$RUN_WEB_E2E" -eq 1 ]]; then
  echo "=== [Gate 2] Web E2E (Playwright WebKit on isolated temp server) ==="
  E2E_TMP="$(mktemp -d)"
  E2E_PORT=18765
  E2E_PID=""
  cleanup_e2e() {
    if [[ -n "$E2E_PID" ]]; then
      kill -TERM "$E2E_PID" 2>/dev/null || true
      wait "$E2E_PID" 2>/dev/null || true
    fi
    rm -rf "$E2E_TMP"
  }
  trap cleanup_e2e EXIT

  "$ROOT_DIR/backend/.venv/bin/python" - "$E2E_TMP" "$E2E_PORT" > "$REPORT_DIR/web_e2e_server.log" 2>&1 <<'PY' &
import os, sys
from pathlib import Path
from PIL import Image
import uvicorn

tmp = Path(sys.argv[1])
port = int(sys.argv[2])
os.environ["DASFOLIO_CONFIG_DIR"] = str(tmp / "cfg")
os.environ["DASFOLIO_DISABLE_KEYCHAIN"] = "1"

from dasfolio.app import create_app
from dasfolio.config import BootstrapConfig, save_bootstrap_config
from dasfolio.db import utcnow_iso
from dasfolio.media_utils import compute_fast_hash, compute_full_sha256

das = tmp / "das"
das.mkdir(parents=True)
(das / "MobileBackup").mkdir(parents=True)
thumbs = tmp / "thumbs"
thumbs.mkdir(parents=True)
Image.new("RGB", (640, 480), (40, 120, 220)).save(das / "sample.jpg", format="JPEG")
Image.new("RGB", (640, 480), (220, 120, 40)).save(das / "tokyo_night.jpg", format="JPEG")
(das / "proraw.DNG").write_bytes(b"II*\x00" + b"\x00" * 64)
(das / "dslr.CR3").write_bytes(b"\x00\x00\x00\x18ftypcrx " + b"\x00" * 64)
(das / "clip.MP4").write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)

save_bootstrap_config(
    BootstrapConfig(
        db_path=str(tmp / "e2e.db"),
        local_thumb_dir=str(thumbs),
        local_preview_dir=str(tmp / "previews"),
        host="127.0.0.1",
        port=port,
        auth_mode="none",
    )
)
app = create_app(enable_mount_watcher=False)
state = app.state.dasfolio
state.db.save_runtime_settings({"strict_das_readonly": False})
now = utcnow_iso()
with state.db.write() as conn:
    conn.execute(
        """
        INSERT INTO storages (
            id, name, root_abs_path, root_rel_path, volume_uuid, volume_name,
            last_mount_path, mobile_backup_base_rel_path, thumb_location, status, auto_sync_enabled, created_at, updated_at
        ) VALUES (1, 'E2E Test DAS', ?, '', NULL, 'E2EVol', ?, 'MobileBackup', 'local', 'online', 1, ?, ?)
        """,
        (str(das), str(das), now, now),
    )
    rows = [
        (1, "sample.jpg", "sample", ".jpg", "photo", "2026-05-10T10:00:00+09:00", 2026, 5, 10, 37.5665, 126.9780, "exif", "대한민국", "서울특별시", "중구", "서울특별시 · 중구", 1, 640, 480),
        (2, "proraw.DNG", "proraw", ".dng", "raw", "2026-05-11T11:00:00+09:00", 2026, 5, 11, None, None, None, None, None, None, None, 0, 640, 480),
        (3, "dslr.CR3", "dslr", ".cr3", "raw", "2025-11-18T19:00:00+09:00", 2025, 11, 18, None, None, None, None, None, None, None, 0, 640, 480),
        (4, "tokyo_night.jpg", "tokyo_night", ".jpg", "photo", "2025-11-18T20:00:00+09:00", 2025, 11, 18, 35.6586, 139.7454, "exif", "일본", "도쿄도", "미나토구", "일본 · 도쿄도", 0, 640, 480),
        (5, "clip.MP4", "clip", ".mp4", "video", "2026-06-01T14:30:00+09:00", 2026, 6, 1, None, None, None, None, None, None, None, 0, 640, 480),
    ]
    for mid, fn, stem, ext, mt, cap, y, m, d, lat, lon, gsrc, country, a1, a2, pdisp, fav, w, h in rows:
        fpath = das / fn
        fst = fpath.stat()
        conn.execute(
            """
            INSERT INTO media_items (
                id, storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, fast_hash, full_sha256, width, height, orientation,
                captured_at, capture_year, capture_month, capture_day,
                gps_lat, gps_lon, gps_source, place_country, place_admin1, place_admin2, place_display,
                favorite, index_stage, is_missing, hidden, created_at, updated_at
            ) VALUES (?, 1, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'geocoded', 0, 0, ?, ?)
            """,
            (
                mid, fn, fn, stem, ext, mt,
                fst.st_size, fst.st_mtime_ns, compute_fast_hash(fpath), compute_full_sha256(fpath), w, h,
                cap, y, m, d, lat, lon, gsrc, country, a1, a2, pdisp, fav, now, now,
            ),
        )
    conn.execute(
        """
        INSERT INTO backup_uploads (
            upload_id, sha256, file_size, catalog_epoch, principal_id, device_id,
            storage_id, volume_identity, root_identity, target_subdir, original_filename,
            resource_type, tmp_rel_path, phase, committed_media_id, committed_rel_path,
            accepted_offset, chunk_size, lease_generation, lease_until, created_at, updated_at
        ) VALUES (
            'e2e-upload-1', ?, 1234, 1, 'owner', 'e2e-dev-owner',
            1, 'e2e-vol', ?, 'MobileBackup/E2E_OwnerFolder', 'sample.jpg',
            'primary', '.dasfolio_uploads/e2e-upload-1.tmp', 'committed', 1, 'MobileBackup/E2E_OwnerFolder/sample.jpg',
            1234, 8388608, 1, 9999999999, ?, ?
        )
        """,
        ("0" * 64, str(das), now, now),
    )

with state.mobile_security._write() as mconn:
    mconn.execute(
        """
        INSERT INTO mobile_devices (
            id, display_name, platform, app_version, preset, role_id, created_at, last_seen_at
        ) VALUES ('e2e-dev-owner', 'E2E Owner iPhone', 'ios', '0.2.2', 'owner', NULL, ?, ?)
        """,
        (now, now),
    )
    for sc in ("library:read", "preview:read", "curate:write", "upload:append"):
        mconn.execute(
            "INSERT INTO mobile_device_scopes (device_id, scope) VALUES ('e2e-dev-owner', ?)",
            (sc,),
        )

uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
PY
  E2E_PID=$!
  for _ in $(seq 1 30); do
    curl -sf "http://127.0.0.1:${E2E_PORT}/api/health" >/dev/null 2>&1 && break
    sleep 0.5
  done

  if (cd "$ROOT_DIR/frontend" && DASFOLIO_E2E_URL="http://127.0.0.1:${E2E_PORT}" npx playwright test) > "$REPORT_DIR/web_e2e.log" 2>&1; then
    record_result "Gate 2" "Playwright WebKit E2E" "PASS" "WebKit E2E passed (0 console errors, 0 HTTP 5xx)"
  else
    record_result "Gate 2" "Playwright WebKit E2E" "FAIL" "See qa-artifacts/web_e2e.log"
  fi
  cleanup_e2e
  E2E_PID=""
  trap - EXIT
else
  record_result "Gate 2" "Playwright WebKit E2E" "SKIP" "Run with --web-e2e or --all"
fi

if [[ "$RUN_MOBILE_IOS" -eq 1 ]]; then
  echo "=== [Gate 3] Mobile iOS E2E (Maestro) ==="
  export PATH="$PATH:$HOME/.maestro/bin"
  if [[ -z "${JAVA_HOME:-}" && -d "/Applications/Android Studio.app/Contents/jbr/Contents/Home" ]]; then
    export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
  fi
  if command -v maestro >/dev/null 2>&1; then
    if maestro test "$ROOT_DIR/mobile/.maestro" --format junit --output "$REPORT_DIR/maestro-ios.xml" > "$REPORT_DIR/mobile_ios_e2e.log" 2>&1; then
      record_result "Gate 3" "Maestro iOS E2E" "PASS" "All iOS Simulator flows passed"
    else
      record_result "Gate 3" "Maestro iOS E2E" "FAIL" "See qa-artifacts/mobile_ios_e2e.log"
    fi
  else
    record_result "Gate 3" "Maestro iOS E2E" "SKIP" "maestro CLI not installed (curl -Ls https://get.maestro.mobile.dev | bash)"
  fi
else
  record_result "Gate 3" "Maestro iOS E2E" "SKIP" "Run with --mobile-ios or --all"
fi

if [[ "$RUN_MOBILE_ANDROID" -eq 1 ]]; then
  echo "=== [Gate 3] Mobile Android E2E (Maestro) ==="
  export PATH="$PATH:$HOME/.maestro/bin"
  if [[ -z "${JAVA_HOME:-}" && -d "/Applications/Android Studio.app/Contents/jbr/Contents/Home" ]]; then
    export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
  fi
  if command -v maestro >/dev/null 2>&1; then
    export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
    export PATH="$PATH:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator"
    if maestro test "$ROOT_DIR/mobile/.maestro" --format junit --output "$REPORT_DIR/maestro-android.xml" > "$REPORT_DIR/mobile_android_e2e.log" 2>&1; then
      record_result "Gate 3" "Maestro Android E2E" "PASS" "All Android Emulator flows passed"
    else
      record_result "Gate 3" "Maestro Android E2E" "FAIL" "See qa-artifacts/mobile_android_e2e.log"
    fi
  else
    record_result "Gate 3" "Maestro Android E2E" "SKIP" "maestro CLI not installed"
  fi
else
  record_result "Gate 3" "Maestro Android E2E" "SKIP" "Run with --mobile-android or --all"
fi

cat >> "$REPORT_FILE" <<EOF

---
**Summary**: PASS=$PASS_COUNT · FAIL=$FAIL_COUNT · SKIP=$SKIP_COUNT
EOF

cat "$REPORT_FILE"
if [[ "$FAIL_COUNT" -gt 0 ]]; then
  exit 1
fi
