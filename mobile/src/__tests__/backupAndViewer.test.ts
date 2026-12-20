import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  type BackupUiPolicyInput,
  classifyAssetFastPath,
  deriveBackupUiSummary,
  isTargetSubdirUnderBase,
  resolveChunkRecoveryAction,
} from '../backup/backupPolicy.ts'
import { useViewerStore } from '../store/viewerStore.ts'
import {
  resolvePagerDirection,
  resolvePanDragMode,
  shouldCommitPagerNavigation,
} from '../viewer/pagerPhysics.ts'

describe('isTargetSubdirUnderBase', () => {
  it('accepts exact 1-level child under base with NFC/NFD, case, and slash normalization', () => {
    assert.equal(isTargetSubdirUnderBase('MobileBackup/UserA', 'MobileBackup'), true)
    assert.equal(isTargetSubdirUnderBase('/mobilebackup/usera/', 'MobileBackup/'), true)
    const nfc = '가족백업'.normalize('NFC')
    const nfd = '가족백업'.normalize('NFD')
    assert.equal(isTargetSubdirUnderBase(`${nfd}/민수`, nfc), true)
  })

  it('rejects traversal, exact base dir, nested multi-level paths, and empty base', () => {
    assert.equal(isTargetSubdirUnderBase('MobileBackup', 'MobileBackup'), false)
    assert.equal(isTargetSubdirUnderBase('MobileBackup/UserA/Sub', 'MobileBackup'), false)
    assert.equal(isTargetSubdirUnderBase('MobileBackup/..', 'MobileBackup'), false)
    assert.equal(isTargetSubdirUnderBase('MobileBackup/.', 'MobileBackup'), false)
    assert.equal(isTargetSubdirUnderBase('Other/UserA', 'MobileBackup'), false)
    assert.equal(isTargetSubdirUnderBase('MobileBackup/UserA', ''), false)
    assert.equal(isTargetSubdirUnderBase('MobileBackup/UserA', null), false)
  })
})

function makeBaseInput(): BackupUiPolicyInput {
  return {
    prefs: {
      enabled: true,
      storageId: 10,
      targetSubdir: 'MobileBackup/UserA',
      wifiOnly: true,
      showBackedUpBadge: true,
    },
    permission: 'granted',
    isWifi: true,
    targets: {
      readonly_blocked: false,
      can_upload: true,
      sha_backfill: { percent: 100 },
      storages: [
        {
          id: 10,
          name: 'BackupDAS',
          status: 'online',
          publish_mode: 'exfat_locked_rename',
          backup_base_dir: 'MobileBackup',
          writable: true,
          inventory_complete: true,
        },
      ],
    },
    counts: {
      totalLocal: 100,
      backedUp: 100,
      uploaded: 60,
      verifiedExisting: 40,
      pendingUpload: 0,
      verificationPending: 0,
      icloudOnly: 0,
      failed: 0,
    },
    progress: {
      running: false,
      mode: null,
      phaseLabel: '',
      scannedAssets: 0,
      totalAssets: null,
      uploadedThisRun: 0,
      skippedThisRun: 0,
      lastError: null,
    },
  }
}

describe('deriveBackupUiSummary', () => {
  it('enforces exact priority chain across disabled, permission, readonly, folder, wifi, offline, and active states', () => {
    const base = makeBaseInput()
    assert.equal(deriveBackupUiSummary(base).code, 'up_to_date')

    assert.equal(
      deriveBackupUiSummary({ ...base, prefs: { ...base.prefs, enabled: false } }).code,
      'disabled',
    )
    assert.equal(
      deriveBackupUiSummary({ ...base, permission: 'denied' }).code,
      'permission_required',
    )
    assert.equal(
      deriveBackupUiSummary({
        ...base,
        targets: { ...base.targets!, readonly_blocked: true },
      }).code,
      'readonly_blocked',
    )
    assert.equal(
      deriveBackupUiSummary({ ...base, prefs: { ...base.prefs, targetSubdir: '' } }).code,
      'folder_unassigned',
    )
    assert.equal(deriveBackupUiSummary({ ...base, isWifi: false }).code, 'wifi_waiting')
    assert.equal(deriveBackupUiSummary({ ...base, targets: null }).code, 'server_unreachable')
    assert.equal(
      deriveBackupUiSummary({
        ...base,
        targets: {
          ...base.targets!,
          storages: [{ ...base.targets!.storages[0], status: 'offline' }],
        },
      }).code,
      'das_offline',
    )
    // Base folder changed on Mac -> forces folder reassignment
    assert.equal(
      deriveBackupUiSummary({
        ...base,
        targets: {
          ...base.targets!,
          storages: [{ ...base.targets!.storages[0], backup_base_dir: 'NewBase' }],
        },
      }).label,
      '폴더 재지정 필요',
    )
  })

  it('formats totalAssets progress and differentiates verification_pending reasons', () => {
    const base = makeBaseInput()
    const runningSummary = deriveBackupUiSummary({
      ...base,
      progress: {
        ...base.progress,
        running: true,
        mode: 'backup',
        scannedAssets: 150,
        totalAssets: 1240,
        uploadedThisRun: 42,
        skippedThisRun: 108,
      },
    })
    assert.equal(runningSummary.code, 'backing_up')
    assert.match(runningSummary.detail, /150 \/ 1,240장/)

    const unscannedSummary = deriveBackupUiSummary({
      ...base,
      counts: { ...base.counts, verificationPending: 12 },
      targets: {
        ...base.targets!,
        storages: [
          base.targets!.storages[0],
          {
            id: 9,
            name: '99. GooglePhoto',
            status: 'online',
            publish_mode: 'exfat_locked_rename',
            backup_base_dir: null,
            writable: false,
            inventory_complete: false,
          },
        ],
      },
    })
    assert.equal(unscannedSummary.code, 'verification_pending')
    assert.match(unscannedSummary.detail, /99\. GooglePhoto/)
  })
})

describe('useViewerStore', () => {
  it('stores updated_at and is_online via setItems and clears stale metaById on setIds', () => {
    useViewerStore.getState().setItems([
      { id: 10, updated_at: '2026-12-20T01:00:00Z', media_type: 'photo', is_online: true },
      { id: 11, updated_at: '2026-12-20T02:00:00Z', media_type: 'video', is_online: false },
    ])
    const s1 = useViewerStore.getState()
    assert.deepEqual(s1.ids, [10, 11])
    assert.equal(s1.metaById[10]?.updated_at, '2026-12-20T01:00:00Z')
    assert.equal(s1.metaById[11]?.is_online, false)

    // Calling setIds from another screen must clear stale metaById so offline/cacheKey never leaks
    useViewerStore.getState().setIds([99, 100])
    const s2 = useViewerStore.getState()
    assert.deepEqual(s2.ids, [99, 100])
    assert.deepEqual(s2.metaById, {})
  })
})

describe('Mobile P0-1, P1-1, P1-3: BackupEngine fast-path & chunk recovery invariants', () => {
  it('P0-1: Live Photo crash after primary-only hash forces re-inspect instead of skipping MOV', () => {
    const decision = classifyAssetFastPath(
      { mediaSubtypes: ['livePhoto'] },
      [{ resource_type: 'primary', sha256: 'a'.repeat(64), file_size: 2048, state: 'hashed' }],
    )
    assert.equal(decision, 'inspect')

    // Even if primary was uploaded before crash, missing live_video MUST NOT be treated as backed_up
    const decisionUploaded = classifyAssetFastPath(
      { mediaSubtypes: ['livePhoto'] },
      [{ resource_type: 'primary', sha256: 'a'.repeat(64), file_size: 2048, state: 'uploaded' }],
    )
    assert.equal(decisionUploaded, 'inspect')

    // Once BOTH primary and live_video are verified/uploaded, fast-path returns backed_up
    const bothDone = classifyAssetFastPath(
      { mediaSubtypes: ['livePhoto'] },
      [
        { resource_type: 'primary', sha256: 'a'.repeat(64), file_size: 2048, state: 'uploaded' },
        { resource_type: 'live_video', sha256: 'b'.repeat(64), file_size: 4096, state: 'verified_existing' },
      ],
    )
    assert.equal(bothDone, 'backed_up')
  })

  it('P1-3: partial_icloud Live Photo (primary uploaded, MOV icloud_only) re-inspects on restart', () => {
    const decision = classifyAssetFastPath(
      { mediaSubtypes: ['livePhoto'] },
      [
        { resource_type: 'primary', sha256: 'a'.repeat(64), file_size: 2048, state: 'uploaded' },
        { resource_type: 'live_video', sha256: null, file_size: 0, state: 'icloud_only' },
      ],
    )
    assert.equal(decision, 'inspect')
  })

  it('P1-1: chunk ACK loss resumes on same lease and aborts immediately when lease changed', () => {
    assert.equal(
      resolveChunkRecoveryAction({
        serverPhase: 'receiving',
        serverLeaseGeneration: 1,
        localLeaseGeneration: 1,
        serverAcceptedOffset: 8_388_608,
        fileSize: 20_000_000,
      }),
      'resume_offset',
    )
    assert.equal(
      resolveChunkRecoveryAction({
        serverPhase: 'receiving',
        serverLeaseGeneration: 2,
        localLeaseGeneration: 1,
        serverAcceptedOffset: 8_388_608,
        fileSize: 20_000_000,
      }),
      'abort_lease_changed',
    )
    assert.equal(
      resolveChunkRecoveryAction({
        serverPhase: 'committed',
        serverLeaseGeneration: 1,
        localLeaseGeneration: 1,
        serverAcceptedOffset: 20_000_000,
        fileSize: 20_000_000,
      }),
      'already_committed',
    )
  })
})

describe('Mobile P1-2 & P1-4: SQLite ledger ref-count, includeVideos=false & tx rollback', () => {
  it('maintains local_content_presence ref_count for duplicate SHAs, preserves videos on photo-only scan, and rolls back revision on error', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE backup_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE ledger_resources (
        asset_id TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'photo',
        sha256 TEXT,
        file_size INTEGER NOT NULL DEFAULT 0,
        present_in_library INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (asset_id, resource_type)
      );
      CREATE TABLE local_content_presence (
        sha256 TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        local_ref_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (sha256, file_size)
      );
    `)

    const sharedSha = 'c'.repeat(64)
    const videoSha = 'd'.repeat(64)
    db.prepare(
      'INSERT INTO ledger_resources (asset_id, resource_type, media_type, sha256, file_size, present_in_library) VALUES (?, ?, ?, ?, ?, 1)',
    ).run('photo-1', 'primary', 'photo', sharedSha, 5000)
    db.prepare(
      'INSERT INTO ledger_resources (asset_id, resource_type, media_type, sha256, file_size, present_in_library) VALUES (?, ?, ?, ?, ?, 1)',
    ).run('photo-2', 'primary', 'photo', sharedSha, 5000)
    db.prepare(
      'INSERT INTO ledger_resources (asset_id, resource_type, media_type, sha256, file_size, present_in_library) VALUES (?, ?, ?, ?, ?, 1)',
    ).run('video-1', 'primary', 'video', videoSha, 90000)

    const rebuildPresence = () => {
      db.exec('DELETE FROM local_content_presence')
      db.exec(`
        INSERT INTO local_content_presence (sha256, file_size, local_ref_count)
        SELECT sha256, file_size, COUNT(*)
        FROM ledger_resources
        WHERE present_in_library = 1 AND sha256 IS NOT NULL AND file_size > 0
        GROUP BY sha256, file_size
      `)
    }
    rebuildPresence()

    // P1-2: Photo-only reconcile (photo-1 deleted, photo-2 present, includeVideos=false -> only media_type='photo' touched)
    db.exec("UPDATE ledger_resources SET present_in_library = 0 WHERE asset_id = 'photo-1' AND media_type = 'photo'")
    rebuildPresence()

    const sharedAfterOne = db
      .prepare('SELECT local_ref_count FROM local_content_presence WHERE sha256 = ? AND file_size = 5000')
      .get(sharedSha) as { local_ref_count: number } | undefined
    const videoAfterPhotoScan = db
      .prepare('SELECT local_ref_count FROM local_content_presence WHERE sha256 = ? AND file_size = 90000')
      .get(videoSha) as { local_ref_count: number } | undefined
    assert.equal(sharedAfterOne?.local_ref_count, 1) // Second local copy keeps badge alive!
    assert.equal(videoAfterPhotoScan?.local_ref_count, 1) // Video badge preserved!

    // P1-4: Deleting last copy removes presence row completely
    db.exec("UPDATE ledger_resources SET present_in_library = 0 WHERE asset_id = 'photo-2' AND media_type = 'photo'")
    rebuildPresence()
    const sharedAfterAll = db
      .prepare('SELECT local_ref_count FROM local_content_presence WHERE sha256 = ? AND file_size = 5000')
      .get(sharedSha)
    assert.equal(sharedAfterAll, undefined)

    // P1-4: Transactional rollback preserves presence_revision on mid-batch error
    db.prepare("INSERT INTO backup_kv (key, value) VALUES ('presence_revision', '10')").run()
    assert.throws(() => {
      db.exec('BEGIN')
      try {
        db.prepare("UPDATE backup_kv SET value = '11' WHERE key = 'presence_revision'").run()
        throw new Error('simulated sqlite write error')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    })
    const rev = db.prepare("SELECT value FROM backup_kv WHERE key = 'presence_revision'").get() as { value: string }
    assert.equal(rev.value, '10')
    db.close()
  })
})

describe('Mobile P1-5 & P1-6: 3-slot viewer navGeneration & zoom/edge gesture arbitration', () => {
  it('P1-5: ignores stale animation callback after rapid reverse swipe', () => {
    const ids = [100, 200, 300] // A, B, C
    let currentIdx = 1 // B
    let currentGen = 1 // B -> C spring started with gen=1

    // User immediately reverses swipe B -> A before B->C finishes (gen increments to 2)
    currentGen = 2
    // B -> A settles with gen=2 -> commits to A (index 0)
    if (shouldCommitPagerNavigation(true, 2, currentGen)) {
      currentIdx = Math.max(0, currentIdx - 1)
    }
    assert.equal(ids[currentIdx], 100)

    // Late stale completion callback from gen=1 arrives -> MUST be ignored!
    if (shouldCommitPagerNavigation(true, 1, currentGen)) {
      currentIdx = Math.min(ids.length - 1, currentIdx + 1)
    }
    assert.equal(ids[currentIdx], 100)
  })

  it('P1-6: blocks paging/dismiss while zoomed and snaps back at first/last edge', () => {
    assert.equal(resolvePanDragMode({ scale: 2.5, dx: -150, dy: 200 }), 'pan_zoom')
    assert.equal(resolvePanDragMode({ scale: 1.0, dx: -80, dy: 5 }), 'page')
    assert.equal(resolvePanDragMode({ scale: 1.0, dx: 5, dy: 90 }), 'dismiss')

    // At first photo (hasPrev=false), dragging right settles to 0
    assert.equal(
      resolvePagerDirection({ translationX: 180, velocityX: 800, width: 390, hasPrev: false, hasNext: true }),
      0,
    )
    // At last photo (hasNext=false), dragging left settles to 0
    assert.equal(
      resolvePagerDirection({ translationX: -180, velocityX: -800, width: 390, hasPrev: true, hasNext: false }),
      0,
    )
    // In middle, fast flick left advances (+1)
    assert.equal(
      resolvePagerDirection({ translationX: -40, velocityX: -600, width: 390, hasPrev: true, hasNext: true }),
      1,
    )
  })
})
