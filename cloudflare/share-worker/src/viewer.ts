import { GALLERY_CSS, GALLERY_JS, getNeutralOgPng } from "./assets";
import {
  buildSetSessionCookieHeader,
  createDownloadToken,
  createSessionCookieValue,
  isSameOriginPost,
  isValidItemId,
  isValidPackId,
  isValidPin,
  isValidShareId,
  verifyDownloadToken,
  verifyPin,
  verifySessionCookie,
} from "./auth";
import type { PublicShareManifest, ShareRecord, ShareWorkerEnv } from "./types";
import { COORDINATOR_NAME, MAX_UNLOCK_BODY_BYTES } from "./types";

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow, noarchive, noimageindex",
  "Cache-Control": "private, no-store",
  "CDN-Cache-Control": "no-store",
};

const BINARY_CSP = "sandbox; default-src 'none'";
const HTML_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

function htmlShell(shareId: string, state: "active" | "pin" | "not_found", status: number): Response {
  const safeId = shareId.replace(/[^A-Za-z0-9_-]/g, "");
  const html = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow, noarchive, noimageindex" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="비공개 사진첩 · Dasfolio" />
  <meta property="og:description" content="만료 기한이 있는 비공개 사진 공유 링크입니다." />
  <meta property="og:image" content="/assets/og-default.png" />
  <title>Dasfolio 공유 사진첩</title>
  <link rel="stylesheet" href="/assets/app.css" />
</head>
<body>
  <div id="app" data-share-id="${safeId}" data-state="${state}"></div>
  <script src="/assets/app.js" defer></script>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": HTML_CSP,
    },
  });
}

function apiJson(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Security-Policy": BINARY_CSP,
      ...extraHeaders,
    },
  });
}

export function handleStaticAsset(path: string): Response | null {
  if (path === "/assets/app.css") {
    return new Response(GALLERY_CSS, {
      status: 200,
      headers: {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  if (path === "/assets/app.js") {
    return new Response(GALLERY_JS, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  if (path === "/assets/og-default.png") {
    return new Response(getNeutralOgPng(), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  return null;
}

async function getActiveShareOrNull(
  env: ShareWorkerEnv,
  shareId: string
): Promise<ShareRecord | null> {
  const coordinator = env.SHARE_COORDINATOR.getByName(COORDINATOR_NAME);
  const rec = await coordinator.getShare(shareId);
  if (!rec || rec.status !== "active") return null;
  if (Date.parse(rec.expires_at) <= Date.now()) return null;
  return rec;
}

async function requireShareAccess(
  request: Request,
  env: ShareWorkerEnv,
  share: ShareRecord
): Promise<boolean> {
  if (!share.pin_required) return true;
  return verifySessionCookie(request, env, share.share_id, share.pin_version);
}

export async function handlePublicRequest(
  request: Request,
  env: ShareWorkerEnv,
  url: URL
): Promise<Response> {
  const asset = handleStaticAsset(url.pathname);
  if (asset) return asset;

  const match = url.pathname.match(/^\/s\/([A-Za-z0-9_-]+)(?:\/(.*))?$/);
  if (!match) {
    return htmlShell("", "not_found", 404);
  }

  const shareId = match[1];
  const rest = match[2] || "";
  if (!isValidShareId(shareId)) {
    return rest ? apiJson({ error: "not_found" }, 404) : htmlShell("", "not_found", 404);
  }

  // GET /s/:shareId (HTML shell — never leaks title or photos before unlock)
  if (request.method === "GET" && rest === "") {
    const share = await getActiveShareOrNull(env, shareId);
    if (!share) return htmlShell("", "not_found", 404);

    if (share.pin_required) {
      const authed = await verifySessionCookie(request, env, share.share_id, share.pin_version);
      return htmlShell(shareId, authed ? "active" : "pin", 200);
    }
    return htmlShell(shareId, "active", 200);
  }

  // POST /s/:shareId/unlock
  if (request.method === "POST" && rest === "unlock") {
    if (!isSameOriginPost(request)) {
      return apiJson({ error: "forbidden_origin" }, 403);
    }
    const ct = request.headers.get("Content-Type") || "";
    if (!ct.toLowerCase().includes("application/json")) {
      return apiJson({ error: "invalid_content_type" }, 415);
    }

    const share = await getActiveShareOrNull(env, shareId);
    if (!share) return apiJson({ error: "not_found" }, 404);
    if (!share.pin_required || !share.pin_salt || !share.pin_hash) {
      return apiJson({ ok: true });
    }

    // Layer 1: Free PoP-level rate limiter before touching DO
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (env.PIN_RATE_LIMITER) {
      const rl = await env.PIN_RATE_LIMITER.limit({ key: `${ip}:${shareId.slice(0, 12)}` });
      if (!rl.success) {
        return apiJson({ error: "rate_limited", retry_after_sec: 60 }, 429, {
          "Retry-After": "60",
        });
      }
    }

    // Read bounded unlock body (<= 1 KiB)
    const rawText = await request.text();
    if (rawText.length > MAX_UNLOCK_BODY_BYTES) {
      return apiJson({ error: "payload_too_large" }, 413);
    }
    let pin = "";
    try {
      const parsed = JSON.parse(rawText) as { pin?: unknown };
      pin = typeof parsed.pin === "string" ? parsed.pin.trim() : "";
    } catch {
      return apiJson({ error: "invalid_json" }, 400);
    }
    if (!isValidPin(pin)) {
      return apiJson({ error: "invalid_pin" }, 401);
    }

    // Layer 2: Atomically reserve PIN attempt in ShareCoordinatorDO BEFORE verification
    const coordinator = env.SHARE_COORDINATOR.getByName(COORDINATOR_NAME);
    const gate = await coordinator.reservePinAttempt(shareId);
    if (!gate.allowed || !gate.pin_salt || !gate.pin_hash || !gate.pin_version) {
      if (gate.permanently_locked) {
        return apiJson({ error: "share_locked" }, 423);
      }
      if (gate.locked) {
        return apiJson({ error: "rate_limited", retry_after_sec: gate.retry_after_sec }, 429, {
          "Retry-After": String(gate.retry_after_sec),
        });
      }
      return apiJson({ error: "not_found" }, 404);
    }

    const matched = await verifyPin(
      env,
      shareId,
      gate.pin_version,
      gate.pin_salt,
      gate.pin_hash,
      pin
    );
    if (!matched) {
      if (gate.permanently_locked) return apiJson({ error: "share_locked" }, 423);
      if (gate.locked) {
        return apiJson(
          { error: "rate_limited", retry_after_sec: gate.retry_after_sec },
          429,
          { "Retry-After": String(gate.retry_after_sec) }
        );
      }
      return apiJson({ error: "invalid_pin" }, 401);
    }

    const completed = await coordinator.completePinSuccess(shareId, gate.pin_version);
    if (!completed.ok) {
      if (completed.permanently_locked) return apiJson({ error: "share_locked" }, 423);
      return apiJson({ error: "invalid_pin" }, 401);
    }

    const cookie = await createSessionCookieValue(
      env,
      shareId,
      gate.pin_version,
      Date.parse(gate.expires_at || share.expires_at)
    );
    return apiJson({ ok: true }, 200, {
      "Set-Cookie": buildSetSessionCookieHeader(shareId, cookie.value, cookie.maxAgeSec),
    });
  }

  // All remaining endpoints require active share
  const share = await getActiveShareOrNull(env, shareId);
  if (!share) return apiJson({ error: "not_found" }, 404);

  // GET /s/:shareId/manifest
  if (request.method === "GET" && rest === "manifest") {
    if (!(await requireShareAccess(request, env, share))) {
      return apiJson({ error: "pin_required" }, 401);
    }
    const obj = await env.SHARES_BUCKET.get(`shares/${shareId}/${share.generation}/items.json`);
    if (!obj) return apiJson({ error: "not_found" }, 404);
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Security-Policy": BINARY_CSP,
      },
    });
  }

  // GET /s/:shareId/pack/:packId
  const packMatch = rest.match(/^pack\/([A-Za-z0-9_-]+)$/);
  if (request.method === "GET" && packMatch) {
    if (!(await requireShareAccess(request, env, share))) {
      return apiJson({ error: "pin_required" }, 401);
    }
    const packId = packMatch[1];
    if (!isValidPackId(packId)) return apiJson({ error: "not_found" }, 404);

    const obj = await env.SHARES_BUCKET.get(
      `shares/${shareId}/${share.generation}/packs/${packId}.bin`
    );
    if (!obj) return apiJson({ error: "not_found" }, 404);
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(obj.size),
        "Content-Security-Policy": BINARY_CSP,
      },
    });
  }

  // GET /s/:shareId/media/:itemId
  const mediaMatch = rest.match(/^media\/([0-9]{4})$/);
  if ((request.method === "GET" || request.method === "HEAD") && mediaMatch) {
    if (!(await requireShareAccess(request, env, share))) {
      return apiJson({ error: "pin_required" }, 401);
    }
    const itemId = mediaMatch[1];
    if (!isValidItemId(itemId)) return apiJson({ error: "not_found" }, 404);

    const key = `shares/${shareId}/${share.generation}/media/${itemId}.jpg`;
    if (request.method === "HEAD") {
      const head = await env.SHARES_BUCKET.head(key);
      if (!head) return apiJson({ error: "not_found" }, 404);
      return new Response(null, {
        status: 200,
        headers: {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "image/jpeg",
          "Content-Length": String(head.size),
          "Content-Security-Policy": BINARY_CSP,
        },
      });
    }

    const obj = await env.SHARES_BUCKET.get(key);
    if (!obj) return apiJson({ error: "not_found" }, 404);
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "image/jpeg",
        "Content-Length": String(obj.size),
        "Content-Security-Policy": BINARY_CSP,
      },
    });
  }

  // POST /s/:shareId/download-token/:itemId (short-lived 90s token for Android DownloadManager)
  const dlTokMatch = rest.match(/^download-token\/([0-9]{4})$/);
  if (request.method === "POST" && dlTokMatch) {
    if (!share.allow_download) return apiJson({ error: "download_disabled" }, 403);
    if (!isSameOriginPost(request)) return apiJson({ error: "forbidden_origin" }, 403);
    if (!(await requireShareAccess(request, env, share))) {
      return apiJson({ error: "pin_required" }, 401);
    }
    const itemId = dlTokMatch[1];
    if (!isValidItemId(itemId)) return apiJson({ error: "not_found" }, 404);
    const token = await createDownloadToken(env, shareId, itemId, share.pin_version);
    return apiJson({ token });
  }

  // GET /s/:shareId/download/:itemId
  const dlMatch = rest.match(/^download\/([0-9]{4})$/);
  if (request.method === "GET" && dlMatch) {
    if (!share.allow_download) return apiJson({ error: "download_disabled" }, 403);
    const itemId = dlMatch[1];
    if (!isValidItemId(itemId)) return apiJson({ error: "not_found" }, 404);

    let allowed = await requireShareAccess(request, env, share);
    if (!allowed) {
      const dlTok = url.searchParams.get("dl_tok") || "";
      if (dlTok) {
        allowed = await verifyDownloadToken(env, dlTok, shareId, itemId, share.pin_version);
      }
    }
    if (!allowed) return apiJson({ error: "pin_required" }, 401);

    // Verify item exists in published manifest
    const manObj = await env.SHARES_BUCKET.get(`shares/${shareId}/${share.generation}/items.json`);
    if (!manObj) return apiJson({ error: "not_found" }, 404);
    const manifest = (await manObj.json()) as PublicShareManifest;
    const item = manifest.items.find((it) => it.id === itemId);
    if (!item) return apiJson({ error: "not_found" }, 404);

    const obj = await env.SHARES_BUCKET.get(
      `shares/${shareId}/${share.generation}/media/${itemId}.jpg`
    );
    if (!obj) return apiJson({ error: "not_found" }, 404);
    const safeFile = `photo_${itemId}.jpg`;
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(obj.size),
        "Content-Disposition": `attachment; filename="${safeFile}"; filename*=UTF-8''${encodeURIComponent(safeFile)}`,
        "Content-Security-Policy": BINARY_CSP,
      },
    });
  }

  return apiJson({ error: "not_found" }, 404);
}
