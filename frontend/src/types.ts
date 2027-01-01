export type NavTab =
  | 'dashboard'
  | 'timeline'
  | 'raw'
  | 'people'
  | 'places'
  | 'directories'
  | 'explore'
  | 'albums'
  | 'shares'
  | 'audit'
  | 'settings'

export interface StorageItem {
  id: number
  name: string
  volume_uuid: string | null
  volume_name: string | null
  root_rel_path: string
  last_mount_path: string
  root_abs_path: string
  preview_cache_dir: string | null
  thumb_location: 'local' | 'das'
  mobile_backup_base_rel_path?: string | null
  exclude_patterns: string[]
  status: 'online' | 'offline'
  auto_sync_enabled: number
  last_seen_at: string | null
  last_synced_at: string | null
  last_backup_at: string | null
  item_count: number
  raw_count: number
  total_bytes: number
}

export interface IndexerStatus {
  state:
    | 'idle'
    | 'running'
    | 'pausing'
    | 'paused'
    | 'paused_disconnected'
    | 'safe_to_eject'
    | 'completed'
    | 'error'
  job_id: number | null
  job_type: string | null
  storage_id: number | null
  storage_name: string | null
  stage_label: string
  total: number
  processed: number
  failed: number
  percent: number
  items_per_sec: number
  eta_seconds: number | null
  current_file: string | null
  message: string | null
  last_completed_at: string | null
  total_library_items: number
  total_failed_items: number
}

export interface MobileBackupActiveUpload {
  upload_id: string
  device_id: string
  device_name?: string | null
  storage_id: number
  storage_name: string
  target_subdir: string
  filename: string
  file_size: number
  accepted_offset: number
  percent: number
  phase: 'reserved' | 'receiving' | 'publishing'
  updated_at: string
}

export interface MobileBackupLogEntry {
  id: number
  at: string
  event:
    | 'upload_started'
    | 'upload_resumed'
    | 'uploaded'
    | 'dedup_skipped'
    | 'aborted'
    | 'folder_created'
    | string
  device_id?: string | null
  device_name?: string | null
  storage_id?: number | null
  storage_name?: string | null
  filename?: string | null
  rel_path?: string | null
  file_size?: number | null
  detail?: string | null
}

export interface MobileBackupActivity {
  active_count: number
  active_uploads: MobileBackupActiveUpload[]
  sha_backfill: {
    hashed_files: number
    total_files: number
    pending_files?: number
    percent: number
    running?: boolean
    active_now?: boolean
    paused?: boolean
    current_storage?: string | null
    current_file?: string | null
  }
  recent_logs: MobileBackupLogEntry[]
}

export interface MediaItem {
  stack_count?: number
  id: number
  storage_id: number
  storage_name?: string
  storage_status: 'online' | 'offline'
  is_online: boolean
  rel_path: string
  dir_path: string
  filename: string
  stem: string
  ext: string
  media_type: 'photo' | 'raw' | 'video'
  pair_group_id: string | null
  pair_count?: number
  file_size: number
  captured_at: string | null
  date_source: string | null
  capture_year: number | null
  capture_month: number | null
  capture_day: number | null
  camera_make: string | null
  camera_model: string | null
  lens_model: string | null
  focal_length: number | null
  aperture: number | null
  shutter_speed: string | null
  iso: number | null
  width: number | null
  height: number | null
  duration_sec: number | null
  video_codec: string | null
  gps_lat: number | null
  gps_lon: number | null
  gps_source: string | null
  gps_confidence: number | null
  place_country: string | null
  place_admin1: string | null
  place_admin2: string | null
  place_display: string | null
  favorite: number
  rating: number
  pick_flag: 'none' | 'pick' | 'reject'
  hidden: number
  exclude_from_cover?: number
  thumb_url: string
  preview_url: string
  original_url: string
  tags?: Array<{ id: number; name: string; category: string; source: string; confidence: number }>
  albums?: Array<{ id: number; name: string; is_cover?: boolean }>
  pair_siblings?: Array<{ id: number; filename: string; ext: string; media_type: string; file_size: number }>
  faces?: FaceDetection[]
  ai_score?: number
}

export type EntityType = 'person' | 'cat' | 'dog'
export type EntityFilter = 'all' | 'person' | 'pet' | 'cat' | 'dog'

export interface FaceDetection {
  id: number
  entity_type?: EntityType
  crop_source?: 'face' | 'pet_head' | 'pet_body' | string
  has_landmarks?: number
  bbox_x: number
  bbox_y: number
  bbox_w: number
  bbox_h: number
  det_score: number
  blur_score: number | null
  pose_yaw: number | null
  quality_pass: number
  person_id: number | null
  person_name: string | null
  match_state: 'unassigned' | 'auto_confirmed' | 'needs_review' | 'user_confirmed' | 'ignored'
  match_score: number | null
  margin_score: number | null
  crop_url: string
}

export interface PersonItem {
  id: number
  name: string
  entity_type?: EntityType
  is_group?: boolean
  suggest_group_mode?: boolean
  suggest_group_reason?: 'same_photo_multi_face' | 'divergent_prototypes' | null
  outlier_prototype_count?: number
  cover_face_id: number | null
  crop_url: string | null
  photo_count: number
  review_count: number
  prototype_count: number
}

export interface PersonPrototypeItem {
  face_id: number
  media_id: number
  crop_url: string
  filename: string
  capture_year: number | null
  captured_at: string | null
  is_cover: boolean
  sim_to_centroid: number | null
  nearest_sim: number | null
  is_outlier: boolean
  outlier_dismissed?: boolean
  suggested_person_id: number | null
  suggested_person_name: string | null
  suggested_person_sim: number | null
}

export interface PersonPrototypesResponse {
  person: {
    id: number
    name: string
    entity_type?: EntityType
    is_group: boolean
    cover_face_id: number | null
  }
  total: number
  outlier_count: number
  prototypes: PersonPrototypeItem[]
}

export interface FaceProposal {
  cluster_id: string
  entity_type?: EntityType
  representative_face_id: number
  representative_media_id: number
  crop_url: string
  count: number
  face_ids: number[]
  media_ids?: number[]
  quality_score: number
  samples: Array<{ face_id: number; media_id: number; crop_url: string; det_score: number }>
}

export interface FaceReviewItem {
  face_id: number
  media_id: number
  person_id: number
  entity_type?: EntityType
  person_name: string
  match_score: number
  margin_score: number | null
  det_score: number
  quality_pass: number
  filename: string
  captured_at: string | null
  face_crop_url: string
  person_crop_url: string | null
  duplicate_face_ids?: number[]
  duplicate_count?: number
}

export interface FaceHistoryItem {
  id: number
  action_type:
    | 'label'
    | 'review_confirm'
    | 'review_prototype'
    | 'review_reject'
    | 'review_ignore'
    | 'proposal_ignore'
    | 'rename'
    | 'group_toggle'
    | 'confirm_prototype_outlier'
    | string
  person_id: number | null
  person_name: string
  summary: string
  primary_face_id: number | null
  primary_media_id: number | null
  face_crop_url: string | null
  filename: string | null
  face_count: number
  undone_at: string | null
  created_at: string
}

export interface AIWorkerStatus {
  reid?: import('../../packages/shared/faceQueue').ReIDStatus
  state: 'idle' | 'loading_models' | 'running' | 'pausing' | 'paused' | 'completed' | 'error'
  mode: 'both' | 'face' | 'scene' | 'geo' | 'pet' | 'all'
  stage_label: string
  total: number
  processed: number
  failed: number
  faces_found: number
  pets_found?: number
  tags_added: number
  places_estimated?: number
  percent: number
  items_per_sec: number
  eta_seconds: number | null
  current_file: string | null
  message: string | null
  total_eligible: number
  face_done_count: number
  scene_done_count: number
  geo_eligible?: number
  geo_done_count?: number
  geo_estimated_count?: number
  pet_done_count?: number
  total_faces: number
  named_people_count: number
  total_pets?: number
  named_pets_count?: number
  needs_review_count: number
  hardware?: {
    face: { available: boolean; accelerator: string; coreml_enabled: boolean }
    scene: { available: boolean; model_id: string; device: string; accelerator: string }
    geo?: { available: boolean; model_id: string; device: string; accelerator: string }
    pet?: { available: boolean; vision_available: boolean; device: string; accelerator: string }
  }
  readiness?: AIReadiness
}

export interface AIInstallStep {
  id: 'prepare' | 'download' | 'load' | 'ready'
  title: string
  status: 'pending' | 'running' | 'done' | 'error'
  detail: string | null
}

export interface AIInstallLogEntry {
  ts: string
  kind: 'face' | 'scene' | 'geo' | 'pet' | 'system'
  level: 'step' | 'info' | 'success' | 'error'
  text: string
}

export interface AIModelReadinessItem {
  model_id: string
  installed: boolean
  disk_bytes: number
  op_state: 'idle' | 'installing' | 'updating' | 'error'
  target_model_id: string | null
  target_model_name?: string | null
  message: string | null
  percent?: number
  downloaded_mb?: number
  expected_mb?: number
  current_step?: number
  steps?: AIInstallStep[]
  ready: boolean
}

export interface AIReadiness {
  face: AIModelReadinessItem
  scene: AIModelReadinessItem
  geo?: AIModelReadinessItem
  pet?: AIModelReadinessItem
  any_ready: boolean
  all_ready: boolean
  any_busy: boolean
  has_error?: boolean
  logs?: AIInstallLogEntry[]
}

export interface AIModelSpec {
  id: string
  kind: 'face' | 'scene' | 'geo' | 'pet'
  name: string
  tier_label: string
  recommended: boolean
  architecture: string
  embedding_dim: number
  download_size_mb: number
  ram_gb: number
  accuracy_score: number
  speed_score: number
  specialty_score: number
  specialty_label: string
  relative_speed_text: string
  strengths: string[]
  tradeoffs: string[]
  recommended_for: string
  is_active: boolean
  downloaded: boolean
  cache_path: string
  disk_bytes: number
}

export interface AIModelCatalogPayload {
  active: { face_model_id: string; scene_model_id: string; geo_model_id?: string; pet_model_id?: string }
  readiness: AIReadiness
  affected_counts: { face: number; scene: number; geo?: number; pet?: number }
  face_models: AIModelSpec[]
  scene_models: AIModelSpec[]
  geo_models?: AIModelSpec[]
  pet_models?: AIModelSpec[]
}

export interface AIModelComparison {
  kind: 'face' | 'scene' | 'geo' | 'pet'
  current: AIModelSpec
  target: AIModelSpec
  deltas: {
    accuracy: number
    speed: number
    specialty: number
    download_size_mb: number
    ram_gb: number
  }
  highlights: string[]
  requires_reembed: boolean
  affected_items: number
  preservation_note: string
}

export interface MediaFilter {
  q?: string
  storage_id?: number
  dir_path?: string
  media_type?: string
  raw_ext?: string
  raw_pair_filter?: 'paired' | 'raw_only'
  stack_pairs?: boolean
  tag_ids?: number[]
  tag_match?: 'and' | 'or'
  album_id?: number
  person_id?: number
  place_country?: string
  place_admin1?: string
  place_admin2?: string
  gps_source?: 'exif' | 'inferred_time' | 'inferred_folder' | 'ai_estimated' | 'none'
  min_lat?: number
  max_lat?: number
  min_lon?: number
  max_lon?: number
  year?: number
  month?: number
  camera_model?: string
  lens_model?: string
  favorite?: boolean
  min_rating?: number
  pick_flag?: 'pick' | 'reject' | 'none'
  sort?: 'newest' | 'oldest'
}

export interface AlbumCategory {
  id: number
  name: string
  color: string
  sort_order: number
  album_count?: number
}

export interface Album {
  rules?: { id: number; filter: MediaFilter; recursive: boolean }[]
  categories?: AlbumCategory[]
  category_ids?: number[]
  id: number
  name: string
  description: string
  cover_media_id: number | null
  effective_cover_id: number | null
  item_count: number
  created_at?: string
  updated_at?: string
  latest_captured_at?: string | null
}

export interface SmartCategory {
  id: number
  name: string
  icon: string
  filter: MediaFilter
}

export interface DirectoryEntry {
  storage_id: number
  storage_name: string
  storage_status: 'online' | 'offline'
  dir_path: string
  item_count: number
  raw_count: number
  video_count: number
  total_bytes: number
  cover_media_id: number
}

export interface FolderTagRule {
  keyword: string
  tag_name: string
  match_mode: 'contains' | 'exact'
  enabled: boolean
}

export type MobilePreset = 'owner' | 'friend_curate' | 'friend_readonly'

export interface MobilePairingItem {
  id: string
  label: string
  preset: MobilePreset
  role_id?: string | null
  role_name?: string | null
  scopes: string[]
  status: 'open' | 'pending_approval' | 'approved' | 'rejected' | 'expired' | 'locked' | 'claimed'
  failed_attempts: number
  max_attempts: number
  device_name: string | null
  platform: string | null
  app_version: string | null
  sas_code: string | null
  approved_device_id: string | null
  created_at: string
  expires_at: string
}

export interface MobilePairingCreated {
  pair_id: string
  code: string
  secret: string
  preset: MobilePreset
  role_id?: string | null
  role_name?: string | null
  scopes: string[]
  label: string
  expires_at: string
  server_id: string
  qr_payload: {
    v: number
    pair_id: string
    secret: string
    server_id: string
    expires_at: string
    origin?: string
  }
}

export interface MobileDeviceBackupSummary {
  mode: 'owner_shared' | 'isolated_role' | 'disabled'
  configured: boolean
  destination_status?: 'active' | 'offline' | 'base_changed' | 'storage_removed' | 'unconfigured'
  storage_id: number | null
  storage_name: string | null
  target_subdir: string | null
  device_uploaded_count: number
  folder_uploaded_count: number
  last_backup_at: string | null
  folder_last_backup_at?: string | null
  stats_unavailable?: boolean
  available_base_storages: Array<{
    storage_id: number
    storage_name: string
    base_rel_path: string
    status: string
  }>
}

export interface MobileDeviceItem {
  id: string
  display_name: string
  platform: string
  app_version: string
  preset: MobilePreset
  role_id?: string | null
  role_name?: string | null
  role_allow_backup?: boolean
  role_backup_storage_id?: number | null
  role_backup_subdir?: string | null
  scopes: string[]
  created_at: string
  last_seen_at: string | null
  revoked_at: string | null
  revoked_reason: string | null
  backup_summary?: MobileDeviceBackupSummary
}

export interface MobileCustomRole {
  id: string
  name: string
  base_preset: 'friend_curate' | 'friend_readonly'
  allow_backup: boolean
  backup_storage_id: number | null
  backup_volume_uuid: string | null
  backup_volume_rel_path: string | null
  backup_target_subdir: string | null
  created_at: string
  updated_at: string
  device_count: number
}

export interface MobileAdminStatus {
  mobile_enabled: boolean
  mobile_host: string
  mobile_port: number
  mobile_tailscale_origin: string | null
  server_id: string
  catalog_epoch: number
  passphrase_configured: boolean
  passphrase_hint: string
  tailscale: {
    installed: boolean
    connected: boolean
    dns_name: string | null
    recommended_origin: string | null
    serve_command: string
    stop_command: string
  }
  presets: Record<MobilePreset, string[]>
  all_scopes: string[]
  custom_roles?: MobileCustomRole[]
  pairings: MobilePairingItem[]
  devices: MobileDeviceItem[]
  events: Array<{
    id: number
    event_type: string
    device_id: string | null
    detail: string
    created_at: string
  }>
  active_mobile_reads: number
}

export interface SettingsPayload {
  catalog_epoch?: number
  bootstrap: {
    db_path: string
    local_thumb_dir: string
    local_preview_dir: string
    host: string
    port: number
    auth_mode: 'none' | 'owner_token'
    app_window_mode: 'browser' | 'webview'
    auto_open_browser: boolean
    mobile_enabled?: boolean
    mobile_host?: string
    mobile_port?: number
    mobile_tailscale_origin?: string | null
  }
  runtime: {
    strict_das_readonly: boolean
    default_thumb_location: 'local' | 'das'
    default_preview_location: 'das' | 'local'
    local_thumb_max_gb: number
    preview_cache_max_gb: number
    auto_backup_to_das: boolean
    backup_keep_count: number
    album_scan_hours?: number
    on_das_connect: 'auto_sync' | 'notify_only' | 'manual'
    indexer_workers: number
    indexer_batch_size: number
    low_power_mode: boolean
    date_fallback_filename: boolean
    gps_time_interpolation_enabled: boolean
    gps_time_interpolation_hours: number
    stack_raw_jpg_default: boolean
    global_exclude_patterns: string[]
    folder_tag_rules: FolderTagRule[]
    face_model_id: string
    auto_self_heal?: boolean
    scene_model_id: string
    geo_model_id?: string
    pet_model_id?: string
    ai_feature_tags_enabled: boolean
    ai_feature_confidence_threshold: number
    ai_geoclip_enabled: boolean
    ai_geoclip_confidence_threshold: number
    face_reid_auto_threshold: number
    face_reid_review_threshold: number
    face_reid_margin_threshold: number
    pet_detect_cat?: boolean
    pet_detect_dog?: boolean
    pet_min_det_confidence?: number
    pet_min_box_ratio?: number
    pet_auto_confirm_enabled?: boolean
    pet_reid_auto_threshold?: number
    pet_reid_review_threshold?: number
    pet_reid_margin_threshold?: number
    finder_integration_enabled: boolean
  }
  is_local_client: boolean
  stats: {
    db_size_bytes: number
    local_thumb_size_bytes: number
    local_preview_size_bytes: number
    mounted_volumes: Array<{ mount_point: string; volume_uuid: string | null; volume_name: string }>
    binaries: { exiftool: string | null; ffmpeg: string | null; ffprobe: string | null }
  }
}

export interface AuditReport {
  summary: {
    total_indexed: number
    missing_orphans: number
    failed_items: number
    incomplete_items: number
    missing_thumbs: number
    unindexed_on_disk: number
    duplicate_groups: number
    duplicate_extra_bytes: number
  }
  orphans: Array<{ id: number; storage_id: number; storage_name: string; rel_path: string; filename: string; file_size: number }>
  failed: Array<{ id: number; storage_id: number; storage_name: string; rel_path: string; filename: string; error: string; retry_count: number }>
  incomplete: Array<{ id: number; storage_id: number; storage_name: string; rel_path: string; filename: string; index_stage: string }>
  missing_thumbs: Array<{ id: number; storage_id: number; filename: string; rel_path: string }>
  unindexed_samples: Array<{ storage_id: number; storage_name: string; rel_path: string; filename: string }>
  duplicates: Array<{
    fast_hash: string
    file_size: number
    count: number
    items: Array<{ id: number; storage_id: number; storage_name: string; rel_path: string; filename: string }>
  }>
}

export interface DashboardPayload {
  overview: {
    total_items: number
    total_bytes: number
    photo_count: number
    photo_bytes: number
    raw_count: number
    raw_bytes: number
    video_count: number
    video_bytes: number
    indexed_ok: number
    place_tagged: number
    gps_exif_count: number
    gps_inferred_count: number
    gps_folder_count?: number
    gps_ai_estimated_count?: number
    favorite_count: number
    rated_count: number
    pick_count: number
    reject_count: number
    curated_count: number
    raw_paired_count: number
    album_count: number
    smart_category_count: number
  }
  rates: {
    indexed_rate: number
    place_rate: number
    curated_rate: number
    raw_ratio: number
  }
  by_year: Array<{
    year: number
    total: number
    photo_count: number
    raw_count: number
    video_count: number
    total_bytes: number
  }>
  by_raw_ext: Array<{ ext: string; count: number; total_bytes: number }>
  top_places: Array<{ country: string; admin1: string | null; admin2?: string | null; count: number }>
  top_cameras: Array<{ camera_model: string; count: number }>
  top_lenses?: Array<{ lens_model: string; count: number }>
  top_user_tags: Array<{ id: number; name: string; count: number }>
  featured: MediaItem[]
}

export type MapMarkerMode = 'flag' | 'photo' | 'suitcase' | 'heatmap'
export type MapBasemapStyle = 'dark' | 'fiord' | 'liberty'

export interface MapClusterItem {
  id: string
  lat: number
  lon: number
  min_lat: number
  max_lat: number
  min_lon: number
  max_lon: number
  count: number
  cover_media_id: number
  thumb_url: string
  place_label: string
  place_country: string | null
  place_admin1: string | null
  place_admin2: string | null
  primary_gps_source: 'exif' | 'inferred_folder' | 'ai_estimated'
  exif_count: number
  folder_count: number
  ai_count: number
}

export interface MapClustersPayload {
  clusters: MapClusterItem[]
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
    top_countries: Array<{
      country: string
      count: number
      lat: number
      lon: number
      min_lat: number
      max_lat: number
      min_lon: number
      max_lon: number
      cover_media_id: number
    }>
    years: Array<{ year: number; count: number }>
  }
}

export interface SystemDiagnosticIssue {
  code: string
  severity: 'warning' | 'critical' | string
  feature: string
  target: string
  detail: string
  heal_action: string
  requires_restart: boolean
  count: number
  detected_at: string
}

export interface SystemDiagnosticsReport {
  status: 'ok' | 'degraded' | 'critical' | string
  issues: SystemDiagnosticIssue[]
  auto_self_heal?: boolean
  checked_at: string
  metrics: {
    pid: number
    instance_id: string
    db_ok: boolean
    db_latency_ms: number
    wal_bytes: number
    storage_quiesce_all: boolean
    storage_quiesced_count: number
    active_storage_ops: number
    face_directory_alive: boolean
    photo_stacks_alive: boolean
    disk_free_bytes: number
    last_heal_at: string | null
    last_heal_summary: string | null
  }
}

export interface PublicShareConfigStatus {
  provider: 'cloudflare_r2'
  worker_url: string
  has_admin_token: boolean
  configured: boolean
  updated_at: string | null
  token_storage: 'macos_keychain' | 'memory'
}

export interface PublicShareQuotaLimits {
  max_total_bytes: number
  max_active_shares: number
  max_share_bytes: number
  max_items_per_share: number
  max_ttl_days: number
}

export interface PublicShareUsage {
  accounted_bytes: number
  active_bytes: number
  reserved_bytes: number
  active_shares: number
  uploading_shares: number
  deleting_shares: number
  limits: PublicShareQuotaLimits
}

export interface PublicSharePreflight {
  shareable_photos: number
  skipped_videos: number
  offline_count: number
  offline_storages: Array<{ name: string; count: number }>
  estimated_bytes: number
  max_items: number
  max_share_bytes: number
  configured: boolean
}

export interface PublicShareJob {
  job_id: string
  provider: string
  share_id: string | null
  title: string
  status: 'queued' | 'converting' | 'uploading' | 'finalizing' | 'unknown_commit' | 'done' | 'failed' | 'cancelled'
  phase: string
  total_items: number
  converted_items: number
  uploaded_items: number
  total_bytes: number
  uploaded_bytes: number
  skipped_videos: number
  skipped_offline: number
  error: string | null
  share_url: string | null
  expires_at: string | null
  pin_required: boolean
  ephemeral_pin?: string
  created_at: string
  updated_at: string
}

export interface PublicShareRecord {
  share_id: string
  internal_id: string | null
  provider: string
  title: string
  share_url: string
  status: 'uploading' | 'active' | 'revoked' | 'expired' | 'deleting' | 'deleted' | 'revoke_pending'
  expires_at: string
  allow_download: boolean
  show_captured_date: boolean
  pin_required: boolean
  pin_version: number
  pin_locked: boolean
  item_count: number
  committed_bytes: number
  created_at: string
  updated_at: string
}

export interface PublicShareAuditItem {
  id: number
  event_type: string
  share_id: string | null
  detail: string
  created_at: string
}

export interface PublicSharesPayload {
  config: PublicShareConfigStatus
  usage: PublicShareUsage | null
  sync_error: string | null
  shares: PublicShareRecord[]
  audit: PublicShareAuditItem[]
}
