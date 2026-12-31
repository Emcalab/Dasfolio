import AsyncStorage from '@react-native-async-storage/async-storage'
import type { StoredSessionMeta } from '@/security/secureStorage'
import { serializeBackupScopeKey } from '@/utils/workspaceScope'
export { isTargetSubdirUnderBase } from './backupPolicy'

export interface DeviceBackupPrefs {
  /** Strictly OFF by default on every new device pairing. */
  enabled: boolean
  storageId: number | null
  storageName: string
  /** Relative folder path inside the storage's configured mobile backup base directory. */
  targetSubdir: string
  wifiOnly: boolean
  includeVideos: boolean
  /** Whether the user has opted into showing the "백업됨" badge on the Photos tab (owner only). */
  showBackedUpBadge: boolean
}

export const DEFAULT_DEVICE_BACKUP_PREFS: DeviceBackupPrefs = {
  enabled: false,
  storageId: null,
  storageName: '',
  targetSubdir: '',
  wifiOnly: true,
  includeVideos: true,
  showBackedUpBadge: true,
}

export interface BackupScopeKey {
  serverId: string
  principalId: string
  deviceId: string
  catalogEpoch: number
  workspaceId?: string
}

export function buildBackupScopeFromMeta(meta: StoredSessionMeta): BackupScopeKey {
  const wsId = meta.roleId || meta.workspaceId || 'owner'
  return {
    serverId: meta.serverId || 'unknown',
    principalId: meta.roleId ? meta.roleId : (meta.preset || 'owner'),
    deviceId: meta.deviceId,
    catalogEpoch: meta.catalogEpoch || 1,
    workspaceId: wsId,
  }
}

export function serializeBackupScope(scope: BackupScopeKey): string {
  return serializeBackupScopeKey(scope)
}

const PREF_PREFIX = 'dasfolio.mobile.backup_prefs.v1.'

export function getBackupPrefsStorageKey(scope: BackupScopeKey): string {
  return `${PREF_PREFIX}${serializeBackupScope(scope)}`
}

export async function loadDeviceBackupPrefs(scope: BackupScopeKey): Promise<DeviceBackupPrefs> {
  try {
    const raw = await AsyncStorage.getItem(getBackupPrefsStorageKey(scope))
    if (!raw) return { ...DEFAULT_DEVICE_BACKUP_PREFS }
    const parsed = JSON.parse(raw) as Partial<DeviceBackupPrefs>
    return {
      ...DEFAULT_DEVICE_BACKUP_PREFS,
      ...parsed,
      targetSubdir: typeof parsed.targetSubdir === 'string' ? parsed.targetSubdir.normalize('NFC').trim() : '',
      enabled: Boolean(parsed.enabled),
      wifiOnly: parsed.wifiOnly !== false,
      includeVideos: parsed.includeVideos !== false,
      showBackedUpBadge: parsed.showBackedUpBadge !== false,
    }
  } catch {
    return { ...DEFAULT_DEVICE_BACKUP_PREFS }
  }
}

export async function saveDeviceBackupPrefs(
  scope: BackupScopeKey,
  prefs: DeviceBackupPrefs,
): Promise<void> {
  await AsyncStorage.setItem(getBackupPrefsStorageKey(scope), JSON.stringify(prefs))
}

export async function clearAllDeviceBackupPrefs(): Promise<void> {
  try {
    const allKeys = await AsyncStorage.getAllKeys()
    const matching = allKeys.filter((k) => k.startsWith(PREF_PREFIX))
    if (matching.length > 0) {
      await AsyncStorage.multiRemove(matching)
    }
  } catch {
    // ignore cleanup failures
  }
}
