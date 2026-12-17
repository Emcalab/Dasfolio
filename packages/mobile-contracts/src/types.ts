export type MobilePreset = 'owner' | 'friend_curate' | 'friend_readonly'

export interface MobileMediaItem {
  stack_count?: number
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

export interface MobileFilter {
  q?: string
  media_type?: 'photo' | 'raw' | 'video'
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
  place_country?: string
  gps_source?: 'exif' | 'inferred_time' | 'inferred_folder' | 'ai_estimated' | 'none'
  camera_model?: string
  lens_model?: string
  dir_path?: string
  album_id?: number
  tag_id?: number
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
}

export interface MobileAlbumItem {
  id: number
  name: string
  description: string
  media_count: number
  cover_media_id: number | null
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
  photo_count: number
  cover_face_id: number | null
}

export interface MobileFaceProposalItem {
  cluster_id: string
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

export function describeFilterChips(filter: MobileFilter): FilterChipDescriptor[] {
  const chips: FilterChipDescriptor[] = []
  if (filter.year) {
    chips.push({
      key: 'year',
      label: filter.month ? `${filter.year}년 ${filter.month}월` : `${filter.year}년`,
      tone: 'neutral',
    })
  }
  if (filter.media_type) {
    const label =
      filter.media_type === 'raw' ? 'RAW' : filter.media_type === 'video' ? '동영상' : '사진'
    chips.push({ key: 'type', label, tone: 'accent' })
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
