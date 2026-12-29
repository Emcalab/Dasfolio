import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runScheduledGc } from "../src/gc";

const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123456789abcdef";

function makeFakeJpeg(size = 1024): Uint8Array {
  const buf = new Uint8Array(size);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[size - 2] = 0xff;
  buf[size - 1] = 0xd9;
  return buf;
}

function makeFakeDftpPack(entries: Uint8Array[]): Uint8Array {
  let total = 8;
  for (const e of entries) total += 4 + e.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  // "DFTP01"
  out.set([0x44, 0x46, 0x54, 0x50, 0x30, 0x31], 0);
  view.setUint16(6, entries.length, true);
  let off = 8;
  for (const e of entries) {
    view.setUint32(off, e.byteLength, true);
    off += 4;
    out.set(e, off);
    off += e.byteLength;
  }
  return out;
}

function makeFakeWebp(size = 64): Uint8Array {
  const buf = new Uint8Array(size);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  return buf;
}

async function adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${ADMIN_TOKEN}`);
  return SELF.fetch(`https://share.example.test${path}`, { ...init, headers });
}

async function createAndPublishShare(opts: {
  title?: string;
  pin?: string | null;
  allow_download?: boolean;
  ttl_hours?: number;
  mediaBytes?: number;
}) {
  const jpeg = makeFakeJpeg(opts.mediaBytes ?? 2048);
  const pack = makeFakeDftpPack([makeFakeWebp(128)]);
  const declaredBytes = jpeg.byteLength + pack.byteLength;

  const createRes = await adminFetch("/admin/v1/shares", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: opts.title ?? "테스트 공유",
      ttl_hours: opts.ttl_hours ?? 72,
      allow_download: opts.allow_download ?? true,
      show_captured_date: false,
      pin: opts.pin ?? null,
      declared_bytes: declaredBytes,
      item_count: 1,
    }),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { share_id: string; internal_id: string };

  const putPack = await adminFetch(
    `/admin/v1/shares/${created.share_id}/objects/pack/pack_000`,
    {
      method: "PUT",
      headers: { "Content-Length": String(pack.byteLength) },
      body: pack,
    }
  );
  expect(putPack.status).toBe(200);

  const putMedia = await adminFetch(
    `/admin/v1/shares/${created.share_id}/objects/media/0001`,
    {
      method: "PUT",
      headers: { "Content-Length": String(jpeg.byteLength) },
      body: jpeg,
    }
  );
  expect(putMedia.status).toBe(200);

  const finRes = await adminFetch(`/admin/v1/shares/${created.share_id}/finalize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      packs: ["pack_000"],
      items: [
        {
          id: "0001",
          media_type: "photo",
          display_name: "photo_0001.jpg",
          width: 1200,
          height: 800,
          captured_date: null,
          pack_id: "pack_000",
          pack_index: 0,
          media_bytes: jpeg.byteLength,
        },
      ],
    }),
  });
  expect(finRes.status).toBe(200);
  return { shareId: created.share_id, jpeg, pack };
}

describe("Dasfolio Share Worker Security & Invariants", () => {
  it("rejects unauthorized admin calls and reports health when authorized", async () => {
    const unauth = await SELF.fetch("https://share.example.test/admin/v1/health");
    expect(unauth.status).toBe(401);

    const wrong = await SELF.fetch("https://share.example.test/admin/v1/health", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrong.status).toBe(401);

    const ok = await adminFetch("/admin/v1/health");
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { status: string; usage: { limits: { max_total_bytes: number } } };
    expect(body.status).toBe("ok");
    expect(body.usage.limits.max_total_bytes).toBe(3_000_000_000);
  });

  it("enforces magic-byte validation and rejects non-JPEG/non-DFTP uploads", async () => {
    const createRes = await adminFetch("/admin/v1/shares", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Magic Check",
        ttl_hours: 24,
        declared_bytes: 1024,
        item_count: 1,
      }),
    });
    const { share_id } = (await createRes.json()) as { share_id: string };

    const svgPayload = new TextEncoder().encode("<svg onload=alert(1)></svg>");
    const badMedia = await adminFetch(`/admin/v1/shares/${share_id}/objects/media/0001`, {
      method: "PUT",
      headers: { "Content-Length": String(svgPayload.byteLength) },
      body: svgPayload,
    });
    expect(badMedia.status).toBe(400);

    const badPack = await adminFetch(`/admin/v1/shares/${share_id}/objects/pack/pack_000`, {
      method: "PUT",
      headers: { "Content-Length": String(svgPayload.byteLength) },
      body: svgPayload,
    });
    expect(badPack.status).toBe(400);

    await adminFetch(`/admin/v1/shares/${share_id}`, { method: "DELETE" });
  });

  it("serves neutral OG HTML without leaking title, enforces sandbox CSP on binaries, and revokes immediately without resurrection", async () => {
    const { shareId } = await createAndPublishShare({
      title: "Secret Family Jeju Trip",
      pin: null,
      allow_download: true,
    });

    // HTML shell must NOT contain the secret album title (KakaoTalk scrap bot safety)
    const htmlRes = await SELF.fetch(`https://share.example.test/s/${shareId}`);
    expect(htmlRes.status).toBe(200);
    const htmlText = await htmlRes.text();
    expect(htmlText).not.toContain("Secret Family Jeju Trip");
    expect(htmlText).toContain("비공개 사진첩 · Dasfolio");
    expect(htmlRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(htmlRes.headers.get("CDN-Cache-Control")).toBe("no-store");

    // Manifest & binary endpoints carry sandbox CSP
    const manRes = await SELF.fetch(`https://share.example.test/s/${shareId}/manifest`);
    expect(manRes.status).toBe(200);
    expect(manRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    const man = (await manRes.json()) as { title: string; items: { id: string }[] };
    expect(man.title).toBe("Secret Family Jeju Trip");
    expect(man.items).toHaveLength(1);

    const mediaRes = await SELF.fetch(`https://share.example.test/s/${shareId}/media/0001`);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(mediaRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // Idempotent finalize retry returns 200 already_active
    const finRetry = await adminFetch(`/admin/v1/shares/${shareId}/finalize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packs: ["pack_000"],
        items: [
          {
            id: "0001",
            media_type: "photo",
            display_name: "photo_0001.jpg",
            width: 1200,
            height: 800,
            captured_date: null,
            pack_id: "pack_000",
            pack_index: 0,
            media_bytes: 2048,
          },
        ],
      }),
    });
    expect(finRetry.status).toBe(200);

    // Revoke immediately blocks all access
    const delRes = await adminFetch(`/admin/v1/shares/${shareId}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    const afterHtml = await SELF.fetch(`https://share.example.test/s/${shareId}`);
    expect(afterHtml.status).toBe(404);
    const afterMedia = await SELF.fetch(`https://share.example.test/s/${shareId}/media/0001`);
    expect(afterMedia.status).toBe(404);

    // Finalize after revoke must NEVER resurrect the share
    const resurrect = await adminFetch(`/admin/v1/shares/${shareId}/finalize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packs: ["pack_000"], items: [] }),
    });
    expect(resurrect.status).toBe(409);
  });

  it("enforces PIN unlock with __Host- cookie, invalidates old cookie on PIN reset, and supports short-lived dl_tok", async () => {
    const { shareId } = await createAndPublishShare({
      title: "PIN Protected",
      pin: "123456",
      allow_download: true,
    });

    // Blocked without cookie
    const blocked = await SELF.fetch(`https://share.example.test/s/${shareId}/manifest`);
    expect(blocked.status).toBe(401);

    // Cross-origin unlock CSRF blocked
    const csrfUnlock = await SELF.fetch(`https://share.example.test/s/${shareId}/unlock`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example.com",
      },
      body: JSON.stringify({ pin: "123456" }),
    });
    expect(csrfUnlock.status).toBe(403);

    // Wrong PIN returns 401
    const wrongPin = await SELF.fetch(`https://share.example.test/s/${shareId}/unlock`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://share.example.test",
      },
      body: JSON.stringify({ pin: "999999" }),
    });
    expect(wrongPin.status).toBe(401);

    // Valid PIN issues __Host- signed cookie
    const unlockOk = await SELF.fetch(`https://share.example.test/s/${shareId}/unlock`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://share.example.test",
      },
      body: JSON.stringify({ pin: "123456" }),
    });
    expect(unlockOk.status).toBe(200);
    const setCookie = unlockOk.headers.get("Set-Cookie") || "";
    expect(setCookie).toContain(`__Host-dfshare_${shareId.slice(0, 12)}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Path=/");
    const cookiePair = setCookie.split(";")[0];

    // Cookie unlocks manifest and download-token
    const manOk = await SELF.fetch(`https://share.example.test/s/${shareId}/manifest`, {
      headers: { Cookie: cookiePair },
    });
    expect(manOk.status).toBe(200);

    const tokRes = await SELF.fetch(`https://share.example.test/s/${shareId}/download-token/0001`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://share.example.test",
      },
    });
    expect(tokRes.status).toBe(200);
    const { token } = (await tokRes.json()) as { token: string };

    // Download succeeds with dl_tok EVEN WITHOUT COOKIE (Android DownloadManager)
    const dlRes = await SELF.fetch(
      `https://share.example.test/s/${shareId}/download/0001?dl_tok=${encodeURIComponent(token)}`
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("Content-Disposition")).toContain("attachment;");

    // Resetting PIN increments pin_version -> old cookie & old dl_tok immediately fail!
    const resetRes = await adminFetch(`/admin/v1/shares/${shareId}/pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "654321" }),
    });
    expect(resetRes.status).toBe(200);

    const staleCookie = await SELF.fetch(`https://share.example.test/s/${shareId}/manifest`, {
      headers: { Cookie: cookiePair },
    });
    expect(staleCookie.status).toBe(401);

    const staleDlTok = await SELF.fetch(
      `https://share.example.test/s/${shareId}/download/0001?dl_tok=${encodeURIComponent(token)}`
    );
    expect(staleDlTok.status).toBe(401);

    await adminFetch(`/admin/v1/shares/${shareId}`, { method: "DELETE" });
  });

  it("enforces atomic quota limits and runs scheduled GC cleanly", async () => {
    // Reject share exceeding single-share 500 MB cap
    const tooBig = await adminFetch("/admin/v1/shares", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Too Big",
        ttl_hours: 24,
        declared_bytes: 600_000_000,
        item_count: 10,
      }),
    });
    expect(tooBig.status).toBe(400);

    // Reject 4-digit PIN (minimum 6 chars)
    const weakPin = await adminFetch("/admin/v1/shares", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Weak Pin",
        ttl_hours: 24,
        declared_bytes: 4096,
        item_count: 1,
        pin: "1234",
      }),
    });
    expect(weakPin.status).toBe(400);

    const gcRes = await runScheduledGc(env as never);
    expect(gcRes.claimed).toBeGreaterThanOrEqual(0);
  });
});
