import test from 'node:test'
import assert from 'node:assert/strict'
import { describeFilterChips } from '../../../packages/mobile-contracts/src/types.ts'
import { deriveBackupUiSummary } from '../backup/backupPolicy.ts'
import {
  buildScopedMediaCacheKey,
  buildWorkspaceCachePrefix,
  formatPersonalWorkspaceLabel,
  serializeBackupScopeKey,
  withWorkspaceQuery,
} from '../utils/workspaceScope.ts'

test('withWorkspaceQuery appends workspace=personal cleanly without double ?', () => {
  assert.equal(withWorkspaceQuery('/albums', 'shared'), '/albums')
  assert.equal(withWorkspaceQuery('/albums', 'personal'), '/albums?workspace=personal')
  assert.equal(
    withWorkspaceQuery('/faces/proposals?cached=true&offset=0', 'personal'),
    '/faces/proposals?cached=true&offset=0&workspace=personal',
  )
})

test('buildScopedMediaCacheKey isolates shared vs personal workspaces for identical media_id', () => {
  const sharedKey = buildScopedMediaCacheKey({
    serverId: 'srv-1',
    catalogEpoch: 2,
    kind: 'thumb',
    id: 42,
    updatedAt: '2026-01-01',
    workspace: 'shared',
    workspaceId: null,
  })
  const momKey = buildScopedMediaCacheKey({
    serverId: 'srv-1',
    catalogEpoch: 2,
    kind: 'thumb',
    id: 42,
    updatedAt: '2026-01-01',
    workspace: 'personal',
    workspaceId: 'role-mom',
  })
  const dadKey = buildScopedMediaCacheKey({
    serverId: 'srv-1',
    catalogEpoch: 2,
    kind: 'thumb',
    id: 42,
    updatedAt: '2026-01-01',
    workspace: 'personal',
    workspaceId: 'role-dad',
  })

  assert.equal(buildWorkspaceCachePrefix('shared', 'role-mom'), 'shared')
  assert.equal(buildWorkspaceCachePrefix('personal', 'role-mom'), 'personal:role-mom')
  assert.notEqual(sharedKey, momKey)
  assert.notEqual(momKey, dadKey)
})

test('serializeBackupScopeKey preserves legacy 4-segment owner key and namespaces custom roles', () => {
  assert.equal(
    serializeBackupScopeKey({
      serverId: 'srv-1',
      principalId: 'owner',
      deviceId: 'dev-owner',
      catalogEpoch: 3,
      workspaceId: 'owner',
    }),
    'srv-1:owner:dev-owner:3',
  )

  assert.equal(
    serializeBackupScopeKey({
      serverId: 'srv-1',
      principalId: 'role-mom-uuid',
      deviceId: 'dev-mom',
      catalogEpoch: 3,
      workspaceId: 'role-mom-uuid',
    }),
    'srv-1:role-mom-uuid:dev-mom:3:ws:role-mom-uuid',
  )
})

test('formatPersonalWorkspaceLabel formats named personal tabs cleanly', () => {
  assert.equal(formatPersonalWorkspaceLabel('albums', '엄마'), '내 앨범 (엄마)')
  assert.equal(formatPersonalWorkspaceLabel('photos', '엄마'), '내 사진 (엄마)')
  assert.equal(formatPersonalWorkspaceLabel('people', '아빠'), '내 인물 (아빠)')
  assert.equal(formatPersonalWorkspaceLabel('general', '동생'), '내 보관함 (동생)')
  assert.equal(formatPersonalWorkspaceLabel('albums', ''), '내 앨범')
})

test('workspace query + rotation cache-busting ?v= / &v= never produces double question marks', () => {
  const sharedPath = withWorkspaceQuery('/api/mobile/v1/media/42/preview', 'shared')
  const personalPath = withWorkspaceQuery('/api/mobile/v1/media/42/preview', 'personal')
  const appendVer = (p: string, v: string) => `${p}${p.includes('?') ? '&' : '?'}v=${encodeURIComponent(v)}`

  assert.equal(appendVer(sharedPath, '2026-12-31T01:00:00Z'), '/api/mobile/v1/media/42/preview?v=2026-12-31T01%3A00%3A00Z')
  assert.equal(
    appendVer(personalPath, '2026-12-31T01:00:00Z'),
    '/api/mobile/v1/media/42/preview?workspace=personal&v=2026-12-31T01%3A00%3A00Z',
  )
  assert.equal((appendVer(personalPath, '2026-12-31T01:00:00Z').match(/\?/g) || []).length, 1)
})

test('describeFilterChips handles null/undefined safely without crashing Library screen', () => {
  assert.deepEqual(describeFilterChips(undefined), [])
  assert.deepEqual(describeFilterChips(null), [])
})

test('deriveBackupUiSummary accepts pinned_target personal vault with empty backup_base_dir', () => {
  const summary = deriveBackupUiSummary({
    prefs: {
      enabled: true,
      storageId: 1,
      storageName: '개인 보관함',
      targetSubdir: 'MobileBackup/Family',
      wifiOnly: false,
      includeVideos: true,
      showBackedUpBadge: true,
    },
    permission: 'granted',
    isWifi: true,
    targets: {
      readonly_blocked: false,
      can_upload: true,
      chunk_size: 8 * 1024 * 1024,
      max_file_bytes: 1024 * 1024 * 1024,
      sha_backfill: {
        hashed_files: 10,
        total_files: 10,
        hashed_bytes: 1000,
        total_bytes: 1000,
        pending_count: 0,
        failed_count: 0,
        paused: false,
        percent: 100,
      },
      storages: [
        {
          id: 1,
          name: '개인 보관함',
          status: 'online',
          publish_mode: 'atomic_rename',
          backup_base_dir: '',
          writable: true,
          inventory_complete: true,
          inventory_generation: 1,
          total_files: 10,
          hashed_files: 10,
          sha_backfill_pct: 100,
        },
      ],
      pinned_target: {
        storage_id: 2,
        personal_storage_id: 1,
        target_subdir: 'MobileBackup/Family',
        role_id: 'role-1',
        role_name: '가족',
      },
    } as any,
    counts: {
      totalLocal: 5,
      backedUp: 5,
      uploaded: 5,
      verifiedExisting: 0,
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
      currentFilename: null,
      currentBytesSent: 0,
      currentBytesTotal: 0,
      lastError: null,
      lastCompletedAt: null,
    },
  })
  assert.notEqual(summary.code, 'folder_unassigned')
  assert.notEqual(summary.code, 'readonly_blocked')
  assert.equal(summary.code, 'up_to_date')
})
