/**
 * Pure, React-Native-free mobile backup policy helpers & deterministic UI status reducer.
 * Tested directly via `node --test` without native module mocks.
 */

export function isTargetSubdirUnderBase(
  targetSubdir: string | undefined | null,
  backupBaseDir: string | undefined | null,
): boolean {
  const baseParts = (backupBaseDir || '')
    .normalize('NFC')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  if (baseParts.length === 0) return false
  if (baseParts.some((p) => p === '.' || p === '..')) return false

  const targetParts = (targetSubdir || '')
    .normalize('NFC')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  if (targetParts.some((p) => p === '.' || p === '..')) return false
  if (targetParts.length !== baseParts.length + 1) return false
  for (let i = 0; i < baseParts.length; i++) {
    if (targetParts[i] !== baseParts[i]) return false
  }
  return true
}

export type BackupUiTone = 'muted' | 'ok' | 'info' | 'warn' | 'danger'

export interface BackupUiSummary {
  code:
    | 'disabled'
    | 'permission_required'
    | 'limited_access'
    | 'readonly_blocked'
    | 'folder_unassigned'
    | 'wifi_waiting'
    | 'server_unreachable'
    | 'das_offline'
    | 'backing_up'
    | 'failed'
    | 'verification_pending'
    | 'icloud_only'
    | 'pending_upload'
    | 'up_to_date'
  label: string
  detail: string
  tone: BackupUiTone
}

export interface BackupUiPolicyInput {
  prefs: {
    enabled: boolean
    storageId: number | null
    targetSubdir: string
    wifiOnly: boolean
    showBackedUpBadge: boolean
  }
  permission: 'unknown' | 'granted' | 'limited' | 'denied'
  isWifi: boolean
  targets: {
    readonly_blocked: boolean
    can_upload?: boolean
    sha_backfill: { percent: number }
    storages: Array<{
      id: number
      name: string
      status: string
      publish_mode: string
      backup_base_dir: string | null
      writable: boolean
      inventory_complete: boolean
    }>
  } | null
  counts: {
    totalLocal: number
    backedUp: number
    uploaded: number
    verifiedExisting: number
    pendingUpload: number
    verificationPending: number
    icloudOnly: number
    failed: number
  }
  progress: {
    running: boolean
    mode: 'backup' | 'badge_only' | 'selected_backup' | null
    phaseLabel: string
    scannedAssets: number
    totalAssets: number | null
    uploadedThisRun: number
    skippedThisRun: number
    lastError: string | null
  }
}

/**
 * Single deterministic status priority reducer for backup UI surfaces:
 * 권한 거부 -> 쓰기 차단 -> 폴더 미지정 -> Wi-Fi 대기 -> 서버 연결 대기/DAS 오프라인 -> 진행 중 -> 오류/실패 -> 검증 대기 -> iCloud 대기 -> 업로드 대기 -> 일부 허용 -> 최신 상태
 */
export function deriveBackupUiSummary(input: BackupUiPolicyInput): BackupUiSummary {
  const { prefs, permission, isWifi, targets, counts, progress } = input

  if (!prefs.enabled) {
    if (progress.running && progress.mode === 'selected_backup') {
      return {
        code: 'backing_up',
        label: '선택 사진 백업 중',
        detail:
          progress.phaseLabel ||
          `${
            progress.totalAssets != null && progress.totalAssets > 0
              ? `${progress.scannedAssets.toLocaleString()} / ${progress.totalAssets.toLocaleString()}건`
              : `처리 ${progress.scannedAssets.toLocaleString()}건`
          } · 업로드 ${progress.uploadedThisRun.toLocaleString()}건 · 중복 건너뜀 ${progress.skippedThisRun.toLocaleString()}건`,
        tone: 'info',
      }
    }
    if (progress.running && progress.mode === 'badge_only') {
      return {
        code: 'backing_up',
        label: '백업 배지 확인 중',
        detail:
          progress.phaseLabel ||
          (progress.totalAssets != null && progress.totalAssets > 0
            ? `스캔 ${progress.scannedAssets.toLocaleString()} / ${progress.totalAssets.toLocaleString()}장`
            : `스캔 ${progress.scannedAssets.toLocaleString()}건`),
        tone: 'info',
      }
    }
    return {
      code: 'disabled',
      label: '수동 모드',
      detail:
        prefs.showBackedUpBadge && permission !== 'denied'
          ? '자동 백업은 꺼져 있습니다. 원할 때 선택 사진 백업으로 바로 업로드할 수 있습니다.'
          : '자동 백업이 꺼져 있습니다. 아래에서 원하는 사진만 골라 백업하거나 자동 백업을 켤 수 있습니다.',
      tone: 'muted',
    }
  }

  if (permission === 'denied') {
    return {
      code: 'permission_required',
      label: '사진 권한 필요',
      detail: '기기 사진 보관함 접근을 허용해야 자동 백업을 시작할 수 있습니다.',
      tone: 'danger',
    }
  }

  if (targets && (targets.readonly_blocked || targets.can_upload === false)) {
    return {
      code: 'readonly_blocked',
      label: '쓰기 차단됨',
      detail: targets.readonly_blocked
        ? 'Mac 설정에서 DAS 읽기 전용 모드가 켜져 있습니다.'
        : '이 기기의 백업 업로드 권한(upload:append)이 비활성화되었습니다.',
      tone: 'danger',
    }
  }

  if (!prefs.storageId || !prefs.targetSubdir.trim()) {
    return {
      code: 'folder_unassigned',
      label: '폴더 지정 필요',
      detail: '백업할 DAS 저장소와 폴더 이름을 지정해 주세요.',
      tone: 'warn',
    }
  }

  if (prefs.wifiOnly && !isWifi) {
    return {
      code: 'wifi_waiting',
      label: 'Wi-Fi 대기 중',
      detail: 'Wi-Fi에 연결되면 자동으로 이어서 백업합니다.',
      tone: 'info',
    }
  }

  if (!targets) {
    return {
      code: 'server_unreachable',
      label: '서버 연결 대기',
      detail: 'Mac Dasfolio 서버와 연결되면 백업 대상과 상태를 자동으로 확인합니다.',
      tone: 'muted',
    }
  }

  const isPinnedPersonalTarget = Boolean((targets as { pinned_target?: unknown }).pinned_target)
  const targetStorage = targets.storages.find((s) => s.id === prefs.storageId)
  if (!targetStorage || targetStorage.status !== 'online') {
    return {
      code: 'das_offline',
      label: 'DAS 오프라인',
      detail: targetStorage
        ? `${targetStorage.name} 저장소가 연결되면 자동으로 이어서 백업합니다.`
        : '지정한 저장소를 찾을 수 없습니다. 폴더를 다시 지정해 주세요.',
      tone: 'warn',
    }
  }
  if (!isPinnedPersonalTarget && !targetStorage.backup_base_dir) {
    return {
      code: 'folder_unassigned',
      label: '기준 폴더 미지정',
      detail: `웹 설정(DAS 저장소)에서 ${targetStorage.name}의 모바일 백업 기준 폴더를 먼저 지정해 주세요.`,
      tone: 'warn',
    }
  }
  if (
    !isPinnedPersonalTarget &&
    !isTargetSubdirUnderBase(prefs.targetSubdir, targetStorage.backup_base_dir)
  ) {
    return {
      code: 'folder_unassigned',
      label: '폴더 재지정 필요',
      detail: '웹 설정에서 모바일 백업 기준 폴더가 변경되었습니다. 백업 대상 폴더를 다시 지정해 주세요.',
      tone: 'warn',
    }
  }
  if (!targetStorage.writable) {
    return {
      code: 'readonly_blocked',
      label: '저장소 쓰기 불가',
      detail:
        targetStorage.publish_mode === 'unsupported'
          ? `${targetStorage.name} 볼륨은 안전한 파일 게시를 지원하지 않습니다. 다른 저장소를 선택해 주세요.`
          : `${targetStorage.name} 저장소는 현재 쓰기가 제한되어 있습니다(볼륨 식별자 또는 읽기 전용 설정 확인 필요).`,
      tone: 'danger',
    }
  }

  if (progress.running) {
    return {
      code: 'backing_up',
      label:
        progress.mode === 'badge_only'
          ? '배지 확인 중'
          : progress.mode === 'selected_backup'
            ? '선택 사진 백업 중'
            : '백업 진행 중',
      detail:
        progress.phaseLabel ||
        `${
          progress.totalAssets != null && progress.totalAssets > 0
            ? `${progress.scannedAssets.toLocaleString()} / ${progress.totalAssets.toLocaleString()}장`
            : `스캔 ${progress.scannedAssets.toLocaleString()}건`
        } · 업로드 ${progress.uploadedThisRun.toLocaleString()}건 · 중복 건너뜀 ${progress.skippedThisRun.toLocaleString()}건`,
      tone: 'info',
    }
  }

  if (counts.failed > 0 || progress.lastError) {
    return {
      code: 'failed',
      label: counts.failed > 0 ? `실패 ${counts.failed}건` : '백업 오류',
      detail: progress.lastError || '일부 항목 업로드에 실패했습니다. 재시도를 눌러 확인하세요.',
      tone: 'danger',
    }
  }

  if (counts.verificationPending > 0) {
    const offlineNames = (targets?.storages ?? [])
      .filter((s) => s.status !== 'online')
      .map((s) => s.name)
    const unscannedNames = (targets?.storages ?? [])
      .filter((s) => s.status === 'online' && !s.inventory_complete)
      .map((s) => s.name)
    let pendingDetail = '오프라인 DAS 또는 초기 해시 계산 완료 후 중복 없이 안전하게 처리됩니다.'
    if (offlineNames.length > 0) {
      pendingDetail = `오프라인 DAS(${offlineNames.join(', ')})가 연결되어야 전체 중복 확인 후 안전하게 업로드할 수 있습니다.`
    } else if (unscannedNames.length > 0) {
      pendingDetail = `Mac에서 ${unscannedNames.join(', ')} 저장소의 동기화(스캔)를 1회 완료하면 중복 확인 후 업로드됩니다.`
    } else if (targets && targets.sha_backfill.percent < 100) {
      pendingDetail = `Mac에서 기존 DAS 파일 해시를 계산 중입니다 (${targets.sha_backfill.percent.toFixed(1)}%). 완료 후 자동으로 이어집니다.`
    }
    return {
      code: 'verification_pending',
      label: `중복 확인 대기 ${counts.verificationPending}건`,
      detail: pendingDetail,
      tone: 'warn',
    }
  }

  if (counts.icloudOnly > 0) {
    return {
      code: 'icloud_only',
      label: `iCloud 전용 ${counts.icloudOnly}건 건너뜀`,
      detail: '기기에 원본이 없는 iCloud 사진은 자동 다운로드하지 않고 건너뛰었습니다.',
      tone: 'warn',
    }
  }

  if (counts.pendingUpload > 0) {
    return {
      code: 'pending_upload',
      label: `백업 대기 ${counts.pendingUpload}건`,
      detail: "'백업 시작'을 눌러 남은 사진을 바로 업로드할 수 있습니다.",
      tone: 'info',
    }
  }

  if (permission === 'limited') {
    return {
      code: 'limited_access',
      label: '일부 사진만 허용됨',
      detail: '선택된 사진만 백업 및 백업됨 배지 대상으로 확인됩니다.',
      tone: 'warn',
    }
  }

  return {
    code: 'up_to_date',
    label: '최신 상태',
    detail:
      counts.backedUp > 0
        ? `기기 사진 ${counts.backedUp.toLocaleString()}건 백업 확인됨 (기존 DAS 중복 ${counts.verifiedExisting.toLocaleString()}건 포함)`
        : '백업할 새 사진이 없습니다.',
    tone: 'ok',
  }
}

export type AssetFastPathDecision = 'backed_up' | 'hashed' | 'inspect'

export interface FastPathLedgerRow {
  resource_type: 'primary' | 'live_video' | 'raw_companion'
  sha256: string | null
  file_size: number
  state: string
}

/**
 * Pure fast-path classifier for backupEngine scan loop.
 * Enforces P0-1 invariant: a Live Photo (mediaSubtypes includes 'livePhoto') MUST have BOTH
 * 'primary' and 'live_video' rows recorded before taking either fast path, so an app crash
 * right after hashing 'primary' can never silently skip backing up the paired MOV.
 */
export function classifyAssetFastPath(
  asset: { mediaSubtypes?: string[] | null },
  matchingFpRows: FastPathLedgerRow[],
): AssetFastPathDecision {
  if (matchingFpRows.length === 0) return 'inspect'
  if (!matchingFpRows.some((r) => r.resource_type === 'primary')) return 'inspect'

  const isLivePhoto = Array.isArray(asset.mediaSubtypes) && asset.mediaSubtypes.includes('livePhoto')
  if (isLivePhoto && !matchingFpRows.some((r) => r.resource_type === 'live_video')) {
    return 'inspect'
  }

  const allBackedUp = matchingFpRows.every(
    (r) =>
      r.sha256 !== null &&
      (r.state === 'uploaded' || r.state === 'verified_existing'),
  )
  if (allBackedUp) return 'backed_up'

  const allHashed = matchingFpRows.every(
    (r) =>
      r.sha256 !== null &&
      r.file_size > 0 &&
      (r.state === 'hashed' ||
        r.state === 'verification_pending' ||
        r.state === 'uploaded' ||
        r.state === 'verified_existing'),
  )
  if (allHashed) return 'hashed'

  return 'inspect'
}

/**
 * Determines whether a 409/ACK-loss chunk recovery can resume from server offset or must abort.
 */
export function resolveChunkRecoveryAction(params: {
  serverPhase: string
  serverLeaseGeneration: number
  localLeaseGeneration: number
  serverAcceptedOffset: number
  fileSize: number
}): 'already_committed' | 'resume_offset' | 'abort_lease_changed' {
  if (params.serverPhase === 'committed') return 'already_committed'
  if (params.serverLeaseGeneration !== params.localLeaseGeneration) {
    return 'abort_lease_changed'
  }
  if (params.serverAcceptedOffset >= 0 && params.serverAcceptedOffset <= params.fileSize) {
    return 'resume_offset'
  }
  return 'abort_lease_changed'
}
