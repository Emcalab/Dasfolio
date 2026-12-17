import { FaceQueue } from '../../../packages/shared/faceQueue'
import type {
  MobileAlbumItem,
  MobileAuditSummaryPayload,
  MobileDashboardPayload,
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
  PairPollResponse,
  PairSubmitResponse,
} from '@contracts/types'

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
let _origin = ''
let _token = ''
let _serverId = ''
let _catalogEpoch = 1
let _onRevoked: RevokedListener | null = null

export function configureMobileApi(params: {
  origin: string
  token: string
  serverId?: string
  catalogEpoch?: number
  onRevoked?: RevokedListener | null
}): void {
  const previous = [_origin, _token, _serverId, _catalogEpoch]
  _origin = params.origin.trim().replace(/\/+$/, '')
  _token = params.token.trim()
  if (params.serverId !== undefined) _serverId = params.serverId
  if (params.catalogEpoch !== undefined) _catalogEpoch = params.catalogEpoch
  if ([_origin, _token, _serverId, _catalogEpoch].some((v, i) => previous[i] !== v)) sessionQueue = new FaceQueue()
  if (params.onRevoked !== undefined) _onRevoked = params.onRevoked
}

export function getApiOrigin(): string {
  return _origin
}

export function getAuthHeaders(): Record<string, string> {
  return _token ? { Authorization: `Bearer ${_token}` } : {}
}

export function buildMediaImageSource(
  kind: 'thumb' | 'preview' | 'face',
  id: number,
  updatedAt?: string,
) {
  const path =
    kind === 'face'
      ? `${BASE}/faces/${id}/crop`
      : `${BASE}/media/${id}/${kind}`
  return {
    uri: `${_origin}${path}`,
    headers: getAuthHeaders(),
    cacheKey: `${_serverId}:${_catalogEpoch}:${kind}:${id}:${updatedAt || ''}`,
  }
}

export function buildVideoStreamSource(mediaId: number) {
  return {
    uri: `${_origin}${BASE}/media/${mediaId}/stream`,
    headers: getAuthHeaders(),
  }
}

export function buildOriginalDownloadUrl(mediaId: number): string {
  return `${_origin}${BASE}/media/${mediaId}/original`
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
    if (res.status === 401 && (code === 'DEVICE_REVOKED' || code === 'TOKEN_REVOKED')) {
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

  // Authenticated session
  getSession: () => request<MobileSessionInfo>('/session'),
  rotateSession: () =>
    request<{ token: string; token_id: string; expires_at: string }>('/session/rotate', {
      method: 'POST',
    }),
  logout: () => request<{ ok: boolean }>('/session', { method: 'DELETE' }),

  // Library & Browse
  getDashboard: () => request<MobileDashboardPayload>('/dashboard'),
  getTimelineBuckets: () => request<{ buckets: MobileTimelineBucket[] }>('/timeline/buckets'),
  getStatus: () => request<MobileStatusPayload>('/status'),
  getFacets: () => request<MobileFacetsPayload>('/facets'),
  listTags: (params: { category?: string; q?: string; limit?: number } = {}) => {
    const qs = new URLSearchParams()
    if (params.category) qs.set('category', params.category)
    if (params.q) qs.set('q', params.q)
    if (params.limit) qs.set('limit', String(params.limit))
    const suffix = qs.toString()
    return request<{ tags: MobileTagItem[] }>(`/tags${suffix ? `?${suffix}` : ''}`)
  },
  getMapClusters: (params: {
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
  getRawSummary: () => request<MobileRawSummaryPayload>('/raw/summary'),
  getDirectories: (storageId?: number) =>
    request<{ directories: MobileDirectoryItem[] }>(
      `/directories${storageId != null ? `?storage_id=${storageId}` : ''}`,
    ),
  getAuditSummary: () => request<MobileAuditSummaryPayload>('/audit/summary'),

  queryMedia: (filter: MobileFilter, limit = 90, offset = 0, stackSimilar = true) =>
    request<MobileMediaPage>('/search', {
      method: 'POST',
      body: JSON.stringify({ ...filter, limit, offset, ...(stackSimilar ? { stack_similar: true } : {}) }),
    }),

  semanticSearch: (q: string, limit = 60, filters?: MobileFilter) =>
    request<MobileMediaPage>('/search/semantic', {
      method: 'POST',
      body: JSON.stringify({ q, limit, filters, stack_similar: true }),
    }),

  getPhotoStack: (id: number) =>
    request<{ id: number; filename: string; kind: 'original' | 'exact' | 'similar' }[]>(
      `/media/${id}/similar`,
    ),
  getMediaDetail: async (
    mediaId: number,
  ): Promise<{ item: MobileMediaDetail; etag: string | null }> => {
    const { data, etag } = await rawRequest<MobileMediaDetail>(_origin, `/media/${mediaId}`)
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
  ) =>
    request<{ ok: boolean }>(`/media/${mediaId}`, {
      method: 'PATCH',
      headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
      body: JSON.stringify(payload),
    }),

  editMetadata: (payload: { media_ids: number[]; capture_date?: string; place_name?: string; write_originals?: boolean }) =>
    request<{ updated: number }>('/media/metadata', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  batchMedia: (payload: {
    media_ids: number[]
    favorite?: boolean
    rating?: number
    pick_flag?: 'none' | 'pick' | 'reject'
    add_tags?: string[]
    remove_tag_ids?: number[]
    add_album_id?: number
    remove_album_id?: number
  }) =>
    request<{ updated: number }>('/media/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  dismissAILocation: (mediaId: number) =>
    request<{ ok: boolean }>(`/media/${mediaId}/ai-location`, { method: 'DELETE' }),

  // Albums & Smart Categories
  listAlbums: () => request<{ albums: MobileAlbumItem[] }>('/albums'),
  createAlbum: (name: string, description = '', media_ids: number[] = []) =>
    request<{ album_id: number; added: number }>('/albums', {
      method: 'POST',
      body: JSON.stringify({ name, description, media_ids }),
    }),
  saveAlbumFromFilter: (payload: {
    mode: 'create' | 'append'
    album_id?: number | null
    name?: string | null
    description?: string
    filter?: MobileFilter
    media_ids?: number[] | null
  }) =>
    request<{ album_id: number; added: number }>('/albums/save-from-filter', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  addToAlbum: (albumId: number, mediaId: number) =>
    request<{ ok: boolean }>(`/albums/${albumId}/items/${mediaId}`, { method: 'PUT' }),
  removeFromAlbum: (albumId: number, mediaId: number) =>
    request<{ ok: boolean }>(`/albums/${albumId}/items/${mediaId}`, { method: 'DELETE' }),
  deleteAlbum: (albumId: number) =>
    request<{ ok: boolean }>(`/albums/${albumId}`, { method: 'DELETE' }),

  listSmartCategories: () => request<{ categories: MobileSmartCategoryItem[] }>('/smart-categories'),
  createSmartCategory: (name: string, filter: MobileFilter, icon = 'sparkles') =>
    request<{ id: number }>('/smart-categories', {
      method: 'POST',
      body: JSON.stringify({ name, filter, icon }),
    }),
  deleteSmartCategory: (catId: number) =>
    request<{ ok: boolean }>(`/smart-categories/${catId}`, { method: 'DELETE' }),

  // People & Face Review
  listPeople: () => request<{ people: MobilePersonItem[] }>('/people'),
  getReIDStatus: () =>
    request<import('../../../packages/shared/faceQueue').ReIDStatus>('/faces/reid/status'),
  getFaceProposals: (maxProposals = 100, offset = 0) =>
    request<{ proposals: MobileFaceProposalItem[]; total?: number; refreshing?: boolean; paused?: boolean }>(`/faces/proposals?cached=true&max_proposals=${maxProposals}&offset=${offset}`),
  ignoreFaceProposal: (face_ids: number[]) =>
    request<{ ok: boolean; processed: number; skipped: number }>('/faces/proposals/ignore', {
      method: 'POST',
      body: JSON.stringify({ face_ids }),
    }),
  getFaceReviewQueue: (limit = 60) =>
    request<{ items: MobileFaceReviewItem[] }>(`/faces/review-queue?limit=${limit}`),
  labelFace: (payload: {
    face_id: number
    name?: string
    person_id?: number
    add_as_prototype?: boolean
  }) =>
    request<{ ok: boolean; person_id: number | null }>('/faces/label', {
      method: 'POST',
      body: JSON.stringify({ ...payload, background_reid: true }),
    }),
  reviewFace: (
    faceId: number,
    action: 'confirm' | 'confirm_as_prototype' | 'reject' | 'ignore',
    expected_person_id?: number,
  ) =>
    request<{ ok: boolean }>(`/faces/${faceId}/review`, {
      method: 'POST',
      body: JSON.stringify({ action, expected_person_id, background_reid: true }),
    }),
  reviewFacesBatch: (
    face_ids: number[],
    action: 'confirm' | 'confirm_as_prototype' | 'reject' | 'ignore',
  ) =>
    request<{ ok: boolean; processed: number }>('/faces/review/batch', {
      method: 'POST',
      body: JSON.stringify({ face_ids, action, background_reid: true }),
    }),

  // Indexer controls (owner)
  pauseIndexer: () => request<MobileStatusPayload>('/indexer/pause', { method: 'POST' }),
  resumeIndexer: () => request<MobileStatusPayload>('/indexer/resume', { method: 'POST' }),
  syncIndexer: () => request<MobileStatusPayload>('/indexer/sync', { method: 'POST' }),
}
