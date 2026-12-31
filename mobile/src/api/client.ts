import { FaceQueue } from '../../../packages/shared/faceQueue'
import type {
  MobileAlbumItem,
  MobileAuditSummaryPayload,
  MobileBackupCheckItem,
  MobileBackupCheckResponse,
  MobileBackupChunkResponse,
  MobileBackupFolderCreateResponse,
  MobileBackupFoldersResponse,
  MobileBackupPresenceChangesResponse,
  MobileBackupTargetsPayload,
  MobileBackupUploadCompleteResponse,
  MobileBackupUploadInitRequest,
  MobileBackupUploadInitResponse,
  MobileBackupUploadStatusResponse,
  MobileDashboardPayload,
  MobileDebugRoleOption,
  MobileDirectoryItem,
  MobileFaceProposalItem,
  MobileFaceReviewItem,
  MobileFacetsPayload,
  MobileFilter,
  MobileMapClustersPayload,
  MobileMediaDetail,
  MobileMediaPage,
  MobilePersonItem,
  MobileRawSummaryPayload,
  MobileSessionInfo,
  MobileSmartCategoryItem,
  MobileStatusPayload,
  MobileTagItem,
  MobileTimelineBucket,
  MobileWorkspaceMode,
  PairPollResponse,
  PairSubmitResponse,
} from '@contracts/types'

import { buildDemoImageSource, handleDemoRequest, isDemoOrigin } from '@/demo/demoServer'

const BASE = '/api/mobile/v1'

export class MobileApiError extends Error {
  status: number
  code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

type RevokedListener = (reason: string) => void

let sessionQueue = new FaceQueue()
export const getFaceQueue = () => sessionQueue
export function resetFaceQueue(): void {
  sessionQueue = new FaceQueue()
}
let _origin = ''
let _token = ''
let _serverId = ''
let _catalogEpoch = 1
let _debugRole: string | null = null
let _onRevoked: RevokedListener | null = null

export function configureMobileApi(params: {
  origin?: string
  token?: string
  serverId?: string
  catalogEpoch?: number
  debugRole?: string | null
  onRevoked?: RevokedListener | null
}): void {
  const previous = [_origin, _token, _serverId, _catalogEpoch, _debugRole]
  if (params.origin !== undefined) _origin = params.origin.trim().replace(/\/+$/, '')
  if (params.token !== undefined) _token = params.token.trim()
  if (params.serverId !== undefined) _serverId = params.serverId
  if (params.catalogEpoch !== undefined) _catalogEpoch = params.catalogEpoch
  if (params.debugRole !== undefined) _debugRole = params.debugRole ? params.debugRole.trim() : null
  if ([_origin, _token, _serverId, _catalogEpoch, _debugRole].some((v, i) => previous[i] !== v)) {
    sessionQueue = new FaceQueue()
  }
  if (params.onRevoked !== undefined) _onRevoked = params.onRevoked
}

export function getApiOrigin(): string {
  return _origin
}

export function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {}
  if (_token) headers.Authorization = `Bearer ${_token}`
  if (_debugRole) headers['X-Dasfolio-Debug-Role'] = _debugRole
  return headers
}

export function withWorkspaceQuery(path: string, workspace?: MobileWorkspaceMode): string {
  if (workspace !== 'personal') return path
  const sep = path.includes('?') ? '&' : '?'
  return `${path}${sep}workspace=personal`
}

export function buildWorkspaceCachePrefix(
  workspace?: MobileWorkspaceMode,
  workspaceId?: string | null,
): string {
  if (workspace === 'personal') {
    return `personal:${workspaceId || 'ws'}`
  }
  return 'shared'
}

export function notifyMobileApiRevoked(code: string | undefined, detail: string): void {
  if (code === 'DEVICE_REVOKED' || code === 'TOKEN_REVOKED' || code === 'TOKEN_EXPIRED') {
    _onRevoked?.(detail)
  }
}

export function buildMediaImageSource(
  kind: 'thumb' | 'preview' | 'face',
  id: number,
  updatedAt?: string,
  workspace: MobileWorkspaceMode = 'shared',
  workspaceId?: string | null,
) {
  if (isDemoOrigin(_origin)) {
    return buildDemoImageSource(kind, id)
  }
  const basePath =
    kind === 'face'
      ? `${BASE}/faces/${id}/crop`
      : `${BASE}/media/${id}/${kind}`
  const path = withWorkspaceQuery(basePath, workspace)
  const wsScope = buildWorkspaceCachePrefix(workspace, workspaceId)
  const sep = path.includes('?') ? '&' : '?'
  const qs = updatedAt ? `${sep}v=${encodeURIComponent(updatedAt)}` : ''
  return {
    uri: `${_origin}${path}${qs}`,
    headers: getAuthHeaders(),
    cacheKey: `${_serverId}:${_catalogEpoch}:${wsScope}:${kind}:${id}:${updatedAt || ''}`,
  }
}

export function buildVideoStreamSource(
  mediaId: number,
  workspace: MobileWorkspaceMode = 'shared',
  updatedAt?: string,
) {
  const path = withWorkspaceQuery(`${BASE}/media/${mediaId}/stream`, workspace)
  const sep = path.includes('?') ? '&' : '?'
  const qs = updatedAt ? `${sep}v=${encodeURIComponent(updatedAt)}` : ''
  return {
    uri: `${_origin}${path}${qs}`,
    headers: getAuthHeaders(),
  }
}

export function buildOriginalDownloadUrl(
  mediaId: number,
  workspace: MobileWorkspaceMode = 'shared',
): string {
  return `${_origin}${withWorkspaceQuery(`${BASE}/media/${mediaId}/original`, workspace)}`
}

export function buildBackupChunkUrl(uploadId: string, offset: number): string {
  return `${_origin}${BASE}/backup/uploads/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`
}

async function rawRequest<T>(
  origin: string,
  path: string,
  init: RequestInit & { auth?: boolean } = {},
): Promise<{ data: T; etag: string | null }> {
  const { auth = true, headers, ...rest } = init
  const url = `${origin.replace(/\/+$/, '')}${BASE}${path}`
  const mergedHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(auth ? getAuthHeaders() : {}),
    ...(headers as Record<string, string> | undefined),
  }

  const res = await fetch(url, { ...rest, headers: mergedHeaders })
  if (!res.ok) {
    let detail = `요청 실패 (${res.status})`
    let code: string | undefined
    try {
      const body = await res.json()
      if (body?.detail) detail = String(body.detail)
      if (body?.code) code = String(body.code)
    } catch {
      // ignore non-json error body
    }
    if (
      res.status === 401 &&
      (code === 'DEVICE_REVOKED' || code === 'TOKEN_REVOKED' || code === 'TOKEN_EXPIRED')
    ) {
      _onRevoked?.(detail)
    }
    throw new MobileApiError(detail, res.status, code)
  }

  const data = (await res.json()) as T
  return { data, etag: res.headers.get('etag') }
}

async function request<T>(
  path: string,
  init: RequestInit & { auth?: boolean } = {},
): Promise<T> {
  if (isDemoOrigin(_origin)) {
    return handleDemoRequest<T>(path, init)
  }
  if (!_origin) {
    throw new MobileApiError('서버 주소가 설정되지 않았습니다.', 0, 'NO_ORIGIN')
  }
  const { data } = await rawRequest<T>(_origin, path, init)
  return data
}

export const mobileApi = {
  // Public pairing endpoints (take explicit origin before credentials are saved)
  checkHealth: async (origin: string): Promise<{ ok: boolean }> => {
    const { data } = await rawRequest<{ ok: boolean }>(origin, '/health', { auth: false })
    return data
  },

  submitPairing: async (
    origin: string,
    payload: {
      pair_id?: string | null
      secret_or_code: string
      passphrase: string
      device_name: string
      platform: string
      app_version?: string
    },
  ): Promise<PairSubmitResponse> => {
    const { data } = await rawRequest<PairSubmitResponse>(origin, '/pair/submit', {
      method: 'POST',
      auth: false,
      body: JSON.stringify(payload),
    })
    return data
  },

  pollPairing: async (
    origin: string,
    pair_id: string,
    poll_secret: string,
  ): Promise<PairPollResponse> => {
    const { data } = await rawRequest<PairPollResponse>(origin, '/pair/poll', {
      method: 'POST',
      auth: false,
      body: JSON.stringify({ pair_id, poll_secret }),
    })
    return data
  },

  // Authenticated session & Debug Role Preview
  getSession: () => request<MobileSessionInfo>('/session'),
  getDebugRoles: () => request<{ roles: MobileDebugRoleOption[] }>('/debug/roles'),
  rotateSession: () =>
    request<{ token: string; token_id: string; expires_at: string }>('/session/rotate', {
      method: 'POST',
    }),
  logout: () => request<{ ok: boolean }>('/session', { method: 'DELETE' }),

  // Library & Browse
  getDashboard: (workspace: MobileWorkspaceMode = 'shared') =>
    request<MobileDashboardPayload>(withWorkspaceQuery('/dashboard', workspace)),
  getTimelineBuckets: (filter?: MobileFilter, workspace: MobileWorkspaceMode = 'shared') => {
    const qs = new URLSearchParams()
    const effWs = filter?.workspace || workspace
    if (effWs === 'personal') qs.set('workspace', 'personal')
    if (filter) {
      if (filter.q) qs.set('q', filter.q)
      if (filter.media_type) qs.set('media_type', filter.media_type)
      if (filter.raw_ext) qs.set('raw_ext', filter.raw_ext)
      if (filter.raw_pair_filter) qs.set('raw_pair_filter', filter.raw_pair_filter)
      if (filter.stack_pairs !== undefined) qs.set('stack_pairs', String(filter.stack_pairs))
      if (filter.storage_id != null) qs.set('storage_id', String(filter.storage_id))
      if (filter.favorite != null) qs.set('favorite', String(filter.favorite))
      if (filter.rating != null) qs.set('rating', String(filter.rating))
      if (filter.min_rating != null) qs.set('min_rating', String(filter.min_rating))
      if (filter.pick_flag) qs.set('pick_flag', filter.pick_flag)
      if (filter.place_country) qs.set('place_country', filter.place_country)
      if (filter.gps_source) qs.set('gps_source', filter.gps_source)
      if (filter.camera_model) qs.set('camera_model', filter.camera_model)
      if (filter.lens_model) qs.set('lens_model', filter.lens_model)
      if (filter.dir_path != null) qs.set('dir_path', filter.dir_path)
      if (filter.album_id != null) qs.set('album_id', String(filter.album_id))
      if (filter.tag_id != null) qs.set('tag_id', String(filter.tag_id))
      if (filter.tag_ids?.length) {
        for (const id of filter.tag_ids) qs.append('tag_ids', String(id))
        if (filter.tag_match === 'or') qs.set('tag_match', 'or')
      }
      if (filter.person_id != null) qs.set('person_id', String(filter.person_id))
      if (filter.min_lat != null) qs.set('min_lat', String(filter.min_lat))
      if (filter.max_lat != null) qs.set('max_lat', String(filter.max_lat))
      if (filter.min_lon != null) qs.set('min_lon', String(filter.min_lon))
      if (filter.max_lon != null) qs.set('max_lon', String(filter.max_lon))
      if (filter.sort) qs.set('sort', filter.sort)
    }
    const suffix = qs.toString()
    return request<{ buckets: MobileTimelineBucket[] }>(`/timeline/buckets${suffix ? `?${suffix}` : ''}`)
  },
  getStatus: (workspace: MobileWorkspaceMode = 'shared') =>
    request<MobileStatusPayload>(withWorkspaceQuery('/status', workspace)),
  getFacets: (workspace: MobileWorkspaceMode = 'shared') =>
    request<MobileFacetsPayload>(withWorkspaceQuery('/facets', workspace)),
  listTags: (
    params: { category?: string; q?: string; limit?: number; workspace?: MobileWorkspaceMode } = {},
  ) => {
    const qs = new URLSearchParams()
    if (params.workspace === 'personal') qs.set('workspace', 'personal')
    if (params.category) qs.set('category', params.category)
    if (params.q) qs.set('q', params.q)
    if (params.limit) qs.set('limit', String(params.limit))
    const suffix = qs.toString()
    return request<{ tags: MobileTagItem[] }>(`/tags${suffix ? `?${suffix}` : ''}`)
  },
  getMapClusters: (params: {
    workspace?: MobileWorkspaceMode
    north?: number
    south?: number
    east?: number
    west?: number
    zoom?: number
    year?: number
    gps_source?: string
    media_type?: string
    favorite?: boolean
    stack_pairs?: boolean
  } = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        qs.set(k, String(v))
      }
    }
    const suffix = qs.toString()
    return request<MobileMapClustersPayload>(`/map/clusters${suffix ? `?${suffix}` : ''}`)
  },
  getRawSummary: (workspace: MobileWorkspaceMode = 'shared') =>
    request<MobileRawSummaryPayload>(withWorkspaceQuery('/raw/summary', workspace)),
  getDirectories: (
    storageId?: number,
    albumId?: number,
    workspace: MobileWorkspaceMode = 'shared',
  ) => {
    const params = new URLSearchParams()
    if (workspace === 'personal') params.set('workspace', 'personal')
    if (storageId != null) params.set('storage_id', String(storageId))
    if (albumId != null) params.set('album_id', String(albumId))
    const qs = params.toString()
    return request<{ directories: MobileDirectoryItem[] }>(`/directories${qs ? `?${qs}` : ''}`)
  },
  getAuditSummary: () => request<MobileAuditSummaryPayload>('/audit/summary'),

  queryMedia: (
    filter: MobileFilter,
    limit = 90,
    offset = 0,
    stackSimilar = true,
    signal?: AbortSignal,
    workspace?: MobileWorkspaceMode,
  ) => {
    const effWs = workspace || filter.workspace || 'shared'
    const { workspace: _omitWs, ...cleanFilter } = filter
    return request<MobileMediaPage>(withWorkspaceQuery('/search', effWs), {
      method: 'POST',
      body: JSON.stringify({ ...cleanFilter, limit, offset, ...(stackSimilar ? { stack_similar: true } : {}) }),
      signal,
    })
  },

  semanticSearch: (
    q: string,
    limit = 60,
    filters?: MobileFilter,
    signal?: AbortSignal,
    workspace?: MobileWorkspaceMode,
  ) => {
    const effWs = workspace || filters?.workspace || 'shared'
    return request<MobileMediaPage>(withWorkspaceQuery('/search/semantic', effWs), {
      method: 'POST',
      body: JSON.stringify({ q, limit, filters, stack_similar: true }),
      signal,
    })
  },

  getPhotoStack: (id: number, workspace: MobileWorkspaceMode = 'shared') =>
    request<{ id: number; filename: string; kind: 'original' | 'exact' | 'similar' }[]>(
      withWorkspaceQuery(`/media/${id}/similar`, workspace),
    ),
  getMediaDetail: async (
    mediaId: number,
    workspace: MobileWorkspaceMode = 'shared',
  ): Promise<{ item: MobileMediaDetail; etag: string | null }> => {
    const path = withWorkspaceQuery(`/media/${mediaId}`, workspace)
    if (isDemoOrigin(_origin)) {
      const item = await handleDemoRequest<MobileMediaDetail>(path, {})
      return { item, etag: null }
    }
    const { data, etag } = await rawRequest<MobileMediaDetail>(_origin, path)
    return { item: data, etag }
  },

  patchMedia: (
    mediaId: number,
    payload: {
      favorite?: boolean
      rating?: number
      pick_flag?: 'none' | 'pick' | 'reject'
    },
    ifMatch?: string | null,
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ ok: boolean }>(withWorkspaceQuery(`/media/${mediaId}`, workspace), {
      method: 'PATCH',
      headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
      body: JSON.stringify(payload),
    }),

  rotateMedia: (
    mediaId: number,
    degrees: 90 | -90 | 180 | 270,
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{
      ok: boolean
      media_id: number
      width: number | null
      height: number | null
      file_size: number
      updated_at: string
      degrees: number
    }>(withWorkspaceQuery(`/media/${mediaId}/rotate`, workspace), {
      method: 'POST',
      body: JSON.stringify({ degrees }),
    }),

  editMetadata: (
    payload: { media_ids: number[]; capture_date?: string; place_name?: string; write_originals?: boolean },
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ updated: number }>(withWorkspaceQuery('/media/metadata', workspace), {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  batchMedia: (
    payload: {
      media_ids: number[]
      favorite?: boolean
      rating?: number
      pick_flag?: 'none' | 'pick' | 'reject'
      add_tags?: string[]
      remove_tag_ids?: number[]
      add_album_id?: number
      remove_album_id?: number
    },
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ updated: number }>(withWorkspaceQuery('/media/batch', workspace), {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  dismissAILocation: (mediaId: number, workspace: MobileWorkspaceMode = 'shared') =>
    request<{ ok: boolean }>(withWorkspaceQuery(`/media/${mediaId}/ai-location`, workspace), {
      method: 'DELETE',
    }),

  // Albums & Smart Categories
  listAlbums: (workspace: MobileWorkspaceMode = 'shared') =>
    request<{ albums: MobileAlbumItem[] }>(withWorkspaceQuery('/albums', workspace)),
  createAlbum: (
    name: string,
    description = '',
    media_ids: number[] = [],
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ album_id: number; added: number }>(withWorkspaceQuery('/albums', workspace), {
      method: 'POST',
      body: JSON.stringify({ name, description, media_ids }),
    }),
  saveAlbumFromFilter: (
    payload: {
      auto_add?: boolean
      recursive?: boolean
      mode: 'create' | 'append'
      album_id?: number | null
      name?: string | null
      description?: string
      filter?: MobileFilter
      media_ids?: number[] | null
    },
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ album_id: number; added: number }>(
      withWorkspaceQuery('/albums/save-from-filter', workspace),
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  addToAlbum: (albumId: number, mediaId: number, workspace: MobileWorkspaceMode = 'shared') =>
    request<{ ok: boolean }>(withWorkspaceQuery(`/albums/${albumId}/items/${mediaId}`, workspace), {
      method: 'PUT',
    }),
  removeFromAlbum: (albumId: number, mediaId: number, workspace: MobileWorkspaceMode = 'shared') =>
    request<{ ok: boolean }>(withWorkspaceQuery(`/albums/${albumId}/items/${mediaId}`, workspace), {
      method: 'DELETE',
    }),
  deleteAlbum: (albumId: number, workspace: MobileWorkspaceMode = 'shared') =>
    request<{ ok: boolean }>(withWorkspaceQuery(`/albums/${albumId}`, workspace), {
      method: 'DELETE',
    }),

  listSmartCategories: (workspace: MobileWorkspaceMode = 'shared') =>
    request<{ categories: MobileSmartCategoryItem[] }>(
      withWorkspaceQuery('/smart-categories', workspace),
    ),
  createSmartCategory: (
    name: string,
    filter: MobileFilter,
    icon = 'sparkles',
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ id: number }>(withWorkspaceQuery('/smart-categories', workspace), {
      method: 'POST',
      body: JSON.stringify({ name, filter, icon }),
    }),
  deleteSmartCategory: (catId: number, workspace: MobileWorkspaceMode = 'shared') =>
    request<{ ok: boolean }>(withWorkspaceQuery(`/smart-categories/${catId}`, workspace), {
      method: 'DELETE',
    }),

  // People & Face Review
  renamePerson: (
    id: number,
    name: string,
    expectedName: string,
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ ok: boolean }>(withWorkspaceQuery(`/people/${id}`, workspace), {
      method: 'PATCH',
      body: JSON.stringify({ name, expected_name: expectedName }),
    }),
  listPeople: (workspace: MobileWorkspaceMode = 'shared') =>
    request<{ people: MobilePersonItem[] }>(withWorkspaceQuery('/people', workspace)),
  getReIDStatus: (workspace: MobileWorkspaceMode = 'shared') =>
    request<import('../../../packages/shared/faceQueue').ReIDStatus>(
      withWorkspaceQuery('/faces/reid/status', workspace),
    ),
  getFaceProposals: (
    maxProposals = 100,
    offset = 0,
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ proposals: MobileFaceProposalItem[]; total?: number; refreshing?: boolean; paused?: boolean }>(
      withWorkspaceQuery(
        `/faces/proposals?cached=true&max_proposals=${maxProposals}&offset=${offset}`,
        workspace,
      ),
    ),
  ignoreFaceProposal: (face_ids: number[], workspace: MobileWorkspaceMode = 'shared') =>
    request<{ ok: boolean; processed: number; skipped: number }>(
      withWorkspaceQuery('/faces/proposals/ignore', workspace),
      {
        method: 'POST',
        body: JSON.stringify({ face_ids }),
      },
    ),
  getFaceReviewQueue: (limit = 60, workspace: MobileWorkspaceMode = 'shared') =>
    request<{ items: MobileFaceReviewItem[] }>(
      withWorkspaceQuery(`/faces/review-queue?limit=${limit}`, workspace),
    ),
  labelFace: (
    payload: {
      face_id: number
      name?: string
      person_id?: number
      add_as_prototype?: boolean
    },
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ ok: boolean; person_id: number | null }>(
      withWorkspaceQuery('/faces/label', workspace),
      {
        method: 'POST',
        body: JSON.stringify({ ...payload, background_reid: true }),
      },
    ),
  reviewFace: (
    faceId: number,
    action: 'confirm' | 'confirm_as_prototype' | 'reject' | 'ignore',
    expected_person_id?: number,
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ ok: boolean }>(withWorkspaceQuery(`/faces/${faceId}/review`, workspace), {
      method: 'POST',
      body: JSON.stringify({ action, expected_person_id, background_reid: true }),
    }),
  reviewFacesBatch: (
    face_ids: number[],
    action: 'confirm' | 'confirm_as_prototype' | 'reject' | 'ignore',
    expected_people?: Record<number, number>,
    workspace: MobileWorkspaceMode = 'shared',
  ) =>
    request<{ ok: boolean; processed: number }>(
      withWorkspaceQuery('/faces/review/batch', workspace),
      {
        method: 'POST',
        body: JSON.stringify({ face_ids, action, expected_people, background_reid: true }),
      },
    ),

  // Indexer controls (owner)
  pauseIndexer: () => request<MobileStatusPayload>('/indexer/pause', { method: 'POST' }),
  resumeIndexer: () => request<MobileStatusPayload>('/indexer/resume', { method: 'POST' }),
  syncIndexer: () => request<MobileStatusPayload>('/indexer/sync', { method: 'POST' }),

  // Per-device Auto Photo Backup (owner only)
  getBackupTargets: (signal?: AbortSignal) =>
    request<MobileBackupTargetsPayload>('/backup/targets', { signal }),

  listBackupFolders: (storageId: number, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ storage_id: String(storageId) })
    return request<MobileBackupFoldersResponse>(`/backup/folders?${qs.toString()}`, { signal })
  },

  createBackupFolder: (
    payload: { storage_id: number; folder_name: string },
    signal?: AbortSignal,
  ) =>
    request<MobileBackupFolderCreateResponse>('/backup/folders', {
      method: 'POST',
      body: JSON.stringify({
        storage_id: payload.storage_id,
        folder_name: payload.folder_name,
      }),
      signal,
    }),

  checkBackupBatch: (
    items: MobileBackupCheckItem[],
    mode: 'backup' | 'badge_only' = 'backup',
    signal?: AbortSignal,
  ) =>
    request<MobileBackupCheckResponse>('/backup/check', {
      method: 'POST',
      body: JSON.stringify({ mode, items }),
      signal,
    }),

  initBackupUpload: (payload: MobileBackupUploadInitRequest, signal?: AbortSignal) =>
    request<MobileBackupUploadInitResponse>('/backup/uploads/init', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  getBackupUploadStatus: (uploadId: string, signal?: AbortSignal) =>
    request<MobileBackupUploadStatusResponse>(
      `/backup/uploads/${encodeURIComponent(uploadId)}`,
      { signal },
    ),

  putBackupChunk: async (
    uploadId: string,
    offset: number,
    leaseGeneration: number,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<MobileBackupChunkResponse> => {
    if (!_origin) {
      throw new MobileApiError('서버 주소가 설정되지 않았습니다.', 0, 'NO_ORIGIN')
    }
    const url = buildBackupChunkUrl(uploadId, offset)
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        ...getAuthHeaders(),
        'Content-Type': 'application/octet-stream',
        'X-Lease-Generation': String(leaseGeneration),
      },
      body: bytes as unknown as BodyInit,
      signal,
    })
    if (!res.ok) {
      let detail = `청크 업로드 실패 (${res.status})`
      let code: string | undefined
      try {
        const body = await res.json()
        if (body?.detail) detail = String(body.detail)
        if (body?.code) code = String(body.code)
      } catch {
        // ignore
      }
      if (res.status === 401 && (code === 'DEVICE_REVOKED' || code === 'TOKEN_REVOKED')) {
        _onRevoked?.(detail)
      }
      throw new MobileApiError(detail, res.status, code)
    }
    return (await res.json()) as MobileBackupChunkResponse
  },

  completeBackupUpload: (uploadId: string, leaseGeneration: number, signal?: AbortSignal) =>
    request<MobileBackupUploadCompleteResponse>(
      `/backup/uploads/${encodeURIComponent(uploadId)}/complete`,
      {
        method: 'POST',
        body: JSON.stringify({ lease_generation: leaseGeneration }),
        signal,
      },
    ),

  abortBackupUpload: (uploadId: string) =>
    request<{ ok: boolean; phase: string }>(
      `/backup/uploads/${encodeURIComponent(uploadId)}`,
      { method: 'DELETE' },
    ),

  getBackupPresenceChanges: (sinceRevision = 0, limit = 500, signal?: AbortSignal) =>
    request<MobileBackupPresenceChangesResponse>(
      `/backup/presence/changes?since_revision=${sinceRevision}&limit=${limit}`,
      { signal },
    ),
}
