import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { api } from '../api'
import type { MediaItem } from '../types'

class MockEventSource {
  onmessage: ((ev: MessageEvent) => void) | null = null
  close() {}
}

describe('App Sidebar Actions', () => {
  beforeEach(() => {
    window.sessionStorage.clear()
    vi.stubGlobal('EventSource', MockEventSource)
    vi.spyOn(api, 'getSettings').mockResolvedValue({
      bootstrap: {
        db_path: '~/dasfolio.db',
        local_thumb_dir: '~/thumbs',
        local_preview_dir: '~/previews',
        host: '127.0.0.1',
        port: 8765,
        auth_mode: 'none',
        app_window_mode: 'browser',
        auto_open_browser: true,
      },
      runtime: {
        strict_das_readonly: false,
        default_thumb_location: 'local',
        default_preview_location: 'das',
        local_thumb_max_gb: 10,
        preview_cache_max_gb: 20,
        auto_backup_to_das: true,
        backup_keep_count: 5,
        on_das_connect: 'auto_sync',
        indexer_workers: 4,
        indexer_batch_size: 50,
        low_power_mode: false,
        date_fallback_filename: true,
        gps_time_interpolation_enabled: true,
        gps_time_interpolation_hours: 2,
        stack_raw_jpg_default: true,
        global_exclude_patterns: [],
        folder_tag_rules: [],
        face_model_id: 'buffalo_l',
        scene_model_id: 'google/siglip2-base-patch16-256',
        ai_feature_tags_enabled: true,
        ai_feature_confidence_threshold: 0.78,
        ai_geoclip_enabled: false,
        ai_geoclip_confidence_threshold: 0.85,
        face_reid_auto_threshold: 0.65,
        face_reid_review_threshold: 0.45,
        face_reid_margin_threshold: 0.08,
        finder_integration_enabled: true,
      },
      is_local_client: true,
      stats: {
        db_size_bytes: 0,
        local_thumb_size_bytes: 0,
        local_preview_size_bytes: 0,
        mounted_volumes: [],
        binaries: { exiftool: null, ffmpeg: null, ffprobe: null },
      },
    })
    vi.spyOn(api, 'listStorages').mockResolvedValue({ storages: [] })
    vi.spyOn(api, 'getIndexerStatus').mockResolvedValue({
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
      total_library_items: 0,
      total_failed_items: 0,
    })
    vi.spyOn(api, 'getAIStatus').mockResolvedValue({
      state: 'idle',
      mode: 'both',
      stage_label: '대기 중',
      total: 0,
      processed: 0,
      failed: 0,
      faces_found: 0,
      tags_added: 0,
      percent: 0,
      items_per_sec: 0,
      eta_seconds: null,
      current_file: null,
      message: null,
      total_eligible: 0,
      face_done_count: 0,
      scene_done_count: 0,
      total_faces: 0,
      named_people_count: 0,
      needs_review_count: 0,
      readiness: {
        face: { model_id: 'buffalo_l', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        scene: { model_id: 'google/siglip2-base-patch16-256', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        any_ready: false,
        all_ready: false,
        any_busy: false,
      },
    })
    vi.spyOn(api, 'listAlbums').mockResolvedValue({ albums: [] })
    vi.spyOn(api, 'listSmartCategories').mockResolvedValue({ smart_categories: [] })
    vi.spyOn(api, 'getTimelineBuckets').mockResolvedValue({
      buckets: [
        { year: 2025, month: 11, count: 42 },
        { year: 2025, month: 5, count: 18 },
        { year: 2024, month: 8, count: 65 },
      ],
    })
    vi.spyOn(api, 'getDashboard').mockResolvedValue({
      overview: {
        total_items: 0, total_bytes: 0, photo_count: 0, photo_bytes: 0, raw_count: 0, raw_bytes: 0,
        video_count: 0, video_bytes: 0, indexed_ok: 0, place_tagged: 0, gps_exif_count: 0,
        gps_inferred_count: 0, favorite_count: 0, rated_count: 0, pick_count: 0, reject_count: 0,
        curated_count: 0, raw_paired_count: 0, album_count: 0, smart_category_count: 0,
      },
      rates: { indexed_rate: 100, place_rate: 0, curated_rate: 0, raw_ratio: 0 },
      by_year: [], by_raw_ext: [], top_places: [], top_cameras: [], top_user_tags: [], featured: [],
    })
    vi.spyOn(api, 'listBackups').mockResolvedValue({ backups: [] })
    vi.spyOn(api, 'listAIModels').mockResolvedValue({
      active: { face_model_id: 'buffalo_l', scene_model_id: 'google/siglip2-base-patch16-256' },
      readiness: {
        face: { model_id: 'buffalo_l', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        scene: { model_id: 'google/siglip2-base-patch16-256', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        any_ready: false, all_ready: false, any_busy: false,
      },
      affected_counts: { face: 0, scene: 0 },
      face_models: [],
      scene_models: [],
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('opens AddStorageModal from sidebar + and + 경로 연결하기 even while on Settings tab', async () => {
    render(<App />)
    await waitFor(() => expect(screen.getByText('+ 경로 연결하기')).toBeInTheDocument())

    // Navigate to Settings tab first (reproduces the exact bug where clicking + did nothing!)
    fireEvent.click(screen.getByText('설정'))
    await waitFor(() => expect(screen.getByText(/엄격한 DAS 읽기 전용 모드/)).toBeInTheDocument())

    // Clicking sidebar `+` button opens AddStorageModal immediately
    fireEvent.click(screen.getByTitle('DAS 경로 추가'))
    expect(screen.getByText('DAS 사진 경로 추가')).toBeInTheDocument()
    fireEvent.click(screen.getByText('취소'))
    expect(screen.queryByText('DAS 사진 경로 추가')).not.toBeInTheDocument()

    // Clicking `+ 경로 연결하기` also opens AddStorageModal immediately
    fireEvent.click(screen.getByText('+ 경로 연결하기'))
    expect(screen.getByText('DAS 사진 경로 추가')).toBeInTheDocument()
  })

  it('opens AIInstallProgressModal when clicking sidebar AI 모델 설치', async () => {
    const installSpy = vi.spyOn(api, 'installAIModels').mockResolvedValue({
      ok: true,
      already_installed: false,
      readiness: {
        face: { model_id: 'buffalo_l', installed: false, disk_bytes: 0, op_state: 'installing', target_model_id: 'buffalo_l', message: '시작 중', percent: 5, ready: false },
        scene: { model_id: 'google/siglip2-base-patch16-256', installed: false, disk_bytes: 0, op_state: 'installing', target_model_id: 'google/siglip2-base-patch16-256', message: '시작 중', percent: 5, ready: false },
        any_ready: false,
        all_ready: false,
        any_busy: true,
        logs: [{ ts: '10:30:00', kind: 'system', level: 'step', text: '설치 시작' }],
      },
    })

    render(<App />)
    await waitFor(() => expect(screen.getByText('AI 모델 설치')).toBeInTheDocument())
    fireEvent.click(screen.getByText('AI 모델 설치'))

    await waitFor(() => expect(installSpy).toHaveBeenCalledWith('both'))
    expect(screen.getByText('로컬 AI 모델 설치 · 준비 중')).toBeInTheDocument()
  })

  it('adjusts photo and album grid sizes and toggles aspect fit with localStorage persistence', async () => {
    window.localStorage.clear()
    vi.spyOn(api, 'queryMedia').mockResolvedValue({
      items: [],
      total: 0,
      has_more: false,
      next_cursor: null,
    })

    render(<App />)
    await waitFor(() => expect(screen.getByText('모든 사진')).toBeInTheDocument())

    // Timeline photo size slider & aspect toggle
    fireEvent.click(screen.getByText('모든 사진'))
    const photoSlider = (await screen.findByLabelText('사진 크기 조절')) as HTMLInputElement
    expect(photoSlider.value).toBe('180')
    fireEvent.click(screen.getByLabelText('사진 크게'))
    expect(photoSlider.value).toBe('200')
    expect(window.localStorage.getItem('dasfolio_tile_size')).toBe('200')

    fireEvent.click(screen.getByLabelText('원본 비율로 보기'))
    expect(window.localStorage.getItem('dasfolio_tile_fit')).toBe('contain')

    // Albums cover size slider
    fireEvent.click(screen.getByText('앨범'))
    const albumSlider = (await screen.findByLabelText('앨범 크기 조절')) as HTMLInputElement
    expect(albumSlider.value).toBe('210')
    fireEvent.click(screen.getByLabelText('앨범 크게'))
    expect(albumSlider.value).toBe('230')
    expect(window.localStorage.getItem('dasfolio_album_tile_size')).toBe('230')
  })

  it('automatically loads next page via IntersectionObserver infinite scroll', async () => {
    let ioCallback: IntersectionObserverCallback | null = null
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)

    vi.spyOn(api, 'listStorages').mockResolvedValue({
      storages: [
        {
          id: 1,
          name: 'PhotoDAS',
          volume_uuid: 'UUID-1',
          volume_name: 'PhotoDAS',
          root_rel_path: 'Photos',
          last_mount_path: '/Volumes/PhotoDAS',
          root_abs_path: '/Volumes/PhotoDAS/Photos',
          preview_cache_dir: null,
          thumb_location: 'local',
          exclude_patterns: [],
          status: 'online',
          auto_sync_enabled: 1,
          item_count: 200,
          raw_count: 0,
          total_bytes: 1000,
          last_seen_at: null,
          last_synced_at: null,
          last_backup_at: null,
        },
      ],
    })
    const querySpy = vi
      .spyOn(api, 'queryMedia')
      .mockResolvedValueOnce({
        items: [
          {
            id: 10,
            storage_id: 1,
            rel_path: 'a.jpg',
            dir_path: '',
            filename: 'a.jpg',
            ext: '.jpg',
            media_type: 'photo',
            file_size: 100,
            captured_at: '2025-05-01T10:00:00',
            date_source: 'filename',
            favorite: 0,
            rating: 0,
            pick_flag: 'none',
            storage_status: 'online',
            is_online: true,
            thumb_url: '/api/media/10/thumb',
            preview_url: '/api/media/10/preview',
            original_url: '/api/media/10/original',
          } as unknown as MediaItem,
        ],
        total: 200,
        has_more: true,
        next_cursor: { captured_at: '2025-05-01T10:00:00', id: 10 },
      })
      .mockResolvedValueOnce({
        items: [],
        total: 200,
        has_more: false,
        next_cursor: null,
      })

    render(<App />)
    await waitFor(() => expect(screen.getByText('모든 사진')).toBeInTheDocument())
    fireEvent.click(screen.getByText('모든 사진'))

    await waitFor(() => expect(querySpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(ioCallback).not.toBeNull())
    expect(await screen.findByRole('heading', { name: /2025-05-01/ })).toBeInTheDocument()

    ioCallback!(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    )

    await waitFor(() => expect(querySpy).toHaveBeenCalledTimes(2))
    expect(querySpy).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      { captured_at: '2025-05-01T10:00:00', id: 10 },
      120,
      true,
      expect.any(AbortSignal),
    )
  })

  it('expands year -> month tree in sidebar and filters timeline by year and month', async () => {
    const querySpy = vi.spyOn(api, 'queryMedia').mockResolvedValue({
      items: [],
      total: 42,
      has_more: false,
      next_cursor: null,
    })

    render(<App />)
    // Sidebar shows year with total count (42 + 18 = 60)
    await waitFor(() => expect(screen.getByText('2025년')).toBeInTheDocument())
    expect(screen.getByText('60')).toBeInTheDocument()

    // Expand 2025 -> reveals 11월 and 5월
    fireEvent.click(screen.getByLabelText('2025년 월 펼치기'))
    fireEvent.click(await screen.findByText('11월'))

    await waitFor(() =>
      expect(querySpy).toHaveBeenCalledWith(
        expect.objectContaining({ year: 2025, month: 11, stack_pairs: true }),
        null,
        120,
        true,
        expect.any(AbortSignal),
      ),
    )
    expect(screen.getByText('2025년 11월')).toBeInTheDocument()
    const toggle = screen.getByLabelText('비슷한 사진 묶기')
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(querySpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ year: 2025, month: 11 }), null, 120, false, expect.any(AbortSignal),
    ))
  })

  it('opens Create Album modal when clicking 생성 with empty input and creates album cleanly', async () => {
    const createAlbumSpy = vi.spyOn(api, 'createAlbum').mockResolvedValue({ id: 7 })
    vi.spyOn(api, 'listAlbums')
      .mockResolvedValueOnce({ albums: [] })
      .mockResolvedValueOnce({ albums: [] })
      .mockResolvedValueOnce({
        albums: [
          {
            id: 7,
            name: '오키나와 여행',
            description: '가족 여행',
            cover_media_id: null,
            effective_cover_id: null,
            item_count: 0,
          },
        ],
      })

    render(<App />)
    await waitFor(() => expect(screen.getAllByText('앨범').length).toBeGreaterThan(0))
    fireEvent.click(screen.getAllByText('앨범')[0])

    // Clicking 생성 with empty inline input opens the Create Album modal
    fireEvent.click(await screen.findByText('생성'))
    expect(await screen.findByPlaceholderText('예: 2025 오키나와 여행')).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('예: 2025 오키나와 여행'), {
      target: { value: '오키나와 여행' },
    })
    fireEvent.change(screen.getByPlaceholderText('간단한 메모나 설명'), {
      target: { value: '가족 여행' },
    })
    fireEvent.click(screen.getByText('앨범 생성'))

    await waitFor(() => expect(createAlbumSpy).toHaveBeenCalledWith('오키나와 여행', '가족 여행'))
    expect(await screen.findByText('오키나와 여행')).toBeInTheDocument()
  })

  it('clears stale year/storage filters when clicking RAW 보관함 in sidebar', async () => {
    const querySpy = vi.spyOn(api, 'queryMedia').mockResolvedValue({
      items: [],
      total: 0,
      has_more: false,
      next_cursor: null,
    })
    vi.spyOn(api, 'getRawSummary').mockResolvedValue({
      summary: { total_raw: 11322, total_bytes: 1000, paired_count: 0, raw_only_count: 11322 },
      by_ext: [{ ext: '.cr3', count: 11322, total_bytes: 1000 }],
    })

    render(<App />)
    await waitFor(() => expect(screen.getByText('2025년')).toBeInTheDocument())

    // First filter timeline to 2025
    fireEvent.click(screen.getByText('2025년'))
    await waitFor(() =>
      expect(querySpy).toHaveBeenCalledWith(
        expect.objectContaining({ year: 2025 }),
        null,
        120,
        true,
        expect.any(AbortSignal),
      ),
    )

    // Clicking RAW 보관함 in sidebar resets year filter so ALL RAWs are queried
    fireEvent.click(screen.getAllByText('RAW 보관함')[0])
    await waitFor(() =>
      expect(querySpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ media_type: 'raw', stack_pairs: false }),
        null,
        120,
        true,
        expect.any(AbortSignal),
      ),
    )
    const lastFilter = querySpy.mock.calls[querySpy.mock.calls.length - 1][0]
    expect(lastFilter.year).toBeUndefined()
  })

  it('opens Save-to-Album modal from filtered timeline and supports create & append to existing album', async () => {
    vi.spyOn(api, 'listAlbums').mockResolvedValue({
      albums: [
        {
          id: 9,
          name: '가족 베스트',
          description: '',
          cover_media_id: null,
          effective_cover_id: null,
          item_count: 15,
        },
      ],
    })
    const saveAlbumSpy = vi.spyOn(api, 'saveToAlbumFromFilter').mockResolvedValue({
      ok: true,
      album_id: 12,
      album_name: '2025 베스트',
      added_count: 12,
      total_in_album: 12,
    })

    render(<App />)
    await waitFor(() => expect(screen.getByText('2025년')).toBeInTheDocument())

    // Activate a filter (2025년) so 필터 전체 앨범에 저장 button appears
    fireEvent.click(screen.getByText('2025년'))
    const saveBtn = await screen.findByText('필터 전체 앨범에 저장')
    fireEvent.click(saveBtn)

    // Modal opens with auto-suggested album name and both create / append modes
    const dialog = await screen.findByRole('dialog', { name: '앨범에 저장' })
    expect(dialog).toBeInTheDocument()
    const input = screen.getByPlaceholderText('예: 2025 오키나와 여행') as HTMLInputElement
    expect(input.value).toBe('2025년')

    fireEvent.change(input, { target: { value: '2025 베스트' } })
    fireEvent.click(screen.getByText('새 앨범으로 저장'))

    await waitFor(() =>
      expect(saveAlbumSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'create',
          name: '2025 베스트',
          filter: expect.objectContaining({ year: 2025 }),
        }),
      ),
    )

    // Also verify switching to Existing Album mode
    fireEvent.click(await screen.findByText('필터 전체 앨범에 저장'))
    fireEvent.click(await screen.findByText('조건에 맞는 사진 자동 추가'))
    fireEvent.click(await screen.findByText(/기존 앨범에 추가/))
    fireEvent.click(await screen.findByText('가족 베스트'))
    fireEvent.click(screen.getByText('선택한 앨범에 추가'))

    await waitFor(() =>
      expect(saveAlbumSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: 'append',
          auto_add: true,
          album_id: 9,
          filter: expect.objectContaining({ year: 2025 }),
        }),
      ),
    )
  })

  it('saves a Smart Category with readable Korean filter condition chips in Albums view', async () => {
    const createSmartSpy = vi.spyOn(api, 'createSmartCategory').mockResolvedValue({ id: 7 })
    vi.spyOn(api, 'listSmartCategories')
      .mockResolvedValueOnce({ smart_categories: [] })
      .mockResolvedValue({
        smart_categories: [
          {
            id: 7,
            name: '2025 베스트 필터',
            icon: 'sparkles',
            filter: { year: 2025, favorite: true, stack_pairs: true },
          },
        ],
      })

    render(<App />)
    await waitFor(() => expect(screen.getByText('2025년')).toBeInTheDocument())

    fireEvent.click(screen.getByText('2025년'))
    fireEvent.click(await screen.findByText('스마트 필터 저장'))

    const dialog = await screen.findByRole('dialog', { name: '스마트 카테고리 저장' })
    expect(dialog).toBeInTheDocument()
    const input = screen.getByPlaceholderText('예: 2025 일본 · 즐겨찾기') as HTMLInputElement
    fireEvent.change(input, { target: { value: '2025 베스트 필터' } })
    fireEvent.click(dialog.querySelector('button.bg-\\[\\#BF5AF2\\]')!)

    await waitFor(() =>
      expect(createSmartSpy).toHaveBeenCalledWith(
        '2025 베스트 필터',
        expect.objectContaining({ year: 2025 }),
      ),
    )

    // Navigate to 앨범 tab and verify human-readable chips (not raw JSON)
    fireEvent.click(screen.getAllByText('앨범')[0])
    expect((await screen.findAllByText('2025 베스트 필터')).length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('2025년').length).toBeGreaterThan(0)
    expect(screen.getByText('즐겨찾기')).toBeInTheDocument()
  })

  it('shows linked album rules inside album view and allows editing them via updateAlbumRule', async () => {
    vi.spyOn(api, 'listAlbums').mockResolvedValue({
      albums: [
        {
          id: 42,
          name: '누적 여행 앨범',
          description: '',
          cover_media_id: null,
          effective_cover_id: null,
          item_count: 10,
          rules: [
            { id: 7, filter: { storage_id: 1, dir_path: '2025/Tokyo' }, recursive: false },
          ],
        },
      ],
    })
    const updateRuleSpy = vi.spyOn(api, 'updateAlbumRule').mockResolvedValue({
      ok: true,
      rule_id: 7,
      filter: { storage_id: 1, dir_path: '2025/Tokyo' },
      recursive: true,
      added_count: 4,
      merged_duplicate: false,
      total_in_album: 14,
      total_rules: 1,
    })

    render(<App />)
    fireEvent.click(screen.getAllByText('앨범')[0])
    fireEvent.click(await screen.findByText('누적 여행 앨범'))

    // Open in-album linked conditions panel
    const rulesBtn = await screen.findByRole('button', { name: /연동 조건 \(1\)/ })
    fireEvent.click(rulesBtn)

    const panel = await screen.findByRole('region', { name: '앨범 연동 조건' })
    expect(panel).toBeInTheDocument()

    // Click '수정' to open Edit Album Rule modal and toggle recursive
    fireEvent.click(screen.getByRole('button', { name: '수정' }))
    const editDialog = await screen.findByRole('dialog', { name: '연동 조건 수정' })
    expect(editDialog).toBeInTheDocument()

    const recBox = screen.getByLabelText('하위 폴더 포함') as HTMLInputElement
    expect(recBox.checked).toBe(false)
    fireEvent.click(recBox)
    fireEvent.click(screen.getByRole('button', { name: '조건 저장 및 반영' }))

    await waitFor(() =>
      expect(updateRuleSpy).toHaveBeenCalledWith(42, 7, {
        filter: { storage_id: 1, dir_path: '2025/Tokyo' },
        recursive: true,
      }),
    )
  })

  it('preserves folder selections across folder preview -> back button and allows resetting via 선택 초기화', async () => {
    vi.spyOn(api, 'getDirectories').mockResolvedValue({
      directories: [
        {
          storage_id: 1,
          storage_name: 'MainDAS',
          storage_status: 'online',
          dir_path: '2025/Tokyo',
          item_count: 10,
          raw_count: 0,
          video_count: 0,
          total_bytes: 1000,
          cover_media_id: 1,
        },
        {
          storage_id: 1,
          storage_name: 'MainDAS',
          storage_status: 'online',
          dir_path: '2025/Seoul',
          item_count: 8,
          raw_count: 0,
          video_count: 0,
          total_bytes: 800,
          cover_media_id: 2,
        },
      ],
    })

    render(<App />)

    // Navigate to 폴더 tab and check parent '2025' (selects 2025 + Tokyo + Seoul)
    fireEvent.click(screen.getAllByText('폴더')[0])
    const parentBox = (await screen.findByLabelText('2025 연동 선택')) as HTMLInputElement
    fireEvent.click(parentBox)
    expect(parentBox.checked).toBe(true)

    // Click 'Tokyo' folder name to preview photos in Timeline
    fireEvent.click(screen.getByText('Tokyo'))

    // Back button appears with preserved selection count
    const backBtn = await screen.findByRole('button', { name: /← 폴더 목록으로 돌아가기/ })
    expect(backBtn).toBeInTheDocument()
    fireEvent.click(backBtn)

    // Selections are preserved upon returning to 폴더 tab
    const restoredParent = (await screen.findByLabelText('2025 연동 선택')) as HTMLInputElement
    expect(restoredParent.checked).toBe(true)

    // User can clear preserved selections in 1 click via '선택 초기화'
    fireEvent.click(screen.getByRole('button', { name: '선택 초기화' }))
    expect((screen.getByLabelText('2025 연동 선택') as HTMLInputElement).checked).toBe(false)

    // Regression: after an append increments clearSelectionKey (> 0), remounting via preview -> back must still preserve new selections
    vi.spyOn(api, 'listAlbums').mockResolvedValue({
      albums: [
        {
          id: 9,
          name: '여행 모음',
          description: '',
          cover_media_id: null,
          effective_cover_id: null,
          item_count: 5,
          rules: [],
        },
      ],
    })
    vi.spyOn(api, 'saveToAlbumFromFilter').mockResolvedValue({
      ok: true,
      album_id: 9,
      album_name: '여행 모음',
      added_count: 8,
      total_in_album: 13,
      total_rules: 1,
    })

    fireEvent.click(screen.getByLabelText('Seoul 연동 선택'))
    fireEvent.click(screen.getByRole('button', { name: /앨범에 추가 · 연동/ }))
    fireEvent.click(await screen.findByText('새 앨범으로 저장'))
    await waitFor(() =>
      expect((screen.getByLabelText('Seoul 연동 선택') as HTMLInputElement).checked).toBe(false),
    )

    // Now select Tokyo AFTER clearSelectionKey incremented, preview Tokyo, and return via back button
    fireEvent.click(screen.getByLabelText('Tokyo 연동 선택'))
    fireEvent.click(screen.getByText('Tokyo'))
    fireEvent.click(await screen.findByRole('button', { name: /← 폴더 목록으로 돌아가기/ }))
    expect((await screen.findByLabelText('Tokyo 연동 선택') as HTMLInputElement).checked).toBe(true)
  })

  it('sorts albums by updated, captured, Korean name, and photo count with persistence', async () => {
    window.localStorage.removeItem('dasfolio_album_sort')
    vi.spyOn(api, 'listAlbums').mockResolvedValue({
      albums: [
        {
          id: 1,
          name: 'Charlie',
          description: '',
          cover_media_id: null,
          effective_cover_id: null,
          item_count: 50,
          updated_at: '2026-12-28T00:00:00Z',
          latest_captured_at: '2018-05-01T00:00:00Z',
        },
        {
          id: 2,
          name: '하늘 여행',
          description: '',
          cover_media_id: null,
          effective_cover_id: null,
          item_count: 10,
          updated_at: '2026-12-30T00:00:00Z',
          latest_captured_at: '2026-09-10T00:00:00Z',
        },
        {
          id: 3,
          name: '가람 스냅',
          description: '',
          cover_media_id: null,
          effective_cover_id: null,
          item_count: 120,
          updated_at: '2026-12-29T00:00:00Z',
          latest_captured_at: '2022-03-15T00:00:00Z',
        },
      ],
    })

    render(<App />)
    fireEvent.click(screen.getAllByText('앨범')[0])
    await screen.findByText('하늘 여행')

    const readAlbumTitles = () =>
      Array.from(document.querySelectorAll('.grid .font-medium')).map((el) => el.textContent)

    // Default: updated_at descending -> 하늘 여행 (12-30), 가람 스냅 (12-29), Charlie (12-28)
    expect(readAlbumTitles()).toEqual(['하늘 여행', '가람 스냅', 'Charlie'])

    // 최근 촬영일순 -> 하늘 여행 (2026), 가람 스냅 (2022), Charlie (2018)
    fireEvent.click(screen.getByRole('button', { name: '최근 촬영일순' }))
    expect(readAlbumTitles()).toEqual(['하늘 여행', '가람 스냅', 'Charlie'])

    // 이름순 (ㄱㄴㄷ) -> 가람 스냅, 하늘 여행, Charlie
    fireEvent.click(screen.getByRole('button', { name: '이름순 (ㄱㄴㄷ)' }))
    expect(readAlbumTitles()).toEqual(['가람 스냅', '하늘 여행', 'Charlie'])
    expect(window.localStorage.getItem('dasfolio_album_sort')).toBe('name')

    // 사진 많은 순 -> 가람 스냅 (120), Charlie (50), 하늘 여행 (10)
    fireEvent.click(screen.getByRole('button', { name: '사진 많은 순' }))
    expect(readAlbumTitles()).toEqual(['가람 스냅', 'Charlie', '하늘 여행'])
  })

  it('sends only selected media_ids when saving a single selected photo inside a folder', async () => {
    vi.spyOn(api, 'listStorages').mockResolvedValue({
      storages: [
        {
          id: 1,
          name: 'TestDAS',
          volume_uuid: 'VOL-1',
          volume_name: 'TestDAS',
          root_rel_path: '',
          root_abs_path: '/tmp/TestDAS',
          last_mount_path: '/tmp',
          preview_cache_dir: null,
          thumb_location: 'local',
          exclude_patterns: [],
          status: 'online',
          auto_sync_enabled: 0,
          last_seen_at: null,
          last_synced_at: null,
          last_backup_at: null,
          item_count: 2,
          raw_count: 0,
          total_bytes: 2048,
        },
      ],
    })
    vi.spyOn(api, 'listAlbums').mockResolvedValue({
      albums: [
        {
          id: 9,
          name: '가족 베스트',
          description: '',
          cover_media_id: null,
          effective_cover_id: null,
          item_count: 10,
        },
      ],
    })
    vi.spyOn(api, 'queryMedia').mockResolvedValue({
      items: [
        {
          id: 501,
          storage_id: 1,
          storage_status: 'online',
          rel_path: '2025/a.jpg',
          dir_path: '2025',
          filename: 'a.jpg',
          stem: 'a',
          ext: '.jpg',
          media_type: 'photo',
          pair_group_id: null,
          file_size: 1024,
          captured_at: '2025-05-01T10:00:00Z',
          date_source: 'exif',
          capture_year: 2025,
          capture_month: 5,
          capture_day: 1,
          camera_make: null,
          camera_model: null,
          lens_model: null,
          focal_length: null,
          aperture: null,
          shutter_speed: null,
          iso: null,
          width: 1200,
          height: 800,
          duration_sec: null,
          video_codec: null,
          gps_lat: null,
          gps_lon: null,
          gps_source: null,
          gps_confidence: null,
          place_country: null,
          place_admin1: null,
          place_admin2: null,
          place_display: null,
          favorite: 0,
          rating: 0,
          pick_flag: 'none',
          hidden: 0,
          thumb_url: '/api/media/501/thumb',
          preview_url: '/api/media/501/preview',
          original_url: '/api/media/501/original',
          is_online: true,
        },
        {
          id: 502,
          storage_id: 1,
          storage_status: 'online',
          rel_path: '2025/b.jpg',
          dir_path: '2025',
          filename: 'b.jpg',
          stem: 'b',
          ext: '.jpg',
          media_type: 'photo',
          pair_group_id: null,
          file_size: 1024,
          captured_at: '2025-05-01T10:01:00Z',
          date_source: 'exif',
          capture_year: 2025,
          capture_month: 5,
          capture_day: 1,
          camera_make: null,
          camera_model: null,
          lens_model: null,
          focal_length: null,
          aperture: null,
          shutter_speed: null,
          iso: null,
          width: 1200,
          height: 800,
          duration_sec: null,
          video_codec: null,
          gps_lat: null,
          gps_lon: null,
          gps_source: null,
          gps_confidence: null,
          place_country: null,
          place_admin1: null,
          place_admin2: null,
          place_display: null,
          favorite: 0,
          rating: 0,
          pick_flag: 'none',
          hidden: 0,
          thumb_url: '/api/media/502/thumb',
          preview_url: '/api/media/502/preview',
          original_url: '/api/media/502/original',
          is_online: true,
        },
      ],
      total: 2,
      has_more: false,
      next_cursor: null,
    })
    const saveSpy = vi.spyOn(api, 'saveToAlbumFromFilter').mockResolvedValue({
      ok: true,
      album_id: 9,
      album_name: '가족 베스트',
      added_count: 1,
      total_in_album: 11,
    })

    render(<App />)
    await waitFor(() => expect(screen.getByText('2025년')).toBeInTheDocument())
    fireEvent.click(screen.getByText('2025년'))
    await screen.findByAltText('a.jpg')

    // Click checkbox on first photo only (id 501)
    fireEvent.click(screen.getByLabelText('a.jpg 선택'))

    // Bottom bar clearly shows '선택 1장 앨범에 저장' while top bar shows '필터 전체 앨범에 저장'
    // and no redundant quick-add '넣기' button is shown
    expect(screen.getByText('필터 전체 앨범에 저장')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '넣기' })).not.toBeInTheDocument()
    fireEvent.click(await screen.findByText('선택 1장 앨범에 저장'))
    expect(await screen.findByText('선택한 1장 앨범에 저장')).toBeInTheDocument()

    const dialog = screen.getByRole('dialog', { name: '앨범에 저장' })
    fireEvent.click(within(dialog).getByText(/기존 앨범에 추가/))
    fireEvent.click(within(dialog).getByText('가족 베스트'))
    fireEvent.click(within(dialog).getByText('선택 1장 추가'))

    await waitFor(() =>
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'append',
          album_id: 9,
          media_ids: [501],
          filter: undefined,
          folders: [],
          auto_add: false,
          recursive: false,
        }),
      ),
    )
  })

  it('ignores IME composing Enter and blocks concurrent double-Enter when creating an album', async () => {
    let resolveCreate!: (val: { id: number }) => void
    const createSpy = vi.spyOn(api, 'createAlbum').mockImplementation(
      () =>
        new Promise<{ id: number }>((resolve) => {
          resolveCreate = resolve
        }),
    )

    render(<App />)
    fireEvent.click(screen.getAllByText('앨범')[0])

    const input = await screen.findByPlaceholderText('새 앨범 이름')
    fireEvent.change(input, { target: { value: '가족 여행' } })

    // 1) Korean IME composing Enter (keyCode 229 / isComposing) must NOT trigger creation
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229, isComposing: true })
    expect(createSpy).not.toHaveBeenCalled()

    // 2) Two rapid real Enter presses while the first request is still in-flight -> only ONE call
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(createSpy).toHaveBeenCalledWith('가족 여행', '')

    resolveCreate({ id: 42 })
    await waitFor(() => expect(input).toHaveValue(''))
  })

  it('clears previous album photos immediately and shows loading state while switching albums', async () => {
    vi.spyOn(api, 'listStorages').mockResolvedValue({
      storages: [
        {
          id: 1,
          name: 'TestDAS',
          volume_uuid: 'VOL-1',
          volume_name: 'TestDAS',
          root_rel_path: '',
          root_abs_path: '/tmp/TestDAS',
          last_mount_path: '/tmp',
          preview_cache_dir: null,
          thumb_location: 'local',
          exclude_patterns: [],
          status: 'online',
          auto_sync_enabled: 0,
          last_seen_at: null,
          last_synced_at: null,
          last_backup_at: null,
          item_count: 2,
          raw_count: 0,
          total_bytes: 2048,
        },
      ],
    })
    vi.spyOn(api, 'listAlbums').mockResolvedValue({
      albums: [
        { id: 1, name: '앨범 A', description: '', cover_media_id: null, effective_cover_id: null, item_count: 1 },
        { id: 2, name: '앨범 B', description: '', cover_media_id: null, effective_cover_id: null, item_count: 1 },
      ],
    })

    const makeItem = (id: number, filename: string): MediaItem => ({
      id,
      storage_id: 1,
      storage_status: 'online',
      is_online: true,
      rel_path: filename,
      dir_path: '',
      filename,
      stem: filename.replace('.jpg', ''),
      ext: '.jpg',
      media_type: 'photo',
      pair_group_id: null,
      file_size: 1024,
      captured_at: '2025-05-01T10:00:00Z',
      date_source: 'exif',
      capture_year: 2025,
      capture_month: 5,
      capture_day: 1,
      camera_make: null,
      camera_model: null,
      lens_model: null,
      focal_length: null,
      aperture: null,
      shutter_speed: null,
      iso: null,
      width: 1200,
      height: 800,
      duration_sec: null,
      video_codec: null,
      gps_lat: null,
      gps_lon: null,
      gps_source: null,
      gps_confidence: null,
      place_country: null,
      place_admin1: null,
      place_admin2: null,
      place_display: null,
      favorite: 0,
      rating: 0,
      pick_flag: 'none',
      hidden: 0,
      thumb_url: `/api/media/${id}/thumb`,
      preview_url: `/api/media/${id}/preview`,
      original_url: `/api/media/${id}/original`,
    })

    let resolveAlbumB!: (v: Awaited<ReturnType<typeof api.queryMedia>>) => void
    vi.spyOn(api, 'queryMedia').mockImplementation((f) => {
      if (f.album_id === 1) {
        return Promise.resolve({ items: [makeItem(101, 'album_a_photo.jpg')], total: 1, has_more: false, next_cursor: null })
      }
      if (f.album_id === 2) {
        return new Promise((resolve) => {
          resolveAlbumB = resolve
        })
      }
      return Promise.resolve({ items: [], total: 0, has_more: false, next_cursor: null })
    })

    render(<App />)
    fireEvent.click(screen.getAllByText('앨범')[0])
    fireEvent.click(await screen.findByText('앨범 A'))
    expect(await screen.findByAltText('album_a_photo.jpg')).toBeInTheDocument()

    // Switch to Album B -> Album A's photo disappears immediately and loading indicator appears
    fireEvent.click(screen.getAllByText('앨범')[0])
    fireEvent.click(await screen.findByText('앨범 B'))
    expect(screen.queryByAltText('album_a_photo.jpg')).not.toBeInTheDocument()
    expect(await screen.findByText("'앨범 B' 앨범 사진을 불러오는 중…")).toBeInTheDocument()

    // Once Album B resolves -> Album B's photo appears and loading state disappears
    resolveAlbumB({ items: [makeItem(202, 'album_b_photo.jpg')], total: 1, has_more: false, next_cursor: null })
    expect(await screen.findByAltText('album_b_photo.jpg')).toBeInTheDocument()
    expect(screen.queryByText("'앨범 B' 앨범 사진을 불러오는 중…")).not.toBeInTheDocument()
  })

  it('supports returning via ← 앨범 목록 button and renaming an album from both card and album view', async () => {
    let albumList = [
      { id: 1, name: '여름 여행', description: '', cover_media_id: null, effective_cover_id: null, item_count: 5 },
    ]
    vi.spyOn(api, 'listAlbums').mockImplementation(async () => ({ albums: albumList }))
    const updateSpy = vi.spyOn(api, 'updateAlbum').mockImplementation(async (id, payload) => {
      albumList = albumList.map((a) => (a.id === id && payload.name ? { ...a, name: payload.name } : a))
      return { ok: true }
    })
    vi.spyOn(api, 'queryMedia').mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null })

    render(<App />)
    fireEvent.click(screen.getAllByText('앨범')[0])
    expect(await screen.findByText('여름 여행')).toBeInTheDocument()

    // 1) Rename from album card
    fireEvent.click(screen.getByRole('button', { name: '여름 여행 이름 변경' }))
    const cardInput = screen.getByLabelText('여름 여행 새 이름')
    fireEvent.change(cardInput, { target: { value: '2025 제주 여행' } })
    fireEvent.keyDown(cardInput, { key: 'Enter', keyCode: 13 })
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(1, { name: '2025 제주 여행' }))
    expect(await screen.findByText('2025 제주 여행')).toBeInTheDocument()

    // 2) Enter album -> rename inside album header bar -> return via ← 앨범 목록
    fireEvent.click(screen.getByText('2025 제주 여행'))
    expect(await screen.findByRole('button', { name: '← 앨범 목록' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '현재 앨범 이름 변경' }))
    const headerInput = screen.getByLabelText('새 앨범 이름 입력')
    fireEvent.change(headerInput, { target: { value: '제주 최종본' } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(1, { name: '제주 최종본' }))
    expect(await screen.findByText('앨범: 제주 최종본')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '← 앨범 목록' }))
    expect(await screen.findByText('제주 최종본')).toBeInTheDocument()
  })

  it('tracks navigation history stack with back/forward buttons, Cmd+[ / Cmd+] shortcuts, and branch reset', async () => {
    vi.spyOn(api, 'listAlbums').mockResolvedValue({
      albums: [
        { id: 1, name: '여름 여행', description: '', cover_media_id: null, effective_cover_id: null, item_count: 5 },
      ],
    })
    vi.spyOn(api, 'queryMedia').mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null })

    render(<App />)

    const backBtn = screen.getByRole('button', { name: '뒤로 가기' })
    const fwdBtn = screen.getByRole('button', { name: '앞으로 가기' })
    expect(backBtn).toBeDisabled()
    expect(fwdBtn).toBeDisabled()

    // Navigate: dashboard -> albums -> album #1
    fireEvent.click(screen.getAllByText('앨범')[0])
    expect(await screen.findByText('여름 여행')).toBeInTheDocument()
    await waitFor(() => expect(backBtn).toBeEnabled())
    expect(backBtn.getAttribute('title')).toMatch(/^뒤로: 대시보드/)

    fireEvent.click(screen.getByText('여름 여행'))
    expect(await screen.findByText('앨범: 여름 여행')).toBeInTheDocument()
    await waitFor(() => expect(backBtn.getAttribute('title')).toMatch(/^뒤로: 앨범/))

    // Cmd+[ is ignored while a dialog modal is open
    const fakeDialog = document.createElement('div')
    fakeDialog.setAttribute('role', 'dialog')
    document.body.appendChild(fakeDialog)
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', metaKey: true })
    expect(screen.getByText('앨범: 여름 여행')).toBeInTheDocument()
    document.body.removeChild(fakeDialog)

    // Click Back button -> returns to albums list, Forward button becomes enabled
    const historyBackSpy = vi.spyOn(window.history, 'back')
    fireEvent.click(backBtn)
    expect(await screen.findByText('여름 여행')).toBeInTheDocument()
    await waitFor(() => {
      expect(fwdBtn).toBeEnabled()
      expect(fwdBtn.getAttribute('title')).toMatch(/^앞으로: 앨범: 여름 여행/)
    })

    // Press Cmd+] -> moves forward back into album #1
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', metaKey: true })
    expect(await screen.findByText('앨범: 여름 여행')).toBeInTheDocument()
    await waitFor(() => expect(fwdBtn).toBeDisabled())

    // Cmd+ArrowLeft inside an editable input must NOT hijack line-start cursor movement
    const searchInput = screen.getByPlaceholderText(/검색 \(#태그/)
    fireEvent.keyDown(searchInput, { key: 'ArrowLeft', metaKey: true })
    expect(screen.getByText('앨범: 여름 여행')).toBeInTheDocument()

    // Cmd+ArrowLeft outside inputs navigates back, Cmd+ArrowRight navigates forward
    fireEvent.keyDown(window, { key: 'ArrowLeft', metaKey: true })
    expect(await screen.findByText('여름 여행')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'ArrowRight', metaKey: true })
    expect(await screen.findByText('앨범: 여름 여행')).toBeInTheDocument()

    // Rapid double Cmd+[ -> both steps invoke window.history.back() in lockstep
    historyBackSpy.mockClear()
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', metaKey: true })
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', metaKey: true })
    expect(historyBackSpy).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(backBtn).toBeDisabled())
    expect(fwdBtn).toBeEnabled()
    expect(fwdBtn.getAttribute('title')).toMatch(/^앞으로: 앨범/)

    // Branch to '설정' -> clears forward history stack
    fireEvent.click(screen.getAllByText('설정')[0])
    await waitFor(() => {
      expect(backBtn).toBeEnabled()
      expect(backBtn.getAttribute('title')).toMatch(/^뒤로: 대시보드/)
      expect(fwdBtn).toBeDisabled()
    })
  })
})
