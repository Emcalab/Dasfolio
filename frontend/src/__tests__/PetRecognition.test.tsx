import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { PeopleAIView } from '../components/PeopleAIView'
import { SettingsView } from '../components/SettingsView'
import { api } from '../api'
import type { AIReadiness, AIWorkerStatus, SettingsPayload } from '../types'

const baseReadiness: AIReadiness = {
  face: {
    model_id: 'buffalo_l',
    installed: true,
    disk_bytes: 281_000_000,
    op_state: 'idle',
    target_model_id: null,
    message: null,
    ready: true,
  },
  scene: {
    model_id: 'google/siglip2-base-patch16-256',
    installed: true,
    disk_bytes: 1_500_000_000,
    op_state: 'idle',
    target_model_id: null,
    message: null,
    ready: true,
  },
  pet: {
    model_id: 'facebook/dinov2-with-registers-base',
    installed: true,
    disk_bytes: 345_000_000,
    op_state: 'idle',
    target_model_id: null,
    message: null,
    ready: true,
  },
  any_ready: true,
  all_ready: true,
  any_busy: false,
}

const baseAIStatus: AIWorkerStatus = {
  state: 'idle',
  mode: 'both',
  stage_label: '대기 중',
  total: 0,
  processed: 0,
  failed: 0,
  faces_found: 0,
  pets_found: 0,
  tags_added: 0,
  percent: 0,
  items_per_sec: 0,
  eta_seconds: null,
  current_file: null,
  message: null,
  total_eligible: 100,
  face_done_count: 100,
  scene_done_count: 100,
  pet_done_count: 100,
  total_faces: 10,
  named_people_count: 1,
  total_pets: 5,
  named_pets_count: 2,
  needs_review_count: 0,
  readiness: baseReadiness,
}

describe('Pet Recognition & Individual Re-ID UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    window.sessionStorage.clear()
    window.localStorage.clear()
  })

  it('filters PeopleAIView by person vs pet and restricts merge targets to matching species', async () => {
    vi.spyOn(api, 'listPeople').mockResolvedValue({
      people: [
        {
          id: 1,
          name: '철수',
          entity_type: 'person',
          cover_face_id: 10,
          crop_url: '/api/ai/faces/10/crop',
          photo_count: 20,
          review_count: 0,
          prototype_count: 2,
        },
        {
          id: 2,
          name: '나비',
          entity_type: 'cat',
          cover_face_id: 11,
          crop_url: '/api/ai/faces/11/crop',
          photo_count: 15,
          review_count: 0,
          prototype_count: 1,
        },
        {
          id: 3,
          name: '초코',
          entity_type: 'dog',
          cover_face_id: 12,
          crop_url: '/api/ai/faces/12/crop',
          photo_count: 8,
          review_count: 0,
          prototype_count: 1,
        },
      ],
    })
    const propSpy = vi.spyOn(api, 'getFaceProposals').mockResolvedValue({
      proposals: [],
      total: 0,
    })
    vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })

    render(
      <PeopleAIView
        aiStatus={baseAIStatus}
        aiReadiness={baseReadiness}
        petEnabled={true}
        storages={[]}
        onRefreshAI={vi.fn()}
        onOpenInstallProgress={vi.fn()}
        onJumpToPerson={vi.fn()}
        onOpenPhoto={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    expect(await screen.findByText('철수')).toBeTruthy()
    expect(screen.getByText('나비')).toBeTruthy()
    expect(screen.getByText('초코')).toBeTruthy()

    // Selecting cat '나비' as merge source must exclude human '철수' while allowing dog '초코' (pet species correction)
    const srcSelect = screen.getByRole('combobox', { name: '합칠 인물' })
    const tgtSelect = screen.getByRole('combobox', { name: '대상 인물' })
    fireEvent.change(srcSelect, { target: { value: '2' } })
    const targetOptionLabels = Array.from(tgtSelect.querySelectorAll('option')).map((o) => o.textContent || '')
    expect(targetOptionLabels.some((t) => t.includes('철수'))).toBe(false)
    expect(targetOptionLabels.some((t) => t.includes('초코'))).toBe(true)

    // Switch filter pill to '🐾 반려동물'
    fireEvent.click(screen.getByRole('button', { name: '🐾 반려동물' }))
    await waitFor(() => {
      expect(screen.queryByText('철수')).toBeNull()
      expect(screen.getByText('나비')).toBeTruthy()
      expect(screen.getByText('초코')).toBeTruthy()
    })
    // Pet cards must NOT render the human-only '1인' / '그룹' toggle button
    expect(screen.queryByRole('button', { name: /1인|그룹/ })).toBeNull()
    expect(propSpy).toHaveBeenCalledWith(0.56, 100, 0, 'pet')
  })

  it('toggles Cat/Dog opt-in settings in SettingsView and saves pet preferences', async () => {
    const settingsPayload: SettingsPayload = {
      is_local_client: true,
      bootstrap: {
        db_path: '/tmp/dasfolio.db',
        local_thumb_dir: '/tmp/thumbs',
        local_preview_dir: '/tmp/previews',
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
        geo_model_id: 'VicenteVivanco/geoclip-geolocation',
        pet_model_id: 'facebook/dinov2-with-registers-base',
        ai_feature_tags_enabled: true,
        ai_feature_confidence_threshold: 0.78,
        ai_geoclip_enabled: false,
        ai_geoclip_confidence_threshold: 0.85,
        face_reid_auto_threshold: 0.65,
        face_reid_review_threshold: 0.45,
        face_reid_margin_threshold: 0.08,
        pet_detect_cat: false,
        pet_detect_dog: false,
        pet_min_det_confidence: 0.72,
        pet_min_box_ratio: 0.08,
        pet_auto_confirm_enabled: false,
        pet_reid_auto_threshold: 0.84,
        pet_reid_review_threshold: 0.66,
        pet_reid_margin_threshold: 0.08,
        finder_integration_enabled: true,
      },
      stats: {
        db_size_bytes: 1024,
        local_thumb_size_bytes: 1024,
        local_preview_size_bytes: 0,
        mounted_volumes: [],
        binaries: { exiftool: '/opt/homebrew/bin/exiftool', ffmpeg: null, ffprobe: null },
      },
    }

    vi.spyOn(api, 'listBackups').mockResolvedValue({ backups: [] })
    vi.spyOn(api, 'listAIModels').mockResolvedValue({
      active: {
        face_model_id: 'buffalo_l',
        scene_model_id: 'google/siglip2-base-patch16-256',
        geo_model_id: 'VicenteVivanco/geoclip-geolocation',
        pet_model_id: 'facebook/dinov2-with-registers-base',
      },
      readiness: baseReadiness,
      affected_counts: { face: 0, scene: 0, geo: 0, pet: 0 },
      face_models: [],
      scene_models: [],
      geo_models: [],
      pet_models: [],
    })
    const patchSpy = vi.spyOn(api, 'patchRuntimeSettings').mockResolvedValue({
      runtime: { ...settingsPayload.runtime, pet_detect_cat: true },
      reid: null,
    })

    render(
      <SettingsView
        settings={settingsPayload}
        storages={[]}
        onReloadAll={vi.fn()}
        onOpenInstallProgress={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    // Navigate to AI settings section
    fireEvent.click(await screen.findByText('로컬 AI 모델 · 임계값'))
    const catCheckbox = await screen.findByLabelText(/고양이 \(Cat\)/)
    expect((catCheckbox as HTMLInputElement).checked).toBe(false)
    fireEvent.click(catCheckbox)
    expect((catCheckbox as HTMLInputElement).checked).toBe(true)

    // Advanced pet filter controls appear only once at least one species is checked
    expect(await screen.findByText(/원거리 길고양이\/배경 제외/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '설정 저장' }))
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          pet_detect_cat: true,
          pet_detect_dog: false,
        }),
      )
    })
    // Critical #1 guard: SettingsView must strip *_model_id from PATCH /api/settings/runtime
    const sentPayload = patchSpy.mock.calls[0][0] as Record<string, unknown>
    expect('pet_model_id' in sentPayload).toBe(false)
    expect('face_model_id' in sentPayload).toBe(false)
    expect('scene_model_id' in sentPayload).toBe(false)
    expect('geo_model_id' in sentPayload).toBe(false)
  })

  it('filters PersonPrototypesModal reassignment targets strictly to matching species', async () => {
    const { PersonPrototypesModal } = await import('../components/PersonPrototypesModal')
    vi.spyOn(api, 'getPersonPrototypes').mockResolvedValue({
      person: { id: 2, name: '나비', entity_type: 'cat', is_group: false, cover_face_id: 21 },
      total: 1,
      outlier_count: 0,
      prototypes: [
        {
          face_id: 21,
          media_id: 100,
          crop_url: '/api/ai/faces/21/crop',
          filename: 'cat.jpg',
          capture_year: 2026,
          captured_at: '2026-01-01',
          is_cover: true,
          sim_to_centroid: 0.91,
          nearest_sim: 0.92,
          is_outlier: false,
          suggested_person_id: null,
          suggested_person_name: null,
          suggested_person_sim: null,
        },
      ],
    })

    render(
      <PersonPrototypesModal
        personId={2}
        allPeople={[
          { id: 1, name: '철수', entity_type: 'person', cover_face_id: 10, crop_url: null, photo_count: 5, review_count: 0, prototype_count: 1 },
          { id: 2, name: '나비', entity_type: 'cat', cover_face_id: 21, crop_url: null, photo_count: 5, review_count: 0, prototype_count: 1 },
          { id: 3, name: '치즈', entity_type: 'cat', cover_face_id: 31, crop_url: null, photo_count: 3, review_count: 0, prototype_count: 1 },
          { id: 4, name: '초코', entity_type: 'dog', cover_face_id: 41, crop_url: null, photo_count: 4, review_count: 0, prototype_count: 1 },
        ]}
        reidRunning={false}
        onClose={vi.fn()}
        onOpenPhoto={vi.fn()}
        onChanged={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    await screen.findByText('cat.jpg')
    const select = screen.getByRole('combobox')
    const opts = Array.from(select.querySelectorAll('option')).map((o) => o.textContent || '')
    expect(opts.some((t) => t.includes('치즈'))).toBe(true)
    expect(opts.some((t) => t.includes('철수'))).toBe(false)
    expect(opts.some((t) => t.includes('초코'))).toBe(true)
  })

  it('shows pet detection badge in DetailModal and isolates autocomplete to matching species', async () => {
    const { DetailModal } = await import('../components/DetailModal')
    vi.spyOn(api, 'getMediaDetail').mockResolvedValue({
      id: 77,
      storage_id: 1,
      storage_name: 'DAS',
      storage_status: 'online',
      is_online: true,
      rel_path: 'cat.jpg',
      dir_path: '',
      filename: 'cat.jpg',
      stem: 'cat',
      ext: '.jpg',
      media_type: 'photo',
      pair_group_id: null,
      file_size: 2048,
      captured_at: '2026-01-01T00:00:00Z',
      date_source: 'exif',
      capture_year: 2026,
      capture_month: 1,
      capture_day: 1,
      width: 1200,
      height: 800,
      duration_sec: null,
      video_codec: null,
      camera_make: null,
      camera_model: null,
      lens_model: null,
      focal_length: null,
      aperture: null,
      shutter_speed: null,
      iso: null,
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
      thumb_url: '/api/media/77/thumb',
      preview_url: '/api/media/77/preview',
      original_url: '/api/media/77/original',
      tags: [],
      albums: [],
      faces: [
        {
          id: 501,
          entity_type: 'cat',
          bbox_x: 0.2,
          bbox_y: 0.2,
          bbox_w: 0.3,
          bbox_h: 0.3,
          crop_source: 'pet_head',
          has_landmarks: 1,
          det_score: 0.96,
          blur_score: 42,
          pose_yaw: null,
          quality_pass: 1,
          person_id: null,
          person_name: null,
          match_state: 'unassigned',
          match_score: null,
          margin_score: null,
          crop_url: '/api/ai/faces/501/crop',
        },
      ],
    })
    vi.spyOn(api, 'listPeople').mockResolvedValue({
      people: [
        { id: 1, name: '초철수', entity_type: 'person', cover_face_id: 10, crop_url: null, photo_count: 5, review_count: 0, prototype_count: 1 },
        { id: 2, name: '초치즈냥', entity_type: 'cat', cover_face_id: 20, crop_url: null, photo_count: 5, review_count: 0, prototype_count: 1 },
        { id: 3, name: '초코견', entity_type: 'dog', cover_face_id: 30, crop_url: null, photo_count: 5, review_count: 0, prototype_count: 1 },
      ],
    })
    vi.spyOn(api, 'listAlbums').mockResolvedValue({ albums: [] })

    render(
      <DetailModal
        mediaId={77}
        onClose={vi.fn()}
        onNavigate={vi.fn()}
        onSelectId={vi.fn()}
        onUpdated={vi.fn()}
        onNotify={vi.fn()}
        isLocalClient={true}
      />,
    )

    const catPill = await screen.findByText(/고양이 미지정/)
    fireEvent.click(catPill)

    const input = await screen.findByPlaceholderText(/고양이 이름/)
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '초' } })

    expect(await screen.findByText(/초치즈냥/)).toBeTruthy()
    expect(screen.getByText(/초코견/)).toBeTruthy()
    expect(screen.queryByText(/초철수/)).toBeNull()
  })

  it('displays pet DINOv2 model download card in AIInstallProgressModal', async () => {
    const { AIInstallProgressModal } = await import('../components/AIInstallProgressModal')
    const petBusyReadiness: AIReadiness = {
      ...baseReadiness,
      pet: {
        model_id: 'facebook/dinov2-with-registers-base',
        installed: false,
        disk_bytes: 0,
        op_state: 'installing',
        target_model_id: 'facebook/dinov2-with-registers-base',
        message: 'DINOv2 다운로드 중...',
        ready: false,
        percent: 42,
      },
      any_busy: true,
    }

    render(
      <AIInstallProgressModal
        open={true}
        readiness={petBusyReadiness}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )

    expect(await screen.findByText(/반려동물 개체 Re-ID \(DINOv2\)/)).toBeTruthy()
    expect(screen.getByText(/facebook\/dinov2-with-registers-base/)).toBeTruthy()
  })

  it('synchronously clears stale human review items when switching entityFilter to pet', async () => {
    vi.spyOn(api, 'listPeople').mockResolvedValue({
      people: [
        { id: 1, name: '철수', entity_type: 'person', cover_face_id: 10, crop_url: null, photo_count: 5, review_count: 1, prototype_count: 1 },
        { id: 2, name: '나비', entity_type: 'cat', cover_face_id: 11, crop_url: null, photo_count: 3, review_count: 0, prototype_count: 1 },
      ],
    })
    vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [], total: 0 })
    let resolvePetReview!: (val: { items: [] }) => void
    vi.spyOn(api, 'getFaceReviewQueue').mockImplementation((et?: string) => {
      if (et === 'pet') {
        return new Promise((resolve) => {
          resolvePetReview = resolve
        })
      }
      return Promise.resolve({
        items: [
          {
            face_id: 901,
            media_id: 10,
            person_id: 1,
            entity_type: 'person',
            person_name: '철수',
            match_score: 0.61,
            margin_score: 0.1,
            det_score: 0.95,
            quality_pass: 1,
            captured_at: '2026-01-01',
            filename: 'human.jpg',
            face_crop_url: '/api/ai/faces/901/crop',
            person_crop_url: '/api/ai/faces/10/crop',
          },
        ],
      })
    })

    render(
      <PeopleAIView
        aiStatus={{ ...baseAIStatus, needs_review_count: 1 }}
        aiReadiness={baseReadiness}
        petEnabled={true}
        storages={[]}
        onRefreshAI={vi.fn()}
        onOpenInstallProgress={vi.fn()}
        onJumpToPerson={vi.fn()}
        onOpenPhoto={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: /확인 필요/ }))
    expect(await screen.findByText('human.jpg')).toBeTruthy()

    // Switch to '🐾 반려동물' while pet review request is still pending -> stale human review row MUST vanish immediately!
    fireEvent.click(screen.getByRole('button', { name: '🐾 반려동물' }))
    expect(screen.queryByText('human.jpg')).toBeNull()

    resolvePetReview({ items: [] })
    await waitFor(() => {
      expect(screen.queryByText('human.jpg')).toBeNull()
    })
  })

  it('shows inline cross-species duplicate warning and backend 409 error inside proposal card', async () => {
    vi.spyOn(api, 'listPeople').mockResolvedValue({
      people: [
        { id: 8, name: '용이', entity_type: 'person', cover_face_id: 10, crop_url: null, photo_count: 117, review_count: 0, prototype_count: 1 },
      ],
    })
    vi.spyOn(api, 'getFaceProposals').mockResolvedValue({
      total: 1,
      proposals: [
        {
          cluster_id: 'c_230221',
          entity_type: 'cat',
          representative_face_id: 230221,
          representative_media_id: 500,
          crop_url: '/api/ai/faces/230221/crop',
          count: 168,
          face_ids: [230221],
          media_ids: [500],
          quality_score: 0.94,
          samples: [{ face_id: 230221, media_id: 500, crop_url: '/api/ai/faces/230221/crop', det_score: 0.94 }],
        },
      ],
    })
    vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
    const conflictMsg =
      "'용이' 이름은 이미 사람으로 등록되어 있습니다. 다른 이름을 입력하거나, 등록된 인물 탭에서 기존 '용이' 항목의 이름을 변경·삭제한 뒤 다시 지정해 주세요."
    vi.spyOn(api, 'labelFace').mockRejectedValue(new Error(conflictMsg))

    render(
      <PeopleAIView
        aiStatus={baseAIStatus}
        aiReadiness={baseReadiness}
        petEnabled={true}
        storages={[]}
        onRefreshAI={vi.fn()}
        onOpenInstallProgress={vi.fn()}
        onJumpToPerson={vi.fn()}
        onOpenPhoto={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: /대표 얼굴 제안/ }))
    const input = await screen.findByPlaceholderText('고양이 이름 입력')
    fireEvent.change(input, { target: { value: '용이' } })

    // Proactive inline cross-species warning appears immediately (including macOS NFD Korean input)
    fireEvent.change(input, { target: { value: '용이'.normalize('NFD') } })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('사람')
    expect(alert.textContent).toContain('117장')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe(alert.id)
    expect(screen.getByRole('button', { name: /등록된 목록으로 이동/ })).toBeTruthy()

    // Submitting still surfaces the backend 409 inline error inside the card
    fireEvent.click(screen.getByRole('button', { name: /지정 & Re-ID/ }))
    await waitFor(() => {
      const errAlert = screen.getByRole('alert')
      expect(errAlert.textContent).toContain('이미 사람으로 등록되어 있습니다')
      expect(input.getAttribute('aria-describedby')).toBe(errAlert.id)
    })

    // Editing the input clears the inline error immediately; repeated internal spaces do not false-conflict
    fireEvent.change(input, { target: { value: '용  이' } })
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  it('shows inline cross-species warning and backend 409 error in DetailModal pet face editor', async () => {
    const { DetailModal } = await import('../components/DetailModal')
    vi.spyOn(api, 'getMediaDetail').mockResolvedValue({
      id: 78,
      storage_id: 1,
      storage_name: 'DAS',
      storage_status: 'online',
      is_online: true,
      rel_path: 'cat.jpg',
      dir_path: '',
      filename: 'cat.jpg',
      stem: 'cat',
      ext: '.jpg',
      media_type: 'photo',
      pair_group_id: null,
      file_size: 2048,
      captured_at: '2026-05-01T10:00:00Z',
      date_source: 'exif',
      capture_year: 2026,
      capture_month: 5,
      capture_day: 1,
      width: 1200,
      height: 800,
      duration_sec: null,
      video_codec: null,
      camera_make: null,
      camera_model: null,
      lens_model: null,
      focal_length: null,
      aperture: null,
      shutter_speed: null,
      iso: null,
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
      thumb_url: '/api/media/78/thumb',
      preview_url: '/api/media/78/preview',
      original_url: '/api/media/78/original',
      tags: [],
      albums: [],
      faces: [
        {
          id: 502,
          entity_type: 'cat',
          bbox_x: 0.2,
          bbox_y: 0.2,
          bbox_w: 0.3,
          bbox_h: 0.3,
          crop_source: 'pet_head',
          has_landmarks: 1,
          det_score: 0.96,
          blur_score: 42,
          pose_yaw: null,
          quality_pass: 1,
          person_id: null,
          person_name: null,
          match_state: 'unassigned',
          match_score: null,
          margin_score: null,
          crop_url: '/api/ai/faces/502/crop',
        },
      ],
    })
    vi.spyOn(api, 'listPeople').mockResolvedValue({
      people: [
        { id: 8, name: '용이', entity_type: 'person', cover_face_id: 10, crop_url: null, photo_count: 117, review_count: 0, prototype_count: 1 },
      ],
    })
    vi.spyOn(api, 'listAlbums').mockResolvedValue({ albums: [] })
    vi.spyOn(api, 'labelFace').mockRejectedValue(
      new Error("'용이' 이름은 이미 사람으로 등록되어 있습니다."),
    )

    render(
      <DetailModal
        mediaId={78}
        onClose={vi.fn()}
        onNavigate={vi.fn()}
        onSelectId={vi.fn()}
        onUpdated={vi.fn()}
        onNotify={vi.fn()}
        isLocalClient={true}
      />,
    )

    fireEvent.click(await screen.findByText(/고양이 미지정/))
    const input = await screen.findByPlaceholderText(/고양이 이름/)
    fireEvent.change(input, { target: { value: '용이' } })

    expect((await screen.findByRole('alert')).textContent).toContain('사람(117장)')

    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => {
      const errAlert = screen.getByRole('alert')
      expect(errAlert.textContent).toContain('이미 사람으로 등록되어 있습니다')
      expect(input.getAttribute('aria-describedby')).toBe(errAlert.id)
    })

    fireEvent.change(input, { target: { value: '용이냥' } })
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  it('allows linking a Vision-misclassified dog proposal to an existing registered cat with species correction notice and cluster_face_ids', async () => {
    vi.spyOn(api, 'listPeople').mockResolvedValue({
      people: [
        { id: 1, name: '철수', entity_type: 'person', cover_face_id: 10, crop_url: null, photo_count: 50, review_count: 0, prototype_count: 1 },
        { id: 97, name: '용이', entity_type: 'cat', cover_face_id: 230221, crop_url: null, photo_count: 113, review_count: 259, prototype_count: 1 },
      ],
    })
    vi.spyOn(api, 'getFaceProposals').mockResolvedValue({
      total: 1,
      proposals: [
        {
          cluster_id: 'c_230693',
          entity_type: 'dog',
          representative_face_id: 230693,
          representative_media_id: 600,
          crop_url: '/api/ai/faces/230693/crop',
          count: 14,
          face_ids: [230693, 230694, 230695],
          media_ids: [600, 601, 602],
          quality_score: 0.93,
          samples: [{ face_id: 230693, media_id: 600, crop_url: '/api/ai/faces/230693/crop', det_score: 0.93 }],
        },
      ],
    })
    vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
    const labelSpy = vi.spyOn(api, 'labelFace').mockResolvedValue({
      ok: true,
      person_id: 97,
      person_name: '용이',
      entity_type: 'cat',
      corrected_cluster_count: 2,
      reid: null,
    })

    render(
      <PeopleAIView
        aiStatus={baseAIStatus}
        aiReadiness={baseReadiness}
        petEnabled={true}
        storages={[]}
        onRefreshAI={vi.fn()}
        onOpenInstallProgress={vi.fn()}
        onJumpToPerson={vi.fn()}
        onOpenPhoto={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: /대표 얼굴 제안/ }))

    // Dropdown MUST still render registered cats even when 0 dogs exist, while excluding humans
    const select = (await screen.findByDisplayValue('또는 기존 반려동물 대표 사진으로 추가...')) as HTMLSelectElement
    const optionTexts = Array.from(select.options).map((o) => o.textContent || '')
    expect(optionTexts.some((t) => t.includes('용이'))).toBe(true)
    expect(optionTexts.some((t) => t.includes('철수'))).toBe(false)

    // Selecting '용이' shows automatic species correction hint with cluster count (no red/amber conflict alert!)
    fireEvent.change(select, { target: { value: '97' } })
    const corrHint = await screen.findByText(/이 묶음 14건이/)
    expect(corrHint.textContent).toContain('강아지 →')
    expect(screen.queryByRole('alert')).toBeNull()

    // Submitting passes person_id=97 and cluster_face_ids for clean species correction
    fireEvent.click(screen.getByRole('button', { name: /지정 & Re-ID/ }))
    await waitFor(() => {
      expect(labelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          face_id: 230693,
          person_id: 97,
          cluster_face_ids: [230693, 230694, 230695],
        }),
      )
    })
  })
})
