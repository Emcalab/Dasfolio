export type MobilePreset = 'owner' | 'friend_curate' | 'friend_readonly'
export type MobileWorkspaceMode = 'shared' | 'personal'

export interface MobileWorkspaceCapabilities {
  shared: {
    can_curate: boolean
    can_review_people: boolean
    can_upload: boolean
  }
  personal: {
    enabled: boolean
    can_curate: boolean
    can_review_people: boolean
    can_upload: boolean
  }
}

export interface MobileDebugRoleOption {
  debug_role: string
  label: string
  kind: 'preset' | 'custom_role'
  base_preset: 'friend_readonly' | 'friend_curate'
  allow_backup: boolean
  role_id: string | null
  backup_storage_id?: number | null
  backup_target_subdir?: string | null
}

export interface MobileBackupMember {
  id: number
  kind: 'photo' | 'raw' | 'video' | string
  storage_id: number
}

export interface MobileMediaItem {
  stack_count?: number
  backup_members?: MobileBackupMember[]
  id: number
  storage_id: number
  filename: string
  ext?: string
  media_type: 'photo' | 'raw' | 'video' | string
  file_size?: number
  captured_at: string | null
  date_estimated?: boolean
  width: number | null
  height: number | null
  duration_sec: number | null
  place_display: string | null
  place_country?: string | null
  gps_source?: 'exif' | 'inferred_time' | 'inferred_folder' | 'ai_estimated' | string | null
  gps_confidence?: number | null
  camera_model: string | null
  lens_model?: string | null
  focal_length?: number | null
  aperture?: number | null
  shutter_speed?: string | null
  iso?: number | null
  pair_group_id?: string | null
  favorite: boolean
  rating: number
  pick_flag: 'none' | 'pick' | 'reject' | string
  updated_at: string
  is_online?: boolean
  dir_path?: string | null
  ai_score?: number | null
}

export interface MobileMediaTag {
  id: number
  name: string
  category: string
  source: string
  confidence: number
}

export interface MobileMediaAlbumRef {
  id: number
  name: string
}

export interface MobileMediaFace {
  id: number
  entity_type?: 'person' | 'cat' | 'dog' | string
  bbox_x: number
  bbox_y: number
  bbox_w: number
  bbox_h: number
  person_id?: number | null
  person_name?: string | null
  match_state: string
  match_score?: number | null
}

export interface MobileMediaDetail extends MobileMediaItem {
  tags: MobileMediaTag[]
  albums: MobileMediaAlbumRef[]
  faces: MobileMediaFace[]
}

export interface MobileMediaPage {
  items: MobileMediaItem[]
  total: number
}

export type SingleMediaType = 'photo' | 'raw' | 'video'

export interface MobileFilter {
  workspace?: MobileWorkspaceMode
  q?: string
  media_type?: string
  raw_ext?: string
  raw_pair_filter?: 'paired' | 'raw_only'
  stack_pairs?: boolean
  storage_id?: number
  favorite?: boolean
  rating?: number
  min_rating?: number
  pick_flag?: 'none' | 'pick' | 'reject'
  year?: number
  month?: number
  start_year?: number
  start_month?: number
  place_country?: string
  gps_source?: 'exif' | 'inferred_time' | 'inferred_folder' | 'ai_estimated' | 'none'
  camera_model?: string
  lens_model?: string
  dir_path?: string
  album_id?: number
  tag_id?: number
  tag_ids?: number[]
  tag_match?: 'and' | 'or'
  person_id?: number
  min_lat?: number
  max_lat?: number
  min_lon?: number
  max_lon?: number
  sort?: 'newest' | 'oldest'
}

export interface MobileTagItem {
  id: number
  name: string
  category: string
  count: number
}

export interface MobileMapCluster {
  id: string
  lat: number
  lon: number
  min_lat: number
  max_lat: number
  min_lon: number
  max_lon: number
  count: number
  cover_media_id: number
  place_label: string
  place_country: string | null
  place_admin1: string | null
  place_admin2: string | null
  primary_gps_source: 'exif' | 'inferred_folder' | 'ai_estimated' | string
  exif_count: number
  folder_count: number
  ai_count: number
}

export interface MobileMapCountry {
  country: string
  count: number
  lat: number
  lon: number
  min_lat: number
  max_lat: number
  min_lon: number
  max_lon: number
  cover_media_id: number
}

export interface MobileMapClustersPayload {
  clusters: MobileMapCluster[]
  heatmap_points: Array<{ lat: number; lon: number; weight: number }>
  summary: {
    total_geotagged: number
    viewport_photos: number
    country_count: number
    city_count: number
    exif_count: number
    folder_count: number
    ai_count: number
    bounds: {
      min_lat: number
      max_lat: number
      min_lon: number
      max_lon: number
    } | null
    top_countries: MobileMapCountry[]
    years: Array<{ year: number; count: number }>
  }
}

export interface MobileTimelineBucket {
  year: number
  month: number | null
  count: number
}

export interface MobileDashboardPayload {
  total: number
  total_bytes: number
  photos: number
  raws: number
  videos: number
  favorites: number
  place_tagged: number
  gps_exif_count: number
  gps_inferred_count: number
  gps_folder_count: number
  gps_ai_estimated_count: number
  curated_count: number
  storages_online: number
  storages_total: number
  album_count: number
  smart_category_count: number
  featured: MobileMediaItem[]
}

export interface MobileFacetRow {
  value: string | number
  count: number
}

export interface MobileFacetsPayload {
  media_type: MobileFacetRow[]
  capture_year: MobileFacetRow[]
  camera_model: MobileFacetRow[]
  lens_model: MobileFacetRow[]
  place_country: MobileFacetRow[]
}

export interface MobileRawSummaryPayload {
  summary: {
    total_raw: number
    total_bytes: number
    paired_count: number
    raw_only_count: number
  }
  by_ext: Array<{ ext: string; count: number; total_bytes: number }>
}

export interface MobileDirectoryItem {
  storage_id: number
  dir_path: string
  count: number
  cover_media_id?: number | null
}

export interface MobileAlbumItem {
  id: number
  name: string
  description: string
  media_count: number
  cover_media_id: number | null
  updated_at?: string | null
  latest_captured_at?: string | null
}

export interface MobileSmartCategoryItem {
  id: number
  name: string
  icon: string
  filter: MobileFilter
}

export interface MobilePersonItem {
  id: number
  name: string
  entity_type?: 'person' | 'cat' | 'dog' | string
  photo_count: number
  cover_face_id: number | null
}

export interface MobileFaceProposalItem {
  cluster_id: string
  entity_type?: 'person' | 'cat' | 'dog' | string
  representative_face_id: number
  representative_media_id: number
  crop_url: string
  count: number
  face_ids: number[]
  media_ids?: number[]
  quality_score: number
  samples: Array<{ face_id: number; media_id: number; crop_url: string; det_score: number }>
}

export interface MobileFaceReviewItem {
  face_id: number
  media_id: number
  person_id: number
  entity_type?: 'person' | 'cat' | 'dog' | string
  person_name: string
  cover_face_id?: number | null
  match_score: number
  margin_score: number | null
  filename?: string
  duplicate_face_ids?: number[]
  duplicate_count?: number
}

export interface MobileStatusPayload {
  catalog_epoch: number
  state: string
  indexer: {
    state: string
    stage_label: string
    percent: number
    processed: number
    total: number
  }
  ai: {
    state: string
    stage_label: string
    percent: number
    needs_review_count: number
    human_needs_review_count?: number
    pet_needs_review_count?: number
    scene_ready: boolean
    face_ready: boolean
  }
  storages_online: number
  storages_total: number
}

export interface MobileAuditSummaryPayload {
  summary: {
    total_indexed: number
    missing_thumbs: number
    duplicate_files: number
  }
}

export interface MobileBackupStorageTarget {
  id: number
  name: string
  status: 'online' | 'offline' | string
  publish_mode: 'rename_excl' | 'exfat_locked_rename' | 'unsupported' | string
  backup_base_dir: string | null
  writable: boolean
  inventory_complete: boolean
  inventory_generation: number
  total_files: number
  hashed_files: number
  sha_backfill_pct: number
}

export interface MobileBackupTargetsPayload {
  readonly_blocked: boolean
  can_upload?: boolean
  chunk_size: number
  max_file_bytes: number
  sha_backfill: {
    hashed_files: number
    total_files: number
    hashed_bytes: number
    total_bytes: number
    pending_count: number
    failed_count: number
    paused: boolean
    percent: number
  }
  storages: MobileBackupStorageTarget[]
  pinned_target?: {
    storage_id: number | null
    personal_storage_id: number
    target_subdir: string | null
    role_id: string | null
    role_name: string | null
  } | null
}

export interface MobileBackupFolderEntry {
  name: string
  rel_path: string
}

export interface MobileBackupFoldersResponse {
  storage_id: number
  configured: boolean
  base_dir: string | null
  exists: boolean
  folders: MobileBackupFolderEntry[]
}

export interface MobileBackupFolderCreateResponse {
  ok: boolean
  storage_id: number
  base_dir: string
  name: string
  rel_path: string
}

export interface MobileBackupCheckItem {
  client_id: string
  file_size: number
  sha256: string
  resource_type?: 'primary' | 'live_video'
  filename?: string
}

export interface MobileBackupMatchedMedia {
  id: number
  storage_id: number
}

export interface MobileBackupCheckResult {
  client_id: string
  status: 'verified_existing' | 'verification_pending' | 'in_progress' | 'upload_required'
  matched_media_ids: number[]
  matched_media?: MobileBackupMatchedMedia[]
  reason: string
}

export interface MobileBackupCheckResponse {
  presence_revision: number
  results: MobileBackupCheckResult[]
}

export interface MobileBackupUploadInitRequest {
  storage_id: number
  target_subdir: string
  filename: string
  file_size: number
  sha256: string
  resource_type?: 'primary' | 'live_video'
  live_group_id?: string | null
  captured_local_yymmdd?: string | null
  captured_at_ms?: number | null
  source_mtime_ms?: number | null
}

export interface MobileBackupUploadInitResponse {
  status: 'reserved' | 'resumed' | 'verified_existing' | 'verification_pending' | 'in_progress'
  upload_id?: string
  chunk_size?: number
  accepted_offset?: number
  lease_generation?: number
  matched_media_ids?: number[]
  matched_media?: MobileBackupMatchedMedia[]
  reason?: string
}

export interface MobileBackupUploadStatusResponse {
  upload_id: string
  phase: 'reserved' | 'receiving' | 'publishing' | 'committed' | 'aborted'
  accepted_offset: number
  file_size: number
  chunk_size: number
  lease_generation: number
  committed_media_id: number | null
}

export interface MobileBackupChunkResponse {
  ok: boolean
  accepted_offset: number
  phase: 'receiving' | 'committed'
  committed_media_id?: number | null
}

export interface MobileBackupUploadCompleteResponse {
  ok: boolean
  status: 'uploaded' | 'verified_existing'
  media_id: number | null
  storage_id?: number
  rel_path?: string | null
  sha256: string
  file_size: number
}

export interface MobileBackupPresenceEvent {
  revision: number
  media_id: number
  storage_id: number
  event_type: 'sha_confirmed' | 'indexed' | 'deleted' | 'missing' | 'group_changed' | 'storage_state'
  file_size: number | null
  full_sha256: string | null
  created_at: string
}

export interface MobileBackupPresenceChangesResponse {
  catalog_epoch?: number
  latest_revision: number
  has_more: boolean
  storages: Array<{ storage_id: number; online: boolean }>
  events: MobileBackupPresenceEvent[]
}

export interface PairSubmitResponse {
  pair_id: string
  status: 'pending_approval'
  sas_code: string
  poll_secret: string
  expires_at: string
  message: string
}

export interface PairPollResponse {
  status: 'pending_approval' | 'approved' | 'rejected' | 'expired'
  sas_code?: string
  expires_at?: string
  token?: string
  token_id?: string
  device_id?: string
  display_name?: string
  preset?: MobilePreset
  role_id?: string | null
  role_name?: string | null
  workspace_id?: string
  pinned_backup_storage_id?: number | null
  pinned_backup_subdir?: string | null
  scopes?: string[]
  server_id?: string
  catalog_epoch?: number
}

export interface MobileSessionInfo {
  device_id: string
  display_name: string
  platform: string
  preset: MobilePreset
  scopes: string[]
  token_id: string
  expires_at: string
  server_id: string
  catalog_epoch: number
  role_id?: string | null
  role_name?: string | null
  workspace_id?: string
  pinned_backup_storage_id?: number | null
  pinned_backup_subdir?: string | null
  real_preset?: MobilePreset
  debug_impersonating?: boolean
  workspace_capabilities?: MobileWorkspaceCapabilities
}

export interface FilterChipDescriptor {
  key: string
  label: string
  tone: 'neutral' | 'accent' | 'positive' | 'warning'
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let val = bytes
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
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

const MEDIA_TYPE_ORDER: SingleMediaType[] = ['photo', 'raw', 'video']
const MEDIA_TYPE_LABELS: Record<SingleMediaType, string> = {
  photo: '사진',
  raw: 'RAW',
  video: '동영상',
}

export function parseMediaTypes(value: string | undefined | null): SingleMediaType[] {
  if (!value) return []
  const set = new Set<SingleMediaType>()
  for (const part of value.split(',')) {
    const trimmed = part.trim().toLowerCase()
    if (trimmed === 'photo' || trimmed === 'raw' || trimmed === 'video') {
      set.add(trimmed)
    }
  }
  return MEDIA_TYPE_ORDER.filter((t) => set.has(t))
}

export function toggleMediaType(
  current: string | undefined | null,
  target: SingleMediaType | undefined,
): string | undefined {
  if (!target) return undefined
  const active = new Set(parseMediaTypes(current))
  if (active.has(target)) active.delete(target)
  else active.add(target)
  const next = MEDIA_TYPE_ORDER.filter((t) => active.has(t))
  if (next.length === 0 || next.length === MEDIA_TYPE_ORDER.length) return undefined
  return next.join(',')
}

export function formatMediaTypes(value: string | undefined | null): string {
  return parseMediaTypes(value)
    .map((t) => MEDIA_TYPE_LABELS[t])
    .join(' · ')
}

export function describeFilterChips(filter: MobileFilter | null | undefined): FilterChipDescriptor[] {
  if (!filter || typeof filter !== 'object') return []
  const chips: FilterChipDescriptor[] = []
  if (filter.year) {
    chips.push({
      key: 'year',
      label: filter.month ? `${filter.year}년 ${filter.month}월` : `${filter.year}년`,
      tone: 'neutral',
    })
  }
  if (filter.media_type) {
    const label = formatMediaTypes(filter.media_type)
    if (label) chips.push({ key: 'type', label, tone: 'accent' })
  }
  if (filter.place_country) {
    chips.push({ key: 'place', label: `장소: ${filter.place_country}`, tone: 'positive' })
  }
  if (filter.gps_source === 'ai_estimated') {
    chips.push({ key: 'gps_ai', label: 'AI 추정 위치', tone: 'warning' })
  } else if (filter.gps_source === 'inferred_folder') {
    chips.push({ key: 'gps_folder', label: '폴더 추정 위치', tone: 'neutral' })
  }
  if (filter.camera_model) {
    chips.push({ key: 'camera', label: filter.camera_model, tone: 'neutral' })
  }
  if (filter.lens_model) {
    chips.push({ key: 'lens', label: filter.lens_model, tone: 'neutral' })
  }
  if (filter.favorite) {
    chips.push({ key: 'fav', label: '즐겨찾기', tone: 'accent' })
  }
  if (filter.pick_flag === 'pick') {
    chips.push({ key: 'pick', label: '선별', tone: 'positive' })
  } else if (filter.pick_flag === 'reject') {
    chips.push({ key: 'reject', label: '제외', tone: 'warning' })
  }
  if (filter.min_rating && filter.min_rating > 0) {
    chips.push({ key: 'rating', label: `★${filter.min_rating}+`, tone: 'warning' })
  }
  if (filter.q) {
    chips.push({ key: 'q', label: `"${filter.q}"`, tone: 'neutral' })
  }
  return chips
}
