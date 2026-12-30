import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSelectiveBackupCompletionMessage,
  dedupeSelectedAssets,
  filterPickerAssets,
  formatSelectionSummary,
  isVideoAsset,
  selectAllUnbackedAssets,
  toggleAssetSelection,
  type SelectableMediaAsset,
} from '../backup/selectiveBackup.ts'
import {
  deriveBackupUiSummary,
  type BackupUiPolicyInput,
} from '../backup/backupPolicy.ts'

const SAMPLE_ASSETS: SelectableMediaAsset[] = [
  { id: 'a1', filename: 'IMG_0001.JPG', mediaType: 'photo', duration: 0 },
  { id: 'a2', filename: 'IMG_0002.HEIC', mediaType: 'photo', duration: 0 },
  { id: 'a3', filename: 'VID_0003.MOV', mediaType: 'video', duration: 14.5 },
  { id: 'a4', filename: 'IMG_0004.DNG', mediaType: 'photo', duration: 0 },
]

test('dedupeSelectedAssets preserves first occurrence and skips empty IDs', () => {
  const input = [
    SAMPLE_ASSETS[0],
    SAMPLE_ASSETS[1],
    SAMPLE_ASSETS[0],
    { id: '', filename: 'BAD.JPG' },
    SAMPLE_ASSETS[2],
  ]
  const res = dedupeSelectedAssets(input)
  assert.deepEqual(
    res.map((a) => a.id),
    ['a1', 'a2', 'a3'],
  )
})

test('toggleAssetSelection adds and removes cleanly without mutating original map', () => {
  const initial = new Map<string, SelectableMediaAsset>()
  const s1 = toggleAssetSelection(initial, SAMPLE_ASSETS[0])
  assert.equal(initial.size, 0)
  assert.equal(s1.size, 1)
  assert.equal(s1.has('a1'), true)

  const s2 = toggleAssetSelection(s1, SAMPLE_ASSETS[2])
  assert.equal(s2.size, 2)

  const s3 = toggleAssetSelection(s2, SAMPLE_ASSETS[0])
  assert.deepEqual(Array.from(s3.keys()), ['a3'])
})

test('selectAllUnbackedAssets selects only assets not in backedUpIds', () => {
  const backed = new Set(['a1', 'a3'])
  const selected = selectAllUnbackedAssets(new Map(), SAMPLE_ASSETS, backed)
  assert.deepEqual(Array.from(selected.keys()), ['a2', 'a4'])
})

test('filterPickerAssets filters by photo/video and onlyUnbacked', () => {
  const backed = new Set(['a1', 'a3'])
  assert.deepEqual(
    filterPickerAssets(SAMPLE_ASSETS, 'photo', false, backed).map((a) => a.id),
    ['a1', 'a2', 'a4'],
  )
  assert.deepEqual(
    filterPickerAssets(SAMPLE_ASSETS, 'video', false, backed).map((a) => a.id),
    ['a3'],
  )
  assert.deepEqual(
    filterPickerAssets(SAMPLE_ASSETS, 'all', true, backed).map((a) => a.id),
    ['a2', 'a4'],
  )
  assert.deepEqual(
    filterPickerAssets(SAMPLE_ASSETS, 'video', true, backed).map((a) => a.id),
    [],
  )
})

test('isVideoAsset and formatSelectionSummary format Korean counts accurately', () => {
  assert.equal(isVideoAsset(SAMPLE_ASSETS[0]), false)
  assert.equal(isVideoAsset(SAMPLE_ASSETS[2]), true)
  assert.equal(formatSelectionSummary([]), '선택된 항목 없음')
  assert.equal(formatSelectionSummary([SAMPLE_ASSETS[0], SAMPLE_ASSETS[1]]), '사진 2장')
  assert.equal(formatSelectionSummary([SAMPLE_ASSETS[2]]), '동영상 1개')
  assert.equal(
    formatSelectionSummary([SAMPLE_ASSETS[0], SAMPLE_ASSETS[1], SAMPLE_ASSETS[2]]),
    '사진 2장 · 동영상 1개',
  )
})

test('buildSelectiveBackupCompletionMessage handles upload, dedup skip, mixed, and error cases', () => {
  assert.match(
    buildSelectiveBackupCompletionMessage({ total: 3, uploaded: 3, skipped: 0 }),
    /3건.*안전하게 백업/,
  )
  assert.match(
    buildSelectiveBackupCompletionMessage({ total: 2, uploaded: 0, skipped: 2 }),
    /이미 전체 DAS에 백업되어 있어/,
  )
  assert.match(
    buildSelectiveBackupCompletionMessage({ total: 5, uploaded: 3, skipped: 2 }),
    /3건 업로드 완료, 2건은 이미 DAS에 있어/,
  )
  assert.match(
    buildSelectiveBackupCompletionMessage({
      status: 'error',
      total: 2,
      uploaded: 0,
      skipped: 0,
      lastError: 'Wi-Fi 연결 필요',
    }),
    /오류가 발생했습니다: Wi-Fi 연결 필요/,
  )
  assert.match(
    buildSelectiveBackupCompletionMessage({
      status: 'busy',
      total: 2,
      uploaded: 0,
      skipped: 0,
    }),
    /이미 다른 백업이 진행 중/,
  )
  assert.match(
    buildSelectiveBackupCompletionMessage({
      status: 'aborted',
      total: 4,
      uploaded: 1,
      skipped: 1,
    }),
    /중지되었습니다/,
  )
  assert.match(
    buildSelectiveBackupCompletionMessage({
      status: 'wifi_blocked',
      total: 2,
      uploaded: 0,
      skipped: 0,
    }),
    /Wi-Fi/,
  )
  assert.match(
    buildSelectiveBackupCompletionMessage({
      status: 'storage_unavailable',
      total: 2,
      uploaded: 0,
      skipped: 0,
    }),
    /오프라인이거나 쓰기 불가/,
  )
  assert.match(
    buildSelectiveBackupCompletionMessage({
      status: 'completed',
      total: 4,
      uploaded: 2,
      skipped: 1,
      failed: 1,
    }),
    /실패\/대기 1건/,
  )
})

test('deriveBackupUiSummary reports selected_backup progress even when auto-backup is disabled', () => {
  const input: BackupUiPolicyInput = {
    prefs: {
      enabled: false,
      storageId: 1,
      targetSubdir: 'MobileBackup/iPhone',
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
          id: 1,
          name: 'PhotoDAS',
          status: 'online',
          publish_mode: 'hardlink',
          backup_base_dir: 'MobileBackup',
          writable: true,
          inventory_complete: true,
        },
      ],
    },
    counts: {
      totalLocal: 10,
      backedUp: 8,
      uploaded: 5,
      verifiedExisting: 3,
      pendingUpload: 2,
      verificationPending: 0,
      icloudOnly: 0,
      failed: 0,
    },
    progress: {
      running: true,
      mode: 'selected_backup',
      phaseLabel: '선택 사진 확인 중 (2 / 4건)',
      scannedAssets: 2,
      totalAssets: 4,
      uploadedThisRun: 1,
      skippedThisRun: 1,
      lastError: null,
    },
  }

  const summary = deriveBackupUiSummary(input)
  assert.equal(summary.code, 'backing_up')
  assert.equal(summary.label, '선택 사진 백업 중')
  assert.equal(summary.tone, 'info')
  assert.match(summary.detail, /2 \/ 4건/)
})
