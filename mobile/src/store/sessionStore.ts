import { create } from 'zustand'
import type { MobileWorkspaceMode } from '@contracts/types'
import { configureMobileApi, mobileApi, resetFaceQueue } from '@/api/client'
import { DEMO_ORIGIN, isDemoOrigin } from '@/demo/demoServer'
import { useBackupStore } from '@/store/backupStore'
import { useBackupBadgeStore } from '@/store/backupBadgeStore'
import { useViewerStore } from '@/store/viewerStore'
import {
  DEFAULT_APP_PREFS,
  StoredAppPrefs,
  StoredSessionMeta,
  loadAppPrefs,
  loadCredentials,
  saveAppPrefs,
  saveCredentials,
  wipeAllCredentialsAndCache,
} from '@/security/secureStorage'

export type AuthPhase = 'booting' | 'unpaired' | 'locked' | 'ready'

export interface DebugRoleOverride {
  debugRole: string
  label: string
}

let sessionAuthGen = 0

interface SessionStore {
  phase: AuthPhase
  token: string | null
  meta: StoredSessionMeta | null
  realMeta: StoredSessionMeta | null
  debugRoleOverride: DebugRoleOverride | null
  isDemoMode: boolean
  prefs: StoredAppPrefs
  revokedBanner: string | null
  hydrate: () => Promise<void>
  completePairing: (token: string, meta: StoredSessionMeta) => Promise<void>
  enterDemoMode: () => Promise<void>
  setUnlocked: () => void
  lockNow: () => void
  signOut: () => Promise<void>
  handleRevoked: (reason: string) => Promise<void>
  updatePrefs: (patch: Partial<StoredAppPrefs>) => Promise<void>
  refreshSessionMeta: () => Promise<void>
  enterDebugPreview: (debugRole: string, label: string) => Promise<void>
  exitDebugPreview: () => Promise<void>
  hasScope: (scope: string) => boolean
  canUsePersonalWorkspace: () => boolean
  canCurateIn: (workspace: MobileWorkspaceMode) => boolean
  canReviewPeopleIn: (workspace: MobileWorkspaceMode) => boolean
  canUploadBackup: () => boolean
}

export const useSessionStore = create<SessionStore>((set, get) => ({
  phase: 'booting',
  token: null,
  meta: null,
  realMeta: null,
  debugRoleOverride: null,
  isDemoMode: false,
  prefs: DEFAULT_APP_PREFS,
  revokedBanner: null,

  hydrate: async () => {
    const [prefs, creds] = await Promise.all([loadAppPrefs(), loadCredentials()])
    if (!creds || isDemoOrigin(creds.meta.origin)) {
      if (creds && isDemoOrigin(creds.meta.origin)) {
        await wipeAllCredentialsAndCache()
      }
      set({
        phase: 'unpaired',
        token: null,
        meta: null,
        realMeta: null,
        debugRoleOverride: null,
        isDemoMode: false,
        prefs,
      })
      return
    }
    configureMobileApi({
      origin: creds.meta.origin,
      token: creds.token,
      serverId: creds.meta.serverId,
      catalogEpoch: creds.meta.catalogEpoch,
      debugRole: null,
      onRevoked: (reason) => {
        void get().handleRevoked(reason)
      },
    })
    set({
      phase: prefs.biometricLockEnabled ? 'locked' : 'ready',
      token: creds.token,
      meta: creds.meta,
      realMeta: creds.meta,
      debugRoleOverride: null,
      prefs,
      revokedBanner: null,
    })
    if (!prefs.biometricLockEnabled) {
      void useBackupStore.getState().hydrateForSession(creds.meta)
    }
  },

  completePairing: async (token, meta) => {
    sessionAuthGen += 1
    await useBackupStore.getState().abortAndResetSession({ wipeDb: true, wipePrefs: false })
    await saveCredentials(token, meta)
    configureMobileApi({
      origin: meta.origin,
      token,
      serverId: meta.serverId,
      catalogEpoch: meta.catalogEpoch,
      debugRole: null,
      onRevoked: (reason) => {
        void get().handleRevoked(reason)
      },
    })
    set({
      phase: 'ready',
      token,
      meta,
      realMeta: meta,
      debugRoleOverride: null,
      isDemoMode: false,
      revokedBanner: null,
    })
    void useBackupStore.getState().hydrateForSession(meta)
  },

  enterDemoMode: async () => {
    const demoMeta: StoredSessionMeta = {
      origin: DEMO_ORIGIN,
      serverId: 'demo-server',
      catalogEpoch: 1,
      deviceId: 'demo-device',
      displayName: 'Dasfolio 데모 체험',
      preset: 'owner',
      realPreset: 'owner',
      scopes: [
        'library:read',
        'preview:read',
        'video:stream',
        'ai:search',
        'search:folders',
        'curate:write',
        'people:read',
        'people:review',
        'audit:read',
        'indexer:control',
        'upload:append',
      ],
      expiresAt: '2099-12-31T23:59:59+00:00',
    }
    configureMobileApi({
      origin: DEMO_ORIGIN,
      token: 'demo-token',
      serverId: demoMeta.serverId,
      catalogEpoch: demoMeta.catalogEpoch,
      debugRole: null,
      onRevoked: null,
    })
    set({
      phase: 'ready',
      token: 'demo-token',
      meta: demoMeta,
      realMeta: demoMeta,
      debugRoleOverride: null,
      isDemoMode: true,
      revokedBanner: null,
    })
  },

  setUnlocked: () => {
    const { token, meta } = get()
    if (token && meta) {
      set({ phase: 'ready' })
      if (!meta.debugImpersonating) {
        void useBackupStore.getState().hydrateForSession(meta)
      }
    }
  },

  lockNow: () => {
    const { token, prefs } = get()
    if (token && prefs.biometricLockEnabled) {
      set({ phase: 'locked' })
    }
  },

  signOut: async () => {
    // Refuse signOut while in debug preview mode to prevent accidental owner logout
    if (get().debugRoleOverride) {
      return
    }
    sessionAuthGen += 1
    const wasDemo = get().isDemoMode || isDemoOrigin(get().meta?.origin)
    await useBackupStore.getState().abortAndResetSession({ wipeDb: true, wipePrefs: !wasDemo })
    let offlineBanner: string | null = null
    if (!wasDemo) {
      try {
        await mobileApi.logout()
      } catch {
        offlineBanner =
          '오프라인 상태에서 연결을 해제했습니다. Mac Dasfolio 설정의 기기 목록에서도 이 기기를 해제해 주세요.'
      }
      await wipeAllCredentialsAndCache()
    } else {
      const existing = await loadCredentials().catch(() => null)
      if (existing && isDemoOrigin(existing.meta.origin)) {
        await wipeAllCredentialsAndCache()
      }
    }
    configureMobileApi({ origin: '', token: '', debugRole: null, onRevoked: null })
    useViewerStore.getState().reset()
    useBackupBadgeStore.getState().clearAll()
    set({
      phase: 'unpaired',
      token: null,
      meta: null,
      realMeta: null,
      debugRoleOverride: null,
      isDemoMode: false,
      revokedBanner: offlineBanner,
    })
  },

  handleRevoked: async (reason) => {
    sessionAuthGen += 1
    await useBackupStore.getState().abortAndResetSession({ wipeDb: true, wipePrefs: true })
    await wipeAllCredentialsAndCache()
    configureMobileApi({ origin: '', token: '', debugRole: null, onRevoked: null })
    useViewerStore.getState().reset()
    useBackupBadgeStore.getState().clearAll()
    set({
      phase: 'unpaired',
      token: null,
      meta: null,
      realMeta: null,
      debugRoleOverride: null,
      revokedBanner: reason || 'Mac에서 이 기기의 연결이 해제되어 로컬 캐시와 토큰을 초기화했습니다.',
    })
  },

  updatePrefs: async (patch) => {
    const next = { ...get().prefs, ...patch }
    await saveAppPrefs(next)
    set({ prefs: next })
  },

  refreshSessionMeta: async () => {
    const { token, meta, realMeta, debugRoleOverride, isDemoMode } = get()
    if (!token || !meta || isDemoMode || isDemoOrigin(meta.origin)) return
    const myGen = sessionAuthGen
    const startedToken = token
    const startedDeviceId = meta.deviceId
    try {
      const latest = await mobileApi.getSession()
      const current = get()
      if (
        myGen !== sessionAuthGen ||
        current.token !== startedToken ||
        current.meta?.deviceId !== startedDeviceId
      ) {
        return
      }
      const updatedMeta: StoredSessionMeta = {
        ...(realMeta || meta),
        displayName: latest.display_name,
        preset: latest.preset,
        scopes: latest.scopes,
        expiresAt: latest.expires_at,
        serverId: latest.server_id,
        catalogEpoch: latest.catalog_epoch,
        roleId: latest.role_id ?? null,
        roleName: latest.role_name ?? null,
        workspaceId: latest.workspace_id ?? 'owner',
        pinnedBackupStorageId: latest.pinned_backup_storage_id ?? null,
        pinnedBackupSubdir: latest.pinned_backup_subdir ?? null,
        realPreset: latest.real_preset ?? latest.preset,
        debugImpersonating: Boolean(latest.debug_impersonating),
        workspaceCapabilities: latest.workspace_capabilities,
      }
      // CRITICAL: Never persist debug preview metadata to SecureStore!
      if (debugRoleOverride || updatedMeta.debugImpersonating) {
        set({ meta: updatedMeta })
        return
      }
      await saveCredentials(token, updatedMeta)
      configureMobileApi({
        origin: updatedMeta.origin,
        token,
        serverId: updatedMeta.serverId,
        catalogEpoch: updatedMeta.catalogEpoch,
        debugRole: null,
      })
      set({ meta: updatedMeta, realMeta: updatedMeta })
      if (get().phase === 'ready') {
        void useBackupStore.getState().hydrateForSession(updatedMeta)
      }
    } catch {
      // Offline or transient error: keep cached session meta
    }
  },

  enterDebugPreview: async (debugRole: string, label: string) => {
    const { token, realMeta, meta, isDemoMode } = get()
    const baseReal = realMeta || meta
    if (!token || !baseReal || isDemoMode) return
    if ((baseReal.realPreset || baseReal.preset) !== 'owner') return

    const myGen = ++sessionAuthGen
    // Freeze backup engine cleanly WITHOUT wiping the owner's SQLite ledger!
    await useBackupStore.getState().abortAndResetSession({ wipeDb: false, wipePrefs: false })
    useViewerStore.getState().reset()
    useBackupBadgeStore.getState().clearAll()
    resetFaceQueue()

    configureMobileApi({
      origin: baseReal.origin,
      token,
      serverId: baseReal.serverId,
      catalogEpoch: baseReal.catalogEpoch,
      debugRole,
    })

    try {
      const previewSession = await mobileApi.getSession()
      if (myGen !== sessionAuthGen) return
      const previewMeta: StoredSessionMeta = {
        ...baseReal,
        displayName: previewSession.display_name,
        preset: previewSession.preset,
        scopes: previewSession.scopes,
        expiresAt: previewSession.expires_at,
        serverId: previewSession.server_id,
        catalogEpoch: previewSession.catalog_epoch,
        roleId: previewSession.role_id ?? null,
        roleName: previewSession.role_name ?? label,
        workspaceId: previewSession.workspace_id ?? 'owner',
        pinnedBackupStorageId: previewSession.pinned_backup_storage_id ?? null,
        pinnedBackupSubdir: previewSession.pinned_backup_subdir ?? null,
        realPreset: 'owner',
        debugImpersonating: true,
        workspaceCapabilities: previewSession.workspace_capabilities,
      }
      set({
        meta: previewMeta,
        realMeta: baseReal,
        debugRoleOverride: { debugRole, label: previewMeta.roleName || label },
      })
    } catch (err) {
      // Roll back header on failure
      configureMobileApi({
        origin: baseReal.origin,
        token,
        serverId: baseReal.serverId,
        catalogEpoch: baseReal.catalogEpoch,
        debugRole: null,
      })
      throw err
    }
  },

  exitDebugPreview: async () => {
    const { token, realMeta, meta } = get()
    const baseReal = realMeta || meta
    if (!token || !baseReal) return
    sessionAuthGen += 1

    configureMobileApi({
      origin: baseReal.origin,
      token,
      serverId: baseReal.serverId,
      catalogEpoch: baseReal.catalogEpoch,
      debugRole: null,
    })
    useViewerStore.getState().reset()
    useBackupBadgeStore.getState().clearAll()
    resetFaceQueue()

    set({
      meta: baseReal,
      realMeta: baseReal,
      debugRoleOverride: null,
    })
    if (get().phase === 'ready') {
      void useBackupStore.getState().hydrateForSession(baseReal)
    }
  },

  hasScope: (scope: string) => {
    const scopes = get().meta?.scopes || []
    return scopes.includes(scope)
  },

  canUsePersonalWorkspace: () => {
    const m = get().meta
    return Boolean(m?.roleId)
  },

  canCurateIn: (workspace: MobileWorkspaceMode) => {
    const m = get().meta
    if (!m || m.debugImpersonating) return false
    if (m.workspaceCapabilities) {
      return workspace === 'personal'
        ? m.workspaceCapabilities.personal.can_curate
        : m.workspaceCapabilities.shared.can_curate
    }
    if (workspace === 'personal') return Boolean(m.roleId)
    return (m.scopes || []).includes('curate:write')
  },

  canReviewPeopleIn: (workspace: MobileWorkspaceMode) => {
    const m = get().meta
    if (!m || m.debugImpersonating) return false
    if (m.workspaceCapabilities) {
      return workspace === 'personal'
        ? m.workspaceCapabilities.personal.can_review_people
        : m.workspaceCapabilities.shared.can_review_people
    }
    if (workspace === 'personal') return Boolean(m.roleId)
    return (m.scopes || []).includes('people:review')
  },

  canUploadBackup: () => {
    const m = get().meta
    if (!m || m.debugImpersonating) return false
    const hasUpload = (m.scopes || []).includes('upload:append')
    if (m.preset === 'owner') return hasUpload
    return Boolean(m.roleId && m.pinnedBackupStorageId && hasUpload)
  },
}))
