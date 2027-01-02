import { Platform } from 'react-native'
import * as MediaLibrary from 'expo-media-library/legacy'
import * as Network from 'expo-network'
import { File as ExpoFile, FileMode } from 'expo-file-system'
import type {
  MobileBackupCheckItem,
  MobileBackupMatchedMedia,
  MobileBackupTargetsPayload,
  MobileMediaItem,
} from '@contracts/types'
import {
  MobileApiError,
  buildBackupChunkUrl,
  getAuthHeaders,
  mobileApi,
  notifyMobileApiRevoked,
} from '@/api/client'
import {
  cancelChunkUploadNative,
  cleanupNativeBackupStaging,
  deleteNativeTempFile,
  hasAccessMediaLocationNative,
  inspectAssetLocalResourcesNative,
  isBackupNativeModuleAvailable,
  isWifiAvailableNative,
  uploadChunkWifiOnlyNative,
} from '../../modules/dasfolio-backup-native/src'
import {
  BackupLedger,
  type LedgerResourceRow,
  type LedgerResourceType,
  type LedgerSummaryCounts,
} from './backupLedger'
import {
  type BackupScopeKey,
  type DeviceBackupPrefs,
  isTargetSubdirUnderBase,
  serializeBackupScope,
} from './backupPrefs'
import { classifyAssetFastPath } from './backupPolicy'
import { SingleFlightRunner } from './ledgerConcurrency'
import { type BackupRunOutcomeStatus, dedupeSelectedAssets } from './selectiveBackup'
import { useBackupBadgeStore } from '@/store/backupBadgeStore'

export type BackupRunMode = 'backup' | 'badge_only' | 'selected_backup'

export interface BackupRunResult {
  status: BackupRunOutcomeStatus
  uploaded: number
  skipped: number
  failed: number
  error?: string
}

const SUPPORTED_BACKUP_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.tif', '.tiff', '.bmp',
  '.cr2', '.cr3', '.nef', '.nrw', '.arw', '.srf', '.sr2', '.dng', '.raf', '.orf', '.rw2', '.pef', '.srw', '.3fr', '.iiq', '.rwl',
  '.mp4', '.mov', '.m4v', '.mkv', '.avi', '.mts', '.m2ts', '.3gp',
])

function isSupportedBackupFilename(filename: string): boolean {
  const dot = filename.lastIndexOf('.')
  if (dot <= 0 || dot === filename.length - 1) return false
  return SUPPORTED_BACKUP_EXTS.has(filename.slice(dot).toLowerCase())
}

export type LibraryPermissionState = 'unknown' | 'granted' | 'limited' | 'denied'

export interface BackupEngineProgress {
  running: boolean
  mode: BackupRunMode | null
  phaseLabel: string
  scannedAssets: number
  totalAssets: number | null
  uploadedThisRun: number
  skippedThisRun: number
  currentFilename: string | null
  currentBytesSent: number
  currentBytesTotal: number
  lastError: string | null
  lastCompletedAt: number | null
}

export const INITIAL_ENGINE_PROGRESS: BackupEngineProgress = {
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
}

interface InspectedLocalResource {
  resourceType: LedgerResourceType
  uri: string
  filename: string
  fileSize: number
  isTempFile: boolean
}

function formatLocalYYMMDD(ms: number | null | undefined): string | null {
  if (!ms || ms <= 0) return null
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  const yy = String(d.getFullYear() % 100).padStart(2, '0')
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yy}${mm}${dd}`
}

function assetFingerprint(asset: MediaLibrary.Asset): string {
  return `${asset.filename}|${asset.modificationTime || 0}|${asset.creationTime || 0}|${asset.width}x${asset.height}|${asset.duration || 0}`
}

function assetMediaKind(asset: MediaLibrary.Asset): 'photo' | 'video' {
  return asset.mediaType === 'video' ? 'video' : 'photo'
}

function isAbortError(err: unknown): boolean {
  if (!err) return false
  if (err instanceof Error && err.name === 'AbortError') return true
  if (typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ABORTED') {
    return true
  }
  return false
}

function isFatalBackupError(err: unknown): boolean {
  if (!(err instanceof MobileApiError)) return false
  if (err.status === 401 || err.status === 403 || err.status === 507 || err.code === 'WIFI_REQUIRED') {
    return true
  }
  // Destination/base-folder config errors must abort the batch instead of marking every photo failed
  if (err.status === 409 || err.status === 422) {
    const msg = err.message || ''
    if (
      msg.includes('기준 폴더') ||
      msg.includes('1단계 폴더') ||
      msg.includes('백업 폴더를 선택')
    ) {
      return true
    }
  }
  return false
}

export async function checkWifiSafe(): Promise<boolean> {
  // Tailscale/VPN-safe check: prefer native module on Android (checks underlying Wi-Fi behind VPN)
  if (Platform.OS === 'android' && isBackupNativeModuleAvailable) {
    const nativeWifi = await isWifiAvailableNative()
    if (nativeWifi !== null) return nativeWifi
  }
  try {
    const net = await Network.getNetworkStateAsync()
    if (!net.isConnected) return false
    // On iOS with Tailscale VPN, expo-network may report VPN while URLSession enforces allowsCellularAccess=false
    if (net.type === Network.NetworkStateType.WIFI) return true
    if (Platform.OS === 'ios' && net.type === Network.NetworkStateType.VPN) return true
    return false
  } catch {
    return false
  }
}

let reqSeq = 0
function nextChunkReqId(): string {
  reqSeq += 1
  return `chk_${Date.now()}_${reqSeq}`
}

export class MobileBackupEngine {
  readonly ledger = new BackupLedger()
  private currentRun: Promise<BackupRunResult> | null = null
  private currentMode: BackupRunMode | null = null
  private abortController: AbortController | null = null
  private activeScope: BackupScopeKey | null = null
  private readonly presenceSyncRunner = new SingleFlightRunner<void>()
  private presenceSyncEpoch = 0
  private presenceAbortController: AbortController | null = null
  private tearingDown = false
  private onProgress: ((p: BackupEngineProgress) => void) | null = null
  private onCounts: ((c: LedgerSummaryCounts) => void) | null = null
  private onWifiBlocked: (() => void) | null = null
  private progress: BackupEngineProgress = { ...INITIAL_ENGINE_PROGRESS }

  setListeners(opts: {
    onProgress?: (p: BackupEngineProgress) => void
    onCounts?: (c: LedgerSummaryCounts) => void
    onWifiBlocked?: () => void
  }): void {
    this.onProgress = opts.onProgress ?? null
    this.onCounts = opts.onCounts ?? null
    this.onWifiBlocked = opts.onWifiBlocked ?? null
  }

  private lastProgressEmitMs = 0

  private emitProgress(patch: Partial<BackupEngineProgress>): void {
    this.progress = { ...this.progress, ...patch }
    const now = Date.now()
    const isByteTickOnly =
      'currentBytesSent' in patch &&
      !('running' in patch) &&
      !('phaseLabel' in patch) &&
      !('uploadedThisRun' in patch) &&
      !('skippedThisRun' in patch) &&
      !('lastError' in patch) &&
      !('totalAssets' in patch) &&
      this.progress.currentBytesSent < this.progress.currentBytesTotal
    if (isByteTickOnly && now - this.lastProgressEmitMs < 150) {
      return
    }
    this.lastProgressEmitMs = now
    this.onProgress?.(this.progress)
  }

  private async emitCounts(): Promise<void> {
    try {
      const counts = await this.ledger.getSummaryCounts()
      this.onCounts?.(counts)
    } catch {
      // ignore if ledger closed during teardown
    }
  }

  async openForScope(scope: BackupScopeKey): Promise<void> {
    const nextSer = serializeBackupScope(scope)
    const prevSer = this.activeScope ? serializeBackupScope(this.activeScope) : null
    if (prevSer !== nextSer) {
      this.presenceSyncEpoch += 1
      this.presenceAbortController?.abort()
      this.presenceAbortController = null
      await this.presenceSyncRunner.waitForAll()
    }
    this.activeScope = scope
    await this.ledger.openForScope(scope)
    await cleanupNativeBackupStaging()
    await this.emitCounts()
  }

  async abortCurrentRun(): Promise<void> {
    if (this.abortController) {
      this.abortController.abort()
    }
    if (this.currentRun) {
      try {
        await this.currentRun
      } catch {
        // ignore abort
      }
    }
    this.emitProgress({
      running: false,
      mode: null,
      phaseLabel: '',
      currentFilename: null,
      currentBytesSent: 0,
      currentBytesTotal: 0,
    })
  }

  async teardownAndWipe(wipeDb: boolean): Promise<void> {
    this.tearingDown = true
    this.presenceSyncEpoch += 1
    this.activeScope = null
    this.presenceAbortController?.abort()
    this.presenceAbortController = null
    try {
      await this.abortCurrentRun()
      await this.presenceSyncRunner.waitForAll()
      await cleanupNativeBackupStaging()
      if (wipeDb) {
        await this.ledger.wipeCurrent()
      } else {
        await this.ledger.close()
      }
      useBackupBadgeStore.getState().clearAll()
      this.progress = { ...INITIAL_ENGINE_PROGRESS }
      this.onProgress?.(this.progress)
    } finally {
      this.tearingDown = false
    }
  }

  async checkLibraryPermission(): Promise<LibraryPermissionState> {
    try {
      const perm = await MediaLibrary.getPermissionsAsync(false)
      if (perm.status !== 'granted') return 'denied'
      if (Platform.OS === 'android' && !(await hasAccessMediaLocationNative())) {
        return 'denied'
      }
      if (perm.accessPrivileges === 'limited') return 'limited'
      return 'granted'
    } catch {
      return 'denied'
    }
  }

  async requestLibraryPermission(): Promise<LibraryPermissionState> {
    try {
      const perm = await MediaLibrary.requestPermissionsAsync(false)
      if (perm.status !== 'granted') return 'denied'
      if (perm.accessPrivileges === 'limited') return 'limited'
      return 'granted'
    } catch {
      return 'denied'
    }
  }

  async syncPresenceCursor(signal?: AbortSignal): Promise<void> {
    if (this.tearingDown) return
    const scope = this.activeScope
    if (!scope || !this.ledger.isOpenForScope(scope)) return
    const epoch = this.presenceSyncEpoch
    const flightKey = `${epoch}:${serializeBackupScope(scope)}`

    return this.presenceSyncRunner.run(
      flightKey,
      async () => {
        if (
          this.tearingDown ||
          this.presenceSyncEpoch !== epoch ||
          !this.ledger.isOpenForScope(scope)
        ) {
          return
        }
        const ctrl = new AbortController()
        this.presenceAbortController = ctrl
        try {
          let cursor = Number((await this.ledger.getKv('presence_revision')) || '0')
          if (!Number.isFinite(cursor) || cursor < 0) cursor = 0

          let safetyLoops = 0
          let changed = false
          let dirtySinceBump = false
          while (safetyLoops < 10000) {
            if (
              this.tearingDown ||
              ctrl.signal.aborted ||
              this.presenceSyncEpoch !== epoch ||
              !this.ledger.isOpenForScope(scope)
            ) {
              break
            }
            safetyLoops += 1
            const res = await mobileApi.getBackupPresenceChanges(cursor, 1000, ctrl.signal)
            if (
              this.tearingDown ||
              ctrl.signal.aborted ||
              this.presenceSyncEpoch !== epoch ||
              !this.ledger.isOpenForScope(scope)
            ) {
              break
            }
            // Advance by the last returned event revision while has_more is true so no events are skipped
            const nextCursor =
              res.has_more && res.events.length > 0
                ? res.events[res.events.length - 1].revision
                : res.latest_revision
            await this.ledger.applyPresenceChanges(res.storages, res.events, nextCursor)
            if (
              this.tearingDown ||
              ctrl.signal.aborted ||
              this.presenceSyncEpoch !== epoch ||
              !this.ledger.isOpenForScope(scope)
            ) {
              break
            }
            if (res.events.length > 0 || nextCursor !== cursor) {
              changed = true
              dirtySinceBump = true
            }
            cursor = nextCursor
            if (dirtySinceBump && safetyLoops % 10 === 0) {
              useBackupBadgeStore.getState().bumpRevision()
              dirtySinceBump = false
            }
            if (!res.has_more || res.events.length === 0) break
          }
          if (
            changed &&
            dirtySinceBump &&
            !this.tearingDown &&
            !ctrl.signal.aborted &&
            this.presenceSyncEpoch === epoch &&
            this.ledger.isOpenForScope(scope)
          ) {
            useBackupBadgeStore.getState().bumpRevision()
          }
        } catch (err) {
          if ((ctrl.signal.aborted || this.tearingDown) && isAbortError(err)) {
            return
          }
          throw err
        } finally {
          if (this.presenceAbortController === ctrl) {
            this.presenceAbortController = null
          }
        }
      },
      signal,
    )
  }

  async resolvePageBadges(items: MobileMediaItem[]): Promise<void> {
    if (this.tearingDown) return
    const scope = this.activeScope
    if (!scope || !this.ledger.isOpenForScope(scope)) return
    if (items.length === 0) return
    const epoch = this.presenceSyncEpoch
    try {
      const patch = await this.ledger.queryBadgeStatesForPage(items)
      if (!this.tearingDown && this.presenceSyncEpoch === epoch && this.ledger.isOpenForScope(scope)) {
        useBackupBadgeStore.getState().mergeBadges(patch)
      }
    } catch {
      // ignore if ledger closing
    }
  }

  async resolveDetailBadge(item: MobileMediaItem): Promise<void> {
    if (this.tearingDown) return
    const scope = this.activeScope
    if (!scope || !this.ledger.isOpenForScope(scope)) return
    const epoch = this.presenceSyncEpoch
    try {
      const patch = await this.ledger.queryBadgeStatesForPage([item])
      if (!this.tearingDown && this.presenceSyncEpoch === epoch && this.ledger.isOpenForScope(scope)) {
        useBackupBadgeStore.getState().mergeDetailBadges(patch)
      }
    } catch {
      // ignore if ledger closing
    }
  }

  async getBackedUpAssetIds(assets: MediaLibrary.Asset[]): Promise<Set<string>> {
    const backedUp = new Set<string>()
    if (assets.length === 0) return backedUp
    try {
      const map = await this.ledger.getResourcesForAssetIds(assets.map((a) => a.id))
      for (const asset of assets) {
        const rows = map.get(asset.id) || []
        const fp = assetFingerprint(asset)
        const matchingFpRows = rows.filter((r) => r.fingerprint === fp)
        if (classifyAssetFastPath(asset, matchingFpRows) === 'backed_up') {
          backedUp.add(asset.id)
        }
      }
    } catch {
      // ignore if ledger is closed
    }
    return backedUp
  }

  async run(params: {
    scope: BackupScopeKey
    prefs: DeviceBackupPrefs
    targets: MobileBackupTargetsPayload | null
    mode: BackupRunMode
    selectedAssets?: MediaLibrary.Asset[]
  }): Promise<BackupRunResult> {
    // If a badge_only scan is currently running and caller wants a backup or selective backup, abort badge_only first
    if (this.currentRun) {
      if (this.currentMode === 'badge_only' && (params.mode === 'backup' || params.mode === 'selected_backup')) {
        await this.abortCurrentRun()
      } else if (params.mode === 'selected_backup') {
        return {
          status: 'busy',
          uploaded: 0,
          skipped: 0,
          failed: 0,
          error: '이미 다른 백업이 진행 중입니다. 완료되거나 중지한 뒤 다시 시도해 주세요.',
        }
      } else {
        return this.currentRun
      }
    }

    const controller = new AbortController()
    this.abortController = controller
    this.currentMode = params.mode
    const runner = this.runInternal(params, controller.signal).finally(() => {
      if (this.abortController === controller) {
        this.abortController = null
      }
      if (this.currentRun === runner) {
        this.currentRun = null
        this.currentMode = null
      }
    })
    this.currentRun = runner
    return runner
  }

  private async inspectAssetLocally(
    asset: MediaLibrary.Asset,
  ): Promise<{
    status: 'ready' | 'partial_icloud' | 'icloud_only' | 'missing' | 'permission_denied' | 'error'
    resources: InspectedLocalResource[]
    error?: string
  }> {
    if (isBackupNativeModuleAvailable) {
      const nativeRes = await inspectAssetLocalResourcesNative(asset.id)
      if (nativeRes) {
        if (nativeRes.status === 'ready' || nativeRes.status === 'partial_icloud') {
          let sawPrimary = false
          const mapped: InspectedLocalResource[] = nativeRes.resources.map((r) => {
            let rType: LedgerResourceType = r.resourceType
            if (rType === 'primary') {
              if (sawPrimary) {
                // Distinguish alternate RAW/JPG companion so both are tracked independently in SQLite
                rType = 'raw_companion'
              } else {
                sawPrimary = true
              }
            }
            return {
              resourceType: rType,
              uri: r.uri,
              filename: r.filename || asset.filename,
              fileSize: r.fileSize,
              isTempFile: true,
            }
          })
          return { status: nativeRes.status, resources: mapped }
        }
        return { status: nativeRes.status, resources: [], error: nativeRes.error }
      }
    }

    // Fallback when native module isn't linked yet (Expo Go / JS-only dev)
    try {
      const info = await MediaLibrary.getAssetInfoAsync(asset, {
        shouldDownloadFromNetwork: false,
      })
      const uri = info.localUri || asset.uri
      if (!uri || uri.startsWith('ph://')) {
        return { status: Platform.OS === 'ios' ? 'icloud_only' : 'missing', resources: [] }
      }
      const f = new ExpoFile(uri)
      if (!f.exists || !f.size || f.size <= 0) {
        return { status: Platform.OS === 'ios' ? 'icloud_only' : 'missing', resources: [] }
      }
      return {
        status: 'ready',
        resources: [
          {
            resourceType: 'primary',
            uri,
            filename: asset.filename,
            fileSize: f.size,
            isTempFile: false,
          },
        ],
      }
    } catch {
      return { status: 'error', resources: [] }
    }
  }

  private async uploadSingleResource(params: {
    asset: MediaLibrary.Asset
    res: InspectedLocalResource
    sha256: string
    prefs: DeviceBackupPrefs
    chunkSize: number
    signal: AbortSignal
  }): Promise<'uploaded' | 'verified_existing' | 'verification_pending' | 'in_progress'> {
    const { asset, res, sha256, prefs, chunkSize, signal } = params
    const mediaKind = assetMediaKind(asset)
    const apiResourceType: 'primary' | 'live_video' =
      res.resourceType === 'live_video' ? 'live_video' : 'primary'

    if (!prefs.storageId || !prefs.targetSubdir.trim()) {
      throw new Error('백업 대상 DAS 또는 폴더가 지정되지 않았습니다.')
    }
    if (prefs.wifiOnly && !(await checkWifiSafe())) {
      throw new MobileApiError('Wi-Fi 연결이 필요합니다.', 0, 'WIFI_REQUIRED')
    }

    const initRes = await mobileApi.initBackupUpload(
      {
        storage_id: prefs.storageId,
        target_subdir: prefs.targetSubdir.trim(),
        filename: res.filename,
        file_size: res.fileSize,
        sha256,
        resource_type: apiResourceType,
        live_group_id: asset.id,
        captured_local_yymmdd: formatLocalYYMMDD(asset.creationTime),
        captured_at_ms: asset.creationTime ? Math.round(asset.creationTime) : null,
        source_mtime_ms: asset.modificationTime ? Math.round(asset.modificationTime) : null,
      },
      signal,
    )

    if (initRes.status === 'verified_existing') {
      const matched: MobileBackupMatchedMedia[] =
        initRes.matched_media && initRes.matched_media.length > 0
          ? initRes.matched_media
          : (initRes.matched_media_ids || []).map((id) => ({ id, storage_id: 0 }))
      await this.ledger.recordDasMatches(matched, res.fileSize, sha256, true)
      await this.ledger.upsertResource({
        assetId: asset.id,
        resourceType: res.resourceType,
        mediaType: mediaKind,
        filename: res.filename,
        fingerprint: assetFingerprint(asset),
        fileSize: res.fileSize,
        sha256,
        state: 'verified_existing',
        matchedMediaIds: matched.map((m) => m.id),
      })
      return 'verified_existing'
    }

    if (initRes.status === 'verification_pending') {
      await this.ledger.upsertResource({
        assetId: asset.id,
        resourceType: res.resourceType,
        mediaType: mediaKind,
        filename: res.filename,
        fingerprint: assetFingerprint(asset),
        fileSize: res.fileSize,
        sha256,
        state: 'verification_pending',
        pendingReason: initRes.reason || 'verification_pending',
      })
      return 'verification_pending'
    }

    if (initRes.status === 'in_progress') {
      return 'in_progress'
    }

    const uploadId = initRes.upload_id!
    const leaseGen = initRes.lease_generation || 1
    const serverChunkSize = Math.min(initRes.chunk_size || chunkSize, 8 * 1024 * 1024)
    let offset = initRes.accepted_offset || 0

    await this.ledger.upsertResource({
      assetId: asset.id,
      resourceType: res.resourceType,
      mediaType: mediaKind,
      filename: res.filename,
      fingerprint: assetFingerprint(asset),
      fileSize: res.fileSize,
      sha256,
      state: 'uploading',
      uploadId,
      leaseGeneration: leaseGen,
      acceptedOffset: offset,
    })

    // Stream file in <=8 MiB chunks with instant OS-level cancel support
    let consecutive409 = 0
    while (offset < res.fileSize) {
      if (signal.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
      }
      if (prefs.wifiOnly && !(await checkWifiSafe())) {
        throw new MobileApiError('Wi-Fi 연결이 끊어져 업로드를 일시 중지했습니다.', 0, 'WIFI_REQUIRED')
      }

      const len = Math.min(serverChunkSize, res.fileSize - offset)
      this.emitProgress({
        currentFilename: res.filename,
        currentBytesSent: offset,
        currentBytesTotal: res.fileSize,
      })

      if (isBackupNativeModuleAvailable) {
        const reqId = nextChunkReqId()
        const onAbort = () => {
          void cancelChunkUploadNative(reqId)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        let nativeChunk
        try {
          const url = buildBackupChunkUrl(uploadId, offset)
          nativeChunk = await uploadChunkWifiOnlyNative({
            requestId: reqId,
            url,
            fileUri: res.uri,
            offset,
            length: len,
            headers: {
              ...getAuthHeaders(),
              'X-Lease-Generation': String(leaseGen),
            },
            wifiOnly: prefs.wifiOnly,
          })
        } catch (nativeErr: unknown) {
          const code =
            nativeErr && typeof nativeErr === 'object' && 'code' in nativeErr
              ? String((nativeErr as { code?: string }).code)
              : undefined
          if (code === 'ABORTED') {
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
          }
          if (code === 'WIFI_REQUIRED') {
            throw new MobileApiError('Wi-Fi 연결이 필요합니다.', 0, 'WIFI_REQUIRED')
          }
          throw nativeErr
        } finally {
          signal.removeEventListener('abort', onAbort)
        }

        if (!nativeChunk) {
          throw new Error('Native chunk uploader unavailable')
        }
        if (nativeChunk.status < 200 || nativeChunk.status >= 300) {
          let detail = `청크 업로드 실패 (${nativeChunk.status})`
          let code: string | undefined
          try {
            const parsed = JSON.parse(nativeChunk.body)
            if (parsed?.detail) detail = String(parsed.detail)
            if (parsed?.code) code = String(parsed.code)
          } catch {
            // ignore
          }
          if (nativeChunk.status === 401) {
            notifyMobileApiRevoked(code, detail)
          }
          if (nativeChunk.status === 409) {
            const st = await mobileApi.getBackupUploadStatus(uploadId, signal)
            if (st.phase === 'committed' && st.committed_media_id) {
              offset = res.fileSize
              break
            }
            if (
              st.lease_generation !== leaseGen ||
              (st.phase !== 'reserved' && st.phase !== 'receiving')
            ) {
              throw new MobileApiError(detail, 409, code)
            }
            if (st.accepted_offset <= offset) {
              consecutive409 += 1
              if (consecutive409 >= 3) {
                throw new MobileApiError(detail, 409, code)
              }
            } else {
              consecutive409 = 0
            }
            offset = st.accepted_offset
            continue
          }
          throw new MobileApiError(detail, nativeChunk.status, code)
        }
        consecutive409 = 0
        try {
          const ack = JSON.parse(nativeChunk.body)
          offset = typeof ack?.accepted_offset === 'number' ? ack.accepted_offset : offset + len
        } catch {
          offset += len
        }
      } else {
        const f = new ExpoFile(res.uri)
        const handle = f.open(FileMode.ReadOnly)
        let bytes: Uint8Array
        try {
          handle.offset = offset
          bytes = await handle.readBytes(len)
        } finally {
          handle.close()
        }
        if (!bytes || bytes.byteLength === 0) {
          throw new Error('파일 청크 읽기에 실패했습니다.')
        }
        try {
          const ack = await mobileApi.putBackupChunk(uploadId, offset, leaseGen, bytes, signal)
          offset = ack.accepted_offset
          consecutive409 = 0
        } catch (err) {
          if (err instanceof MobileApiError && err.status === 409) {
            const st = await mobileApi.getBackupUploadStatus(uploadId, signal)
            if (st.phase === 'committed' && st.committed_media_id) {
              offset = res.fileSize
              break
            }
            if (
              st.lease_generation !== leaseGen ||
              (st.phase !== 'reserved' && st.phase !== 'receiving')
            ) {
              throw err
            }
            if (st.accepted_offset <= offset) {
              consecutive409 += 1
              if (consecutive409 >= 3) {
                throw err
              }
            } else {
              consecutive409 = 0
            }
            offset = st.accepted_offset
            continue
          }
          throw err
        }
      }

      await this.ledger.upsertResource({
        assetId: asset.id,
        resourceType: res.resourceType,
        mediaType: mediaKind,
        filename: res.filename,
        fingerprint: assetFingerprint(asset),
        fileSize: res.fileSize,
        sha256,
        state: 'uploading',
        uploadId,
        leaseGeneration: leaseGen,
        acceptedOffset: offset,
      })
    }

    this.emitProgress({
      currentFilename: res.filename,
      currentBytesSent: res.fileSize,
      currentBytesTotal: res.fileSize,
    })

    const comp = await mobileApi.completeBackupUpload(uploadId, leaseGen, signal)
    const mediaIds = comp.media_id ? [comp.media_id] : []
    if (comp.media_id) {
      await this.ledger.recordDasMatches(
        [{ id: comp.media_id, storage_id: comp.storage_id ?? prefs.storageId }],
        res.fileSize,
        sha256,
        true,
      )
    }
    const finalState = comp.status === 'verified_existing' ? 'verified_existing' : 'uploaded'
    await this.ledger.upsertResource({
      assetId: asset.id,
      resourceType: res.resourceType,
      mediaType: mediaKind,
      filename: res.filename,
      fingerprint: assetFingerprint(asset),
      fileSize: res.fileSize,
      sha256,
      state: finalState,
      uploadId,
      leaseGeneration: leaseGen,
      acceptedOffset: res.fileSize,
      matchedMediaIds: mediaIds,
    })
    useBackupBadgeStore.getState().bumpRevision()
    return finalState
  }

  private async runInternal(
    params: {
      scope: BackupScopeKey
      prefs: DeviceBackupPrefs
      targets: MobileBackupTargetsPayload | null
      mode: BackupRunMode
      selectedAssets?: MediaLibrary.Asset[]
    },
    signal: AbortSignal,
  ): Promise<BackupRunResult> {
    const { scope, prefs, mode } = params
    const isUploadMode = mode === 'backup' || mode === 'selected_backup'
    const uniqueSelectedAssets =
      mode === 'selected_backup' ? dedupeSelectedAssets(params.selectedAssets ?? []) : []
    if (mode === 'selected_backup' && uniqueSelectedAssets.length === 0) {
      return { status: 'completed', uploaded: 0, skipped: 0, failed: 0 }
    }
    await this.openForScope(scope)

    const uploadedAssetIds = new Set<string>()
    let uploadedCount = 0
    let skippedCount = 0

    this.emitProgress({
      running: true,
      mode,
      phaseLabel:
        mode === 'selected_backup'
          ? `선택한 ${uniqueSelectedAssets.length.toLocaleString()}건 백업 준비 중...`
          : mode === 'backup'
            ? '사진 보관함 스캔 중...'
            : '백업 배지 동기화 중...',
      scannedAssets: 0,
      totalAssets: mode === 'selected_backup' ? uniqueSelectedAssets.length : null,
      uploadedThisRun: 0,
      skippedThisRun: 0,
      currentFilename: null,
      currentBytesSent: 0,
      currentBytesTotal: 0,
      lastError: null,
    })

    try {
      await this.syncPresenceCursor(signal)
      if (signal.aborted) {
        return { status: 'aborted', uploaded: 0, skipped: 0, failed: 0 }
      }

      const perm = await this.checkLibraryPermission()
      if (perm === 'denied') {
        const msg = '사진 접근 권한이 필요합니다.'
        this.emitProgress({ running: false, phaseLabel: '', lastError: msg })
        return { status: 'error', uploaded: 0, skipped: 0, failed: 0, error: msg }
      }

      if (isUploadMode) {
        if (prefs.wifiOnly && !(await checkWifiSafe())) {
          this.emitProgress({ running: false, phaseLabel: '', lastError: null })
          return {
            status: 'wifi_blocked',
            uploaded: 0,
            skipped: 0,
            failed: 0,
            error: 'Wi-Fi 연결이 필요합니다.',
          }
        }
        if (!prefs.storageId || !prefs.targetSubdir.trim()) {
          this.emitProgress({ running: false, phaseLabel: '', lastError: null })
          return {
            status: 'storage_unavailable',
            uploaded: 0,
            skipped: 0,
            failed: 0,
            error: '백업 대상 DAS 폴더를 먼저 지정해 주세요.',
          }
        }
      }

      let chunkSize = 8 * 1024 * 1024
      if (isUploadMode) {
        const targets = params.targets ?? (await mobileApi.getBackupTargets(signal))
        chunkSize = targets.chunk_size || 8 * 1024 * 1024
        if (targets.readonly_blocked || targets.can_upload === false) {
          const msg = 'DAS 읽기 전용 모드이거나 업로드 권한이 없습니다.'
          this.emitProgress({
            running: false,
            phaseLabel: '',
            lastError: msg,
          })
          return { status: 'storage_unavailable', uploaded: 0, skipped: 0, failed: 0, error: msg }
        }
        const isPinnedPersonalTarget = Boolean(targets.pinned_target)
        const chosen = targets.storages.find((s) => s.id === prefs.storageId)
        if (
          !chosen ||
          !chosen.writable ||
          chosen.status !== 'online' ||
          (!isPinnedPersonalTarget && !chosen.backup_base_dir)
        ) {
          this.emitProgress({ running: false, phaseLabel: '', lastError: null })
          return {
            status: 'storage_unavailable',
            uploaded: 0,
            skipped: 0,
            failed: 0,
            error: '선택한 DAS 저장소가 오프라인이거나 쓰기 불가 상태입니다.',
          }
        }
        if (
          !isPinnedPersonalTarget &&
          !isTargetSubdirUnderBase(prefs.targetSubdir, chosen.backup_base_dir)
        ) {
          const msg = '웹 설정에서 모바일 백업 기준 폴더가 변경되었습니다. 백업 대상 폴더를 다시 지정해 주세요.'
          this.emitProgress({
            running: false,
            phaseLabel: '',
            lastError: msg,
          })
          return { status: 'storage_unavailable', uploaded: 0, skipped: 0, failed: 0, error: msg }
        }
      }

      const scannedMediaTypes: Array<'photo' | 'video'> =
        prefs.includeVideos || mode === 'badge_only' ? ['photo', 'video'] : ['photo']

      const presentAssetIds = new Set<string>()
      let afterCursor: string | undefined = undefined
      let hasNextPage = true
      let scanned = 0

      type PendingCheckEntry = {
        asset: MediaLibrary.Asset
        resourceType: LedgerResourceType
        filename: string
        fileSize: number
        sha256: string
        fingerprint: string
      }
      const STAGED_MAX_BYTES = 512 * 1024 * 1024
      const stagedByResourceKey = new Map<string, InspectedLocalResource>()
      let stagedTotalBytes = 0
      const resourceKey = (assetId: string, rt: LedgerResourceType) => `${assetId}:${rt}`

      const retainStagedResource = async (assetId: string, res: InspectedLocalResource) => {
        const key = resourceKey(assetId, res.resourceType)
        const prev = stagedByResourceKey.get(key)
        if (prev) {
          stagedTotalBytes = Math.max(0, stagedTotalBytes - prev.fileSize)
          if (prev.uri !== res.uri && prev.isTempFile) {
            await deleteNativeTempFile(prev.uri)
          }
        }
        stagedByResourceKey.set(key, res)
        stagedTotalBytes += res.fileSize
      }

      const cleanupStagedResource = async (assetId: string, rt: LedgerResourceType) => {
        const key = resourceKey(assetId, rt)
        const res = stagedByResourceKey.get(key)
        if (!res) return
        stagedByResourceKey.delete(key)
        stagedTotalBytes = Math.max(0, stagedTotalBytes - res.fileSize)
        if (res.isTempFile) {
          await deleteNativeTempFile(res.uri)
        }
      }

      const cleanupAllStaged = async () => {
        const itemsToClean = Array.from(stagedByResourceKey.values())
        stagedByResourceKey.clear()
        stagedTotalBytes = 0
        for (const r of itemsToClean) {
          if (r.isTempFile) {
            await deleteNativeTempFile(r.uri)
          }
        }
      }

      let checkQueue: PendingCheckEntry[] = []
      let flushedBatches = 0

      const getCheckBatchLimit = () => (isUploadMode ? (flushedBatches === 0 ? 5 : 10) : 40)

      const flushCheckQueue = async (): Promise<void> => {
        if (checkQueue.length === 0) return
        flushedBatches += 1
        const batch = checkQueue
        checkQueue = []

        try {
          const reqItems: MobileBackupCheckItem[] = batch.map((e, idx) => ({
            client_id: String(idx),
            file_size: e.fileSize,
            sha256: e.sha256,
            resource_type: e.resourceType === 'live_video' ? 'live_video' : 'primary',
            filename: e.filename,
          }))

          this.emitProgress({
            phaseLabel: `전체 DAS 중복 확인 중 (${batch.length}건)...`,
            currentFilename: null,
            currentBytesSent: 0,
            currentBytesTotal: 0,
          })
          const resp = await mobileApi.checkBackupBatch(
            reqItems,
            isUploadMode ? 'backup' : 'badge_only',
            signal,
          )
          const byCid = new Map(resp.results.map((r) => [r.client_id, r]))

          const toUpload: PendingCheckEntry[] = []
          for (let idx = 0; idx < batch.length; idx++) {
            const entry = batch[idx]
            const r = byCid.get(String(idx))
            if (!r) {
              await cleanupStagedResource(entry.asset.id, entry.resourceType)
              continue
            }
            const mKind = assetMediaKind(entry.asset)
            const matchedPairs: MobileBackupMatchedMedia[] =
              r.matched_media && r.matched_media.length > 0
                ? r.matched_media
                : (r.matched_media_ids || []).map((id) => ({ id, storage_id: 0 }))

            if (r.status === 'verified_existing') {
              skippedCount += 1
              await cleanupStagedResource(entry.asset.id, entry.resourceType)
              await this.ledger.recordDasMatches(matchedPairs, entry.fileSize, entry.sha256, true)
              await this.ledger.upsertResource({
                assetId: entry.asset.id,
                resourceType: entry.resourceType,
                mediaType: mKind,
                filename: entry.filename,
                fingerprint: entry.fingerprint,
                fileSize: entry.fileSize,
                sha256: entry.sha256,
                state: 'verified_existing',
                matchedMediaIds: matchedPairs.map((m) => m.id),
              })
            } else if (r.status === 'verification_pending') {
              await cleanupStagedResource(entry.asset.id, entry.resourceType)
              if (mode === 'badge_only' && matchedPairs.length > 0) {
                await this.ledger.recordDasMatches(matchedPairs, entry.fileSize, entry.sha256, false)
              }
              await this.ledger.upsertResource({
                assetId: entry.asset.id,
                resourceType: entry.resourceType,
                mediaType: mKind,
                filename: entry.filename,
                fingerprint: entry.fingerprint,
                fileSize: entry.fileSize,
                sha256: entry.sha256,
                state: 'verification_pending',
                matchedMediaIds: matchedPairs.map((m) => m.id),
                pendingReason: r.reason,
              })
            } else if (r.status === 'in_progress') {
              await cleanupStagedResource(entry.asset.id, entry.resourceType)
              await this.ledger.upsertResource({
                assetId: entry.asset.id,
                resourceType: entry.resourceType,
                mediaType: mKind,
                filename: entry.filename,
                fingerprint: entry.fingerprint,
                fileSize: entry.fileSize,
                sha256: entry.sha256,
                state: 'hashed',
                pendingReason: 'active_upload_in_progress',
              })
            } else if (r.status === 'upload_required' && isUploadMode) {
              toUpload.push(entry)
            } else {
              await cleanupStagedResource(entry.asset.id, entry.resourceType)
            }
          }

          useBackupBadgeStore.getState().bumpRevision()
          this.emitProgress({ skippedThisRun: skippedCount })
          await this.emitCounts()

          if (isUploadMode && toUpload.length > 0) {
            const byAsset = new Map<string, PendingCheckEntry[]>()
            for (const e of toUpload) {
              const list = byAsset.get(e.asset.id) || []
              list.push(e)
              byAsset.set(e.asset.id, list)
            }
            for (const [, entries] of byAsset) {
              if (signal.aborted) return
              // Always upload primary before live_video so shared Live Photo _YYMMDD stem is established first
              entries.sort((a, b) =>
                a.resourceType === 'primary' ? -1 : b.resourceType === 'primary' ? 1 : 0,
              )
              const allStaged = entries.every((e) =>
                stagedByResourceKey.has(resourceKey(e.asset.id, e.resourceType)),
              )
              const inspected = allStaged ? null : await this.inspectAssetLocally(entries[0].asset)
              try {
                if (inspected) {
                  if (inspected.status === 'permission_denied') {
                    throw new MobileApiError(
                      '원본 사진 메타데이터 접근 권한이 필요합니다.',
                      403,
                      'PERMISSION_DENIED',
                    )
                  }
                  if (inspected.status === 'icloud_only') {
                    for (const e of entries) {
                      await this.ledger.upsertResource({
                        assetId: e.asset.id,
                        resourceType: e.resourceType,
                        mediaType: assetMediaKind(e.asset),
                        filename: e.filename,
                        fingerprint: e.fingerprint,
                        fileSize: e.fileSize,
                        sha256: e.sha256,
                        state: 'icloud_only',
                      })
                    }
                    continue
                  }
                }
                for (const e of entries) {
                  if (signal.aborted) return
                  const stagedRes = stagedByResourceKey.get(resourceKey(e.asset.id, e.resourceType))
                  const localRes =
                    stagedRes ??
                    inspected?.resources.find((r) => r.resourceType === e.resourceType)
                  if (!localRes) {
                    await this.ledger.upsertResource({
                      assetId: e.asset.id,
                      resourceType: e.resourceType,
                      mediaType: assetMediaKind(e.asset),
                      filename: e.filename,
                      fingerprint: e.fingerprint,
                      fileSize: e.fileSize,
                      sha256: e.sha256,
                      state: inspected?.status === 'partial_icloud' ? 'icloud_only' : 'failed',
                      errorMessage:
                        inspected?.status === 'partial_icloud'
                          ? null
                          : '로컬 리소스를 찾을 수 없습니다.',
                    })
                    continue
                  }
                  if (!isSupportedBackupFilename(localRes.filename)) {
                    skippedCount += 1
                    await cleanupStagedResource(e.asset.id, e.resourceType)
                    continue
                  }
                  this.emitProgress({
                    phaseLabel: `백업 업로드 중 (${e.filename})`,
                    currentFilename: e.filename,
                    currentBytesSent: 0,
                    currentBytesTotal: localRes.fileSize,
                  })
                  try {
                    const outcome = await this.uploadSingleResource({
                      asset: e.asset,
                      res: localRes,
                      sha256: e.sha256,
                      prefs,
                      chunkSize,
                      signal,
                    })
                    if (outcome === 'uploaded') {
                      uploadedCount += 1
                      uploadedAssetIds.add(e.asset.id)
                    } else if (outcome === 'verified_existing') {
                      skippedCount += 1
                    }
                    this.emitProgress({
                      uploadedThisRun: uploadedCount,
                      skippedThisRun: skippedCount,
                    })
                    await this.emitCounts()
                  } catch (err) {
                    if (isAbortError(err) || isFatalBackupError(err)) throw err
                    await this.ledger.upsertResource({
                      assetId: e.asset.id,
                      resourceType: e.resourceType,
                      mediaType: assetMediaKind(e.asset),
                      filename: e.filename,
                      fingerprint: e.fingerprint,
                      fileSize: e.fileSize,
                      sha256: e.sha256,
                      state: 'failed',
                      errorMessage: err instanceof Error ? err.message : '업로드 실패',
                    })
                    await this.emitCounts()
                  } finally {
                    await cleanupStagedResource(e.asset.id, e.resourceType)
                  }
                }
              } finally {
                if (inspected) {
                  for (const r of inspected.resources) {
                    if (r.isTempFile) await deleteNativeTempFile(r.uri)
                  }
                }
              }
            }
          }
        } finally {
          for (const entry of batch) {
            await cleanupStagedResource(entry.asset.id, entry.resourceType)
          }
        }
      }

      try {
      let selectedOffset = 0
      while (mode === 'selected_backup' ? selectedOffset < uniqueSelectedAssets.length : hasNextPage) {
        if (signal.aborted) break
        let pageAssets: MediaLibrary.Asset[]
        if (mode === 'selected_backup') {
          pageAssets = uniqueSelectedAssets.slice(selectedOffset, selectedOffset + 60)
          selectedOffset += pageAssets.length
        } else {
          const page = await MediaLibrary.getAssetsAsync({
            first: 60,
            after: afterCursor,
            mediaType: scannedMediaTypes,
            sortBy: ['creationTime'],
          })
          if (typeof page.totalCount === 'number' && page.totalCount >= 0 && this.progress.totalAssets === null) {
            this.emitProgress({ totalAssets: page.totalCount })
          }
          hasNextPage = page.hasNextPage
          afterCursor = page.endCursor
          pageAssets = page.assets
        }

        // Single batched SQLite lookup for ALL resources (primary + live_video + raw_companion) on this page
        const existingMap = await this.ledger.getResourcesForAssetIds(
          pageAssets.map((a) => a.id),
        )

        for (const asset of pageAssets) {
          if (signal.aborted) break
          presentAssetIds.add(asset.id)
          scanned += 1
          if (mode === 'selected_backup' || scanned % 10 === 0 || scanned === 1) {
            this.emitProgress({
              scannedAssets: scanned,
              phaseLabel:
                mode === 'selected_backup'
                  ? `선택 사진 확인 중 (${scanned.toLocaleString()} / ${uniqueSelectedAssets.length.toLocaleString()}건)`
                  : mode === 'backup'
                    ? `사진 보관함 스캔 중 (${scanned.toLocaleString()}건 확인)`
                    : `백업 배지 확인 중 (${scanned.toLocaleString()}건)`,
            })
          }

          const fp = assetFingerprint(asset)
          const mKind = assetMediaKind(asset)
          const existingRows: LedgerResourceRow[] = existingMap.get(asset.id) || []
          const matchingFpRows = existingRows.filter((r) => r.fingerprint === fp)

          // Fast path ONLY when ALL required resources (including live_video for Live Photos) match fingerprint
          const fastPath = classifyAssetFastPath(asset, matchingFpRows)
          if (fastPath === 'backed_up') {
            if (matchingFpRows.some((r) => !r.present_in_library)) {
              await this.ledger.markAssetPresent(asset.id)
            }
            if (mode === 'selected_backup') {
              skippedCount += 1
              this.emitProgress({ skippedThisRun: skippedCount })
            }
            continue
          }

          if (fastPath === 'hashed') {
            if (matchingFpRows.some((r) => !r.present_in_library)) {
              await this.ledger.markAssetPresent(asset.id)
            }
            for (const row of matchingFpRows) {
              if (row.state === 'hashed' || row.state === 'verification_pending') {
                checkQueue.push({
                  asset,
                  resourceType: row.resource_type,
                  filename: row.filename || asset.filename,
                  fileSize: row.file_size,
                  sha256: row.sha256!,
                  fingerprint: fp,
                })
              }
            }
            if (checkQueue.length >= getCheckBatchLimit()) {
              await flushCheckQueue()
            }
            continue
          }

          // Flush before inspecting next asset if staged disk budget is already reached
          if (stagedTotalBytes >= STAGED_MAX_BYTES && checkQueue.length > 0) {
            await flushCheckQueue()
          }
          // Inspect locally (iOS isNetworkAccessAllowed=false; Android setRequireOriginal) & stream SHA-256
          if (isUploadMode) {
            this.emitProgress({
              phaseLabel: `파일 해시 확인 중: ${asset.filename}`,
              currentFilename: null,
              currentBytesSent: 0,
              currentBytesTotal: 0,
            })
          }
          const inspected = await this.inspectAssetLocally(asset)
          try {
            if (inspected.status === 'permission_denied') {
              throw new MobileApiError(
                '원본 사진 메타데이터 접근 권한이 필요합니다.',
                403,
                'PERMISSION_DENIED',
              )
            }
            if (inspected.status === 'icloud_only') {
              await this.ledger.upsertResource({
                assetId: asset.id,
                resourceType: 'primary',
                mediaType: mKind,
                filename: asset.filename,
                fingerprint: fp,
                fileSize: 0,
                sha256: null,
                state: 'icloud_only',
              })
              continue
            }
            if (inspected.status === 'error') {
              await this.ledger.upsertResource({
                assetId: asset.id,
                resourceType: 'primary',
                mediaType: mKind,
                filename: asset.filename,
                fingerprint: fp,
                fileSize: 0,
                sha256: null,
                state: 'failed',
                errorMessage: inspected.error || '기기 사진 원본을 읽지 못했습니다.',
              })
              continue
            }
            if (inspected.status !== 'ready' && inspected.status !== 'partial_icloud') {
              continue
            }

            // When partial_icloud occurs (e.g., Live Photo still is local but paired video is in iCloud),
            // persist an explicit live_video icloud_only row so fast-path never skips the missing MOV!
            if (
              inspected.status === 'partial_icloud' &&
              !inspected.resources.some((r) => r.resourceType === 'live_video')
            ) {
              await this.ledger.upsertResource({
                assetId: asset.id,
                resourceType: 'live_video',
                mediaType: mKind,
                filename: asset.filename,
                fingerprint: fp,
                fileSize: 0,
                sha256: null,
                state: 'icloud_only',
              })
            }

            const retainedKeys = new Set<string>()
            for (const r of inspected.resources) {
              if (signal.aborted) break
              try {
                const sha256 = (await new ExpoFile(r.uri).digest('SHA-256')).toLowerCase()
                await this.ledger.upsertResource({
                  assetId: asset.id,
                  resourceType: r.resourceType,
                  mediaType: mKind,
                  filename: r.filename,
                  fingerprint: fp,
                  fileSize: r.fileSize,
                  sha256,
                  state: 'hashed',
                })
                const rKey = resourceKey(asset.id, r.resourceType)
                if (checkQueue.some((e) => resourceKey(e.asset.id, e.resourceType) === rKey)) {
                  await flushCheckQueue()
                }
                checkQueue.push({
                  asset,
                  resourceType: r.resourceType,
                  filename: r.filename,
                  fileSize: r.fileSize,
                  sha256,
                  fingerprint: fp,
                })
                if (isUploadMode) {
                  await retainStagedResource(asset.id, r)
                  retainedKeys.add(rKey)
                }
              } catch (hashErr) {
                // Isolate single-file hash error so remaining library continues cleanly
                await this.ledger.upsertResource({
                  assetId: asset.id,
                  resourceType: r.resourceType,
                  mediaType: mKind,
                  filename: r.filename,
                  fingerprint: fp,
                  fileSize: r.fileSize,
                  sha256: null,
                  state: 'failed',
                  errorMessage:
                    hashErr instanceof Error ? hashErr.message : '파일 해시 계산 실패',
                })
              }
            }
          } finally {
            for (const r of inspected.resources) {
              if (r.isTempFile && !stagedByResourceKey.has(resourceKey(asset.id, r.resourceType))) {
                await deleteNativeTempFile(r.uri)
              }
            }
          }

          if (checkQueue.length >= getCheckBatchLimit() || stagedTotalBytes >= STAGED_MAX_BYTES) {
            await flushCheckQueue()
          }
        }
      }

      if (!signal.aborted) {
        await flushCheckQueue()
      }
      } finally {
        await cleanupAllStaged()
      }

      if (signal.aborted) {
        this.emitProgress({ running: false, mode: null, phaseLabel: '', currentFilename: null })
        return {
          status: 'aborted',
          uploaded: mode === 'selected_backup' ? uploadedAssetIds.size : uploadedCount,
          skipped: skippedCount,
          failed: 0,
        }
      }

      // Reconcile ONLY scannedMediaTypes during full scans (never during selected_backup subset runs)
      if (mode !== 'selected_backup') {
        await this.ledger.reconcilePresentAssetIds(presentAssetIds, scannedMediaTypes)
      }
      await this.syncPresenceCursor(signal)
      useBackupBadgeStore.getState().bumpRevision()
      await this.emitCounts()

      let finalUploaded = uploadedCount
      let finalSkipped = skippedCount
      let finalFailed = 0
      if (mode === 'selected_backup') {
        const finalMap = await this.ledger.getResourcesForAssetIds(
          uniqueSelectedAssets.map((a) => a.id),
        )
        finalUploaded = 0
        finalSkipped = 0
        finalFailed = 0
        for (const asset of uniqueSelectedAssets) {
          const rows = finalMap.get(asset.id) || []
          const fp = assetFingerprint(asset)
          const matchingFpRows = rows.filter((r) => r.fingerprint === fp)
          if (classifyAssetFastPath(asset, matchingFpRows) === 'backed_up') {
            if (uploadedAssetIds.has(asset.id)) {
              finalUploaded += 1
            } else {
              finalSkipped += 1
            }
          } else {
            finalFailed += 1
          }
        }
      }

      this.emitProgress({
        running: false,
        mode: null,
        phaseLabel: '',
        scannedAssets: scanned,
        uploadedThisRun: finalUploaded,
        skippedThisRun: finalSkipped,
        currentFilename: null,
        currentBytesSent: 0,
        currentBytesTotal: 0,
        lastCompletedAt: Date.now(),
      })
      return {
        status: 'completed',
        uploaded: finalUploaded,
        skipped: finalSkipped,
        failed: finalFailed,
      }
    } catch (err) {
      if (isAbortError(err)) {
        this.emitProgress({ running: false, mode: null, phaseLabel: '', currentFilename: null })
        return {
          status: 'aborted',
          uploaded: mode === 'selected_backup' ? uploadedAssetIds.size : uploadedCount,
          skipped: skippedCount,
          failed: 0,
        }
      }
      if (err instanceof MobileApiError && err.code === 'WIFI_REQUIRED') {
        this.onWifiBlocked?.()
        this.emitProgress({
          running: false,
          mode: null,
          phaseLabel: '',
          currentFilename: null,
          lastError: null,
        })
        return {
          status: 'wifi_blocked',
          uploaded: mode === 'selected_backup' ? uploadedAssetIds.size : uploadedCount,
          skipped: skippedCount,
          failed: 0,
          error: 'Wi-Fi 연결이 끊어져 백업이 중단되었습니다.',
        }
      }
      const msg = err instanceof Error ? err.message : '백업 처리 중 오류가 발생했습니다.'
      this.emitProgress({
        running: false,
        mode: null,
        phaseLabel: '',
        currentFilename: null,
        lastError: msg,
      })
      return {
        status: 'error',
        uploaded: mode === 'selected_backup' ? uploadedAssetIds.size : uploadedCount,
        skipped: skippedCount,
        failed: 0,
        error: msg,
      }
    }
  }
}

export const mobileBackupEngine = new MobileBackupEngine()
