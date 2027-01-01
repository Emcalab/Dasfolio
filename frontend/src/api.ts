import type {
  AIModelCatalogPayload,
  AIModelComparison,
  AIReadiness,
  AIWorkerStatus,
  Album,
  AlbumCategory,
  AuditReport,
  DashboardPayload,
  DirectoryEntry,
  FaceHistoryItem,
  FaceProposal,
  FaceReviewItem,
  IndexerStatus,
  MapClustersPayload,
  MediaFilter,
  MediaItem,
  MobileAdminStatus,
  MobileBackupActivity,
  MobilePairingCreated,
  MobilePreset,
  PersonItem,
  PublicShareConfigStatus,
  PublicShareJob,
  PublicSharePreflight,
  PublicSharesPayload,
  SettingsPayload,
  SmartCategory,
  StorageItem,
  SystemDiagnosticsReport,
} from './types'

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  })
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('dasfolio:auth-required'))
    }
    let msg = `요청 실패 (${res.status})`
    try {
      const data = await res.json()
      if (data?.detail) {
        if (typeof data.detail === 'string') msg = data.detail
        else if (typeof data.detail?.message === 'string') msg = data.detail.message
        else msg = JSON.stringify(data.detail)
      }
    } catch {
      // ignore
    }
    throw new Error(msg)
  }
  return res.json() as Promise<T>
}

let _cachedPublicShareCsrf: string | null = null

async function getPublicShareCsrf(forceRefresh = false): Promise<string> {
  if (_cachedPublicShareCsrf && !forceRefresh) return _cachedPublicShareCsrf
  const res = await apiFetch<{ csrf_token: string }>('/api/public-share/csrf')
  _cachedPublicShareCsrf = res.csrf_token
  return _cachedPublicShareCsrf
}

async function publicShareMutate<T>(url: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<T> {
  const send = async (csrf: string) =>
    apiFetch<T>(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Dasfolio-CSRF': csrf,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })

  const csrf = await getPublicShareCsrf(false)
  try {
    return await send(csrf)
  } catch (err) {
    // Retry once if server restarted and rotated per-boot CSRF token
    if (err instanceof Error && err.message.includes('CSRF')) {
      const fresh = await getPublicShareCsrf(true)
      return send(fresh)
    }
    throw err
  }
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let val = bytes
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`
}

export function formatDuration(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return ''
  const s = Math.floor(sec)
  const m = Math.floor(s / 60)
  const h = Math.floor(m / 60)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (h > 0) return `${h}:${pad(m % 60)}:${pad(s % 60)}`
  return `${m}:${pad(s % 60)}`
}

export function formatEta(sec: number | null | undefined): string {
  if (sec == null || sec <= 0) return ''
  if (sec < 60) return `약 ${Math.ceil(sec)}초 남음`
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  if (m < 60) return `약 ${m}분 ${s}초 남음`
  const h = Math.floor(m / 60)
  return `약 ${h}시간 ${m % 60}분 남음`
}

export const api = {
  getHealth: (signal?: AbortSignal) =>
    apiFetch<{
      status: string
      version: string
      pid?: number
      instance_id?: string
      degraded?: boolean
      issues_count?: number
      auth_mode: 'none' | 'owner_token'
      indexer_state: string
    }>('/api/health', signal ? { signal } : undefined),
  getSystemDiagnostics: () => apiFetch<SystemDiagnosticsReport>('/api/system/diagnostics'),
  runSystemSelfHeal: (action = 'all', enableAutoHeal?: boolean) => {
    const params = new URLSearchParams({ action })
    if (enableAutoHeal !== undefined) params.set('enable_auto_heal', String(enableAutoHeal))
    return apiFetch<{
      ok: boolean
      healed_actions: string[]
      summary: string
      auto_self_heal: boolean
      diagnostics: SystemDiagnosticsReport
    }>(`/api/system/self-heal?${params.toString()}`, { method: 'POST' })
  },
  getAuthStatus: () =>
    apiFetch<{ auth_mode: 'none' | 'owner_token'; authenticated: boolean; password_configured: boolean }>(
      '/api/auth/status',
    ),
  loginOwner: (password: string) =>
    apiFetch<{ ok: boolean; auth_mode: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  logoutOwner: () => apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  getSettings: () => apiFetch<SettingsPayload>('/api/settings'),
  patchRuntimeSettings: (payload: Record<string, unknown>) =>
    apiFetch<{
      runtime: SettingsPayload['runtime']
      reid?: { auto_confirmed: number; needs_review: number; unassigned: number } | null
    }>('/api/settings/runtime', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  applyFolderTagRules: () =>
    apiFetch<{
      ok: boolean
      scanned_media: number
      matched_media: number
      tags_attached: number
    }>('/api/tags/apply-folder-rules', { method: 'POST' }),
  patchBootstrapSettings: (payload: Record<string, unknown>) =>
    apiFetch<{ bootstrap: SettingsPayload['bootstrap']; restart_required: boolean }>(
      '/api/settings/bootstrap',
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  switchDbPath: (db_path: string, mode: 'create' | 'connect' | 'migrate') =>
    apiFetch<{ ok: boolean; db_path: string }>('/api/settings/db-path', {
      method: 'POST',
      body: JSON.stringify({ db_path, mode }),
    }),
  listBackups: () =>
    apiFetch<{
      backups: Array<{
        storage_id: number
        storage_name: string
        path: string
        filename: string
        size_bytes: number
        mtime: number
      }>
    }>('/api/settings/backups'),
  triggerBackup: (storage_id?: number) =>
    apiFetch<{ ok: boolean; created: string[] }>(
      `/api/settings/backup${storage_id ? `?storage_id=${storage_id}` : ''}`,
      { method: 'POST' },
    ),
  exportBackup: (dest_dir: string, filename?: string) =>
    apiFetch<{ ok: boolean; path: string; filename: string; size_bytes: number }>(
      '/api/settings/backup/export',
      {
        method: 'POST',
        body: JSON.stringify({ dest_dir, ...(filename ? { filename } : {}) }),
      },
    ),
  restoreBackup: (backup_path: string) =>
    apiFetch<{ ok: boolean }>('/api/settings/restore', {
      method: 'POST',
      body: JSON.stringify({ backup_path }),
    }),
  clearCache: (target: 'previews' | 'local_thumbs') =>
    apiFetch<{ ok: boolean; removed_files: number }>(
      `/api/settings/clear-cache?target=${target}`,
      { method: 'POST' },
    ),

  browseDirs: (path?: string, opts?: { fileExt?: string; includeHidden?: boolean }) => {
    const params = new URLSearchParams()
    if (path) params.set('path', path)
    if (opts?.fileExt) params.set('file_ext', opts.fileExt)
    if (opts?.includeHidden) params.set('include_hidden', 'true')
    const qs = params.toString()
    return apiFetch<{
      current: string
      parent: string | null
      entries: Array<{ name: string; path: string }>
      files?: Array<{ name: string; path: string; size_bytes: number; mtime: number }>
      shortcuts: Array<{ name: string; path: string }>
      mounted_volumes: Array<{ mount_point: string; volume_uuid: string | null; volume_name: string }>
    }>(`/api/system/browse-dirs${qs ? `?${qs}` : ''}`)
  },

  revealInFinder: (payload: {
    media_id?: number
    storage_id?: number
    dir_path?: string
    mode: 'reveal' | 'open_dir'
  }) =>
    apiFetch<{ ok: boolean; opened_path: string }>('/api/system/reveal-in-finder', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listStorages: () => apiFetch<{ storages: StorageItem[] }>('/api/storages'),
  createStorage: (payload: {
    name: string
    root_abs_path: string
    thumb_location: 'local' | 'das'
    preview_cache_dir?: string | null
    mobile_backup_base_rel_path?: string | null
    exclude_patterns?: string[]
    auto_sync_enabled?: boolean
    start_scan_now?: boolean
  }) =>
    apiFetch<{ id: number }>('/api/storages', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateStorage: (id: number, payload: Record<string, unknown>) =>
    apiFetch<{ ok: boolean }>(`/api/storages/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteStorage: (id: number) =>
    apiFetch<{ ok: boolean }>(`/api/storages/${id}`, { method: 'DELETE' }),
  refreshStorages: () => apiFetch<{ transitions: unknown[] }>('/api/storages/refresh', { method: 'POST' }),

  getIndexerStatus: () => apiFetch<IndexerStatus>('/api/indexer/status'),
  getMobileBackupActivity: (limit = 50) =>
    apiFetch<MobileBackupActivity>(`/api/mobile-backup/activity?limit=${limit}`),
  pauseShaBackfill: () =>
    apiFetch<{ ok: boolean; sha_backfill: MobileBackupActivity['sha_backfill'] }>(
      '/api/mobile-backup/sha-backfill/pause',
      { method: 'POST' },
    ),
  resumeShaBackfill: () =>
    apiFetch<{ ok: boolean; sha_backfill: MobileBackupActivity['sha_backfill'] }>(
      '/api/mobile-backup/sha-backfill/resume',
      { method: 'POST' },
    ),
  startIndexer: (storage_id?: number, job_type = 'incremental') =>
    apiFetch<IndexerStatus>('/api/indexer/start', {
      method: 'POST',
      body: JSON.stringify({ storage_id: storage_id ?? null, job_type }),
    }),
  pauseIndexer: () => apiFetch<IndexerStatus>('/api/indexer/pause', { method: 'POST' }),
  resumeIndexer: () => apiFetch<IndexerStatus>('/api/indexer/resume', { method: 'POST' }),
  safeEject: (eject_volumes = false, storage_id?: number) =>
    apiFetch<
      Omit<IndexerStatus, 'failed'> & {
        eject_requested?: boolean
        tasks_quiesced?: boolean
        volumes_ejected?: boolean
        ejected?: Array<{ storage_id: number; storage_name: string; mount_point: string; detail: string }>
        skipped_internal?: Array<{ storage_id: number; storage_name: string; reason: string }>
        failed?: Array<{ storage_id: number; storage_name: string; error: string }>
        safe_to_unplug?: boolean
        message?: string
      }
    >('/api/indexer/safe-eject', {
      method: 'POST',
      body: JSON.stringify({ eject_volumes, storage_id: storage_id ?? null }),
    }),
  cancelIndexer: () => apiFetch<IndexerStatus>('/api/indexer/cancel', { method: 'POST' }),

  queryMedia: (
    filter: MediaFilter,
    cursor?: { captured_at: string; id: number } | null,
    limit = 120,
    stackSimilar = true,
    signal?: AbortSignal,
  ) => {
    const p = new URLSearchParams()
    if (stackSimilar) p.set('stack_similar', 'true')
    p.set('limit', String(limit))
    if (filter.q) p.set('q', filter.q)
    if (filter.storage_id != null) p.set('storage_id', String(filter.storage_id))
    if (filter.dir_path != null) p.set('dir_path', filter.dir_path)
    if (filter.media_type) p.set('media_type', filter.media_type)
    if (filter.raw_ext) p.set('raw_ext', filter.raw_ext)
    if (filter.raw_pair_filter) p.set('raw_pair_filter', filter.raw_pair_filter)
    if (filter.stack_pairs !== undefined) p.set('stack_pairs', String(filter.stack_pairs))
    if (filter.tag_ids?.length) {
      p.set('tag_ids', filter.tag_ids.join(','))
      if (filter.tag_match === 'or') p.set('tag_match', 'or')
    }
    if (filter.album_id != null) p.set('album_id', String(filter.album_id))
    if (filter.person_id != null) p.set('person_id', String(filter.person_id))
    if (filter.place_country) p.set('place_country', filter.place_country)
    if (filter.place_admin1) p.set('place_admin1', filter.place_admin1)
    if (filter.place_admin2) p.set('place_admin2', filter.place_admin2)
    if (filter.gps_source) p.set('gps_source', filter.gps_source)
    if (filter.min_lat != null) p.set('min_lat', String(filter.min_lat))
    if (filter.max_lat != null) p.set('max_lat', String(filter.max_lat))
    if (filter.min_lon != null) p.set('min_lon', String(filter.min_lon))
    if (filter.max_lon != null) p.set('max_lon', String(filter.max_lon))
    if (filter.year != null) p.set('year', String(filter.year))
    if (filter.month != null) p.set('month', String(filter.month))
    if (filter.camera_model) p.set('camera_model', filter.camera_model)
    if (filter.lens_model) p.set('lens_model', filter.lens_model)
    if (filter.favorite) p.set('favorite', 'true')
    if (filter.min_rating) p.set('min_rating', String(filter.min_rating))
    if (filter.pick_flag) p.set('pick_flag', filter.pick_flag)
    if (filter.sort) p.set('sort', filter.sort)
    if (cursor) {
      p.set('cursor_captured_at', cursor.captured_at)
      p.set('cursor_id', String(cursor.id))
    }
    return apiFetch<{
      items: MediaItem[]
      total: number
      has_more: boolean
      stacks_pending?: boolean
      next_cursor: { captured_at: string; id: number } | null
    }>(`/api/media?${p.toString()}`, signal ? { signal } : undefined)
  },

  getMapClusters: (params?: {
    north?: number
    south?: number
    east?: number
    west?: number
    zoom?: number
    year?: number | null
    gps_source?: string | null
    media_type?: string | null
    favorite?: boolean
  }) => {
    const p = new URLSearchParams()
    if (params?.north != null) p.set('north', String(params.north))
    if (params?.south != null) p.set('south', String(params.south))
    if (params?.east != null) p.set('east', String(params.east))
    if (params?.west != null) p.set('west', String(params.west))
    if (params?.zoom != null) p.set('zoom', String(params.zoom))
    if (params?.year != null) p.set('year', String(params.year))
    if (params?.gps_source) p.set('gps_source', params.gps_source)
    if (params?.media_type) p.set('media_type', params.media_type)
    if (params?.favorite) p.set('favorite', 'true')
    const qs = p.toString()
    return apiFetch<MapClustersPayload>(`/api/map/clusters${qs ? `?${qs}` : ''}`)
  },

  getPhotoStack: (id: number) =>
    apiFetch<Array<{ id: number; filename: string; kind: 'original' | 'exact' | 'similar' }>>(
      `/api/media/${id}/similar`,
    ),
  getMediaDetail: (id: number) => apiFetch<MediaItem>(`/api/media/${id}`),
  patchMedia: (id: number, payload: Record<string, unknown>) =>
    apiFetch<{ ok: boolean }>(`/api/media/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  rotateMedia: (id: number, degrees: 90 | -90 | 180 | 270) =>
    publicShareMutate<{ ok: boolean; degrees: number; cache_refreshed?: boolean; item: MediaItem }>(
      `/api/media/${id}/rotate`,
      'POST',
      { degrees },
    ),
  dismissAILocation: (id: number) =>
    apiFetch<{ ok: boolean; media_id: number; cleared_source?: string }>(
      `/api/media/${id}/ai-location`,
      { method: 'DELETE' },
    ),
  inferLocationsFromFolders: (storage_id?: number) =>
    apiFetch<{
      ok: boolean
      scanned: number
      by_folder_consensus: number
      by_folder_name: number
      total_inferred: number
    }>(`/api/locations/infer-folders${storage_id != null ? `?storage_id=${storage_id}` : ''}`, {
      method: 'POST',
    }),
  clearAILocations: (include_folder = false) =>
    apiFetch<{ ok: boolean; cleared: number }>(
      `/api/ai/geo/clear?include_folder=${include_folder}`,
      { method: 'DELETE' },
    ),
  batchMedia: (payload: {
    media_ids: number[]
    favorite?: boolean
    rating?: number
    pick_flag?: 'none' | 'pick' | 'reject'
    hidden?: boolean
    exclude_from_cover?: boolean
    add_tags?: string[]
    remove_tag_ids?: number[]
    add_album_id?: number
    remove_album_id?: number
  }) =>
    apiFetch<{ updated: number }>('/api/media/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getDashboard: () => apiFetch<DashboardPayload>('/api/dashboard'),

  getTimelineBuckets: (filter?: MediaFilter) => {
    const p = new URLSearchParams()
    if (filter) {
      if (filter.q) p.set('q', filter.q)
      if (filter.storage_id != null) p.set('storage_id', String(filter.storage_id))
      if (filter.dir_path != null) p.set('dir_path', filter.dir_path)
      if (filter.media_type) p.set('media_type', filter.media_type)
      if (filter.raw_ext) p.set('raw_ext', filter.raw_ext)
      if (filter.raw_pair_filter) p.set('raw_pair_filter', filter.raw_pair_filter)
      if (filter.stack_pairs !== undefined) p.set('stack_pairs', String(filter.stack_pairs))
      if (filter.tag_ids?.length) {
        p.set('tag_ids', filter.tag_ids.join(','))
        if (filter.tag_match === 'or') p.set('tag_match', 'or')
      }
      if (filter.album_id != null) p.set('album_id', String(filter.album_id))
      if (filter.person_id != null) p.set('person_id', String(filter.person_id))
      if (filter.place_country) p.set('place_country', filter.place_country)
      if (filter.place_admin1) p.set('place_admin1', filter.place_admin1)
      if (filter.place_admin2) p.set('place_admin2', filter.place_admin2)
      if (filter.gps_source) p.set('gps_source', filter.gps_source)
      if (filter.min_lat != null) p.set('min_lat', String(filter.min_lat))
      if (filter.max_lat != null) p.set('max_lat', String(filter.max_lat))
      if (filter.min_lon != null) p.set('min_lon', String(filter.min_lon))
      if (filter.max_lon != null) p.set('max_lon', String(filter.max_lon))
      if (filter.camera_model) p.set('camera_model', filter.camera_model)
      if (filter.lens_model) p.set('lens_model', filter.lens_model)
      if (filter.favorite) p.set('favorite', 'true')
      if (filter.min_rating) p.set('min_rating', String(filter.min_rating))
      if (filter.pick_flag) p.set('pick_flag', filter.pick_flag)
      if (filter.sort) p.set('sort', filter.sort)
    }
    const qs = p.toString()
    return apiFetch<{
      buckets: Array<{ year: number; month: number | null; count: number }>
    }>(`/api/timeline/buckets${qs ? `?${qs}` : ''}`)
  },

  getRawSummary: () =>
    apiFetch<{
      summary: { total_raw: number; total_bytes: number; paired_count: number; raw_only_count: number }
      by_ext: Array<{ ext: string; count: number; total_bytes: number }>
    }>('/api/raw/summary'),

  getDirectories: (storage_id?: number, album_id?: number) => {
    const params = new URLSearchParams()
    if (storage_id != null) params.set('storage_id', String(storage_id))
    if (album_id != null) params.set('album_id', String(album_id))
    const qs = params.toString()
    return apiFetch<{ directories: DirectoryEntry[] }>(`/api/directories${qs ? `?${qs}` : ''}`)
  },

  getFacets: () =>
    apiFetch<{
      tags: Array<{ id: number; name: string; category: string; count: number }>
      places: Array<{ country: string; admin1: string | null; admin2?: string | null; count: number }>
      cameras: Array<{ camera_model: string; count: number }>
      lenses?: Array<{ lens_model: string; count: number }>
      years: Array<{ year: number; count: number }>
    }>('/api/facets'),

  listAlbums: () => apiFetch<{ albums: Album[]; categories?: AlbumCategory[] }>('/api/albums'),
  listAlbumCategories: () => apiFetch<{ categories: AlbumCategory[] }>('/api/album-categories'),
  createAlbumCategory: (name: string, color = '#0A84FF') =>
    apiFetch<AlbumCategory>('/api/album-categories', {
      method: 'POST',
      body: JSON.stringify({ name, color }),
    }),
  updateAlbumCategory: (
    categoryId: number,
    payload: { name?: string; color?: string; sort_order?: number },
  ) =>
    apiFetch<{ ok: boolean }>(`/api/album-categories/${categoryId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteAlbumCategory: (categoryId: number) =>
    apiFetch<{ ok: boolean }>(`/api/album-categories/${categoryId}`, { method: 'DELETE' }),
  reorderAlbumCategories: (categoryIds: number[]) =>
    apiFetch<{ ok: boolean }>('/api/album-categories/reorder', {
      method: 'POST',
      body: JSON.stringify({ category_ids: categoryIds }),
    }),
  batchUpdateAlbumCategories: (payload: {
    album_ids: number[]
    category_ids: number[]
    mode: 'add' | 'remove' | 'replace'
  }) =>
    apiFetch<{ ok: boolean; updated_albums: number; mode: 'add' | 'remove' | 'replace' }>(
      '/api/albums/batch-categories',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  createAlbum: (
    name: string,
    description = '',
    media_ids: number[] = [],
    category_ids?: number[],
  ) =>
    apiFetch<{ id: number }>('/api/albums', {
      method: 'POST',
      body: JSON.stringify({ name, description, media_ids, category_ids }),
    }),
  updateAlbum: (
    albumId: number,
    payload: {
      name?: string
      description?: string
      cover_media_id?: number
      clear_cover?: boolean
      category_ids?: number[]
    },
  ) =>
    apiFetch<{ ok: boolean }>(`/api/albums/${albumId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  updateAlbumRule: (
    albumId: number,
    ruleId: number,
    payload: { filter?: MediaFilter; recursive?: boolean },
  ) =>
    apiFetch<{
      ok: boolean
      rule_id: number
      filter: MediaFilter
      recursive: boolean
      added_count: number
      merged_duplicate: boolean
      total_in_album: number
      total_rules: number
    }>(`/api/albums/${albumId}/rules/${ruleId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  unlinkAlbum: (albumId: number, ruleId: number) =>
    apiFetch<{ ok: boolean }>(`/api/albums/${albumId}/rules/${ruleId}`, { method: 'DELETE' }),
  saveToAlbumFromFilter: (payload: {
    auto_add?: boolean
    recursive?: boolean
    folders?: { storage_id: number; dir_path: string }[]
    mode: 'create' | 'append'
    album_id?: number | null
    name?: string | null
    description?: string
    filter?: MediaFilter
    media_ids?: number[] | null
  }) =>
    apiFetch<{
      ok: boolean
      album_id: number
      album_name: string
      added_count: number
      total_in_album: number
      rules_added?: number
      total_rules?: number
    }>('/api/albums/save-from-filter', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteAlbum: (id: number) => apiFetch<{ ok: boolean }>(`/api/albums/${id}`, { method: 'DELETE' }),

  listSmartCategories: () => apiFetch<{ smart_categories: SmartCategory[] }>('/api/smart-categories'),
  createSmartCategory: (name: string, filter: MediaFilter, icon = 'sparkles') =>
    apiFetch<{ id: number }>('/api/smart-categories', {
      method: 'POST',
      body: JSON.stringify({ name, filter, icon }),
    }),
  deleteSmartCategory: (id: number) =>
    apiFetch<{ ok: boolean }>(`/api/smart-categories/${id}`, { method: 'DELETE' }),

  getAudit: (storage_id?: number, verify_duplicates = true) =>
    apiFetch<AuditReport>(
      `/api/audit/summary?verify_duplicates=${verify_duplicates}${storage_id != null ? `&storage_id=${storage_id}` : ''}`,
    ),
  purgeOrphans: (storage_id?: number) =>
    apiFetch<{ purged: number }>(
      `/api/audit/purge-orphans${storage_id != null ? `?storage_id=${storage_id}` : ''}`,
      { method: 'POST' },
    ),
  retryFailed: (storage_id?: number) =>
    apiFetch<IndexerStatus>(
      `/api/audit/retry-failed${storage_id != null ? `?storage_id=${storage_id}` : ''}`,
      { method: 'POST' },
    ),
  rebuildMissingThumbs: (storage_id?: number) =>
    apiFetch<{ queued: number }>(
      `/api/audit/rebuild-missing-thumbs${storage_id != null ? `?storage_id=${storage_id}` : ''}`,
      { method: 'POST' },
    ),

  // Phase 2 Local AI (Face Re-ID, Pet Re-ID & SigLIP 2)
  getAIStatus: () => apiFetch<AIWorkerStatus>('/api/ai/status'),
  startAI: (payload: {
    mode: 'both' | 'face' | 'scene' | 'geo' | 'pet' | 'all'
    storage_id?: number | null
    year?: number | null
    dir_path?: string | null
    reprocess_errors?: boolean
    reprocess_all_geo?: boolean
    reprocess_all_pet?: boolean
  }) =>
    apiFetch<AIWorkerStatus>('/api/ai/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  pauseAI: () => apiFetch<AIWorkerStatus>('/api/ai/pause', { method: 'POST' }),
  resumeAI: () => apiFetch<AIWorkerStatus>('/api/ai/resume', { method: 'POST' }),

  listPeople: (entityType: import('./types').EntityFilter = 'all') =>
    apiFetch<{ people: PersonItem[] }>(
      `/api/ai/people${entityType && entityType !== 'all' ? `?entity_type=${encodeURIComponent(entityType)}` : ''}`,
    ),
  getPersonPrototypes: (id: number) =>
    apiFetch<import('./types').PersonPrototypesResponse>(`/api/ai/people/${id}/prototypes`),
  confirmPersonPrototypeOutlier: (personId: number, faceId: number) =>
    apiFetch<{
      ok: boolean
      person_id: number
      face_id: number
      reid?: import('../../packages/shared/faceQueue').ReIDStatus
    }>(
      `/api/ai/people/${personId}/prototypes/${faceId}/confirm`,
      { method: 'POST' },
    ),
  updatePerson: (
    id: number,
    payload: { name?: string; expected_name?: string; cover_face_id?: number; is_group?: boolean },
  ) =>
    apiFetch<{ ok: boolean }>(`/api/ai/people/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  mergePeople: (source_person_id: number, target_person_id: number) =>
    apiFetch<{ ok: boolean; reid: Record<string, number> }>('/api/ai/people/merge', {
      method: 'POST',
      body: JSON.stringify({ source_person_id, target_person_id }),
    }),
  deletePerson: (id: number) =>
    apiFetch<{ ok: boolean }>(`/api/ai/people/${id}`, { method: 'DELETE' }),

  getFaceProposals: (
    sim_threshold = 0.56,
    maxProposals = 100,
    offset = 0,
    entityType: import('./types').EntityFilter = 'all',
  ) =>
    apiFetch<{ proposals: FaceProposal[]; total?: number; refreshing?: boolean; paused?: boolean }>(
      `/api/ai/faces/proposals?cached=true&sim_threshold=${sim_threshold}&max_proposals=${maxProposals}&offset=${offset}&entity_type=${encodeURIComponent(entityType)}`,
    ),
  getFaceReviewQueue: (entityType: import('./types').EntityFilter = 'all') =>
    apiFetch<{ items: FaceReviewItem[] }>(
      `/api/ai/faces/review-queue?entity_type=${encodeURIComponent(entityType)}`,
    ),
  getFaceHistory: (opts?: {
    limit?: number
    offset?: number
    person_id?: number | null
    include_undone?: boolean
  }) => {
    const params = new URLSearchParams()
    params.set('limit', String(opts?.limit ?? 150))
    if (opts?.offset) params.set('offset', String(opts.offset))
    if (opts?.person_id != null) params.set('person_id', String(opts.person_id))
    if (opts?.include_undone !== undefined) params.set('include_undone', String(opts.include_undone))
    return apiFetch<{ items: FaceHistoryItem[]; total: number }>(
      `/api/ai/faces/history?${params.toString()}`,
    )
  },
  undoFaceHistory: (historyId: number) =>
    apiFetch<{
      ok: boolean
      history_id: number
      action_type: string
      restored_faces: number
      reid_queued: boolean
    }>(`/api/ai/faces/history/${historyId}/undo`, { method: 'POST' }),
  labelFace: (payload: {
    face_id: number
    name?: string
    person_id?: number
    expected_person_id?: number
    add_as_prototype?: boolean
    run_reid_now?: boolean
    background_reid?: boolean
    cluster_face_ids?: number[]
  }) =>
    apiFetch<{
      ok: boolean
      person_id: number
      person_name?: string
      entity_type?: import('./types').EntityType
      corrected_cluster_count?: number
      reid: Record<string, number> | null
      suggest_group_mode?: boolean
      suggest_group_reason?: 'same_photo_multi_face' | 'divergent_prototypes' | null
    }>(
      '/api/ai/faces/label',
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  reviewFace: (
    face_id: number,
    action: 'confirm' | 'confirm_as_prototype' | 'reject' | 'ignore',
    expected_person_id?: number,
    expand_duplicates?: boolean,
  ) =>
    apiFetch<{ ok: boolean; processed?: number }>(`/api/ai/faces/${face_id}/review`, {
      method: 'POST',
      body: JSON.stringify({
        action,
        expected_person_id,
        background_reid: true,
        ...(expand_duplicates !== undefined ? { expand_duplicates } : {}),
      }),
    }),
  ignoreFaceProposal: (face_ids: number[]) =>
    apiFetch<{ ok: boolean; processed: number; skipped: number }>('/api/ai/faces/proposals/ignore', {
      method: 'POST',
      body: JSON.stringify({ face_ids }),
    }),
  reviewFacesBatch: (
    face_ids: number[],
    action: 'confirm' | 'confirm_as_prototype' | 'reject' | 'ignore',
    expected_people?: Record<number, number>,
  ) =>
    apiFetch<{
      ok: boolean
      processed: number
      reid?: { auto_confirmed: number; needs_review: number; unassigned: number } | null
    }>('/api/ai/faces/review/batch', {
      method: 'POST',
      body: JSON.stringify({ face_ids, action, expected_people, background_reid: true }),
    }),
  runReID: (entityType: import('./types').EntityFilter = 'all') =>
    apiFetch<{ ok: boolean; reid: { auto_confirmed: number; needs_review: number; unassigned: number } }>(
      `/api/ai/reid/run?entity_type=${encodeURIComponent(entityType)}`,
      { method: 'POST' },
    ),
  flushReIDNow: () =>
    apiFetch<{ ok: boolean; reid: import('../../packages/shared/faceQueue').ReIDStatus }>(
      '/api/ai/reid/flush',
      { method: 'POST' },
    ),

  semanticSearch: (q: string, limit = 80, stackSimilar = true) =>
    apiFetch<{ items: MediaItem[]; total: number }>(
      `/api/ai/semantic-search?q=${encodeURIComponent(q)}&limit=${limit}&stack_similar=${stackSimilar}`,
    ),

  listAIModels: () => apiFetch<AIModelCatalogPayload>('/api/ai/models'),
  installAIModels: (kind: 'both' | 'face' | 'scene' | 'geo' | 'pet' | 'all' = 'both') =>
    apiFetch<{ ok: boolean; already_installed: boolean; readiness: AIReadiness }>(
      '/api/ai/models/install',
      { method: 'POST', body: JSON.stringify({ kind }) },
    ),
  compareAIModels: (kind: 'face' | 'scene' | 'geo' | 'pet', target_model_id: string) =>
    apiFetch<AIModelComparison>(
      `/api/ai/models/compare?kind=${kind}&target_model_id=${encodeURIComponent(target_model_id)}`,
    ),
  downloadAIModel: (kind: 'face' | 'scene' | 'geo' | 'pet', target_model_id: string) =>
    apiFetch<{ ok: boolean }>('/api/ai/models/download', {
      method: 'POST',
      body: JSON.stringify({ kind, target_model_id }),
    }),
  switchAIModel: (
    kind: 'face' | 'scene' | 'geo' | 'pet',
    target_model_id: string,
    reembed_now: boolean,
    download_now = true,
  ) =>
    apiFetch<{ ok: boolean; active_model_id: string; readiness: AIReadiness }>(
      '/api/ai/models/switch',
      {
        method: 'POST',
        body: JSON.stringify({ kind, target_model_id, reembed_now, download_now }),
      },
    ),

  // Mobile Gateway Admin (Mac Local Only)
  getMobileAdminStatus: () => apiFetch<MobileAdminStatus>('/api/mobile-admin/status'),
  setMobilePassphrase: (passphrase: string, hint = '') =>
    apiFetch<{ ok: boolean; passphrase_configured: boolean; passphrase_hint: string }>(
      '/api/mobile-admin/passphrase',
      { method: 'POST', body: JSON.stringify({ passphrase, hint }) },
    ),
  createMobilePairing: (payload: {
    preset: MobilePreset
    role_id?: string | null
    extra_scopes?: string[]
    label?: string
    ttl_seconds?: number
  }) =>
    apiFetch<MobilePairingCreated>('/api/mobile-admin/pairings', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  approveMobilePairing: (
    pair_id: string,
    payload?: { preset?: MobilePreset; role_id?: string | null; display_name?: string },
  ) =>
    apiFetch<{ ok: boolean; device_id: string; display_name: string }>(
      `/api/mobile-admin/pairings/${pair_id}/approve`,
      { method: 'POST', body: JSON.stringify(payload || {}) },
    ),
  rejectMobilePairing: (pair_id: string) =>
    apiFetch<{ ok: boolean }>(`/api/mobile-admin/pairings/${pair_id}/reject`, {
      method: 'POST',
    }),
  updateMobileDevice: (
    device_id: string,
    payload: {
      preset?: MobilePreset
      role_id?: string | null
      scopes?: string[]
      toggle_scope?: 'original:read' | 'metadata:write'
      toggle_enabled?: boolean
    },
  ) =>
    apiFetch<{ ok: boolean }>(`/api/mobile-admin/devices/${device_id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  createMobileCustomRole: (payload: {
    name: string
    base_preset: 'friend_curate' | 'friend_readonly'
    allow_backup: boolean
    backup_storage_id?: number | null
    backup_target_subdir?: string | null
  }) =>
    apiFetch<{ ok: boolean; role: import('./types').MobileCustomRole }>('/api/mobile-admin/roles', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateMobileCustomRole: (
    role_id: string,
    payload: {
      name?: string
      base_preset?: 'friend_curate' | 'friend_readonly'
      allow_backup?: boolean
      backup_storage_id?: number | null
      backup_target_subdir?: string | null
    },
  ) =>
    apiFetch<{ ok: boolean; role: import('./types').MobileCustomRole }>(
      `/api/mobile-admin/roles/${role_id}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  deleteMobileCustomRole: (role_id: string) =>
    apiFetch<{ ok: boolean; role_id: string; name: string }>(`/api/mobile-admin/roles/${role_id}`, {
      method: 'DELETE',
    }),
  revokeMobileDevice: (device_id: string) =>
    apiFetch<{ ok: boolean; terminated_streams: number }>(
      `/api/mobile-admin/devices/${device_id}`,
      { method: 'DELETE' },
    ),

  // Public Link Share (Mac Local Owner Only, CSRF + Keychain protected)
  getPublicShareConfig: () => apiFetch<PublicShareConfigStatus>('/api/public-share/config'),
  savePublicShareConfig: (payload: {
    worker_url: string
    admin_token?: string
    provider?: 'cloudflare_r2'
  }) => publicShareMutate<PublicShareConfigStatus>('/api/public-share/config', 'PUT', payload),
  clearPublicShareConfig: () =>
    publicShareMutate<PublicShareConfigStatus>('/api/public-share/config', 'DELETE'),
  testPublicShareConnection: () =>
    publicShareMutate<{ ok: boolean; provider: string; health: Record<string, unknown> }>(
      '/api/public-share/test',
      'POST',
    ),
  preflightPublicShare: (payload: { album_id?: number; media_ids?: number[] }) =>
    publicShareMutate<PublicSharePreflight>('/api/public-share/preflight', 'POST', payload),
  createPublicShare: (payload: {
    album_id?: number
    media_ids?: number[]
    title: string
    ttl_hours: number
    allow_download: boolean
    show_captured_date: boolean
    pin?: string | null
    skip_offline?: boolean
  }) => publicShareMutate<PublicShareJob>('/api/public-share/shares', 'POST', payload),
  getPublicShareJob: (jobId: string) =>
    apiFetch<PublicShareJob>(`/api/public-share/jobs/${encodeURIComponent(jobId)}`),
  cancelPublicShareJob: (jobId: string) =>
    publicShareMutate<PublicShareJob>(`/api/public-share/jobs/${encodeURIComponent(jobId)}/cancel`, 'POST'),
  ackPublicShareJobPin: (jobId: string) =>
    publicShareMutate<{ ok: boolean }>(`/api/public-share/jobs/${encodeURIComponent(jobId)}/ack-pin`, 'POST'),
  listPublicShares: (sync = true) =>
    apiFetch<PublicSharesPayload>(`/api/public-share/shares?sync=${sync ? 'true' : 'false'}`),
  resetPublicSharePin: (shareId: string, pin: string | null) =>
    publicShareMutate<{ ok: boolean; pin_required: boolean; pin_version: number }>(
      `/api/public-share/shares/${encodeURIComponent(shareId)}/pin`,
      'POST',
      { pin },
    ),
  revokePublicShare: (shareId: string) =>
    publicShareMutate<{ ok: boolean; share_id: string; status: string }>(
      `/api/public-share/shares/${encodeURIComponent(shareId)}`,
      'DELETE',
    ),
}
