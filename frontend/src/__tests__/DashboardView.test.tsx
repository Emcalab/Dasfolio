import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DashboardView } from '../components/DashboardView'
import { api } from '../api'
import type { DashboardPayload, IndexerStatus, MediaItem } from '../types'

function makeFeaturedItem(id: number): MediaItem {
  return {
    id,
    storage_id: 1,
    storage_name: 'MainDAS',
    storage_status: 'online',
    is_online: true,
    rel_path: `best/IMG_${id}.jpg`,
    dir_path: 'best',
    filename: `IMG_${id}.jpg`,
    stem: `IMG_${id}`,
    ext: '.jpg',
    media_type: 'photo',
    pair_group_id: null,
    file_size: 2048000,
    captured_at: `2025-05-${String((id % 28) + 1).padStart(2, '0')}T12:00:00`,
    date_source: 'exif',
    capture_year: 2025,
    capture_month: 5,
    capture_day: (id % 28) + 1,
    camera_make: 'Canon',
    camera_model: 'Canon R6',
    lens_model: 'RF 50mm',
    focal_length: 50,
    aperture: 1.8,
    shutter_speed: '1/250',
    iso: 100,
    width: 4000,
    height: 3000,
    duration_sec: null,
    video_codec: null,
    gps_lat: null,
    gps_lon: null,
    gps_source: null,
    gps_confidence: null,
    place_country: '대한민국',
    place_admin1: '서울',
    place_admin2: `장소${id}`,
    place_display: `대한민국 서울 장소${id}`,
    favorite: 1,
    rating: 5,
    pick_flag: 'pick',
    hidden: 0,
    thumb_url: `/api/media/${id}/thumb`,
    preview_url: `/api/media/${id}/preview`,
    original_url: `/api/media/${id}/original`,
  }
}

function makeDashboardPayload(count: number): DashboardPayload {
  return {
    overview: {
      total_items: count * 10,
      photo_count: count * 8,
      raw_count: count,
      video_count: count,
      total_bytes: 10000000,
      photo_bytes: 6000000,
      raw_bytes: 3000000,
      video_bytes: 1000000,
      indexed_ok: count * 10,
      place_tagged: count * 5,
      gps_exif_count: count * 5,
      gps_inferred_count: 0,
      favorite_count: count,
      rated_count: count,
      pick_count: count,
      reject_count: 0,
      curated_count: count,
      raw_paired_count: 0,
      album_count: 10,
      smart_category_count: 2,
    },
    rates: {
      indexed_rate: 100,
      place_rate: 50,
      curated_rate: 10,
      raw_ratio: 10,
    },
    by_year: [],
    by_raw_ext: [],
    top_places: [],
    top_cameras: [],
    top_lenses: [],
    top_user_tags: [],
    featured: Array.from({ length: count }, (_, i) => makeFeaturedItem(i + 1)),
  }
}

const IDLE_INDEXER: IndexerStatus = {
  state: 'idle',
  job_id: null,
  job_type: null,
  storage_id: null,
  storage_name: null,
  stage_label: '대기 중',
  total: 0,
  processed: 0,
  failed: 0,
  percent: 100,
  items_per_sec: 0,
  eta_seconds: null,
  current_file: null,
  message: null,
  last_completed_at: null,
  total_library_items: 180,
  total_failed_items: 0,
}

function stubPreloadImage(failUrls: Set<string> = new Set()) {
  class MockImage {
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    complete = false
    naturalWidth = 0
    private _src = ''
    get src() {
      return this._src
    }
    set src(val: string) {
      this._src = val
      window.setTimeout(() => {
        if (failUrls.has(val)) {
          this.complete = true
          this.naturalWidth = 0
          this.onerror?.()
        } else {
          this.complete = true
          this.naturalWidth = 400
          this.onload?.()
        }
      }, 20)
    }
  }
  vi.stubGlobal('Image', MockImage)
}

describe('DashboardView best-shot rotation', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('rotates automatically during 4s indexing polls, pauses on hover/toggle, and supports manual batch shuffle', async () => {
    vi.useFakeTimers()
    stubPreloadImage()
    // Return fresh payload object on every 4s poll to verify timer is NOT reset by polling (H1 regression)
    vi.spyOn(api, 'getDashboard').mockImplementation(async () => makeDashboardPayload(18))
    const onOpenDetail = vi.fn()

    render(
      <DashboardView
        storages={[]}
        indexerStatus={{ ...IDLE_INDEXER, state: 'running' }}
        isLocalClient={true}
        onNavigateTab={vi.fn()}
        onJumpWithFilter={vi.fn()}
        onOpenDetail={onOpenDetail}
        onNotify={vi.fn()}
      />,
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByText(/베스트샷 18장/)).toBeInTheDocument()
    expect(screen.getByAltText('IMG_1.jpg')).toBeInTheDocument()
    expect(screen.getByAltText('IMG_9.jpg')).toBeInTheDocument()
    expect(screen.queryByAltText('IMG_10.jpg')).not.toBeInTheDocument()

    // 4s poll runs at t=4000ms (fresh objects), yet 5.5s rotation STILL fires cleanly at t=5520ms
    await act(async () => {
      vi.advanceTimersByTime(4000)
      await Promise.resolve()
      vi.advanceTimersByTime(1600)
    })
    expect(screen.getByAltText('IMG_10.jpg')).toBeInTheDocument()
    expect(screen.queryByAltText('IMG_2.jpg')).not.toBeInTheDocument()

    // Hovering pauses rotation; leaving resumes
    const section = screen.getByText('대표 사진').closest('section')!
    fireEvent.mouseEnter(section)
    expect(screen.getByText(/베스트샷 18장 일시정지/)).toBeInTheDocument()
    await act(async () => {
      vi.advanceTimersByTime(6000)
    })
    expect(screen.queryByAltText('IMG_11.jpg')).not.toBeInTheDocument()
    fireEvent.mouseLeave(section)

    // Clicking pause button freezes rotation indefinitely
    fireEvent.click(screen.getByRole('button', { name: '자동 전환 일시정지' }))
    expect(screen.getByText(/고정됨/)).toBeInTheDocument()
    await act(async () => {
      vi.advanceTimersByTime(15000)
    })
    expect(screen.queryByAltText('IMG_11.jpg')).not.toBeInTheDocument()

    // Clicking '다른 베스트샷' immediately advances to fresh unseen best shots
    fireEvent.click(screen.getByRole('button', { name: '다른 베스트샷 보기' }))
    expect(screen.getByAltText('IMG_11.jpg')).toBeInTheDocument()
    expect(screen.getByAltText('IMG_18.jpg')).toBeInTheDocument()

    // Clicking a visible tile opens DetailModal with the full 18-item best-shot pool
    fireEvent.click(screen.getByAltText('IMG_11.jpg'))
    expect(onOpenDetail).toHaveBeenCalledTimes(1)
    expect(onOpenDetail.mock.calls[0][0]).toBe(11)
    expect(onOpenDetail.mock.calls[0][1]).toHaveLength(18)
  })

  it('skips broken preload candidates instead of replacing a valid visible photo (M3 regression)', async () => {
    vi.useFakeTimers()
    // Photo #10 fails to load -> must NOT replace IMG_2.jpg; next tick picks #11 instead
    stubPreloadImage(new Set(['/api/media/10/thumb']))
    vi.spyOn(api, 'getDashboard').mockResolvedValue(makeDashboardPayload(18))

    render(
      <DashboardView
        storages={[]}
        indexerStatus={IDLE_INDEXER}
        isLocalClient={true}
        onNavigateTab={vi.fn()}
        onJumpWithFilter={vi.fn()}
        onOpenDetail={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // First tick tries #10 (fails) -> IMG_2.jpg remains intact, #10 is skipped
    await act(async () => {
      vi.advanceTimersByTime(5600)
    })
    expect(screen.getByAltText('IMG_2.jpg')).toBeInTheDocument()
    expect(screen.queryByAltText('IMG_10.jpg')).not.toBeInTheDocument()

    // Second tick tries #11 (succeeds) -> swaps cleanly!
    await act(async () => {
      vi.advanceTimersByTime(5600)
    })
    expect(screen.getByAltText('IMG_11.jpg')).toBeInTheDocument()
  })
})
