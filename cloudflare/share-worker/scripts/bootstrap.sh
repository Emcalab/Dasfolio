#!/usr/bin/env bash
# Self-hosted BYOC bootstrap for Dasfolio Public Link Share (Cloudflare Workers + R2)
set -euo pipefail

cd "$(dirname "$0")/.."
BUCKET_NAME="${DASFOLIO_R2_BUCKET:-dasfolio-shares}"

echo "==> 1. Installing dependencies..."
npm ci

echo "==> 2. Creating private R2 bucket ($BUCKET_NAME) if needed..."
npx wrangler r2 bucket create "$BUCKET_NAME" --update-config=false 2>/dev/null || echo "Bucket $BUCKET_NAME already exists."

echo "==> 3. Setting R2 failsafe lifecycle rules (35d expire on shares/ + 1d abort incomplete multipart)..."
npx wrangler r2 bucket lifecycle add "$BUCKET_NAME" \
  "dasfolio-expire-shares-35d" "shares/" --expire-days 35 --force 2>/dev/null || true
npx wrangler r2 bucket lifecycle add "$BUCKET_NAME" \
  "dasfolio-abort-multipart-1d" "" --abort-multipart-days 1 --force 2>/dev/null || true

echo "==> 4. Generating 256-bit random Worker secrets..."
ADMIN_TOKEN="$(openssl rand -hex 32)"
PIN_PEPPER="$(openssl rand -hex 32)"
COOKIE_SIGNING="$(openssl rand -hex 32)"

printf '%s' "$ADMIN_TOKEN" | npx wrangler secret put ADMIN_TOKEN
printf '%s' "$PIN_PEPPER" | npx wrangler secret put PIN_PEPPER_SECRET
printf '%s' "$COOKIE_SIGNING" | npx wrangler secret put COOKIE_SIGNING_SECRET

echo "==> 5. Deploying Worker..."
npx wrangler deploy

echo ""
echo "========================================================================"
echo "  Dasfolio Share Worker deployed!"
echo "  Copy this ADMIN_TOKEN into Dasfolio Settings -> 외부 링크 공유 (saved in macOS Keychain):"
echo ""
echo "    ADMIN_TOKEN: $ADMIN_TOKEN"
echo ""
echo "  (This token is NOT saved to disk or git. Clear your terminal history if needed.)"
echo "========================================================================"
