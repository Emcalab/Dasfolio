import type { MobileWorkspaceMode } from '../../../packages/mobile-contracts/src/types.ts'

export function withWorkspaceQuery(path: string, workspace?: MobileWorkspaceMode): string {
  if (workspace !== 'personal') return path
  const sep = path.includes('?') ? '&' : '?'
  return `${path}${sep}workspace=personal`
}

export function buildWorkspaceCachePrefix(
  workspace?: MobileWorkspaceMode,
  workspaceId?: string | null,
): string {
  if (workspace === 'personal') {
    return `personal:${workspaceId || 'ws'}`
  }
  return 'shared'
}

export function buildScopedMediaCacheKey(params: {
  serverId: string
  catalogEpoch: number
  kind: 'thumb' | 'preview' | 'face'
  id: number
  updatedAt?: string
  workspace?: MobileWorkspaceMode
  workspaceId?: string | null
}): string {
  const wsScope = buildWorkspaceCachePrefix(params.workspace, params.workspaceId)
  return `${params.serverId}:${params.catalogEpoch}:${wsScope}:${params.kind}:${params.id}:${params.updatedAt || ''}`
}

export function serializeBackupScopeKey(scope: {
  serverId: string
  principalId: string
  deviceId: string
  catalogEpoch: number
  workspaceId?: string
}): string {
  const base = `${scope.serverId}:${scope.principalId}:${scope.deviceId}:${scope.catalogEpoch}`
  if (scope.workspaceId && scope.workspaceId !== 'owner') {
    return `${base}:ws:${scope.workspaceId}`
  }
  return base
}

export type WorkspaceLabelKind = 'albums' | 'photos' | 'people' | 'general'

const PERSONAL_PREFIX: Record<WorkspaceLabelKind, string> = {
  albums: '내 앨범',
  photos: '내 사진',
  people: '내 인물',
  general: '내 보관함',
}

export function formatPersonalWorkspaceLabel(
  kind: WorkspaceLabelKind,
  roleName?: string | null,
): string {
  const prefix = PERSONAL_PREFIX[kind]
  const clean = (roleName || '').trim()
  return clean ? `${prefix} (${clean})` : prefix
}
