/**
 * Pure, React-Native-free helpers for Selective (Manual) Photo Backup.
 * Tested directly via `node --test` without native module mocks.
 */

export type PickerMediaFilter = 'all' | 'photo' | 'video'

export interface SelectableMediaAsset {
  id: string
  filename: string
  mediaType?: string
  duration?: number
  creationTime?: number
}

export function isVideoAsset(asset: Pick<SelectableMediaAsset, 'mediaType' | 'duration'>): boolean {
  return asset.mediaType === 'video' || (typeof asset.duration === 'number' && asset.duration > 0)
}

export function dedupeSelectedAssets<T extends { id: string }>(assets: readonly T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const a of assets) {
    if (!a.id || seen.has(a.id)) continue
    seen.add(a.id)
    out.push(a)
  }
  return out
}

export function toggleAssetSelection<T extends { id: string }>(
  selected: ReadonlyMap<string, T>,
  asset: T,
): Map<string, T> {
  const next = new Map(selected)
  if (next.has(asset.id)) {
    next.delete(asset.id)
  } else {
    next.set(asset.id, asset)
  }
  return next
}

export function selectAllUnbackedAssets<T extends { id: string }>(
  selected: ReadonlyMap<string, T>,
  visibleAssets: readonly T[],
  backedUpIds: ReadonlySet<string>,
): Map<string, T> {
  const next = new Map(selected)
  for (const asset of visibleAssets) {
    if (!backedUpIds.has(asset.id)) {
      next.set(asset.id, asset)
    }
  }
  return next
}

export function filterPickerAssets<T extends SelectableMediaAsset>(
  assets: readonly T[],
  mediaFilter: PickerMediaFilter,
  onlyUnbacked: boolean,
  backedUpIds: ReadonlySet<string>,
): T[] {
  return assets.filter((asset) => {
    if (onlyUnbacked && backedUpIds.has(asset.id)) return false
    if (mediaFilter === 'photo') return !isVideoAsset(asset)
    if (mediaFilter === 'video') return isVideoAsset(asset)
    return true
  })
}

export function formatSelectionSummary(assets: readonly SelectableMediaAsset[]): string {
  let photos = 0
  let videos = 0
  for (const a of assets) {
    if (isVideoAsset(a)) videos += 1
    else photos += 1
  }
  if (photos === 0 && videos === 0) return '선택된 항목 없음'
  if (photos > 0 && videos > 0) return `사진 ${photos.toLocaleString()}장 · 동영상 ${videos.toLocaleString()}개`
  if (videos > 0) return `동영상 ${videos.toLocaleString()}개`
  return `사진 ${photos.toLocaleString()}장`
}

export type BackupRunOutcomeStatus =
  | 'completed'
  | 'aborted'
  | 'wifi_blocked'
  | 'busy'
  | 'storage_unavailable'
  | 'error'

export function buildSelectiveBackupCompletionMessage(params: {
  status?: BackupRunOutcomeStatus
  total: number
  uploaded: number
  skipped: number
  failed?: number
  lastError?: string | null
}): string {
  const { status = 'completed', total, uploaded, skipped, failed = 0, lastError } = params
  if (status === 'busy') {
    return lastError || '이미 다른 백업이 진행 중입니다. 완료되거나 중지한 뒤 다시 시도해 주세요.'
  }
  if (status === 'aborted') {
    return `선택 백업이 중지되었습니다. (업로드 ${uploaded.toLocaleString()}건 · 중복 건너뜀 ${skipped.toLocaleString()}건)`
  }
  if (status === 'wifi_blocked') {
    return lastError || 'Wi-Fi 연결이 끊어져 선택 백업을 진행할 수 없습니다.'
  }
  if (status === 'storage_unavailable') {
    return lastError || 'DAS 저장소가 오프라인이거나 쓰기 불가 상태입니다. 연결을 확인해 주세요.'
  }
  if (status === 'error' || lastError) {
    return `선택 백업 중 오류가 발생했습니다: ${lastError || '알 수 없는 오류'}`
  }
  if (failed > 0) {
    return `선택한 ${total.toLocaleString()}건 중 업로드 ${uploaded.toLocaleString()}건, 중복 건너뜀 ${skipped.toLocaleString()}건, 실패/대기 ${failed.toLocaleString()}건입니다. ‘대기·실패’에서 상세 내용을 확인하세요.`
  }
  if (uploaded > 0 && skipped > 0) {
    return `선택한 ${total.toLocaleString()}건 중 ${uploaded.toLocaleString()}건 업로드 완료, ${skipped.toLocaleString()}건은 이미 DAS에 있어 건너뛰었습니다.`
  }
  if (uploaded > 0) {
    return `선택한 ${uploaded.toLocaleString()}건을 DAS에 안전하게 백업했습니다.`
  }
  if (skipped > 0) {
    return `선택한 ${skipped.toLocaleString()}건은 이미 전체 DAS에 백업되어 있어 중복 업로드를 건너뛰었습니다.`
  }
  return `선택한 ${total.toLocaleString()}건 중 새로 업로드할 항목이 없었습니다.`
}
