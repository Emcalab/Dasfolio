import * as SQLite from 'expo-sqlite'
import type {
  MobileBackupMatchedMedia,
  MobileBackupMember,
  MobileBackupPresenceEvent,
  MobileMediaItem,
} from '@contracts/types'
import { type BackupScopeKey, serializeBackupScope } from './backupPrefs'
import { AsyncSerialQueue, ReaderDrainGate, retryOnSqliteBusy } from './ledgerConcurrency'

export type LedgerResourceType = 'primary' | 'live_video' | 'raw_companion'

export type LedgerResourceState =
  | 'discovered'
  | 'icloud_only'
  | 'hashed'
  | 'verified_existing'
  | 'verification_pending'
  | 'uploading'
  | 'uploaded'
  | 'failed'

export interface LedgerResourceRow {
  asset_id: string
  resource_type: LedgerResourceType
  media_type: 'photo' | 'video'
  filename: string
  fingerprint: string
  file_size: number
  sha256: string | null
  state: LedgerResourceState
  upload_id: string | null
  lease_generation: number
  accepted_offset: number
  matched_media_ids_json: string
  pending_reason: string | null
  error_message: string | null
  present_in_library: number
  updated_at: number
}

export interface LedgerSummaryCounts {
  totalLocal: number
  backedUp: number
  uploaded: number
  verifiedExisting: number
  pendingUpload: number
  verificationPending: number
  icloudOnly: number
  failed: number
}

export type TileBackupBadgeKind =
  | 'none'
  | 'backed_up'
  | 'partial'
  | 'offline_unverified'

export interface TileBackupBadge {
  kind: TileBackupBadgeKind
  /** Short pill text for partial/stack badges, e.g. "1/5", "JPG만 일치", "부분 백업" */
  label?: string
  matchedCount: number
  totalCount: number
}

function stableDbName(scope: BackupScopeKey): string {
  const raw = serializeBackupScope(scope)
  // 64-bit dual-seed FNV-1a hex (16 hex chars) for collision-free safe filenames
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch ^ (i & 0xff)
    h2 = Math.imul(h2, 0x01000193)
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0')
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0')
  return `dasfolio_backup_${p1}${p2}.db`
}

const SQLITE_BUSY_TIMEOUT_MS = 5000

const SCHEMA_SQL = `
PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS backup_kv (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_resources (
  asset_id TEXT NOT NULL,
  resource_type TEXT NOT NULL DEFAULT 'primary',
  media_type TEXT NOT NULL DEFAULT 'photo',
  filename TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL DEFAULT '',
  file_size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  state TEXT NOT NULL DEFAULT 'discovered',
  upload_id TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  accepted_offset INTEGER NOT NULL DEFAULT 0,
  matched_media_ids_json TEXT NOT NULL DEFAULT '[]',
  pending_reason TEXT,
  error_message TEXT,
  present_in_library INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, resource_type)
);

CREATE INDEX IF NOT EXISTS idx_ledger_sha_size
ON ledger_resources (sha256, file_size)
WHERE present_in_library = 1 AND sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ledger_state
ON ledger_resources (state, present_in_library);

CREATE TABLE IF NOT EXISTS local_content_presence (
  sha256 TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  local_ref_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (sha256, file_size)
);

CREATE TABLE IF NOT EXISTS das_media_presence (
  media_id INTEGER PRIMARY KEY NOT NULL,
  storage_id INTEGER NOT NULL,
  file_size INTEGER NOT NULL DEFAULT 0,
  full_sha256 TEXT,
  is_online INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_das_media_sha
ON das_media_presence (full_sha256, file_size);
`

export class BackupLedger {
  private db: SQLite.SQLiteDatabase | null = null
  private dbName: string | null = null
  private scopeStr: string | null = null
  private openGeneration = 0
  private readonly writeQueue = new AsyncSerialQueue()
  private readonly readGate = new ReaderDrainGate()

  async openForScope(scope: BackupScopeKey): Promise<void> {
    return this.writeQueue.run(async () => {
      const nextScope = serializeBackupScope(scope)
      if (this.db && this.scopeStr === nextScope) return
      await this.closeUnlocked()
      const name = stableDbName(scope)
      const db = await SQLite.openDatabaseAsync(name)
      try {
        await retryOnSqliteBusy(() => db.execAsync(SCHEMA_SQL))
        // Safe migration: verify table_info before ALTER TABLE so real SQLITE_BUSY/IO errors propagate
        const cols = await retryOnSqliteBusy(() =>
          db.getAllAsync<{ name: string }>('PRAGMA table_info(ledger_resources)'),
        )
        const hasMediaType = cols.some((c) => c.name === 'media_type')
        if (!hasMediaType) {
          await retryOnSqliteBusy(() =>
            db.execAsync(
              "ALTER TABLE ledger_resources ADD COLUMN media_type TEXT NOT NULL DEFAULT 'photo'",
            ),
          )
        }
        this.openGeneration += 1
        this.db = db
        this.dbName = name
        this.scopeStr = nextScope
        this.readGate.reopen()
        // Seed local_content_presence once on upgrade if ledger_resources already has hashed rows
        const presenceCount = await db.getFirstAsync<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM local_content_presence',
        )
        if (!presenceCount || presenceCount.cnt === 0) {
          const hasHashed = await db.getFirstAsync<{ one: number }>(
            'SELECT 1 AS one FROM ledger_resources WHERE present_in_library = 1 AND sha256 IS NOT NULL AND file_size > 0 LIMIT 1',
          )
          if (hasHashed) {
            await this.runExclusiveWriteUnlocked(this.openGeneration, nextScope, async (txn) => {
              await this.rebuildLocalContentPresenceInTx(txn)
            })
          }
        }
      } catch (err) {
        this.openGeneration += 1
        this.db = null
        this.dbName = null
        this.scopeStr = null
        await this.readGate.closeAndDrain()
        try {
          await db.closeAsync()
        } catch {
          // ignore close errors on failed open
        }
        throw err
      }
    })
  }

  isOpenForScope(scope: BackupScopeKey): boolean {
    return this.db !== null && this.scopeStr === serializeBackupScope(scope)
  }

  private async closeUnlocked(): Promise<void> {
    this.openGeneration += 1
    await this.readGate.closeAndDrain()
    if (this.db) {
      const target = this.db
      this.db = null
      this.scopeStr = null
      try {
        await target.closeAsync()
      } catch {
        // ignore close errors
      }
    }
  }

  async close(): Promise<void> {
    return this.writeQueue.run(() => this.closeUnlocked())
  }

  async wipeCurrent(): Promise<void> {
    return this.writeQueue.run(async () => {
      const name = this.dbName
      await this.closeUnlocked()
      if (name) {
        try {
          await SQLite.deleteDatabaseAsync(name)
        } catch {
          // ignore if already gone
        }
      }
      this.dbName = null
    })
  }

  private captureWriteFence(): { generation: number; scopeStr: string } {
    if (!this.db || !this.scopeStr) {
      throw new Error('BackupLedger is not open')
    }
    return { generation: this.openGeneration, scopeStr: this.scopeStr }
  }

  private requireDbForFence(expectedGen: number, expectedScope: string): SQLite.SQLiteDatabase {
    if (!this.db || this.openGeneration !== expectedGen || this.scopeStr !== expectedScope) {
      throw new Error('BackupLedger scope changed or closed before queued write executed')
    }
    return this.db
  }

  private async withReadGuard<T>(
    fn: (db: SQLite.SQLiteDatabase) => Promise<T>,
    fallbackOnClosed?: T,
  ): Promise<T> {
    if (!this.readGate.enter()) {
      if (fallbackOnClosed !== undefined) return fallbackOnClosed
      throw new Error('BackupLedger is closing or not open')
    }
    try {
      const db = this.db
      if (!db) {
        if (fallbackOnClosed !== undefined) return fallbackOnClosed
        throw new Error('BackupLedger is not open')
      }
      return await retryOnSqliteBusy(() => fn(db))
    } finally {
      this.readGate.leave()
    }
  }

  private async runExclusiveWriteUnlocked(
    expectedGen: number,
    expectedScope: string,
    task: (txn: SQLite.SQLiteDatabase) => Promise<void>,
  ): Promise<void> {
    await retryOnSqliteBusy(async () => {
      const db = this.requireDbForFence(expectedGen, expectedScope)
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.execAsync(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`)
        await task(txn)
      })
    })
  }

  private runExclusiveWrite(
    task: (txn: SQLite.SQLiteDatabase) => Promise<void>,
  ): Promise<void> {
    const { generation, scopeStr } = this.captureWriteFence()
    return this.writeQueue.run(() =>
      this.runExclusiveWriteUnlocked(generation, scopeStr, task),
    )
  }

  async getKv(key: string): Promise<string | null> {
    return this.withReadGuard(async (db) => {
      const row = await db.getFirstAsync<{ value: string }>(
        'SELECT value FROM backup_kv WHERE key = ?',
        key,
      )
      return row ? row.value : null
    })
  }

  async setKv(key: string, value: string): Promise<void> {
    const { generation, scopeStr } = this.captureWriteFence()
    await this.writeQueue.run(async () => {
      await retryOnSqliteBusy(async () => {
        const db = this.requireDbForFence(generation, scopeStr)
        await db.runAsync(
          'INSERT INTO backup_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          key,
          value,
        )
      })
    })
  }

  async getResourcesForAssetIds(
    assetIds: string[],
  ): Promise<Map<string, LedgerResourceRow[]>> {
    const map = new Map<string, LedgerResourceRow[]>()
    if (assetIds.length === 0) return map
    return this.withReadGuard(async (db) => {
      for (let i = 0; i < assetIds.length; i += 200) {
        const chunk = assetIds.slice(i, i + 200)
        const ph = chunk.map(() => '?').join(',')
        const rows = await db.getAllAsync<LedgerResourceRow>(
          `SELECT * FROM ledger_resources WHERE asset_id IN (${ph})`,
          ...chunk,
        )
        for (const r of rows) {
          const list = map.get(r.asset_id) || []
          list.push(r)
          map.set(r.asset_id, list)
        }
      }
      return map
    })
  }

  private async adjustLocalPresenceDeltaInTx(
    txn: SQLite.SQLiteDatabase,
    oldRow: { present_in_library: number; sha256: string | null; file_size: number } | null,
    newRow: { present_in_library: number; sha256: string | null; file_size: number },
  ): Promise<void> {
    const oldValid =
      oldRow && oldRow.present_in_library === 1 && oldRow.sha256 && oldRow.file_size > 0
        ? { sha256: oldRow.sha256, file_size: oldRow.file_size }
        : null
    const newValid =
      newRow.present_in_library === 1 && newRow.sha256 && newRow.file_size > 0
        ? { sha256: newRow.sha256, file_size: newRow.file_size }
        : null
    if (
      oldValid?.sha256 === newValid?.sha256 &&
      oldValid?.file_size === newValid?.file_size
    ) {
      return
    }
    if (oldValid) {
      await txn.runAsync(
        `UPDATE local_content_presence
         SET local_ref_count = local_ref_count - 1
         WHERE sha256 = ? AND file_size = ?`,
        oldValid.sha256,
        oldValid.file_size,
      )
      await txn.runAsync(
        `DELETE FROM local_content_presence
         WHERE sha256 = ? AND file_size = ? AND local_ref_count <= 0`,
        oldValid.sha256,
        oldValid.file_size,
      )
    }
    if (newValid) {
      await txn.runAsync(
        `INSERT INTO local_content_presence (sha256, file_size, local_ref_count)
         VALUES (?, ?, 1)
         ON CONFLICT(sha256, file_size) DO UPDATE SET
           local_ref_count = local_content_presence.local_ref_count + 1`,
        newValid.sha256,
        newValid.file_size,
      )
    }
  }

  async markAssetPresent(assetId: string): Promise<void> {
    const now = Date.now()
    await this.runExclusiveWrite(async (txn) => {
      const prevRows = await txn.getAllAsync<{
        present_in_library: number
        sha256: string | null
        file_size: number
      }>(
        'SELECT present_in_library, sha256, file_size FROM ledger_resources WHERE asset_id = ? AND present_in_library = 0',
        assetId,
      )
      if (prevRows.length === 0) return
      await txn.runAsync(
        'UPDATE ledger_resources SET present_in_library = 1, updated_at = ? WHERE asset_id = ? AND present_in_library = 0',
        now,
        assetId,
      )
      for (const prev of prevRows) {
        await this.adjustLocalPresenceDeltaInTx(txn, prev, {
          present_in_library: 1,
          sha256: prev.sha256,
          file_size: prev.file_size,
        })
      }
    })
  }

  async upsertResource(params: {
    assetId: string
    resourceType: LedgerResourceType
    mediaType?: 'photo' | 'video'
    filename: string
    fingerprint: string
    fileSize: number
    sha256?: string | null
    state: LedgerResourceState
    uploadId?: string | null
    leaseGeneration?: number
    acceptedOffset?: number
    matchedMediaIds?: number[]
    pendingReason?: string | null
    errorMessage?: string | null
    presentInLibrary?: boolean
  }): Promise<void> {
    const now = Date.now()
    const matchedJson = JSON.stringify(params.matchedMediaIds ?? [])
    const nextPresent = params.presentInLibrary === false ? 0 : 1
    await this.runExclusiveWrite(async (txn) => {
      const prev = await txn.getFirstAsync<{
        present_in_library: number
        fingerprint: string
        sha256: string | null
        file_size: number
      }>(
        'SELECT present_in_library, fingerprint, sha256, file_size FROM ledger_resources WHERE asset_id = ? AND resource_type = ?',
        params.assetId,
        params.resourceType,
      )
      await txn.runAsync(
        `INSERT INTO ledger_resources (
          asset_id, resource_type, media_type, filename, fingerprint, file_size, sha256,
          state, upload_id, lease_generation, accepted_offset, matched_media_ids_json,
          pending_reason, error_message, present_in_library, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id, resource_type) DO UPDATE SET
          media_type = excluded.media_type,
          filename = excluded.filename,
          fingerprint = excluded.fingerprint,
          file_size = excluded.file_size,
          sha256 = CASE
            WHEN excluded.fingerprint != ledger_resources.fingerprint THEN excluded.sha256
            ELSE COALESCE(excluded.sha256, ledger_resources.sha256)
          END,
          state = excluded.state,
          upload_id = excluded.upload_id,
          lease_generation = excluded.lease_generation,
          accepted_offset = excluded.accepted_offset,
          matched_media_ids_json = excluded.matched_media_ids_json,
          pending_reason = excluded.pending_reason,
          error_message = excluded.error_message,
          present_in_library = excluded.present_in_library,
          updated_at = excluded.updated_at`,
        params.assetId,
        params.resourceType,
        params.mediaType ?? 'photo',
        params.filename,
        params.fingerprint,
        params.fileSize,
        params.sha256 ?? null,
        params.state,
        params.uploadId ?? null,
        params.leaseGeneration ?? 0,
        params.acceptedOffset ?? 0,
        matchedJson,
        params.pendingReason ?? null,
        params.errorMessage ?? null,
        nextPresent,
        now,
      )
      const effectiveSha =
        prev && prev.fingerprint === params.fingerprint
          ? (params.sha256 ?? prev.sha256)
          : (params.sha256 ?? null)
      await this.adjustLocalPresenceDeltaInTx(txn, prev ?? null, {
        present_in_library: nextPresent,
        sha256: effectiveSha,
        file_size: params.fileSize,
      })
    })
  }

  /**
   * Reconcile which phone assets currently exist ONLY within the media_types actually scanned.
   * Ensures includeVideos=false never wipes existing video badges from local_content_presence!
   */
  async reconcilePresentAssetIds(
    presentIds: Set<string>,
    scannedMediaTypes: Array<'photo' | 'video'>,
  ): Promise<void> {
    if (scannedMediaTypes.length === 0) return
    const mtPh = scannedMediaTypes.map(() => '?').join(',')
    await this.runExclusiveWrite(async (txn) => {
      const existing = await txn.getAllAsync<{ asset_id: string }>(
        `SELECT DISTINCT asset_id FROM ledger_resources
         WHERE present_in_library = 1 AND media_type IN (${mtPh})`,
        ...scannedMediaTypes,
      )
      const removed = existing.map((r) => r.asset_id).filter((id) => !presentIds.has(id))
      const now = Date.now()
      for (let i = 0; i < removed.length; i += 100) {
        const batch = removed.slice(i, i + 100)
        const ph = batch.map(() => '?').join(',')
        await txn.runAsync(
          `UPDATE ledger_resources SET present_in_library = 0, updated_at = ?
           WHERE asset_id IN (${ph}) AND media_type IN (${mtPh})`,
          now,
          ...batch,
          ...scannedMediaTypes,
        )
      }
      await this.rebuildLocalContentPresenceInTx(txn)
    })
  }

  async rebuildLocalContentPresence(): Promise<void> {
    await this.runExclusiveWrite(async (txn) => {
      await this.rebuildLocalContentPresenceInTx(txn)
    })
  }

  private async rebuildLocalContentPresenceInTx(txn: SQLite.SQLiteDatabase): Promise<void> {
    await txn.runAsync('DELETE FROM local_content_presence')
    await txn.runAsync(`
      INSERT INTO local_content_presence (sha256, file_size, local_ref_count)
      SELECT sha256, file_size, COUNT(*)
      FROM ledger_resources
      WHERE present_in_library = 1 AND sha256 IS NOT NULL AND file_size > 0
      GROUP BY sha256, file_size
    `)
  }

  async recordDasMatches(
    matches: MobileBackupMatchedMedia[],
    fileSize: number,
    sha256: string,
    isOnline = true,
  ): Promise<void> {
    if (matches.length === 0) return
    const now = Date.now()
    await this.runExclusiveWrite(async (txn) => {
      for (const m of matches) {
        await txn.runAsync(
          `INSERT INTO das_media_presence (media_id, storage_id, file_size, full_sha256, is_online, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(media_id) DO UPDATE SET
             storage_id = CASE WHEN excluded.storage_id > 0 THEN excluded.storage_id ELSE das_media_presence.storage_id END,
             file_size = CASE WHEN excluded.file_size > 0 THEN excluded.file_size ELSE das_media_presence.file_size END,
             full_sha256 = COALESCE(excluded.full_sha256, das_media_presence.full_sha256),
             is_online = excluded.is_online,
             updated_at = excluded.updated_at`,
          m.id,
          m.storage_id,
          fileSize,
          sha256,
          isOnline ? 1 : 0,
          now,
        )
      }
    })
  }

  async applyPresenceChanges(
    storages: Array<{ storage_id: number; online: boolean }>,
    events: MobileBackupPresenceEvent[],
    cursorRevisionToSave: number,
  ): Promise<void> {
    const now = Date.now()
    await this.runExclusiveWrite(async (txn) => {
      for (const st of storages) {
        await txn.runAsync(
          'UPDATE das_media_presence SET is_online = ?, updated_at = ? WHERE storage_id = ?',
          st.online ? 1 : 0,
          now,
          st.storage_id,
        )
      }
      for (const ev of events) {
        if (ev.event_type === 'deleted' || ev.event_type === 'missing') {
          await txn.runAsync('DELETE FROM das_media_presence WHERE media_id = ?', ev.media_id)
        } else if (
          (ev.event_type === 'sha_confirmed' || ev.event_type === 'indexed') &&
          ev.full_sha256
        ) {
          const stOnline = storages.find((s) => s.storage_id === ev.storage_id)?.online ?? false
          await txn.runAsync(
            `INSERT INTO das_media_presence (media_id, storage_id, file_size, full_sha256, is_online, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(media_id) DO UPDATE SET
               storage_id = excluded.storage_id,
               file_size = COALESCE(excluded.file_size, das_media_presence.file_size),
               full_sha256 = excluded.full_sha256,
               is_online = excluded.is_online,
               updated_at = excluded.updated_at`,
            ev.media_id,
            ev.storage_id,
            ev.file_size ?? 0,
            ev.full_sha256,
            stOnline ? 1 : 0,
            now,
          )
        } else if (ev.event_type === 'indexed' && !ev.full_sha256) {
          // Content changed or moved -> invalidate stale SHA until sha_confirmed arrives
          await txn.runAsync(
            'UPDATE das_media_presence SET full_sha256 = NULL, updated_at = ? WHERE media_id = ?',
            now,
            ev.media_id,
          )
        }
      }
      await txn.runAsync(
        "INSERT INTO backup_kv (key, value) VALUES ('presence_revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        String(cursorRevisionToSave),
      )
    })
  }

  async getSummaryCounts(): Promise<LedgerSummaryCounts> {
    // Aggregate per asset_id using worst-state priority across primary + live_video + raw_companion
    // so an asset with a failed/pending/iCloud companion is never falsely counted as fully up to date.
    const rows = await this.withReadGuard((db) =>
      db.getAllAsync<{ effective_state: LedgerResourceState; cnt: number }>(
        `WITH per_asset AS (
           SELECT
             asset_id,
             CASE
               WHEN MAX(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) = 1 THEN 'failed'
               WHEN MAX(CASE WHEN state = 'verification_pending' THEN 1 ELSE 0 END) = 1 THEN 'verification_pending'
               WHEN MAX(CASE WHEN state = 'icloud_only' THEN 1 ELSE 0 END) = 1 THEN 'icloud_only'
               WHEN MAX(CASE WHEN state IN ('discovered', 'hashed', 'uploading') THEN 1 ELSE 0 END) = 1 THEN 'uploading'
               WHEN MAX(CASE WHEN state = 'uploaded' THEN 1 ELSE 0 END) = 1 THEN 'uploaded'
               ELSE 'verified_existing'
             END AS effective_state
           FROM ledger_resources
           WHERE present_in_library = 1
           GROUP BY asset_id
         )
         SELECT effective_state, COUNT(*) AS cnt
         FROM per_asset
         GROUP BY effective_state`,
      ),
    )
    const counts: LedgerSummaryCounts = {
      totalLocal: 0,
      backedUp: 0,
      uploaded: 0,
      verifiedExisting: 0,
      pendingUpload: 0,
      verificationPending: 0,
      icloudOnly: 0,
      failed: 0,
    }
    for (const r of rows) {
      const c = Number(r.cnt) || 0
      counts.totalLocal += c
      if (r.effective_state === 'uploaded') {
        counts.uploaded += c
        counts.backedUp += c
      } else if (r.effective_state === 'verified_existing') {
        counts.verifiedExisting += c
        counts.backedUp += c
      } else if (r.effective_state === 'verification_pending') {
        counts.verificationPending += c
      } else if (r.effective_state === 'icloud_only') {
        counts.icloudOnly += c
      } else if (r.effective_state === 'failed') {
        counts.failed += c
      } else {
        counts.pendingUpload += c
      }
    }
    return counts
  }

  async listAttentionItems(limit = 100): Promise<LedgerResourceRow[]> {
    return this.withReadGuard((db) =>
      db.getAllAsync<LedgerResourceRow>(
        `SELECT * FROM ledger_resources
         WHERE present_in_library = 1 AND state IN ('failed', 'verification_pending', 'icloud_only')
         ORDER BY updated_at DESC
         LIMIT ?`,
        limit,
      ),
    )
  }

  async resetRetryableStates(states: LedgerResourceState[]): Promise<void> {
    if (states.length === 0) return
    const ph = states.map(() => '?').join(',')
    const { generation, scopeStr } = this.captureWriteFence()
    await this.writeQueue.run(async () => {
      await retryOnSqliteBusy(async () => {
        const db = this.requireDbForFence(generation, scopeStr)
        await db.runAsync(
          `UPDATE ledger_resources
           SET state = CASE WHEN sha256 IS NOT NULL THEN 'hashed' ELSE 'discovered' END,
               pending_reason = NULL,
               error_message = NULL,
               updated_at = ?
           WHERE present_in_library = 1 AND state IN (${ph})`,
          Date.now(),
          ...states,
        )
      })
    })
  }

  /**
   * 60fps single-query badge resolver for a visible page of DAS media items.
   * Evaluates single photos, RAW+JPG stack_pairs ("JPG만 일치" / "RAW만 일치"),
   * and similar stacks ("1/5") against local_content_presence & das_media_presence.
   */
  async queryBadgeStatesForPage(
    items: MobileMediaItem[],
  ): Promise<Record<number, TileBackupBadge>> {
    const result: Record<number, TileBackupBadge> = {}
    if (items.length === 0) return result

    return this.withReadGuard(async (db) => {
      const allMemberIds = new Set<number>()
      const membersByItem = new Map<number, MobileBackupMember[]>()
      for (const it of items) {
        const members: MobileBackupMember[] =
          it.backup_members && it.backup_members.length > 0
            ? it.backup_members
            : [{ id: it.id, kind: it.media_type, storage_id: it.storage_id }]
        membersByItem.set(it.id, members)
        for (const m of members) allMemberIds.add(m.id)
      }

      const idList = Array.from(allMemberIds)
      const matchedOnline = new Set<number>()
      const matchedOffline = new Set<number>()
      const partialLiveMediaIds = new Set<number>()

      for (let i = 0; i < idList.length; i += 200) {
        const chunk = idList.slice(i, i + 200)
        const ph = chunk.map(() => '?').join(',')
        const rows = await db.getAllAsync<{
          media_id: number
          is_online: number
          has_incomplete_sibling: number
        }>(
          `SELECT
             d.media_id,
             d.is_online,
             EXISTS(
               SELECT 1
               FROM ledger_resources lr_p
               JOIN ledger_resources lr_s
                 ON lr_s.asset_id = lr_p.asset_id
                AND lr_s.resource_type = 'live_video'
                AND lr_s.present_in_library = 1
                AND lr_s.state NOT IN ('uploaded', 'verified_existing')
               WHERE lr_p.present_in_library = 1
                 AND lr_p.sha256 = d.full_sha256
                 AND lr_p.file_size = d.file_size
             ) AS has_incomplete_sibling
           FROM das_media_presence d
           JOIN local_content_presence l
             ON l.sha256 = d.full_sha256 AND l.file_size = d.file_size
           WHERE d.media_id IN (${ph}) AND l.local_ref_count > 0`,
          ...chunk,
        )
        for (const r of rows) {
          const mid = Number(r.media_id)
          if (r.is_online) {
            matchedOnline.add(mid)
            if (r.has_incomplete_sibling) partialLiveMediaIds.add(mid)
          } else {
            matchedOffline.add(mid)
          }
        }
      }

      for (const it of items) {
        const members = membersByItem.get(it.id) || []
        const total = members.length
        if (total === 0) {
          result[it.id] = { kind: 'none', matchedCount: 0, totalCount: 0 }
          continue
        }

        const onlineHits = members.filter((m) => matchedOnline.has(m.id))
        const offlineHits = members.filter((m) => !matchedOnline.has(m.id) && matchedOffline.has(m.id))

        if (onlineHits.length === total) {
          const anyPartialLive = members.some((m) => partialLiveMediaIds.has(m.id))
          if (anyPartialLive) {
            result[it.id] = {
              kind: 'partial',
              label: '부분 백업',
              matchedCount: total,
              totalCount: total,
            }
          } else {
            result[it.id] = { kind: 'backed_up', matchedCount: total, totalCount: total }
          }
        } else if (onlineHits.length > 0) {
          const hasRaw = members.some((m) => m.kind === 'raw')
          const hasPhoto = members.some((m) => m.kind === 'photo')
          let label = `${onlineHits.length}/${total}`
          if (total === 2 && hasRaw && hasPhoto) {
            const hitKind = onlineHits[0].kind
            label = hitKind === 'raw' ? 'RAW만 일치' : 'JPG만 일치'
          }
          result[it.id] = {
            kind: 'partial',
            label,
            matchedCount: onlineHits.length,
            totalCount: total,
          }
        } else if (offlineHits.length > 0) {
          result[it.id] = {
            kind: 'offline_unverified',
            label: '오프라인 미확인',
            matchedCount: 0,
            totalCount: total,
          }
        } else {
          result[it.id] = { kind: 'none', matchedCount: 0, totalCount: total }
        }
      }

      return result
    }, result)
  }
}
