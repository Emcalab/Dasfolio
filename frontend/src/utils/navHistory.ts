import type { Album, MediaFilter, NavTab, StorageItem } from '../types'

export const NAV_HISTORY_MAX_ENTRIES = 50

export interface NavSnapshot {
  tab: NavTab
  filter: MediaFilter
  albumInnerView: 'all' | 'folders'
  semanticMode: boolean
  activePersonName: string | null
}

export interface NavHistoryEntry extends NavSnapshot {
  entryId: number
  scrollTop: number
}

export interface NavHistoryState {
  entries: NavHistoryEntry[]
  index: number
  nextEntryId: number
}

export interface BrowserNavHistoryPayload {
  __dasfolioNav: true
  sessionToken: string
  entryId: number
}

export type NavTransitionKind = 'noop' | 'replace' | 'push'

const TAB_LABELS: Record<NavTab, string> = {
  dashboard: '대시보드',
  timeline: '모든 사진',
  raw: 'RAW 보관함',
  directories: '폴더',
  people: '인물 · AI',
  places: '장소 · 지도',
  explore: '태그 · 장비',
  albums: '앨범',
  shares: '외부 공유',
  audit: '인덱싱 검사',
  settings: '설정',
}

function isMediaFilterTab(tab: NavTab): boolean {
  return tab === 'timeline' || tab === 'raw'
}

export function cloneMediaFilter(filter: MediaFilter): MediaFilter {
  const out: MediaFilter = {}
  if (filter.q && filter.q.trim()) out.q = filter.q.trim()
  if (filter.storage_id != null) out.storage_id = filter.storage_id
  // Preserve empty string '' because storage root folders are represented by dir_path: ''
  if (filter.dir_path != null) out.dir_path = filter.dir_path
  if (filter.media_type) out.media_type = filter.media_type
  if (filter.raw_ext) out.raw_ext = filter.raw_ext
  if (filter.raw_pair_filter) out.raw_pair_filter = filter.raw_pair_filter
  if (filter.stack_pairs !== undefined) out.stack_pairs = filter.stack_pairs
  if (filter.tag_ids && filter.tag_ids.length > 0) {
    out.tag_ids = Array.from(new Set(filter.tag_ids)).sort((a, b) => a - b)
  }
  if (filter.tag_match) out.tag_match = filter.tag_match
  if (filter.album_id != null) out.album_id = filter.album_id
  if (filter.person_id != null) out.person_id = filter.person_id
  if (filter.place_country) out.place_country = filter.place_country
  if (filter.place_admin1) out.place_admin1 = filter.place_admin1
  if (filter.place_admin2) out.place_admin2 = filter.place_admin2
  if (filter.gps_source) out.gps_source = filter.gps_source
  if (filter.min_lat != null) out.min_lat = filter.min_lat
  if (filter.max_lat != null) out.max_lat = filter.max_lat
  if (filter.min_lon != null) out.min_lon = filter.min_lon
  if (filter.max_lon != null) out.max_lon = filter.max_lon
  if (filter.year != null) out.year = filter.year
  if (filter.month != null) out.month = filter.month
  if (filter.camera_model) out.camera_model = filter.camera_model
  if (filter.lens_model) out.lens_model = filter.lens_model
  if (filter.favorite) out.favorite = true
  if (filter.min_rating != null) out.min_rating = filter.min_rating
  if (filter.pick_flag) out.pick_flag = filter.pick_flag
  if (filter.sort) out.sort = filter.sort
  return out
}

export function normalizeSnapshot(snapshot: NavSnapshot): NavSnapshot {
  const filter = cloneMediaFilter(snapshot.filter)
  const albumInnerView =
    snapshot.tab === 'timeline' && filter.album_id != null ? snapshot.albumInnerView : 'all'
  const semanticMode = isMediaFilterTab(snapshot.tab) ? !!snapshot.semanticMode : false
  const activePersonName =
    snapshot.tab === 'timeline' && filter.person_id != null
      ? snapshot.activePersonName?.trim() || null
      : null
  return {
    tab: snapshot.tab,
    filter,
    albumInnerView,
    semanticMode,
    activePersonName,
  }
}

function stableFullKey(s: NavSnapshot): string {
  const n = normalizeSnapshot(s)
  if (!isMediaFilterTab(n.tab)) {
    return JSON.stringify({ tab: n.tab })
  }
  return JSON.stringify({
    tab: n.tab,
    albumInnerView: n.albumInnerView,
    semanticMode: n.semanticMode,
    activePersonName: n.activePersonName,
    filter: n.filter,
  })
}

/**
 * Key representing the high-level destination (tab + major drilldown targets).
 * Fine-grained toolbar toggles (sort, favorite, rating, pick_flag, media_type,
 * stack_pairs, raw_ext, raw_pair_filter, tag_match) intentionally do NOT change
 * the destination key so they replace the current history entry rather than
 * polluting the back stack.
 */
function destinationKey(s: NavSnapshot): string {
  const n = normalizeSnapshot(s)
  if (!isMediaFilterTab(n.tab)) {
    return JSON.stringify({ tab: n.tab })
  }
  const f = n.filter
  const hasQ = Boolean(f.q)
  return JSON.stringify({
    tab: n.tab,
    albumInnerView: n.albumInnerView,
    // Only distinguish semanticMode when a search query is active so SSE/toggle
    // resets while empty replace in-place rather than pushing a spurious entry.
    semanticMode: hasQ ? n.semanticMode : false,
    storage_id: f.storage_id ?? null,
    dir_path: f.dir_path ?? null,
    album_id: f.album_id ?? null,
    person_id: f.person_id ?? null,
    year: f.year ?? null,
    month: f.month ?? null,
    place_country: f.place_country ?? null,
    place_admin1: f.place_admin1 ?? null,
    place_admin2: f.place_admin2 ?? null,
    gps_source: f.gps_source ?? null,
    min_lat: f.min_lat ?? null,
    max_lat: f.max_lat ?? null,
    min_lon: f.min_lon ?? null,
    max_lon: f.max_lon ?? null,
    camera_model: f.camera_model ?? null,
    lens_model: f.lens_model ?? null,
    tag_ids: f.tag_ids ?? null,
    // Entering or clearing a search query pushes a new step, while refining an
    // active query (e.g. "바" -> "바다") replaces in place.
    has_q: hasQ,
  })
}

export function classifyNavTransition(prev: NavSnapshot, next: NavSnapshot): NavTransitionKind {
  if (stableFullKey(prev) === stableFullKey(next)) {
    return 'noop'
  }
  if (destinationKey(prev) === destinationKey(next)) {
    return 'replace'
  }
  return 'push'
}

export function createNavHistory(initial: NavSnapshot): NavHistoryState {
  const normalized = normalizeSnapshot(initial)
  return {
    entries: [{ ...normalized, entryId: 1, scrollTop: 0 }],
    index: 0,
    nextEntryId: 2,
  }
}

export function recordNavHistory(
  state: NavHistoryState,
  next: NavSnapshot,
  prevScrollTop: number,
  maxEntries = NAV_HISTORY_MAX_ENTRIES,
): { state: NavHistoryState; kind: NavTransitionKind; activeEntry: NavHistoryEntry } {
  const current = state.entries[state.index]
  const normalized = normalizeSnapshot(next)
  const kind = classifyNavTransition(current, normalized)

  if (kind === 'noop') {
    return { state, kind: 'noop', activeEntry: current }
  }

  const safeScroll = Number.isFinite(prevScrollTop) && prevScrollTop > 0 ? Math.round(prevScrollTop) : 0

  if (kind === 'replace') {
    const updated: NavHistoryEntry = {
      ...normalized,
      entryId: current.entryId,
      scrollTop: safeScroll,
    }
    const entries = state.entries.slice()
    entries[state.index] = updated
    return {
      state: { ...state, entries },
      kind: 'replace',
      activeEntry: updated,
    }
  }

  // Push: save scrollTop onto current entry, discard forward branch, append new entry
  const base = state.entries.slice(0, state.index + 1)
  base[state.index] = { ...current, scrollTop: safeScroll }
  const created: NavHistoryEntry = {
    ...normalized,
    entryId: state.nextEntryId,
    scrollTop: 0,
  }
  base.push(created)

  const trimmed = base.length > maxEntries ? base.slice(base.length - maxEntries) : base
  return {
    state: {
      entries: trimmed,
      index: trimmed.length - 1,
      nextEntryId: state.nextEntryId + 1,
    },
    kind: 'push',
    activeEntry: created,
  }
}

export function stepNavHistory(
  state: NavHistoryState,
  delta: -1 | 1,
  currentScrollTop: number,
): { state: NavHistoryState; target: NavHistoryEntry | null } {
  const nextIndex = state.index + delta
  if (nextIndex < 0 || nextIndex >= state.entries.length) {
    return { state, target: null }
  }
  const safeScroll = Number.isFinite(currentScrollTop) && currentScrollTop > 0 ? Math.round(currentScrollTop) : 0
  const entries = state.entries.slice()
  entries[state.index] = { ...entries[state.index], scrollTop: safeScroll }
  const target = entries[nextIndex]
  return {
    state: { ...state, entries, index: nextIndex },
    target,
  }
}

export function jumpNavHistoryByEntryId(
  state: NavHistoryState,
  entryId: number,
  currentScrollTop: number,
): { state: NavHistoryState; target: NavHistoryEntry | null; changed: boolean } {
  const targetIndex = state.entries.findIndex((e) => e.entryId === entryId)
  if (targetIndex < 0) {
    return { state, target: null, changed: false }
  }
  if (targetIndex === state.index) {
    return { state, target: state.entries[targetIndex], changed: false }
  }
  const safeScroll = Number.isFinite(currentScrollTop) && currentScrollTop > 0 ? Math.round(currentScrollTop) : 0
  const entries = state.entries.slice()
  entries[state.index] = { ...entries[state.index], scrollTop: safeScroll }
  const target = entries[targetIndex]
  return {
    state: { ...state, entries, index: targetIndex },
    target,
    changed: true,
  }
}

export function isBrowserNavPayload(
  raw: unknown,
  sessionToken: string,
): raw is BrowserNavHistoryPayload {
  if (!raw || typeof raw !== 'object') return false
  const obj = raw as Record<string, unknown>
  return (
    obj.__dasfolioNav === true &&
    obj.sessionToken === sessionToken &&
    typeof obj.entryId === 'number' &&
    Number.isFinite(obj.entryId)
  )
}

const GPS_SOURCE_LABELS: Record<NonNullable<MediaFilter['gps_source']>, string> = {
  exif: 'EXIF 위치',
  inferred_time: '시간 보간 위치',
  inferred_folder: '폴더 추정 위치',
  ai_estimated: 'AI 추정 위치',
  none: '위치 없음',
}

export function describeNavEntry(
  entry: NavSnapshot,
  ctx?: {
    albums?: Album[]
    storages?: StorageItem[]
    peopleNames?: Map<number, string>
  },
): string {
  const f = entry.filter
  if (entry.tab === 'timeline') {
    if (f.album_id != null) {
      const albumName = ctx?.albums?.find((a) => a.id === f.album_id)?.name
      const base = albumName ? `앨범: ${albumName}` : `앨범 #${f.album_id}`
      if (f.dir_path) {
        const parts = f.dir_path.split('/').filter(Boolean)
        const leaf = parts[parts.length - 1] || f.dir_path
        return `${base} / ${leaf}`
      }
      return entry.albumInnerView === 'folders' ? `${base} (폴더별)` : base
    }
    if (f.person_id != null) {
      const personName = entry.activePersonName || ctx?.peopleNames?.get(f.person_id)
      return personName ? `인물: ${personName}` : `인물 #${f.person_id}`
    }
    if (f.dir_path != null) {
      if (f.dir_path === '') {
        const storageName =
          f.storage_id != null ? ctx?.storages?.find((s) => s.id === f.storage_id)?.name : null
        return storageName ? `폴더: ${storageName} (루트)` : '폴더: 루트'
      }
      const parts = f.dir_path.split('/').filter(Boolean)
      const leaf = parts[parts.length - 1] || f.dir_path
      return `폴더: ${leaf}`
    }
    if (f.storage_id != null) {
      const storageName = ctx?.storages?.find((s) => s.id === f.storage_id)?.name
      return storageName ? `스토리지: ${storageName}` : `스토리지 #${f.storage_id}`
    }
    if (f.year != null) {
      return f.month != null ? `${f.year}년 ${f.month}월` : `${f.year}년`
    }
    if (f.place_admin1 || f.place_country || f.place_admin2) {
      const parts = [f.place_country, f.place_admin1, f.place_admin2].filter(Boolean)
      return `장소: ${parts.join(' ')}`
    }
    if (f.min_lat != null || f.max_lat != null || f.min_lon != null || f.max_lon != null) {
      return '지도 영역 필터'
    }
    if (f.gps_source) {
      return GPS_SOURCE_LABELS[f.gps_source]
    }
    if (f.camera_model) {
      return `카메라: ${f.camera_model}`
    }
    if (f.lens_model) {
      return `렌즈: ${f.lens_model}`
    }
    if (f.q) {
      return entry.semanticMode ? `AI 검색: ${f.q}` : `검색: ${f.q}`
    }
    if (f.tag_ids && f.tag_ids.length > 0) {
      return `태그 필터 (${f.tag_ids.length})`
    }
    return '모든 사진'
  }
  if (entry.tab === 'raw') {
    if (f.q) return `RAW 검색: ${f.q}`
    if (f.storage_id != null) {
      const storageName = ctx?.storages?.find((s) => s.id === f.storage_id)?.name
      return storageName ? `RAW: ${storageName}` : `RAW 보관함`
    }
    return 'RAW 보관함'
  }
  return TAB_LABELS[entry.tab] || entry.tab
}
