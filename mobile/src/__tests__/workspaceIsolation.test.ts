import test from 'node:test'
import assert from 'node:assert/strict'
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
