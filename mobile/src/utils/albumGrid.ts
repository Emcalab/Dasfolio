import type { MobileAlbumItem } from '@contracts/types'

export type AlbumSortMode = 'updated' | 'captured' | 'name' | 'count'
export type AlbumGridColumns = 2 | 3 | 4

export const ALBUM_SORT_OPTIONS: ReadonlyArray<{ key: AlbumSortMode; label: string }> = [
  { key: 'updated', label: '최근 수정순' },
  { key: 'captured', label: '촬영일순' },
  { key: 'name', label: '이름순' },
  { key: 'count', label: '사진 많은순' },
]

export const ALBUM_COLUMN_OPTIONS: readonly AlbumGridColumns[] = [2, 3, 4]

export function normalizeAlbumSort(val: unknown): AlbumSortMode {
  if (val === 'updated' || val === 'captured' || val === 'name' || val === 'count') {
    return val
  }
  return 'updated'
}

export function normalizeAlbumColumns(val: unknown): AlbumGridColumns {
  if (val === 2 || val === 3 || val === 4) {
    return val
  }
  return 2
}

export function nextAlbumColumns(current: AlbumGridColumns): AlbumGridColumns {
  if (current === 2) return 3
  if (current === 3) return 4
  return 2
}

export function compareKoreanAlbumNames(a: string, b: string): number {
  return a.localeCompare(b, 'ko', { numeric: true, sensitivity: 'base' })
}

export function sortMobileAlbums(
  albums: readonly MobileAlbumItem[],
  mode: AlbumSortMode,
): MobileAlbumItem[] {
  const copy = [...albums]
  if (mode === 'name') {
    return copy.sort((a, b) => compareKoreanAlbumNames(a.name, b.name) || b.id - a.id)
  }
  if (mode === 'count') {
    return copy.sort(
      (a, b) => b.media_count - a.media_count || compareKoreanAlbumNames(a.name, b.name) || b.id - a.id,
    )
  }
  if (mode === 'captured') {
    return copy.sort((a, b) => {
      const ca = a.latest_captured_at || ''
      const cb = b.latest_captured_at || ''
      if (ca !== cb) return cb.localeCompare(ca)
      const ua = a.updated_at || ''
      const ub = b.updated_at || ''
      if (ua !== ub) return ub.localeCompare(ua)
      return compareKoreanAlbumNames(a.name, b.name) || b.id - a.id
    })
  }
  // default: 'updated'
  return copy.sort((a, b) => {
    const ua = a.updated_at || ''
    const ub = b.updated_at || ''
    if (ua !== ub) return ub.localeCompare(ua)
    return b.id - a.id
  })
}

export interface AlbumCardMetrics {
  columns: AlbumGridColumns
  gap: number
  cardWidth: number
  borderRadius: number
  titleFontSize: number
  metaFontSize: number
  showInlineDelete: boolean
}

export function getAlbumCardMetrics(
  columns: AlbumGridColumns,
  containerWidth: number,
  horizontalPadding = 16,
): AlbumCardMetrics {
  const gap = columns === 2 ? 12 : columns === 3 ? 10 : 8
  const innerWidth = Math.max(200, containerWidth - horizontalPadding * 2)
  const cardWidth = Math.floor((innerWidth - gap * (columns - 1)) / columns)
  return {
    columns,
    gap,
    cardWidth,
    borderRadius: columns === 2 ? 10 : columns === 3 ? 8 : 6,
    titleFontSize: columns === 2 ? 14 : columns === 3 ? 12 : 11,
    metaFontSize: columns === 2 ? 12 : columns === 3 ? 11 : 10,
    showInlineDelete: columns <= 3,
  }
}
