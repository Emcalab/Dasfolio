import { DurableObject } from "cloudflare:workers";
import type { QuotaLimits, ShareRecord, ShareStatus, ShareWorkerEnv, UsageSummary } from "./types";
import { UPLOAD_IDLE_TIMEOUT_MS, getQuotaLimits } from "./types";

interface DbShareRow {
  [key: string]: SqlStorageValue;
  internal_id: string;
  share_id: string;
  generation: number;
  status: string;
  title: string;
  created_at: string;
  expires_at: string;
  last_activity_at: string;
  allow_download: number;
  show_captured_date: number;
  pin_required: number;
  pin_salt: string | null;
  pin_hash: string | null;
  pin_version: number;
  pin_fail_count: number;
  pin_locked_until: string | null;
  declared_bytes: number;
  committed_bytes: number;
  item_count: number;
  gc_lease_until: string | null;
}

function rowToRecord(row: DbShareRow): ShareRecord {
  return {
    internal_id: row.internal_id,
    share_id: row.share_id,
    generation: row.generation,
    status: row.status as ShareStatus,
    title: row.title,
    created_at: row.created_at,
    expires_at: row.expires_at,
    last_activity_at: row.last_activity_at,
    allow_download: row.allow_download === 1,
    show_captured_date: row.show_captured_date === 1,
    pin_required: row.pin_required === 1,
    pin_salt: row.pin_salt,
    pin_hash: row.pin_hash,
    pin_version: row.pin_version,
    pin_fail_count: row.pin_fail_count,
    pin_locked_until: row.pin_locked_until,
    declared_bytes: row.declared_bytes,
    committed_bytes: row.committed_bytes,
    item_count: row.item_count,
    gc_lease_until: row.gc_lease_until,
  };
}

export interface CreateShareInput {
  internal_id: string;
  share_id: string;
  title: string;
  expires_at: string;
  allow_download: boolean;
  show_captured_date: boolean;
  pin_required: boolean;
  pin_salt: string | null;
  pin_hash: string | null;
  declared_bytes: number;
  item_count: number;
}

export interface CreateShareResult {
  ok: boolean;
  code?: "QUOTA_BYTES_EXCEEDED" | "QUOTA_SHARES_EXCEEDED" | "INVALID_LIMITS" | "CONFLICT";
  record?: ShareRecord;
  usage: UsageSummary;
}

export interface PinAttemptDecision {
  allowed: boolean;
  locked: boolean;
  permanently_locked: boolean;
  retry_after_sec: number;
  fail_count: number;
}

export interface GcClaimItem {
  internal_id: string;
  share_id: string;
  generation: number;
  status: ShareStatus;
}

export class ShareCoordinatorDO extends DurableObject<ShareWorkerEnv> {
  constructor(ctx: DurableObjectState, env: ShareWorkerEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS shares (
          internal_id TEXT PRIMARY KEY,
          share_id TEXT NOT NULL UNIQUE,
          generation INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL,
          allow_download INTEGER NOT NULL DEFAULT 1,
          show_captured_date INTEGER NOT NULL DEFAULT 0,
          pin_required INTEGER NOT NULL DEFAULT 0,
          pin_salt TEXT,
          pin_hash TEXT,
          pin_version INTEGER NOT NULL DEFAULT 1,
          pin_fail_count INTEGER NOT NULL DEFAULT 0,
          pin_locked_until TEXT,
          declared_bytes INTEGER NOT NULL DEFAULT 0,
          committed_bytes INTEGER NOT NULL DEFAULT 0,
          item_count INTEGER NOT NULL DEFAULT 0,
          gc_lease_until TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_shares_status_exp ON shares(status, expires_at);
        CREATE TABLE IF NOT EXISTS uploaded_objects (
          share_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          object_key TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          PRIMARY KEY (share_id, generation, object_key)
        );
      `);
    });
  }

  private getLimits(): QuotaLimits {
    return getQuotaLimits(this.env);
  }

  private computeUsageInternal(nowIso: string): UsageSummary {
    const limits = this.getLimits();
    // Mark logically expired active shares in-place so quota/counts stay accurate
    this.ctx.storage.sql.exec(
      "UPDATE shares SET status = 'expired' WHERE status = 'active' AND expires_at <= ?",
      nowIso
    );

    const rows = this.ctx.storage.sql
      .exec<{
        status: string;
        cnt: number;
        declared_sum: number;
        committed_sum: number;
      }>(
        `SELECT status, COUNT(*) AS cnt,
                COALESCE(SUM(declared_bytes), 0) AS declared_sum,
                COALESCE(SUM(committed_bytes), 0) AS committed_sum
         FROM shares
         WHERE status != 'deleted'
         GROUP BY status`
      )
      .toArray();

    let activeShares = 0;
    let uploadingShares = 0;
    let deletingShares = 0;
    let activeBytes = 0;
    let reservedBytes = 0;
    let accountedBytes = 0;

    for (const r of rows) {
      const cnt = Number(r.cnt || 0);
      const dec = Number(r.declared_sum || 0);
      const com = Number(r.committed_sum || 0);
      if (r.status === "active") {
        activeShares += cnt;
        activeBytes += com;
        accountedBytes += com;
      } else if (r.status === "uploading") {
        uploadingShares += cnt;
        reservedBytes += dec;
        accountedBytes += dec;
      } else {
        // revoked / expired / deleting still occupy R2 until confirmed deleted
        deletingShares += cnt;
        accountedBytes += Math.max(dec, com);
      }
    }

    return {
      accounted_bytes: accountedBytes,
      active_bytes: activeBytes,
      reserved_bytes: reservedBytes,
      active_shares: activeShares,
      uploading_shares: uploadingShares,
      deleting_shares: deletingShares,
      limits,
    };
  }

  async getUsageSummary(): Promise<UsageSummary> {
    return this.computeUsageInternal(new Date().toISOString());
  }

  async createShare(input: CreateShareInput): Promise<CreateShareResult> {
    const nowIso = new Date().toISOString();
    const usage = this.computeUsageInternal(nowIso);
    const { limits } = usage;

    if (
      input.declared_bytes <= 0 ||
      input.declared_bytes > limits.max_share_bytes ||
      input.item_count <= 0 ||
      input.item_count > limits.max_items_per_share
    ) {
      return { ok: false, code: "INVALID_LIMITS", usage };
    }

    if (usage.active_shares + usage.uploading_shares >= limits.max_active_shares) {
      return { ok: false, code: "QUOTA_SHARES_EXCEEDED", usage };
    }

    if (usage.accounted_bytes + input.declared_bytes > limits.max_total_bytes) {
      return { ok: false, code: "QUOTA_BYTES_EXCEEDED", usage };
    }

    try {
      this.ctx.storage.sql.exec(
        `INSERT INTO shares (
          internal_id, share_id, generation, status, title,
          created_at, expires_at, last_activity_at,
          allow_download, show_captured_date,
          pin_required, pin_salt, pin_hash, pin_version,
          pin_fail_count, pin_locked_until,
          declared_bytes, committed_bytes, item_count, gc_lease_until
        ) VALUES (?, ?, 1, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, ?, 0, ?, NULL)`,
        input.internal_id,
        input.share_id,
        input.title,
        nowIso,
        input.expires_at,
        nowIso,
        input.allow_download ? 1 : 0,
        input.show_captured_date ? 1 : 0,
        input.pin_required ? 1 : 0,
        input.pin_salt,
        input.pin_hash,
        input.declared_bytes,
        input.item_count
      );
    } catch {
      return { ok: false, code: "CONFLICT", usage };
    }

    const row = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", input.share_id)
      .one();
    return {
      ok: true,
      record: rowToRecord(row),
      usage: this.computeUsageInternal(nowIso),
    };
  }

  async authorizeUploadObject(
    shareId: string,
    objectKey: string,
    sizeBytes: number
  ): Promise<{ ok: boolean; generation?: number; reason?: string }> {
    const nowIso = new Date().toISOString();
    const rows = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", shareId)
      .toArray();
    if (rows.length === 0) return { ok: false, reason: "NOT_FOUND" };
    const share = rowToRecord(rows[0]);
    if (share.status !== "uploading") {
      return { ok: false, reason: `INVALID_STATE:${share.status}` };
    }

    const sumRow = this.ctx.storage.sql
      .exec<{ total: number }>(
        `SELECT COALESCE(SUM(size_bytes), 0) AS total
         FROM uploaded_objects
         WHERE share_id = ? AND generation = ? AND object_key != ?`,
        shareId,
        share.generation,
        objectKey
      )
      .one();
    const projected = Number(sumRow.total || 0) + sizeBytes;
    const limits = this.getLimits();
    // Allow small 5% metadata/manifest headroom within max_share_bytes
    const allowedCeiling = Math.min(
      limits.max_share_bytes,
      Math.max(share.declared_bytes + 512 * 1024, Math.ceil(share.declared_bytes * 1.05))
    );
    if (projected > allowedCeiling) {
      return { ok: false, reason: "DECLARED_BYTES_EXCEEDED" };
    }

    this.ctx.storage.sql.exec(
      "UPDATE shares SET last_activity_at = ? WHERE share_id = ? AND status = 'uploading'",
      nowIso,
      shareId
    );
    return { ok: true, generation: share.generation };
  }

  async recordUploadedObject(
    shareId: string,
    generation: number,
    objectKey: string,
    sizeBytes: number
  ): Promise<{ ok: boolean; delete_orphan: boolean }> {
    const nowIso = new Date().toISOString();
    const rows = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", shareId)
      .toArray();
    if (rows.length === 0) return { ok: false, delete_orphan: true };
    const share = rowToRecord(rows[0]);
    if (share.status !== "uploading" || share.generation !== generation) {
      // Never delete an object that belongs to an already-published active share
      return { ok: false, delete_orphan: share.status !== "active" };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO uploaded_objects (share_id, generation, object_key, size_bytes)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(share_id, generation, object_key) DO UPDATE SET size_bytes = excluded.size_bytes`,
      shareId,
      generation,
      objectKey,
      sizeBytes
    );
    this.ctx.storage.sql.exec(
      "UPDATE shares SET last_activity_at = ? WHERE share_id = ?",
      nowIso,
      shareId
    );
    return { ok: true, delete_orphan: false };
  }

  async finalizeShare(
    shareId: string,
    expectedObjectKeys: string[]
  ): Promise<{
    ok: boolean;
    already_active?: boolean;
    reason?: string;
    record?: ShareRecord;
  }> {
    const nowIso = new Date().toISOString();
    const rows = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", shareId)
      .toArray();
    if (rows.length === 0) return { ok: false, reason: "NOT_FOUND" };
    const share = rowToRecord(rows[0]);

    // Idempotent retry if already active
    if (share.status === "active") {
      if (share.expires_at <= nowIso) {
        this.ctx.storage.sql.exec(
          "UPDATE shares SET status = 'expired' WHERE share_id = ?",
          shareId
        );
        return { ok: false, reason: "EXPIRED" };
      }
      return { ok: true, already_active: true, record: share };
    }

    // Never resurrect revoked / expired / deleting / deleted shares
    if (share.status !== "uploading") {
      return { ok: false, reason: `INVALID_STATE:${share.status}` };
    }

    if (share.expires_at <= nowIso) {
      this.ctx.storage.sql.exec(
        "UPDATE shares SET status = 'expired' WHERE share_id = ?",
        shareId
      );
      return { ok: false, reason: "EXPIRED" };
    }

    const uploaded = this.ctx.storage.sql
      .exec<{ object_key: string; size_bytes: number }>(
        "SELECT object_key, size_bytes FROM uploaded_objects WHERE share_id = ? AND generation = ?",
        shareId,
        share.generation
      )
      .toArray();
    const uploadedSet = new Set(uploaded.map((u) => u.object_key));
    for (const key of expectedObjectKeys) {
      if (!uploadedSet.has(key)) {
        return { ok: false, reason: `MISSING_OBJECT:${key}` };
      }
    }

    let committedBytes = 0;
    for (const u of uploaded) {
      committedBytes += Number(u.size_bytes || 0);
    }
    const limits = this.getLimits();
    if (committedBytes <= 0 || committedBytes > limits.max_share_bytes) {
      return { ok: false, reason: "INVALID_COMMITTED_BYTES" };
    }

    // Single authoritative publish commit point
    this.ctx.storage.sql.exec(
      `UPDATE shares
       SET status = 'active', committed_bytes = ?, last_activity_at = ?
       WHERE share_id = ? AND status = 'uploading'`,
      committedBytes,
      nowIso,
      shareId
    );
    const updated = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", shareId)
      .one();
    return { ok: true, record: rowToRecord(updated) };
  }

  async getShare(shareId: string): Promise<ShareRecord | null> {
    const nowIso = new Date().toISOString();
    const rows = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", shareId)
      .toArray();
    if (rows.length === 0) return null;
    const rec = rowToRecord(rows[0]);
    if (rec.status === "active" && rec.expires_at <= nowIso) {
      this.ctx.storage.sql.exec(
        "UPDATE shares SET status = 'expired' WHERE share_id = ?",
        shareId
      );
      rec.status = "expired";
    }
    return rec;
  }

  async listShares(): Promise<{ shares: ShareRecord[]; usage: UsageSummary }> {
    const nowIso = new Date().toISOString();
    const usage = this.computeUsageInternal(nowIso);
    const rows = this.ctx.storage.sql
      .exec<DbShareRow>(
        "SELECT * FROM shares WHERE status != 'deleted' ORDER BY created_at DESC LIMIT 100"
      )
      .toArray();
    return { shares: rows.map(rowToRecord), usage };
  }

  async revokeShare(shareId: string): Promise<{ ok: boolean; record?: ShareRecord }> {
    const rows = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", shareId)
      .toArray();
    if (rows.length === 0) return { ok: false };
    const current = rowToRecord(rows[0]);
    if (current.status !== "deleted") {
      this.ctx.storage.sql.exec(
        "UPDATE shares SET status = 'revoked', gc_lease_until = NULL WHERE share_id = ? AND status != 'deleted'",
        shareId
      );
    }
    const updated = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", shareId)
      .one();
    return { ok: true, record: rowToRecord(updated) };
  }

  async resetPin(
    shareId: string,
    pinRequired: boolean,
    pinSalt: string | null,
    pinHash: string | null
  ): Promise<{ ok: boolean; record?: ShareRecord; reason?: string }> {
    const nowIso = new Date().toISOString();
    const rec = await this.getShare(shareId);
    if (!rec) return { ok: false, reason: "NOT_FOUND" };
    if (rec.status !== "active") return { ok: false, reason: `INVALID_STATE:${rec.status}` };

    this.ctx.storage.sql.exec(
      `UPDATE shares
       SET pin_required = ?, pin_salt = ?, pin_hash = ?,
           pin_version = pin_version + 1,
           pin_fail_count = 0, pin_locked_until = NULL,
           last_activity_at = ?
       WHERE share_id = ? AND status = 'active'`,
      pinRequired ? 1 : 0,
      pinSalt,
      pinHash,
      nowIso,
      shareId
    );
    const updated = this.ctx.storage.sql
      .exec<DbShareRow>("SELECT * FROM shares WHERE share_id = ?", shareId)
      .one();
    return { ok: true, record: rowToRecord(updated) };
  }

  /**
   * Atomically checks lockout state and reserves a PIN attempt BEFORE async HMAC verification.
   * Prevents parallel requests from bypassing the 5/10/15 lockout thresholds.
   */
  async reservePinAttempt(shareId: string): Promise<
    PinAttemptDecision & {
      pin_version?: number;
      pin_salt?: string | null;
      pin_hash?: string | null;
      expires_at?: string;
    }
  > {
    const nowMs = Date.now();
    const rec = await this.getShare(shareId);
    if (!rec || rec.status !== "active" || !rec.pin_required || !rec.pin_salt || !rec.pin_hash) {
      return {
        allowed: false,
        locked: false,
        permanently_locked: false,
        retry_after_sec: 0,
        fail_count: 0,
      };
    }
    if (rec.pin_fail_count >= 15) {
      return {
        allowed: false,
        locked: true,
        permanently_locked: true,
        retry_after_sec: 0,
        fail_count: rec.pin_fail_count,
      };
    }
    if (rec.pin_locked_until) {
      const lockMs = Date.parse(rec.pin_locked_until);
      if (Number.isFinite(lockMs) && lockMs > nowMs) {
        return {
          allowed: false,
          locked: true,
          permanently_locked: false,
          retry_after_sec: Math.max(1, Math.ceil((lockMs - nowMs) / 1000)),
          fail_count: rec.pin_fail_count,
        };
      }
    }

    // Reserve attempt atomically (pessimistic count; cleared only if verify succeeds & still unlocked)
    const nextCount = rec.pin_fail_count + 1;
    let lockedUntil: string | null = null;
    let retryAfterSec = 0;
    let permanentlyLocked = false;
    if (nextCount >= 15) {
      permanentlyLocked = true;
    } else if (nextCount >= 10) {
      retryAfterSec = 60 * 60;
      lockedUntil = new Date(nowMs + retryAfterSec * 1000).toISOString();
    } else if (nextCount >= 5) {
      retryAfterSec = 5 * 60;
      lockedUntil = new Date(nowMs + retryAfterSec * 1000).toISOString();
    }

    this.ctx.storage.sql.exec(
      "UPDATE shares SET pin_fail_count = ?, pin_locked_until = ? WHERE share_id = ?",
      nextCount,
      lockedUntil,
      shareId
    );

    return {
      allowed: true,
      locked: permanentlyLocked || lockedUntil !== null,
      permanently_locked: permanentlyLocked,
      retry_after_sec: retryAfterSec,
      fail_count: nextCount,
      pin_version: rec.pin_version,
      pin_salt: rec.pin_salt,
      pin_hash: rec.pin_hash,
      expires_at: rec.expires_at,
    };
  }

  async completePinSuccess(
    shareId: string,
    expectedPinVersion: number
  ): Promise<{ ok: boolean; permanently_locked?: boolean }> {
    const rec = await this.getShare(shareId);
    if (!rec || rec.status !== "active" || rec.pin_version !== expectedPinVersion) {
      return { ok: false };
    }
    // If a parallel wave already crossed permanent lock (>=15), do NOT unlock it
    if (rec.pin_fail_count >= 15) {
      return { ok: false, permanently_locked: true };
    }
    this.ctx.storage.sql.exec(
      "UPDATE shares SET pin_fail_count = 0, pin_locked_until = NULL WHERE share_id = ? AND pin_version = ?",
      shareId,
      expectedPinVersion
    );
    return { ok: true };
  }

  async claimGcBatch(maxShares = 5): Promise<GcClaimItem[]> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const idleCutoffIso = new Date(nowMs - UPLOAD_IDLE_TIMEOUT_MS).toISOString();
    const leaseUntilIso = new Date(nowMs + 5 * 60 * 1000).toISOString();

    // Flip logically expired active shares and stale idle uploading shares
    this.ctx.storage.sql.exec(
      "UPDATE shares SET status = 'expired' WHERE status = 'active' AND expires_at <= ?",
      nowIso
    );
    this.ctx.storage.sql.exec(
      "UPDATE shares SET status = 'expired' WHERE status = 'uploading' AND last_activity_at <= ?",
      idleCutoffIso
    );

    const due = this.ctx.storage.sql
      .exec<DbShareRow>(
        `SELECT * FROM shares
         WHERE status IN ('revoked', 'expired', 'deleting')
           AND (gc_lease_until IS NULL OR gc_lease_until <= ?)
         ORDER BY expires_at ASC
         LIMIT ?`,
        nowIso,
        maxShares
      )
      .toArray();

    const claimed: GcClaimItem[] = [];
    for (const row of due) {
      this.ctx.storage.sql.exec(
        "UPDATE shares SET status = 'deleting', gc_lease_until = ? WHERE share_id = ?",
        leaseUntilIso,
        row.share_id
      );
      claimed.push({
        internal_id: row.internal_id,
        share_id: row.share_id,
        generation: row.generation,
        status: "deleting",
      });
    }
    return claimed;
  }

  async markDeleted(shareId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "DELETE FROM uploaded_objects WHERE share_id = ?",
      shareId
    );
    this.ctx.storage.sql.exec(
      `UPDATE shares
       SET status = 'deleted', committed_bytes = 0, declared_bytes = 0, gc_lease_until = NULL
       WHERE share_id = ?`,
      shareId
    );
  }
}
