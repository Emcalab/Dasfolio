import {
  generateRandomHex,
  generateShareId,
  hasDftpMagic,
  hasJpegMagic,
  hashPin,
  isValidItemId,
  isValidPackId,
  isValidPin,
  isValidShareId,
  verifyAdminRequest,
} from "./auth";
import { deleteShareObjectsBounded } from "./gc";
import type { PublicShareItem, PublicShareManifest, ShareWorkerEnv } from "./types";
import {
  COORDINATOR_NAME,
  MAX_JSON_BODY_BYTES,
  MAX_MEDIA_BYTES,
  MAX_PACK_BYTES,
  getQuotaLimits,
} from "./types";

function adminJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "CDN-Cache-Control": "no-store",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

async function readBoundedJson<T>(request: Request, maxBytes: number): Promise<T | null> {
  const clHeader = request.headers.get("Content-Length");
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (!Number.isFinite(cl) || cl < 0 || cl > maxBytes) return null;
  }
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(merged)) as T;
  } catch {
    return null;
  }
}

interface CreateShareBody {
  title?: string;
  ttl_hours?: number;
  allow_download?: boolean;
  show_captured_date?: boolean;
  pin?: string | null;
  declared_bytes?: number;
  item_count?: number;
}

interface FinalizeShareBody {
  items?: PublicShareItem[];
  packs?: string[];
}

interface ResetPinBody {
  pin?: string | null;
}

export async function handleAdminRequest(
  request: Request,
  env: ShareWorkerEnv,
  url: URL
): Promise<Response> {
  if (!(await verifyAdminRequest(request, env))) {
    return adminJson({ error: "unauthorized" }, 401);
  }

  const coordinator = env.SHARE_COORDINATOR.getByName(COORDINATOR_NAME);
  const path = url.pathname;
  const method = request.method;

  // GET /admin/v1/health
  if (method === "GET" && path === "/admin/v1/health") {
    const usage = await coordinator.getUsageSummary();
    return adminJson({
      status: "ok",
      version: "1.0.0",
      usage,
    });
  }

  // GET /admin/v1/shares
  if (method === "GET" && path === "/admin/v1/shares") {
    const { shares, usage } = await coordinator.listShares();
    return adminJson({
      shares: shares.map((s) => ({
        internal_id: s.internal_id,
        share_id: s.share_id,
        status: s.status,
        title: s.title,
        created_at: s.created_at,
        expires_at: s.expires_at,
        allow_download: s.allow_download,
        show_captured_date: s.show_captured_date,
        pin_required: s.pin_required,
        pin_version: s.pin_version,
        pin_locked: s.pin_fail_count >= 15,
        declared_bytes: s.declared_bytes,
        committed_bytes: s.committed_bytes,
        item_count: s.item_count,
      })),
      usage,
    });
  }

  // POST /admin/v1/shares
  if (method === "POST" && path === "/admin/v1/shares") {
    const body = await readBoundedJson<CreateShareBody>(request, MAX_JSON_BODY_BYTES);
    if (!body) return adminJson({ error: "invalid_json" }, 400);

    const limits = getQuotaLimits(env);
    const title = (typeof body.title === "string" ? body.title.trim() : "") || "공유 사진첩";
    if (title.length > 100) return adminJson({ error: "title_too_long" }, 400);

    const ttlHours = Number(body.ttl_hours ?? 72);
    if (
      !Number.isFinite(ttlHours) ||
      ttlHours < 1 ||
      ttlHours > limits.max_ttl_days * 24
    ) {
      return adminJson({ error: "invalid_ttl_hours" }, 400);
    }

    const declaredBytes = Math.floor(Number(body.declared_bytes ?? 0));
    const itemCount = Math.floor(Number(body.item_count ?? 0));
    if (
      !Number.isFinite(declaredBytes) ||
      declaredBytes <= 0 ||
      declaredBytes > limits.max_share_bytes ||
      !Number.isFinite(itemCount) ||
      itemCount <= 0 ||
      itemCount > limits.max_items_per_share
    ) {
      return adminJson({ error: "invalid_share_limits", limits }, 400);
    }

    const shareId = generateShareId();
    const internalId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();

    let pinRequired = false;
    let pinSalt: string | null = null;
    let pinHash: string | null = null;
    if (typeof body.pin === "string" && body.pin.length > 0) {
      if (!isValidPin(body.pin)) {
        return adminJson({ error: "invalid_pin_format" }, 400);
      }
      pinRequired = true;
      pinSalt = generateRandomHex(16);
      pinHash = await hashPin(env, shareId, 1, pinSalt, body.pin);
    }

    const created = await coordinator.createShare({
      internal_id: internalId,
      share_id: shareId,
      title,
      expires_at: expiresAt,
      allow_download: body.allow_download !== false,
      show_captured_date: body.show_captured_date === true,
      pin_required: pinRequired,
      pin_salt: pinSalt,
      pin_hash: pinHash,
      declared_bytes: declaredBytes,
      item_count: itemCount,
    });

    if (!created.ok || !created.record) {
      const status =
        created.code === "QUOTA_BYTES_EXCEEDED" || created.code === "QUOTA_SHARES_EXCEEDED"
          ? 507
          : 400;
      return adminJson({ error: created.code || "create_failed", usage: created.usage }, status);
    }

    console.log(
      JSON.stringify({
        event: "share_reserved",
        internal_id: internalId,
        declared_bytes: declaredBytes,
        item_count: itemCount,
        pin_required: pinRequired,
      })
    );

    return adminJson(
      {
        internal_id: created.record.internal_id,
        share_id: created.record.share_id,
        generation: created.record.generation,
        status: created.record.status,
        expires_at: created.record.expires_at,
        share_url: `${url.origin}/s/${created.record.share_id}`,
        usage: created.usage,
      },
      201
    );
  }

  // Match /admin/v1/shares/:shareId...
  const shareMatch = path.match(/^\/admin\/v1\/shares\/([A-Za-z0-9_-]+)(?:\/(.*))?$/);
  if (!shareMatch) {
    return adminJson({ error: "not_found" }, 404);
  }
  const shareId = shareMatch[1];
  const rest = shareMatch[2] || "";
  if (!isValidShareId(shareId)) {
    return adminJson({ error: "invalid_share_id" }, 400);
  }

  // GET /admin/v1/shares/:shareId (used for UNKNOWN_COMMIT recovery)
  if (method === "GET" && rest === "") {
    const rec = await coordinator.getShare(shareId);
    if (!rec || rec.status === "deleted") {
      return adminJson({ error: "not_found" }, 404);
    }
    return adminJson({
      internal_id: rec.internal_id,
      share_id: rec.share_id,
      status: rec.status,
      title: rec.title,
      created_at: rec.created_at,
      expires_at: rec.expires_at,
      allow_download: rec.allow_download,
      show_captured_date: rec.show_captured_date,
      pin_required: rec.pin_required,
      pin_version: rec.pin_version,
      pin_locked: rec.pin_fail_count >= 15,
      declared_bytes: rec.declared_bytes,
      committed_bytes: rec.committed_bytes,
      item_count: rec.item_count,
      share_url: `${url.origin}/s/${rec.share_id}`,
    });
  }

  // PUT /admin/v1/shares/:shareId/objects/:kind/:objectId
  const objMatch = rest.match(/^objects\/(pack|media)\/([A-Za-z0-9_-]+)$/);
  if (method === "PUT" && objMatch) {
    const kind = objMatch[1] as "pack" | "media";
    const objectId = objMatch[2];
    if (kind === "pack" && !isValidPackId(objectId)) {
      return adminJson({ error: "invalid_pack_id" }, 400);
    }
    if (kind === "media" && !isValidItemId(objectId)) {
      return adminJson({ error: "invalid_item_id" }, 400);
    }

    const clHeader = request.headers.get("Content-Length");
    if (!clHeader) {
      return adminJson({ error: "content_length_required" }, 411);
    }
    const contentLength = Number(clHeader);
    const maxLen = kind === "pack" ? MAX_PACK_BYTES : MAX_MEDIA_BYTES;
    if (!Number.isInteger(contentLength) || contentLength <= 12 || contentLength > maxLen) {
      return adminJson({ error: "invalid_content_length", max_bytes: maxLen }, 413);
    }

    const relativeKey = kind === "pack" ? `packs/${objectId}.bin` : `media/${objectId}.jpg`;
    const authz = await coordinator.authorizeUploadObject(shareId, relativeKey, contentLength);
    if (!authz.ok || !authz.generation) {
      const status =
        authz.reason === "DECLARED_BYTES_EXCEEDED"
          ? 413
          : authz.reason === "NOT_FOUND"
            ? 404
            : 409;
      return adminJson({ error: authz.reason || "upload_rejected" }, status);
    }

    const reader = request.body?.getReader();
    if (!reader) return adminJson({ error: "empty_body" }, 400);

    // Peek initial bytes to verify magic header before touching R2
    const headChunks: Uint8Array[] = [];
    let headLen = 0;
    try {
      while (headLen < 12) {
        const { done, value } = await reader.read();
        if (done) break;
        headChunks.push(value);
        headLen += value.byteLength;
      }
    } catch {
      return adminJson({ error: "body_read_error" }, 400);
    }

    const head = new Uint8Array(headLen);
    let pos = 0;
    for (const c of headChunks) {
      head.set(c, pos);
      pos += c.byteLength;
    }

    const validMagic = kind === "pack" ? hasDftpMagic(head) : hasJpegMagic(head);
    if (!validMagic) {
      await reader.cancel();
      return adminJson({ error: "invalid_magic_bytes" }, 400);
    }

    const r2Key = `shares/${shareId}/${authz.generation}/${relativeKey}`;
    const contentType = kind === "pack" ? "application/octet-stream" : "image/jpeg";
    const fixed = new FixedLengthStream(contentLength);

    const pump = (async () => {
      const writer = fixed.writable.getWriter();
      try {
        await writer.write(head);
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          await writer.write(value);
        }
        await writer.close();
      } catch (err) {
        await writer.abort(err);
        throw err;
      }
    })();

    // Immutable conditional write: prevents a late/retried PUT from overwriting an already-published object
    const putPromise = env.SHARES_BUCKET.put(r2Key, fixed.readable, {
      httpMetadata: { contentType },
      onlyIf: { etagDoesNotMatch: "*" },
    });

    let putObj: R2Object | null = null;
    try {
      const [, obj] = await Promise.all([pump, putPromise]);
      putObj = obj;
    } catch {
      return adminJson({ error: "stream_length_mismatch" }, 400);
    }

    // If putObj === null, the immutable key already existed in R2 (idempotent retry)
    const createdFreshObject = putObj !== null;
    const actualSize = putObj?.size ?? contentLength;
    const recorded = await coordinator.recordUploadedObject(
      shareId,
      authz.generation,
      relativeKey,
      actualSize
    );
    if (!recorded.ok) {
      // Only delete if THIS request created a new orphan AND the share is NOT active/published
      if (createdFreshObject && recorded.delete_orphan) {
        await env.SHARES_BUCKET.delete(r2Key);
      }
      return adminJson({ error: "share_no_longer_uploading" }, 409);
    }

    return adminJson({ ok: true, key: relativeKey, size: actualSize });
  }

  // POST /admin/v1/shares/:shareId/finalize
  if (method === "POST" && rest === "finalize") {
    const body = await readBoundedJson<FinalizeShareBody>(request, MAX_JSON_BODY_BYTES);
    if (!body || !Array.isArray(body.items) || !Array.isArray(body.packs)) {
      return adminJson({ error: "invalid_manifest_payload" }, 400);
    }

    const rec = await coordinator.getShare(shareId);
    if (!rec) return adminJson({ error: "not_found" }, 404);

    // Idempotent retry if already active
    if (rec.status === "active") {
      return adminJson({
        ok: true,
        already_active: true,
        share_id: rec.share_id,
        status: rec.status,
        expires_at: rec.expires_at,
        committed_bytes: rec.committed_bytes,
        share_url: `${url.origin}/s/${rec.share_id}`,
      });
    }
    if (rec.status !== "uploading") {
      return adminJson({ error: `invalid_state:${rec.status}` }, 409);
    }
    if (body.items.length === 0 || body.items.length !== rec.item_count) {
      return adminJson({ error: "item_count_mismatch" }, 400);
    }

    const packSet = new Set<string>();
    const expectedKeys: string[] = [];
    for (const p of body.packs) {
      if (typeof p !== "string" || !isValidPackId(p) || packSet.has(p)) {
        return adminJson({ error: "invalid_pack_list" }, 400);
      }
      packSet.add(p);
      expectedKeys.push(`packs/${p}.bin`);
    }

    const sanitizedItems: PublicShareItem[] = [];
    const seenIds = new Set<string>();
    for (const item of body.items) {
      if (
        !item ||
        !isValidItemId(item.id) ||
        seenIds.has(item.id) ||
        item.media_type !== "photo" ||
        !packSet.has(item.pack_id) ||
        !Number.isInteger(item.pack_index) ||
        item.pack_index < 0 ||
        !Number.isInteger(item.width) ||
        item.width <= 0 ||
        !Number.isInteger(item.height) ||
        item.height <= 0 ||
        !Number.isInteger(item.media_bytes) ||
        item.media_bytes <= 0
      ) {
        return adminJson({ error: "invalid_item_entry" }, 400);
      }
      seenIds.add(item.id);
      const safeName = `photo_${item.id}.jpg`;
      const capturedDate =
        rec.show_captured_date &&
        typeof item.captured_date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(item.captured_date)
          ? item.captured_date
          : null;
      sanitizedItems.push({
        id: item.id,
        media_type: "photo",
        display_name: safeName,
        width: item.width,
        height: item.height,
        captured_date: capturedDate,
        pack_id: item.pack_id,
        pack_index: item.pack_index,
        media_bytes: item.media_bytes,
      });
      expectedKeys.push(`media/${item.id}.jpg`);
    }

    const manifest: PublicShareManifest = {
      schema_version: 1,
      title: rec.title,
      expires_at: rec.expires_at,
      allow_download: rec.allow_download,
      show_captured_date: rec.show_captured_date,
      item_count: sanitizedItems.length,
      packs: body.packs,
      items: sanitizedItems,
    };

    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const manifestKey = `shares/${shareId}/${rec.generation}/items.json`;
    await env.SHARES_BUCKET.put(manifestKey, manifestBytes, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });

    const fin = await coordinator.finalizeShare(shareId, expectedKeys);
    if (!fin.ok || !fin.record) {
      return adminJson({ error: fin.reason || "finalize_failed" }, 409);
    }

    console.log(
      JSON.stringify({
        event: "share_published",
        internal_id: fin.record.internal_id,
        committed_bytes: fin.record.committed_bytes,
        item_count: fin.record.item_count,
      })
    );

    return adminJson({
      ok: true,
      already_active: fin.already_active === true,
      internal_id: fin.record.internal_id,
      share_id: fin.record.share_id,
      status: fin.record.status,
      expires_at: fin.record.expires_at,
      committed_bytes: fin.record.committed_bytes,
      share_url: `${url.origin}/s/${fin.record.share_id}`,
    });
  }

  // POST /admin/v1/shares/:shareId/pin (PIN reset / unlock lockout + increment pin_version)
  if (method === "POST" && rest === "pin") {
    const body = await readBoundedJson<ResetPinBody>(request, MAX_JSON_BODY_BYTES);
    if (!body) return adminJson({ error: "invalid_json" }, 400);

    const rec = await coordinator.getShare(shareId);
    if (!rec) return adminJson({ error: "not_found" }, 404);
    if (rec.status !== "active") return adminJson({ error: `invalid_state:${rec.status}` }, 409);

    const nextVer = rec.pin_version + 1;
    let pinRequired = false;
    let pinSalt: string | null = null;
    let pinHash: string | null = null;
    if (typeof body.pin === "string" && body.pin.length > 0) {
      if (!isValidPin(body.pin)) return adminJson({ error: "invalid_pin_format" }, 400);
      pinRequired = true;
      pinSalt = generateRandomHex(16);
      pinHash = await hashPin(env, shareId, nextVer, pinSalt, body.pin);
    }

    const updated = await coordinator.resetPin(shareId, pinRequired, pinSalt, pinHash);
    if (!updated.ok || !updated.record) {
      return adminJson({ error: updated.reason || "pin_reset_failed" }, 409);
    }
    return adminJson({
      ok: true,
      pin_required: updated.record.pin_required,
      pin_version: updated.record.pin_version,
    });
  }

  // DELETE /admin/v1/shares/:shareId (immediate revoke + bounded cleanup)
  if (method === "DELETE" && rest === "") {
    const revoked = await coordinator.revokeShare(shareId);
    if (!revoked.ok || !revoked.record) {
      return adminJson({ error: "not_found" }, 404);
    }
    const cleaned = await deleteShareObjectsBounded(env, shareId, 1000);
    if (cleaned.fully_empty) {
      await coordinator.markDeleted(shareId);
    }
    console.log(
      JSON.stringify({
        event: "share_revoked",
        internal_id: revoked.record.internal_id,
        deleted_keys: cleaned.deleted_keys,
        fully_empty: cleaned.fully_empty,
      })
    );
    return adminJson({
      ok: true,
      status: cleaned.fully_empty ? "deleted" : "revoked",
      deleted_keys: cleaned.deleted_keys,
      fully_empty: cleaned.fully_empty,
    });
  }

  return adminJson({ error: "not_found" }, 404);
}
