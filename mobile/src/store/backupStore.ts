import { create } from 'zustand'
import type * as MediaLibrary from 'expo-media-library/legacy'
import type {
  MobileBackupTargetsPayload,
  MobileMediaItem,
} from '@contracts/types'
import { mobileApi } from '@/api/client'
import type { StoredSessionMeta } from '@/security/secureStorage'
import {
  type BackupEngineProgress,
  type BackupRunResult,
  INITIAL_ENGINE_PROGRESS,
  type LibraryPermissionState,
  checkWifiSafe,
  mobileBackupEngine,
} from '@/backup/backupEngine'
import type {
  LedgerResourceRow,
  LedgerSummaryCounts,
} from '@/backup/backupLedger'
import {
  type BackupScopeKey,
  DEFAULT_DEVICE_BACKUP_PREFS,
  type DeviceBackupPrefs,
  buildBackupScopeFromMeta,
  clearAllDeviceBackupPrefs,
  isTargetSubdirUnderBase,
  loadDeviceBackupPrefs,
  saveDeviceBackupPrefs,
  serializeBackupScope,
} from '@/backup/backupPrefs'
import { AsyncSerialQueue } from '@/backup/ledgerConcurrency'

export {
  type BackupUiSummary,
  type BackupUiTone,
  deriveBackupUiSummary,
} from '@/backup/backupPolicy'

const EMPTY_COUNTS: LedgerSummaryCounts = {
  totalLocal: 0,
  backedUp: 0,
  uploaded: 0,
  verifiedExisting: 0,
  pendingUpload: 0,
  verificationPending: 0,
  icloudOnly: 0,
  failed: 0,
}

interface BackupStoreState {
  scopeKey: BackupScopeKey | null
  scopeSerialized: string | null
  prefs: DeviceBackupPrefs
  permission: LibraryPermissionState
  isWifi: boolean
  targets: MobileBackupTargetsPayload | null
  counts: LedgerSummaryCounts
  progress: BackupEngineProgress
  attentionItems: LedgerResourceRow[]

  hydrateForSession: (meta: StoredSessionMeta | null) => Promise<void>
  refreshNetworkAndPermission: () => Promise<void>
  requestPhotoPermission: () => Promise<LibraryPermissionState>
  refreshTargets: () => Promise<MobileBackupTargetsPayload | null>
  updateBackupPrefs: (patch: Partial<DeviceBackupPrefs>) => Promise<void>
  triggerSyncNow: () => Promise<void>
  triggerSelectedBackup: (
    assets: MediaLibrary.Asset[],
  ) => Promise<BackupRunResult>
  getBackedUpAssetIds: (assets: MediaLibrary.Asset[]) => Promise<Set<string>>
  abortCurrentSync: () => Promise<void>
  triggerBadgeScan: () => Promise<void>
  syncPresenceOnly: () => Promise<void>
  retryPendingOrFailed: (states: Array<'failed' | 'verification_pending' | 'icloud_only'>) => Promise<void>
  loadAttentionItems: () => Promise<void>
  resolvePageBadges: (items: MobileMediaItem[]) => Promise<void>
  resolveDetailBadge: (item: MobileMediaItem) => Promise<void>
  abortAndResetSession: (opts?: { wipeDb?: boolean; wipePrefs?: boolean }) => Promise<void>
}

// Monotonic session generation counter prevents stale hydrateForSession/refreshTargets from resurrecting a logged-out session
let sessionGen = 0
// Strictly serializes hydrateForSession and abortAndResetSession so concurrent calls never close SQLite under an active transaction
const lifecycleQueue = new AsyncSerialQueue()

export const useBackupStore = create<BackupStoreState>((set, get) => {
  mobileBackupEngine.setListeners({
    onProgress: (progress) => set({ progress }),
    onCounts: (counts) => set({ counts }),
    onWifiBlocked: () => set({ isWifi: false }),
  })

  const resetSessionUnlocked = async (opts?: { wipeDb?: boolean; wipePrefs?: boolean }) => {
    const wipeDb = opts?.wipeDb ?? false
    const wipePrefs = opts?.wipePrefs ?? false
    await mobileBackupEngine.teardownAndWipe(wipeDb)
    if (wipePrefs) {
      await clearAllDeviceBackupPrefs()
    }
    set({
      scopeKey: null,
      scopeSerialized: null,
      prefs: { ...DEFAULT_DEVICE_BACKUP_PREFS },
      targets: null,
      counts: { ...EMPTY_COUNTS },
      progress: { ...INITIAL_ENGINE_PROGRESS },
      attentionItems: [],
    })
  }

  return {
    scopeKey: null,
    scopeSerialized: null,
    prefs: { ...DEFAULT_DEVICE_BACKUP_PREFS },
    permission: 'unknown',
    isWifi: false,
    targets: null,
    counts: { ...EMPTY_COUNTS },
    progress: { ...INITIAL_ENGINE_PROGRESS },
    attentionItems: [],

    hydrateForSession: async (meta) => {
      const myGen = ++sessionGen
      await lifecycleQueue.run(async () => {
        if (myGen !== sessionGen) return
        try {
          const isOwner = meta?.preset === 'owner'
          const isCustomBackupRole = Boolean(
            meta?.roleId &&
              meta?.pinnedBackupStorageId &&
              (meta?.scopes || []).includes('upload:append'),
          )
          // Freeze backup engine cleanly (NEVER wipeDb) during Read-Only Debug Preview or non-backup roles
          if (!meta || meta.debugImpersonating || (!isOwner && !isCustomBackupRole)) {
            await resetSessionUnlocked({ wipeDb: false, wipePrefs: false })
            return
          }
          const nextScope = buildBackupScopeFromMeta(meta)
          const nextSer = serializeBackupScope(nextScope)
          const prevSer = get().scopeSerialized
          const alreadyOpenSameScope =
            prevSer === nextSer && mobileBackupEngine.ledger.isOpenForScope(nextScope)

          if (prevSer && prevSer !== nextSer) {
            await mobileBackupEngine.teardownAndWipe(true)
            if (myGen !== sessionGen) return
          }
          let prefs = await loadDeviceBackupPrefs(nextScope)
          if (myGen !== sessionGen) return
          // For custom backup roles, enforce server-pinned storage & folder automatically
          if (isCustomBackupRole && meta.pinnedBackupStorageId && meta.pinnedBackupSubdir) {
            const pinnedStorageId = 1 // personal workspace always exposes its vault at storage_id = 1
            if (
              prefs.storageId !== pinnedStorageId ||
              prefs.targetSubdir !== meta.pinnedBackupSubdir
            ) {
              prefs = {
                ...prefs,
                storageId: pinnedStorageId,
                storageName: meta.roleName ? `${meta.roleName} 개인 보관함` : '개인 백업 폴더',
                targetSubdir: meta.pinnedBackupSubdir,
              }
              await saveDeviceBackupPrefs(nextScope, prefs)
              if (myGen !== sessionGen) return
            }
          }
          if (!alreadyOpenSameScope) {
            await mobileBackupEngine.openForScope(nextScope)
            if (myGen !== sessionGen) return
          }
          const [permission, wifi] = await Promise.all([
            mobileBackupEngine.checkLibraryPermission(),
            checkWifiSafe(),
          ])
          if (myGen !== sessionGen) return
          set({
            scopeKey: nextScope,
            scopeSerialized: nextSer,
            prefs,
            permission,
            isWifi: wifi,
          })
          // Avoid duplicate /backup/targets + /backup/presence/changes bursts when session refresh keeps the same scope
          if (!alreadyOpenSameScope) {
            void get().refreshTargets()
            void get().syncPresenceOnly()
            // Auto-start backup on cold app launch when auto-backup is enabled and configured
            if (
              prefs.enabled &&
              prefs.storageId &&
              prefs.targetSubdir.trim() &&
              permission !== 'denied' &&
              (!prefs.wifiOnly || wifi)
            ) {
              void get().triggerSyncNow()
            }
          }
        } catch (err) {
          console.warn('[DasfolioBackup] hydrateForSession failed:', err)
        }
      })
    },

    refreshNetworkAndPermission: async () => {
      const myGen = sessionGen
      const [permission, wifi] = await Promise.all([
        mobileBackupEngine.checkLibraryPermission(),
        checkWifiSafe(),
      ])
      if (myGen !== sessionGen) return
      set({ permission, isWifi: wifi })
    },

    requestPhotoPermission: async () => {
      const permission = await mobileBackupEngine.requestLibraryPermission()
      set({ permission })
      return permission
    },

    refreshTargets: async () => {
      const myGen = sessionGen
      if (!get().scopeKey) return null
      try {
        const targets = await mobileApi.getBackupTargets()
        if (myGen !== sessionGen) return null
        set({ targets })
        return targets
      } catch {
        return null
      }
    },

    updateBackupPrefs: async (patch) => {
      const scope = get().scopeKey
      if (!scope) return
      const prev = get().prefs
      const next: DeviceBackupPrefs = { ...prev, ...patch }
      await saveDeviceBackupPrefs(scope, next)
      set({ prefs: next })
      const shouldAbort =
        (prev.enabled && !next.enabled) ||
        (!prev.wifiOnly && next.wifiOnly) ||
        prev.storageId !== next.storageId ||
        prev.targetSubdir !== next.targetSubdir
      if (shouldAbort) {
        await mobileBackupEngine.abortCurrentRun()
      }
    },

    triggerSyncNow: async () => {
      const myGen = sessionGen
      const { scopeKey, prefs, targets } = get()
      if (!scopeKey || !prefs.enabled) return
      await get().refreshNetworkAndPermission()
      if (myGen !== sessionGen) return
      // Enforce Wi-Fi guard BEFORE touching network for refreshTargets()
      if (get().prefs.wifiOnly && !get().isWifi) return
      const freshTargets = (await get().refreshTargets()) ?? targets
      if (myGen !== sessionGen) return
      await mobileBackupEngine.run({
        scope: scopeKey,
        prefs: get().prefs,
        targets: freshTargets,
        mode: 'backup',
      })
    },

    triggerSelectedBackup: async (assets) => {
      const myGen = sessionGen
      const { scopeKey, targets } = get()
      if (!scopeKey || assets.length === 0) {
        return {
          status: 'error',
          error: '백업할 사진을 먼저 선택해 주세요.',
          uploaded: 0,
          skipped: 0,
          failed: 0,
        }
      }
      await get().refreshNetworkAndPermission()
      if (myGen !== sessionGen) {
        return {
          status: 'aborted',
          error: '세션이 변경되었습니다.',
          uploaded: 0,
          skipped: 0,
          failed: 0,
        }
      }
      if (get().permission === 'denied') {
        return {
          status: 'error',
          error: '사진 접근 권한을 허용해 주세요.',
          uploaded: 0,
          skipped: 0,
          failed: 0,
        }
      }
      if (!get().prefs.storageId || !get().prefs.targetSubdir.trim()) {
        return {
          status: 'storage_unavailable',
          error: '백업 대상 DAS 폴더를 먼저 지정해 주세요.',
          uploaded: 0,
          skipped: 0,
          failed: 0,
        }
      }
      if (get().prefs.wifiOnly && !get().isWifi) {
        return {
          status: 'wifi_blocked',
          error: 'Wi-Fi 연결이 필요합니다. (모바일 데이터로 올리려면 "Wi-Fi에서만 백업"을 꺼 주세요)',
          uploaded: 0,
          skipped: 0,
          failed: 0,
        }
      }
      const freshTargets = (await get().refreshTargets()) ?? targets
      if (myGen !== sessionGen) {
        return {
          status: 'aborted',
          error: '세션이 변경되었습니다.',
          uploaded: 0,
          skipped: 0,
          failed: 0,
        }
      }
      return mobileBackupEngine.run({
        scope: scopeKey,
        prefs: get().prefs,
        targets: freshTargets,
        mode: 'selected_backup',
        selectedAssets: assets,
      })
    },

    getBackedUpAssetIds: async (assets) => {
      if (!get().scopeKey) return new Set<string>()
      return mobileBackupEngine.getBackedUpAssetIds(assets)
    },

    abortCurrentSync: async () => {
      await mobileBackupEngine.abortCurrentRun()
    },

    triggerBadgeScan: async () => {
      const myGen = sessionGen
      const { scopeKey, prefs, targets } = get()
      if (!scopeKey || !prefs.showBackedUpBadge) return
      await get().refreshNetworkAndPermission()
      if (myGen !== sessionGen || get().permission === 'denied') return
      await mobileBackupEngine.run({
        scope: scopeKey,
        prefs: get().prefs,
        targets,
        mode: 'badge_only',
      })
    },

    syncPresenceOnly: async () => {
      if (!get().scopeKey) return
      try {
        await mobileBackupEngine.syncPresenceCursor()
      } catch {
        // offline or transient
      }
    },

    retryPendingOrFailed: async (states) => {
      const { scopeKey, prefs } = get()
      if (!scopeKey) return
      await mobileBackupEngine.ledger.resetRetryableStates(states)
      await get().loadAttentionItems()
      if (prefs.enabled) {
        await get().triggerSyncNow()
      } else {
        await get().triggerBadgeScan()
      }
    },

    loadAttentionItems: async () => {
      if (!get().scopeKey) {
        set({ attentionItems: [] })
        return
      }
      try {
        const items = await mobileBackupEngine.ledger.listAttentionItems(100)
        set({ attentionItems: items })
      } catch {
        set({ attentionItems: [] })
      }
    },

    resolvePageBadges: async (items) => {
      if (!get().scopeKey || !get().prefs.showBackedUpBadge) return
      await mobileBackupEngine.resolvePageBadges(items)
    },

    resolveDetailBadge: async (item) => {
      if (!get().scopeKey || !get().prefs.showBackedUpBadge) return
      await mobileBackupEngine.resolveDetailBadge(item)
    },

    abortAndResetSession: async (opts) => {
      sessionGen += 1
      await lifecycleQueue.run(async () => {
        try {
          await resetSessionUnlocked(opts)
        } catch (err) {
          console.warn('[DasfolioBackup] abortAndResetSession failed:', err)
        }
      })
    },
  }
})
