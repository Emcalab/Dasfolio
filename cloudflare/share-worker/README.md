# Dasfolio Public Share Worker (BYOC — Bring Your Own Cloudflare)

Cloudflare Worker + SQLite Durable Object (`ShareCoordinatorDO`) + Private R2 Bucket (`dasfolio-shares`) providing air-gapped, expiring public photo link sharing for Dasfolio with **zero inbound ports opened on your Mac**.

## Why BYOC?
Dasfolio is an open-source local-first application. No personal Cloudflare account, bucket, or token is bundled into the app or DMG. Each user who wants public expiring share links deploys this lightweight Worker to their **own free Cloudflare account** (R2 Free: 10 GB / \$0 egress; Workers & SQLite Durable Objects Free: 100k requests/day).

## Security Highlights
- **Zero inbound to Mac**: Mac only pushes sanitized photo snapshots outbound over HTTPS.
- **SQLite Durable Object coordinator**: Atomic quota reservation (default 3 GB / 15 active shares), single publish commit point, non-resurrecting `REVOKED` state, and global PIN attempt lockout (5→5m, 10→1h, 15→locked).
- **Neutral OG shell**: Prevents KakaoTalk / iMessage scrapers from caching album titles or photos.
- **Strict headers**: `__Host-` signed cookies, `sandbox; default-src 'none'` CSP on all binaries, `Cache-Control: private, no-store`, `CDN-Cache-Control: no-store`.
- **48-photo thumbnail packs (`DFTP01`)**: Reduces 150-photo grid load from 150+ requests to 4 requests.
- **3-layer expiration**: Real-time `404` gate + 15-minute budgeted Cron GC + R2 35-day Lifecycle & 1-day `AbortIncompleteMultipartUpload`.

## Quick Self-Hosting Setup
```bash
cd cloudflare/share-worker
npx wrangler login
chmod +x scripts/bootstrap.sh
./scripts/bootstrap.sh
```
Paste the deployed `https://dasfolio-share.<your-subdomain>.workers.dev` URL and generated `ADMIN_TOKEN` into **Dasfolio → 설정 → 외부 링크 공유**.

## Running Tests
```bash
cd cloudflare/share-worker
npm install
npm test
npm run typecheck
```
