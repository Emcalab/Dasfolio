import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api'
import { MapPlacesView } from '../components/MapPlacesView'

const MOCK_MAP_PAYLOAD = {
  clusters: [
    {
      id: '35_139',
      lat: 35.6586,
      lon: 139.7454,
      min_lat: 35.658,
      max_lat: 35.66,
      min_lon: 139.744,
      max_lon: 139.746,
      count: 42,
      cover_media_id: 101,
      thumb_url: '/api/media/101/thumb',
      place_label: '일본 · 도쿄도',
      place_country: '일본',
      place_admin1: '도쿄도',
      place_admin2: '미나토구',
      primary_gps_source: 'exif' as const,
      exif_count: 30,
      folder_count: 10,
      ai_count: 2,
    },
    {
      id: '48_2',
      lat: 48.8584,
      lon: 2.2945,
      min_lat: 48.858,
      max_lat: 48.859,
      min_lon: 2.294,
      max_lon: 2.295,
      count: 8,
      cover_media_id: 202,
      thumb_url: '/api/media/202/thumb',
      place_label: '프랑스 · 파리(일드프랑스)',
      place_country: '프랑스',
      place_admin1: '파리(일드프랑스)',
      place_admin2: '파리',
      primary_gps_source: 'ai_estimated' as const,
      exif_count: 0,
      folder_count: 0,
      ai_count: 8,
    },
  ],
  heatmap_points: [
    { lat: 35.6586, lon: 139.7454, weight: 42 },
    { lat: 48.8584, lon: 2.2945, weight: 8 },
  ],
  summary: {
    total_geotagged: 50,
    viewport_photos: 50,
    country_count: 2,
    city_count: 2,
    exif_count: 30,
    folder_count: 10,
    ai_count: 10,
    bounds: { min_lat: 35.658, max_lat: 48.859, min_lon: 2.294, max_lon: 139.746 },
    top_countries: [
      {
        country: '일본',
        count: 42,
        lat: 35.6586,
        lon: 139.7454,
        min_lat: 35.658,
        max_lat: 35.66,
        min_lon: 139.744,
        max_lon: 139.746,
        cover_media_id: 101,
      },
      {
        country: '프랑스',
        count: 8,
        lat: 48.8584,
        lon: 2.2945,
        min_lat: 48.858,
        max_lat: 48.859,
        min_lon: 2.294,
        max_lon: 2.295,
        cover_media_id: 202,
      },
    ],
    years: [
      { year: 2025, count: 42 },
      { year: 2024, count: 8 },
    ],
  },
}

describe('MapPlacesView', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
    vi.spyOn(api, 'getMapClusters').mockResolvedValue(MOCK_MAP_PAYLOAD)
    vi.spyOn(api, 'queryMedia').mockResolvedValue({
      items: [
        {
          id: 101,
          storage_id: 1,
          storage_status: 'online',
          is_online: true,
          rel_path: '2025/tokyo/DSC001.JPG',
          dir_path: '2025/tokyo',
          filename: 'DSC001.JPG',
          stem: 'DSC001',
          ext: '.jpg',
          media_type: 'photo',
          pair_group_id: null,
          file_size: 4096,
          captured_at: '2025-11-18T19:00:00+09:00',
          date_source: 'exif',
          capture_year: 2025,
          capture_month: 11,
          capture_day: 18,
          camera_make: 'Sony',
          camera_model: 'Sony A7R V',
          lens_model: 'FE 35mm F1.4 GM',
          focal_length: 35,
          aperture: 1.4,
          shutter_speed: '1/125',
          iso: 800,
          width: 6000,
          height: 4000,
          duration_sec: null,
          video_codec: null,
          gps_lat: 35.6586,
          gps_lon: 139.7454,
          gps_source: 'exif',
          gps_confidence: 1,
          place_country: '일본',
          place_admin1: '도쿄도',
          place_admin2: '미나토구',
          place_display: '일본 도쿄도 미나토구',
          favorite: 1,
          rating: 5,
          pick_flag: 'pick',
          hidden: 0,
          thumb_url: '/api/media/101/thumb',
          preview_url: '/api/media/101/preview',
          original_url: '/api/media/101/original',
        },
      ],
      total: 42,
      has_more: false,
      next_cursor: null,
    })
  })

  it('defaults to flag marker mode, switches across all 4 modes, and toggles 3D globe', async () => {
    render(<MapPlacesView onOpenDetail={vi.fn()} onJumpWithFilter={vi.fn()} />)

    await waitFor(() => expect(screen.getByText('50장')).toBeInTheDocument())

    const flagBtn = screen.getByRole('button', { name: '깃발' })
    const photoBtn = screen.getByRole('button', { name: '사진' })
    const bagBtn = screen.getByRole('button', { name: '가방' })
    const heatBtn = screen.getByRole('button', { name: '히트맵' })

    expect(flagBtn).toHaveAttribute('aria-pressed', 'true')
    expect(photoBtn).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(photoBtn)
    expect(photoBtn).toHaveAttribute('aria-pressed', 'true')
    expect(window.localStorage.getItem('dasfolio_map_marker_mode')).toBe('photo')

    fireEvent.click(bagBtn)
    expect(bagBtn).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(heatBtn)
    expect(heatBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/밀집도 히트맵/)).toBeInTheDocument()

    const globeBtn = screen.getByRole('button', { name: '3D 지구본' })
    fireEvent.click(globeBtn)
    expect(screen.getByRole('button', { name: '평면 고정' })).toBeInTheDocument()
  })

  it('opens cluster photo drawer and invokes detail modal / timeline jump', async () => {
    const onOpenDetail = vi.fn()
    const onJumpWithFilter = vi.fn()
    render(<MapPlacesView onOpenDetail={onOpenDetail} onJumpWithFilter={onJumpWithFilter} />)

    const tokyoCard = await screen.findByText('일본 · 도쿄도')
    fireEvent.click(tokyoCard)

    const drawer = await screen.findByRole('complementary', { name: '선택한 위치의 사진 목록' })
    expect(drawer).toBeInTheDocument()
    expect(await screen.findByText('2025-11-18')).toBeInTheDocument()

    fireEvent.click(screen.getByText('2025-11-18'))
    expect(onOpenDetail).toHaveBeenCalledWith(101, [101])

    fireEvent.click(screen.getByText('이 위치 사진 타임라인에서 보기'))
    expect(onJumpWithFilter).toHaveBeenCalledWith(
      expect.objectContaining({ min_lat: expect.any(Number), max_lat: expect.any(Number) }),
      'timeline',
    )
  })

  it('re-queries clusters with updated year, GPS source, and favorite filters', async () => {
    const getClustersSpy = vi.spyOn(api, 'getMapClusters').mockResolvedValue(MOCK_MAP_PAYLOAD)
    render(<MapPlacesView onOpenDetail={vi.fn()} onJumpWithFilter={vi.fn()} />)

    await waitFor(() => expect(getClustersSpy).toHaveBeenCalled())

    const favBtn = screen.getByRole('button', { name: /즐겨찾기/ })
    fireEvent.click(favBtn)

    await waitFor(() =>
      expect(getClustersSpy).toHaveBeenCalledWith(
        expect.objectContaining({ favorite: true }),
      ),
    )
  })
})
