import type {
  MobileAlbumItem,
  MobileBackupTargetsPayload,
  MobileDashboardPayload,
  MobileDirectoryItem,
  MobileMediaDetail,
  MobileMediaItem,
  MobilePersonItem,
  MobileSessionInfo,
} from '@contracts/types'

export const DEMO_ORIGIN = 'demo://dasfolio'

export function isDemoOrigin(origin: string | null | undefined): boolean {
  return origin === DEMO_ORIGIN
}

function svgDataUri(bg1: string, bg2: string, title: string, subtitle: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs><rect width="800" height="800" fill="url(#g)"/><circle cx="620" cy="190" r="88" fill="rgba(255,255,255,0.18)"/><path d="M0 580 Q240 430 460 540 T800 500 L800 800 L0 800 Z" fill="rgba(0,0,0,0.28)"/><text x="56" y="670" fill="rgba(255,255,255,0.92)" font-family="-apple-system,sans-serif" font-size="44" font-weight="700">${title}</text><text x="56" y="724" fill="rgba(255,255,255,0.72)" font-family="-apple-system,sans-serif" font-size="26">${subtitle}</text></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

const DEMO_THUMB_URIS: Record<number, string> = {
  101: svgDataUri('#1D4ED8', '#0F172A', 'Seoul Sunset', 'iPhone 16 Pro · DNG'),
  102: svgDataUri('#047857', '#064E3B', 'Jeju Forest', 'Canon EOS R5 · CR3'),
  103: svgDataUri('#B45309', '#451A03', 'Busan Coast', 'iPhone 16 Pro · HEIC'),
  104: svgDataUri('#6D28D9', '#1E1B4B', 'Night City', 'Canon EOS R5 · JPG'),
  105: svgDataUri('#BE123C', '#4C0519', 'Spring Blossoms', 'iPhone 16 Pro · MOV'),
  106: svgDataUri('#0E7490', '#164E63', 'Alpine Lake', 'Canon EOS R5 · JPG'),
}

const DEMO_MEDIA: MobileMediaItem[] = [
  {
    id: 101,
    storage_id: 1,
    filename: 'IMG_1001.DNG',
    ext: '.dng',
    media_type: 'raw',
    file_size: 42_500_000,
    captured_at: '2026-11-12T08:30:00+00:00',
    width: 4032,
    height: 3024,
    duration_sec: null,
    place_display: '서울특별시 · 마포구',
    place_country: '대한민국',
    camera_model: 'iPhone 16 Pro',
    rating: 5,
    favorite: true,
    pick_flag: 'pick',
    is_online: true,
    updated_at: '2026-11-12T08:31:00+00:00',
  },
  {
    id: 102,
    storage_id: 1,
    filename: 'IMG_1002.CR3',
    ext: '.cr3',
    media_type: 'raw',
    file_size: 38_100_000,
    captured_at: '2026-10-05T05:15:00+00:00',
    width: 8192,
    height: 5464,
    duration_sec: null,
    place_display: '제주특별자치도 · 서귀포시',
    place_country: '대한민국',
    camera_model: 'Canon EOS R5',
    rating: 4,
    favorite: true,
    pick_flag: 'pick',
    is_online: true,
    updated_at: '2026-10-05T05:20:00+00:00',
  },
  {
    id: 103,
    storage_id: 1,
    filename: 'IMG_1003.HEIC',
    ext: '.heic',
    media_type: 'photo',
    file_size: 4_200_000,
    captured_at: '2026-09-20T09:10:00+00:00',
    width: 4032,
    height: 3024,
    duration_sec: null,
    place_display: '부산광역시 · 해운대구',
    place_country: '대한민국',
    camera_model: 'iPhone 16 Pro',
    rating: 4,
    favorite: false,
    pick_flag: 'none',
    is_online: true,
    updated_at: '2026-09-20T09:12:00+00:00',
  },
  {
    id: 104,
    storage_id: 1,
    filename: 'IMG_1004.JPG',
    ext: '.jpg',
    media_type: 'photo',
    file_size: 6_800_000,
    captured_at: '2026-08-14T11:45:00+00:00',
    width: 6000,
    height: 4000,
    duration_sec: null,
    place_display: '서울특별시 · 종로구',
    place_country: '대한민국',
    camera_model: 'Canon EOS R5',
    rating: 5,
    favorite: true,
    pick_flag: 'pick',
    is_online: true,
    updated_at: '2026-08-14T11:46:00+00:00',
  },
  {
    id: 105,
    storage_id: 1,
    filename: 'IMG_1005.MOV',
    ext: '.mov',
    media_type: 'video',
    file_size: 28_400_000,
    captured_at: '2026-04-08T03:20:00+00:00',
    width: 3840,
    height: 2160,
    duration_sec: 14.5,
    place_display: '서울특별시 · 송파구',
    place_country: '대한민국',
    camera_model: 'iPhone 16 Pro',
    rating: 3,
    favorite: false,
    pick_flag: 'none',
    is_online: true,
    updated_at: '2026-04-08T03:22:00+00:00',
  },
  {
    id: 106,
    storage_id: 1,
    filename: 'IMG_1006.JPG',
    ext: '.jpg',
    media_type: 'photo',
    file_size: 5_900_000,
    captured_at: '2025-10-18T06:00:00+00:00',
    width: 6000,
    height: 4000,
    duration_sec: null,
    place_display: '강원특별자치도 · 속초시',
    place_country: '대한민국',
    camera_model: 'Canon EOS R5',
    rating: 4,
    favorite: false,
    pick_flag: 'none',
    is_online: true,
    updated_at: '2025-10-18T06:05:00+00:00',
  },
]

const DEMO_ALBUMS: MobileAlbumItem[] = [
  { id: 1, name: '2026 여행 하이라이트', description: '샘플 앨범', media_count: 4, cover_media_id: 101 },
  { id: 2, name: 'ProRAW & DSLR 모음', description: 'RAW 샘플', media_count: 2, cover_media_id: 102 },
]

const DEMO_PEOPLE: MobilePersonItem[] = [
  { id: 1, name: '샘플 인물 A', photo_count: 3, cover_face_id: 1 },
  { id: 2, name: '샘플 인물 B', photo_count: 2, cover_face_id: 2 },
]

export function buildDemoImageSource(kind: 'thumb' | 'preview' | 'face', id: number) {
  const uri =
    DEMO_THUMB_URIS[id] ||
    svgDataUri('#334155', '#0F172A', kind === 'face' ? `Person #${id}` : `Photo #${id}`, 'Dasfolio Demo')
  return { uri, cacheKey: `demo:${kind}:${id}` }
}

function filterDemoMedia(filter: Record<string, unknown> = {}): MobileMediaItem[] {
  const mtRaw = typeof filter.media_type === 'string' ? filter.media_type : ''
  const types = mtRaw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  const q = typeof filter.q === 'string' ? filter.q.trim().toLowerCase() : ''
  const albumId = typeof filter.album_id === 'number' ? filter.album_id : null
  const favorite = filter.favorite === true
  const startYear = typeof filter.start_year === 'number' ? filter.start_year : null
  const startMonth = typeof filter.start_month === 'number' ? filter.start_month : null
  const sort = filter.sort === 'oldest' ? 'oldest' : 'newest'

  const filtered = DEMO_MEDIA.filter((it) => {
    if (types.length > 0) {
      const ext = (it.ext || '').toLowerCase()
      const ok = types.some((t) => {
        if (t === 'photo') return it.media_type === 'photo' || (it.media_type === 'raw' && ext === '.dng')
        return it.media_type === t
      })
      if (!ok) return false
    }
    if (favorite && !it.favorite) return false
    if (albumId === 1 && ![101, 102, 103, 104].includes(it.id)) return false
    if (albumId === 2 && ![101, 102].includes(it.id)) return false
    if (startYear != null && it.captured_at) {
      const m = /^(\d{4})-(\d{2})/.exec(it.captured_at)
      if (m) {
        const ym = Number(m[1]) * 100 + Number(m[2])
        const targetYm = startYear * 100 + (startMonth ?? (sort === 'oldest' ? 1 : 12))
        if (sort === 'oldest' ? ym < targetYm : ym > targetYm) return false
      }
    }
    if (q) {
      const hay = `${it.filename} ${it.place_display ?? ''} ${it.camera_model ?? ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
  return sort === 'oldest' ? [...filtered].reverse() : filtered
}

export function handleDemoRequest<T>(path: string, init: RequestInit = {}): T {
  const [cleanPath, qs] = path.split('?')
  const params = new URLSearchParams(qs || '')
  let body: Record<string, unknown> = {}
  if (typeof init.body === 'string' && init.body.trim()) {
    try {
      body = JSON.parse(init.body) as Record<string, unknown>
    } catch {
      body = {}
    }
  }

  if (cleanPath === '/health') return { ok: true } as T

  if (cleanPath === '/session') {
    const info: MobileSessionInfo = {
      device_id: 'demo-device',
      display_name: 'Dasfolio 데모 체험',
      platform: 'demo',
      preset: 'owner',
      scopes: [
        'library:read',
        'preview:read',
        'video:stream',
        'ai:search',
        'search:folders',
        'curate:write',
        'people:read',
        'people:review',
        'audit:read',
        'indexer:control',
        'upload:append',
      ],
      token_id: 'demo-token',
      expires_at: '2099-12-31T23:59:59+00:00',
      server_id: 'demo-server',
      catalog_epoch: 1,
    }
    return info as T
  }

  if (cleanPath === '/dashboard') {
    const totalBytes = DEMO_MEDIA.reduce((a, b) => a + (b.file_size ?? 0), 0)
    const dash: MobileDashboardPayload = {
      total: DEMO_MEDIA.length,
      total_bytes: totalBytes,
      photos: 3,
      raws: 2,
      videos: 1,
      favorites: 3,
      place_tagged: 6,
      gps_exif_count: 6,
      gps_inferred_count: 0,
      gps_folder_count: 0,
      gps_ai_estimated_count: 0,
      curated_count: 3,
      storages_online: 1,
      storages_total: 1,
      album_count: DEMO_ALBUMS.length,
      smart_category_count: 0,
      featured: DEMO_MEDIA.slice(0, 4),
    }
    return dash as T
  }

  if (cleanPath === '/timeline/buckets') {
    const sort = params.get('sort') === 'oldest' ? 'oldest' : 'newest'
    const matched = filterDemoMedia({
      media_type: params.get('media_type') || undefined,
      q: params.get('q') || undefined,
      album_id: params.get('album_id') ? Number(params.get('album_id')) : undefined,
      favorite: params.get('favorite') === 'true',
    })
    const counts = new Map<string, { year: number; month: number; count: number }>()
    for (const it of matched) {
      const m = it.captured_at ? /^(\d{4})-(\d{2})/.exec(it.captured_at) : null
      if (!m) continue
      const year = Number(m[1])
      const month = Number(m[2])
      const key = `${year}-${month}`
      const existing = counts.get(key)
      if (existing) existing.count += 1
      else counts.set(key, { year, month, count: 1 })
    }
    const buckets = Array.from(counts.values()).sort((a, b) =>
      sort === 'oldest'
        ? a.year - b.year || a.month - b.month
        : b.year - a.year || b.month - a.month,
    )
    return { buckets } as T
  }

  if (cleanPath === '/media' || cleanPath === '/search' || cleanPath === '/search/semantic') {
    const filterObj: Record<string, unknown> =
      cleanPath === '/search'
        ? ((body.filter as Record<string, unknown>) || body)
        : cleanPath === '/search/semantic'
          ? {
              ...((body.filters as Record<string, unknown>) ||
                (body.filter as Record<string, unknown>) ||
                {}),
              q: body.q ?? body.query,
            }
          : {
              media_type: params.get('media_type') || undefined,
              q: params.get('q') || undefined,
              album_id: params.get('album_id') ? Number(params.get('album_id')) : undefined,
              favorite: params.get('favorite') === 'true',
            }
    const items = filterDemoMedia(filterObj)
    return { items, total: items.length } as T
  }

  const mediaDetailMatch = cleanPath.match(/^\/media\/(\d+)$/)
  if (mediaDetailMatch) {
    const id = Number(mediaDetailMatch[1])
    const base = DEMO_MEDIA.find((m) => m.id === id) || DEMO_MEDIA[0]
    const detail: MobileMediaDetail = {
      ...base,
      tags: [{ id: 1, name: '여행', category: 'manual', source: 'manual', confidence: 1 }],
      albums: [{ id: 1, name: '2026 여행 하이라이트' }],
      faces: [],
    }
    return detail as T
  }

  if (/^\/media\/\d+\/similar$/.test(cleanPath)) {
    return [] as T
  }

  if (cleanPath === '/albums') {
    return { albums: DEMO_ALBUMS } as T
  }

  if (cleanPath === '/directories') {
    const dirs: MobileDirectoryItem[] = [
      { storage_id: 1, dir_path: '2026/Seoul', count: 3, cover_media_id: 101 },
      { storage_id: 1, dir_path: '2026/Jeju', count: 1, cover_media_id: 102 },
      { storage_id: 1, dir_path: '2026/Busan', count: 1, cover_media_id: 103 },
    ]
    return { directories: dirs } as T
  }

  if (cleanPath === '/smart-categories') {
    return { categories: [] } as T
  }

  if (cleanPath === '/people') {
    return { people: DEMO_PEOPLE } as T
  }

  if (cleanPath === '/faces/proposals') {
    return { proposals: [], total: 0 } as T
  }

  if (cleanPath === '/faces/review-queue') {
    return { items: [], total: 0 } as T
  }

  if (cleanPath === '/faces/reid/status') {
    return { state: 'idle', revision: 1, done: 0, total: 0, percent: 100 } as T
  }

  if (cleanPath === '/map/clusters') {
    return {
      clusters: [
        {
          id: 'demo-seoul',
          lat: 37.5563,
          lon: 126.922,
          min_lat: 37.45,
          max_lat: 37.65,
          min_lon: 126.85,
          max_lon: 127.05,
          count: 3,
          cover_media_id: 101,
          place_label: '서울특별시',
          place_country: '대한민국',
          place_admin1: '서울특별시',
          place_admin2: '마포구',
          primary_gps_source: 'exif',
          exif_count: 3,
          folder_count: 0,
          ai_count: 0,
        },
      ],
      heatmap_points: [{ lat: 37.5563, lon: 126.922, weight: 3 }],
      summary: {
        total_geotagged: 6,
        viewport_photos: 6,
        country_count: 1,
        city_count: 4,
        exif_count: 6,
        folder_count: 0,
        ai_count: 0,
        bounds: { min_lat: 33.2, max_lat: 38.2, min_lon: 126.5, max_lon: 129.2 },
        top_countries: [
          {
            country: '대한민국',
            count: 6,
            lat: 36.5,
            lon: 127.8,
            min_lat: 33.2,
            max_lat: 38.2,
            min_lon: 126.5,
            max_lon: 129.2,
            cover_media_id: 101,
          },
        ],
        years: [
          { year: 2026, count: 5 },
          { year: 2025, count: 1 },
        ],
      },
    } as T
  }

  if (cleanPath === '/facets') {
    return {
      media_type: [
        { value: 'photo', count: 3 },
        { value: 'raw', count: 2 },
        { value: 'video', count: 1 },
      ],
      capture_year: [
        { value: 2026, count: 5 },
        { value: 2025, count: 1 },
      ],
      camera_model: [
        { value: 'iPhone 16 Pro', count: 3 },
        { value: 'Canon EOS R5', count: 3 },
      ],
      lens_model: [],
      place_country: [{ value: '대한민국', count: 6 }],
    } as T
  }

  if (cleanPath === '/tags') {
    return { tags: [{ id: 1, name: '여행', category: 'manual', count: 4 }] } as T
  }

  if (cleanPath === '/raw/summary') {
    return {
      summary: { total_raw: 2, total_bytes: 80_600_000, paired_count: 0, raw_only_count: 2 },
      by_ext: [
        { ext: '.dng', count: 1, total_bytes: 42_500_000 },
        { ext: '.cr3', count: 1, total_bytes: 38_100_000 },
      ],
    } as T
  }

  if (cleanPath === '/status') {
    return {
      catalog_epoch: 1,
      indexer: {
        state: 'idle',
        stage_label: '대기 중',
        percent: 100,
        processed: DEMO_MEDIA.length,
        total: DEMO_MEDIA.length,
      },
      ai: {
        state: 'idle',
        stage_label: '대기 중',
        percent: 100,
        needs_review_count: 0,
        scene_ready: true,
        face_ready: true,
      },
      storages_online: 1,
      storages_total: 1,
    } as T
  }

  if (cleanPath === '/audit/summary') {
    return {
      summary: {
        total_indexed: DEMO_MEDIA.length,
        missing_thumbs: 0,
        duplicate_files: 0,
      },
    } as T
  }

  if (cleanPath === '/backup/targets') {
    const payload: MobileBackupTargetsPayload = {
      readonly_blocked: true,
      can_upload: false,
      chunk_size: 8 * 1024 * 1024,
      max_file_bytes: 2 * 1024 * 1024 * 1024,
      sha_backfill: {
        hashed_files: 6,
        total_files: 6,
        hashed_bytes: 125_900_000,
        total_bytes: 125_900_000,
        pending_count: 0,
        failed_count: 0,
        paused: false,
        percent: 100,
      },
      storages: [],
    }
    return payload as T
  }

  if (cleanPath === '/backup/presence/changes') {
    return {
      latest_revision: 1,
      has_more: false,
      storages: [{ storage_id: 1, online: true }],
      events: [],
      catalog_epoch: 1,
    } as T
  }

  return { ok: true } as T
}
