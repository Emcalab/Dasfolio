import { create } from 'zustand'
import { configureMobileApi, mobileApi } from '@/api/client'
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
  prefs: StoredAppPrefs
  revokedBanner: string | null
  hydrate: () => Promise<void>
  completePairing: (token: string, meta: StoredSessionMeta) => Promise<void>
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
  prefs: DEFAULT_APP_PREFS,
  revokedBanner: null,

  hydrate: async () => {
    const [prefs, creds] = await Promise.all([loadAppPrefs(), loadCredentials()])
    if (!creds) {
      set({ phase: 'unpaired', token: null, meta: null, prefs })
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
  },

  completePairing: async (token, meta) => {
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
    set({ phase: 'ready', token, meta, revokedBanner: null })
  },

  setUnlocked: () => {
    if (get().token && get().meta) {
      set({ phase: 'ready' })
    }
  },

  lockNow: () => {
    const { token, prefs } = get()
    if (token && prefs.biometricLockEnabled) {
      set({ phase: 'locked' })
    }
  },

  signOut: async () => {
    try {
      await mobileApi.logout()
    } catch {
      // ignore offline logout errors; still wipe local state
    }
    await wipeAllCredentialsAndCache()
    configureMobileApi({ origin: '', token: '', onRevoked: null })
    set({ phase: 'unpaired', token: null, meta: null, revokedBanner: null })
  },

  handleRevoked: async (reason) => {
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
    const { token, meta } = get()
    if (!token || !meta) return
    try {
      const latest = await mobileApi.getSession()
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
    } catch {
      // Offline or transient error: keep cached session meta
    }
  },

  hasScope: (scope: string) => {
    const scopes = get().meta?.scopes || []
    return scopes.includes(scope)
  },
}))
