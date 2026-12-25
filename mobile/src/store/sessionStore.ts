import { create } from 'zustand'
import { configureMobileApi, mobileApi } from '@/api/client'
import { DEMO_ORIGIN, isDemoOrigin } from '@/demo/demoServer'
import { useBackupStore } from '@/store/backupStore'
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

interface SessionStore {
  phase: AuthPhase
  token: string | null
  meta: StoredSessionMeta | null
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
  hasScope: (scope: string) => boolean
}

export const useSessionStore = create<SessionStore>((set, get) => ({
  phase: 'booting',
  token: null,
  meta: null,
  isDemoMode: false,
  prefs: DEFAULT_APP_PREFS,
  revokedBanner: null,

  hydrate: async () => {
    const [prefs, creds] = await Promise.all([loadAppPrefs(), loadCredentials()])
    if (!creds || isDemoOrigin(creds.meta.origin)) {
      if (creds && isDemoOrigin(creds.meta.origin)) {
        await wipeAllCredentialsAndCache()
      }
      set({ phase: 'unpaired', token: null, meta: null, isDemoMode: false, prefs })
      return
    }
    configureMobileApi({
      origin: creds.meta.origin,
      token: creds.token,
      serverId: creds.meta.serverId,
      catalogEpoch: creds.meta.catalogEpoch,
      onRevoked: (reason) => {
        void get().handleRevoked(reason)
      },
    })
    set({
      phase: prefs.biometricLockEnabled ? 'locked' : 'ready',
      token: creds.token,
      meta: creds.meta,
      prefs,
      revokedBanner: null,
    })
    if (!prefs.biometricLockEnabled) {
      void useBackupStore.getState().hydrateForSession(creds.meta)
    }
  },

  completePairing: async (token, meta) => {
    await useBackupStore.getState().abortAndResetSession({ wipeDb: true, wipePrefs: false })
    await saveCredentials(token, meta)
    configureMobileApi({
      origin: meta.origin,
      token,
      serverId: meta.serverId,
      catalogEpoch: meta.catalogEpoch,
      onRevoked: (reason) => {
        void get().handleRevoked(reason)
      },
    })
    set({ phase: 'ready', token, meta, isDemoMode: false, revokedBanner: null })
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
      onRevoked: null,
    })
    set({
      phase: 'ready',
      token: 'demo-token',
      meta: demoMeta,
      isDemoMode: true,
      revokedBanner: null,
    })
  },

  setUnlocked: () => {
    const { token, meta } = get()
    if (token && meta) {
      set({ phase: 'ready' })
      void useBackupStore.getState().hydrateForSession(meta)
    }
  },

  lockNow: () => {
    const { token, prefs } = get()
    if (token && prefs.biometricLockEnabled) {
      set({ phase: 'locked' })
    }
  },

  signOut: async () => {
    const wasDemo = get().isDemoMode || isDemoOrigin(get().meta?.origin)
    // Abort in-flight backup chunks & wipe local backup SQLite/prefs BEFORE clearing session!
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
    configureMobileApi({ origin: '', token: '', onRevoked: null })
    set({
      phase: 'unpaired',
      token: null,
      meta: null,
      isDemoMode: false,
      revokedBanner: offlineBanner,
    })
  },

  handleRevoked: async (reason) => {
    await useBackupStore.getState().abortAndResetSession({ wipeDb: true, wipePrefs: true })
    await wipeAllCredentialsAndCache()
    configureMobileApi({ origin: '', token: '', onRevoked: null })
    set({
      phase: 'unpaired',
      token: null,
      meta: null,
      revokedBanner: reason || 'Mac에서 이 기기의 연결이 해제되어 로컬 캐시와 토큰을 초기화했습니다.',
    })
  },

  updatePrefs: async (patch) => {
    const next = { ...get().prefs, ...patch }
    await saveAppPrefs(next)
    set({ prefs: next })
  },

  refreshSessionMeta: async () => {
    const { token, meta, isDemoMode } = get()
    if (!token || !meta || isDemoMode || isDemoOrigin(meta.origin)) return
    const startedToken = token
    const startedDeviceId = meta.deviceId
    try {
      const latest = await mobileApi.getSession()
      // Guard against logout / revocation / re-pairing while getSession() was in flight
      const current = get()
      if (current.token !== startedToken || current.meta?.deviceId !== startedDeviceId) {
        return
      }
      const updatedMeta: StoredSessionMeta = {
        ...meta,
        displayName: latest.display_name,
        preset: latest.preset,
        scopes: latest.scopes,
        expiresAt: latest.expires_at,
        serverId: latest.server_id,
        catalogEpoch: latest.catalog_epoch,
      }
      await saveCredentials(token, updatedMeta)
      configureMobileApi({
        origin: updatedMeta.origin,
        token,
        serverId: updatedMeta.serverId,
        catalogEpoch: updatedMeta.catalogEpoch,
      })
      set({ meta: updatedMeta })
      if (get().phase === 'ready') {
        void useBackupStore.getState().hydrateForSession(updatedMeta)
      }
    } catch {
      // Offline or transient error: keep cached session meta
    }
  },

  hasScope: (scope: string) => {
    const scopes = get().meta?.scopes || []
    return scopes.includes(scope)
  },
}))
