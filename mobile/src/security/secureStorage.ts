import * as SecureStore from 'expo-secure-store'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { Image } from 'expo-image'

const KEYS = {
  TOKEN: 'dasfolio.mobile.token.v1',
  SESSION_META: 'dasfolio.mobile.session_meta.v1',
  PREFS: 'dasfolio.mobile.prefs.v1',
} as const

import type { MobileWorkspaceCapabilities } from '@contracts/types'

export interface StoredSessionMeta {
  origin: string
  serverId: string
  catalogEpoch: number
  deviceId: string
  displayName: string
  preset: 'owner' | 'friend_curate' | 'friend_readonly'
  scopes: string[]
  expiresAt: string
  roleId?: string | null
  roleName?: string | null
  workspaceId?: string
  pinnedBackupStorageId?: number | null
  pinnedBackupSubdir?: string | null
  realPreset?: 'owner' | 'friend_curate' | 'friend_readonly'
  debugImpersonating?: boolean
  workspaceCapabilities?: MobileWorkspaceCapabilities
}

export interface StoredAppPrefs {
  biometricLockEnabled: boolean
  strictBiometricOnly: boolean
  themePreference: 'dark' | 'light' | 'system'
  gridColumns: 3 | 4 | 5
  albumColumns: 2 | 3 | 4
  albumSort: 'updated' | 'captured' | 'name' | 'count'
  stackRawJpg: boolean
}

export const DEFAULT_APP_PREFS: StoredAppPrefs = {
  biometricLockEnabled: false,
  strictBiometricOnly: false,
  themePreference: 'dark',
  gridColumns: 3,
  albumColumns: 2,
  albumSort: 'updated',
  stackRawJpg: true,
}

const SECURE_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
}

export async function saveCredentials(token: string, meta: StoredSessionMeta): Promise<void> {
  await SecureStore.setItemAsync(KEYS.TOKEN, token, SECURE_OPTS)
  await SecureStore.setItemAsync(KEYS.SESSION_META, JSON.stringify(meta), SECURE_OPTS)
}

export async function loadCredentials(): Promise<{
  token: string
  meta: StoredSessionMeta
} | null> {
  const [token, rawMeta] = await Promise.all([
    SecureStore.getItemAsync(KEYS.TOKEN, SECURE_OPTS),
    SecureStore.getItemAsync(KEYS.SESSION_META, SECURE_OPTS),
  ])
  if (!token || !rawMeta) return null
  try {
    const meta = JSON.parse(rawMeta) as StoredSessionMeta
    if (!meta?.origin || !meta?.deviceId) return null
    return { token, meta }
  } catch {
    return null
  }
}

export async function updateStoredToken(token: string, expiresAt: string): Promise<void> {
  const existing = await loadCredentials()
  if (!existing) return
  await saveCredentials(token, { ...existing.meta, expiresAt })
}

export async function wipeAllCredentialsAndCache(): Promise<void> {
  await Promise.allSettled([
    SecureStore.deleteItemAsync(KEYS.TOKEN, SECURE_OPTS),
    SecureStore.deleteItemAsync(KEYS.SESSION_META, SECURE_OPTS),
    Image.clearDiskCache(),
    Image.clearMemoryCache(),
    AsyncStorage.clear(),
  ])
}

export async function loadAppPrefs(): Promise<StoredAppPrefs> {
  try {
    const raw = await AsyncStorage.getItem(KEYS.PREFS)
    if (!raw) return DEFAULT_APP_PREFS
    const parsed = JSON.parse(raw) as Partial<StoredAppPrefs>
    const albumColumns =
      parsed.albumColumns === 2 || parsed.albumColumns === 3 || parsed.albumColumns === 4
        ? parsed.albumColumns
        : DEFAULT_APP_PREFS.albumColumns
    const albumSort =
      parsed.albumSort === 'updated' ||
      parsed.albumSort === 'captured' ||
      parsed.albumSort === 'name' ||
      parsed.albumSort === 'count'
        ? parsed.albumSort
        : DEFAULT_APP_PREFS.albumSort
    return { ...DEFAULT_APP_PREFS, ...parsed, albumColumns, albumSort }
  } catch {
    return DEFAULT_APP_PREFS
  }
}

export async function saveAppPrefs(prefs: StoredAppPrefs): Promise<void> {
  await AsyncStorage.setItem(KEYS.PREFS, JSON.stringify(prefs))
}
