# Dasfolio Mobile Client (iOS · Android 1-Repo)

`mobile/` is a single-codebase Expo (React Native + TypeScript) client for iOS and Android that connects to a running macOS Dasfolio server over a private Tailscale network without opening router ports.

---

## 1. Security & Network Architecture

- **Zero Port Forwarding & Zero Public Exposure**:
  - The mobile API runs on a dedicated loopback-only ASGI listener (`127.0.0.1:8766`, disabled by default) physically separated from the Mac desktop UI (`127.0.0.1:8765`).
  - Expose **only** port `8766` inside your private Tailnet via Tailscale Serve (never enable public Tailscale Funnel):
    ```bash
    tailscale serve --bg --https=443 http://127.0.0.1:8766
    ```
  - For trusted friends/family, share only the Mac node via **Tailscale Node Sharing** so no other devices on your home network are visible.
- **No Public Sign-Up — 3-Factor Out-of-Band Enrollment**:
  1. Owner sets a personal out-of-band passphrase (`scrypt` memory-hard KDF) in Mac `설정 → 모바일 앱 원격 연결`.
  2. Owner issues a single-use, 120-second pairing code/QR and selects a permission preset (`owner`, `friend_curate`, `friend_readonly`).
  3. The mobile device submits the code + personal passphrase and enters `pending_approval` with a 6-digit Short Authentication String (SAS).
  4. Owner verifies the 6-digit SAS over phone/in person and clicks **승인** on the Mac before a 256-bit device-bound Bearer token is issued.
- **Isolated Security Store**:
  - Device tokens, pairing records, scopes, and security audit logs live in `~/Library/Application Support/Dasfolio/mobile-security.db` (separate from `dasfolio.db` and excluded from DAS backups), with HMAC keys stored in macOS Keychain.
  - Restoring an older catalog backup can never resurrect a revoked mobile device.
- **Strict Privilege Separation**:
  - The `8766` ASGI app exposes only allowlisted `/api/mobile/v1/*` routes (`MOBILE_ALLOWED_ROUTES`) with scrubbed Pydantic DTOs (no filesystem paths, hashes, or internal cache locations) and strict visibility filtering (`hidden = 0`, `is_missing = 0`, `index_stage = 'geocoded'`, `index_error IS NULL`).
  - Finder integration, directory browsing, DB switching/restore, storage CRUD, AI model management, and physical DAS ejection are physically absent from `8766`.
  - Mobile preview generation writes strictly to Mac local cache and coordinates with `Safe Eject` via `StorageOperationCoordinator`.

---

## 2. Single-Codebase iOS & Android Setup

`mobile/` uses Expo Continuous Native Generation (CNG). Native `ios/` and `android/` projects are generated from `mobile/app.json` at build time rather than maintained separately.

### Prerequisites
- Node.js 20+
- Xcode (for iOS simulator / device builds)
- Android Studio / Android SDK (for Android emulator / APK builds)
- Tailscale installed on both the Mac host and each authorized phone

### Local Development
```bash
cd mobile
npm install
npm run typecheck

# Start Metro bundler for iOS / Android
npm start
# Or build native development clients directly
npx expo run:ios
npx expo run:android
```

### Updating Shared API Contracts
Whenever `/api/mobile/v1/*` schemas change in `backend/dasfolio/mobile_app.py`:
```bash
backend/.venv/bin/python scripts/export_mobile_openapi.py
```

---

## 3. Running Mac Server with Mobile Gateway Enabled

1. Open Mac Dasfolio `설정 → 모바일 앱 원격 연결`.
2. Turn on **전용 모바일 게이트웨이** (`127.0.0.1:8766`), enter your Tailscale HTTPS origin (`https://<mac>.<tailnet>.ts.net`), and restart the Dasfolio server (or run `backend/.venv/bin/python -m dasfolio.cli serve --mobile`).
3. Run `tailscale serve --bg --https=443 http://127.0.0.1:8766` once on your Mac.
4. Configure your **전화 확인용 개인 비밀 암호문**, issue a 120-second pairing invite, and approve the device after verifying the 6-digit SAS code.

---

## Mobile metadata edits

Bulk edits update the catalog by default. Only an owner paired with the optional `metadata:write` scope can also write JPEG capture dates and XMP location labels. The app asks for confirmation each time. GPS coordinates stay unchanged.

Original edits require ExifTool, a writable volume with hard links, and an idle indexer. Each batch accepts up to 20 JPEGs. A hidden `.dasfolio-<media ID>-<unique ID>.bak` beside each image retains its previous contents and uses disk space until removed. Strict read-only mode blocks these edits.

## 4. Future Extension: Mobile Photo Upload

The security store already reserves the `upload:append` scope for a future upload phase. Future mobile uploads will target only an explicitly registered separate upload inbox directory using chunked uploads, SHA-256 verification, and same-volume atomic rename.
