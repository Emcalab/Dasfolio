import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DetailModal } from '../components/DetailModal'
import { api } from '../api'
import { formatCountdownKo, reidLabel } from '../../../packages/shared/faceQueue'
import type { FaceDetection, MediaItem } from '../types'

const AI_GEO_MEDIA: MediaItem = {
  id: 77,
  storage_id: 1,
  storage_name: 'Old Archive',
  storage_status: 'online',
  is_online: true,
  rel_path: 'scan/old_tokyo.jpg',
  dir_path: 'scan',
  filename: 'old_tokyo.jpg',
  stem: 'old_tokyo',
  ext: '.jpg',
  media_type: 'photo',
  pair_group_id: null,
  file_size: 2048000,
  captured_at: null,
  date_source: null,
  capture_year: null,
  capture_month: null,
  capture_day: null,
  camera_make: null,
  camera_model: null,
  lens_model: null,
  focal_length: null,
  aperture: null,
  shutter_speed: null,
  iso: null,
  width: 2400,
  height: 1600,
  duration_sec: null,
  video_codec: null,
  gps_lat: 35.6762,
  gps_lon: 139.6503,
  gps_source: 'ai_estimated',
  gps_confidence: 0.88,
  place_country: '일본',
  place_admin1: '도쿄도',
  place_admin2: '도쿄',
  place_display: '일본 도쿄도 도쿄',
  favorite: 0,
  rating: 0,
  pick_flag: 'none',
  hidden: 0,
  thumb_url: '/api/media/77/thumb',
  preview_url: '/api/media/77/preview',
  original_url: '/api/media/77/original',
  tags: [
    { id: 10, name: '일본', category: 'place', source: 'ai_estimated', confidence: 0.88 },
    { id: 11, name: '도쿄도', category: 'place', source: 'ai_estimated', confidence: 0.88 },
  ],
  albums: [{ id: 3, name: '일본 여행' }],
  faces: [],
}

describe('DetailModal AI-estimated location metadata', () => {
  it('displays AI-estimated location badge, GPS metadata source/confidence, AI place tags, and allows dismissal', async () => {
    const getDetailSpy = vi
      .spyOn(api, 'getMediaDetail')
      .mockResolvedValueOnce(AI_GEO_MEDIA)
      .mockResolvedValueOnce({ ...AI_GEO_MEDIA, albums: [{ id: 3, name: '일본 여행', is_cover: true }] })
      .mockResolvedValueOnce({ ...AI_GEO_MEDIA, albums: [] })
      .mockResolvedValueOnce({
        ...AI_GEO_MEDIA,
        gps_lat: null,
        gps_lon: null,
        gps_source: null,
        gps_confidence: null,
        place_display: null,
        tags: [],
      })
    const dismissSpy = vi
      .spyOn(api, 'dismissAILocation')
      .mockResolvedValue({ ok: true, media_id: 77 })
    const updateAlbumSpy = vi.spyOn(api, 'updateAlbum').mockResolvedValue({ ok: true })
    const batchSpy = vi.spyOn(api, 'batchMedia').mockResolvedValue({ updated: 1 })
    const onUpdated = vi.fn()
    const onNotify = vi.fn()

    render(
      <DetailModal
        mediaId={77}
        onClose={vi.fn()}
        onNavigate={vi.fn()}
        onSelectId={vi.fn()}
        onUpdated={onUpdated}
        onNotify={onNotify}
        isLocalClient={true}
      />,
    )

    // Metadata shows AI-estimated badge, GeoCLIP source, confidence, and coordinates
    await waitFor(() => expect(screen.getByText('일본 도쿄도 도쿄')).toBeInTheDocument())
    expect(screen.getByText(/AI 추정 · 88%/)).toBeInTheDocument()
    expect(screen.getByText('GeoCLIP AI 추정 (신뢰도 88%)')).toBeInTheDocument()
    expect(screen.getByText('35.6762, 139.6503')).toBeInTheDocument()

    // Tags also indicate AI추정
    expect(screen.getAllByText('AI추정').length).toBe(2)

    // Zoom controls work (100% -> + -> 150%, Z -> 250%, 맞춤 -> 100%)
    expect(screen.getByText('100%')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('확대'))
    expect(screen.getByText('150%')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('화면 맞춤'))
    expect(screen.getByText('100%')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'z' })
    expect(screen.getByText('250%')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'z' })
    expect(screen.getByText('100%')).toBeInTheDocument()

    // Pin as album cover (best shot) then remove from album in inspector
    expect(screen.getByText('일본 여행')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('일본 여행 대표 사진 지정'))
    await waitFor(() =>
      expect(updateAlbumSpy).toHaveBeenCalledWith(3, { cover_media_id: 77 }),
    )
    expect(await screen.findByLabelText('일본 여행 대표 사진 해제')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('일본 여행 앨범에서 빼기'))
    await waitFor(() =>
      expect(batchSpy).toHaveBeenCalledWith({ media_ids: [77], remove_album_id: 3 }),
    )

    // Click dismiss button
    fireEvent.click(screen.getByText('AI 위치 삭제'))
    await waitFor(() => expect(dismissSpy).toHaveBeenCalledWith(77))
    expect(getDetailSpy).toHaveBeenCalledTimes(4)
    expect(onUpdated).toHaveBeenCalledTimes(3)
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('AI 추정 위치를 삭제했습니다'))

    vi.restoreAllMocks()
  })
})

it('keeps the stack selectable and locks face saving until a rejected request settles', async () => {
  vi.spyOn(api, 'getPhotoStack').mockResolvedValue([
    { id: 77, filename: 'source.jpg', kind: 'original' },
    { id: 78, filename: 'variant.jpg', kind: 'similar' },
  ])
  vi.spyOn(api, 'getMediaDetail').mockResolvedValue({
    ...AI_GEO_MEDIA, faces: [{
      id: 10, bbox_x: 0, bbox_y: 0, bbox_w: 0.2, bbox_h: 0.2, det_score: 1,
      quality_pass: 1, blur_score: null, pose_yaw: null, person_id: null,
      person_name: null, match_state: 'unassigned', match_score: null,
      margin_score: null, crop_url: '/crop',
    }],
  })
  let reject!: (e: Error) => void
  const label = vi.spyOn(api, 'labelFace').mockImplementation(() => new Promise((_, fail) => { reject = fail }))
  const select = vi.fn()
  const notify = vi.fn()
  render(<DetailModal mediaId={77} onClose={vi.fn()} onNavigate={vi.fn()} onSelectId={select}
    onUpdated={vi.fn()} onNotify={notify} isLocalClient />)
  fireEvent.click(await screen.findByAltText('variant.jpg'))
  expect(select).toHaveBeenCalledWith(78)
  fireEvent.click(screen.getByAltText('얼굴'))
  const input = screen.getByPlaceholderText('인물 이름 입력...')
  fireEvent.change(input, { target: { value: 'test' } })
  fireEvent.click(screen.getByText('저장'))
  expect(screen.getByText('저장 중…')).toBeDisabled()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(label).toHaveBeenCalledTimes(1)
  reject(new Error('retry'))
  expect(await screen.findByText('저장')).toBeEnabled()
  expect(notify).toHaveBeenCalledWith('retry')
  vi.restoreAllMocks()
})

it('clarifies global Re-ID progress banner when active and hides it once completed', async () => {
  vi.spyOn(api, 'getPhotoStack').mockResolvedValue([])
  vi.spyOn(api, 'getMediaDetail').mockResolvedValue({ ...AI_GEO_MEDIA, faces: [] })

  const { rerender } = render(
    <DetailModal
      mediaId={77}
      reid={{ state: 'running', percent: 15, revision: 3 }}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={vi.fn()}
      onNotify={vi.fn()}
      isLocalClient
    />,
  )

  expect(await screen.findByText('인물 일괄 매칭 진행 중 · 15%')).toBeInTheDocument()
  expect(screen.getByText(/매칭이 끝날 때까지 추가 얼굴 지정이 잠시 잠깁니다/)).toBeInTheDocument()

  rerender(
    <DetailModal
      mediaId={77}
      reid={{ state: 'completed', percent: 100, revision: 3 }}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={vi.fn()}
      onNotify={vi.fn()}
      isLocalClient
    />,
  )

  expect(screen.queryByText(/인물 일괄 매칭 진행 중/)).not.toBeInTheDocument()
  vi.restoreAllMocks()
})

it('toggles exclude_from_cover right from DetailModal curate controls', async () => {
  vi.spyOn(api, 'getPhotoStack').mockResolvedValue([])
  vi.spyOn(api, 'getMediaDetail')
    .mockResolvedValueOnce({ ...AI_GEO_MEDIA, exclude_from_cover: 0, faces: [] })
    .mockResolvedValueOnce({ ...AI_GEO_MEDIA, exclude_from_cover: 1, faces: [] })
  const patchSpy = vi.spyOn(api, 'patchMedia').mockResolvedValue({ ok: true })
  const notify = vi.fn()

  render(
    <DetailModal
      mediaId={77}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={vi.fn()}
      onNotify={notify}
      isLocalClient
    />,
  )

  const btn = await screen.findByText('대표사진에 사용 안 함')
  fireEvent.click(btn)
  await waitFor(() => expect(patchSpy).toHaveBeenCalledWith(77, { exclude_from_cover: true }))
  expect(await screen.findByText('대표사진 제외됨 (해제하려면 클릭)')).toBeInTheDocument()
  vi.restoreAllMocks()
})

const SAMPLE_PEOPLE = [
  { id: 10, name: '김민수', cover_face_id: 1, crop_url: '/c1', photo_count: 85, review_count: 0, prototype_count: 3 },
  { id: 11, name: '김하늘', cover_face_id: 2, crop_url: '/c2', photo_count: 42, review_count: 0, prototype_count: 2 },
  { id: 12, name: '박서연', cover_face_id: 3, crop_url: '/c3', photo_count: 18, review_count: 0, prototype_count: 1 },
]

function makeFace(overrides: Partial<FaceDetection> = {}): FaceDetection {
  return {
    id: 501,
    bbox_x: 0.2,
    bbox_y: 0.2,
    bbox_w: 0.2,
    bbox_h: 0.2,
    det_score: 0.96,
    blur_score: null,
    pose_yaw: null,
    quality_pass: 1,
    person_id: null,
    person_name: null,
    match_state: 'unassigned',
    match_score: null,
    margin_score: null,
    crop_url: '/api/ai/faces/501/crop',
    ...overrides,
  }
}

it('formats idle Re-ID countdowns in minutes and seconds', () => {
  expect(formatCountdownKo(600)).toBe('10분')
  expect(formatCountdownKo(585)).toBe('9분 45초')
  expect(formatCountdownKo(45)).toBe('45초')
  expect(formatCountdownKo(0)).toBe('0초')
  expect(
    reidLabel(
      { state: 'queued', percent: 0, revision: 1, pending_changes: 3, auto_run_at: 1600 },
      1000 * 1000,
    ),
  ).toBe('미반영 인물 변경 3건 · 10분 후 자동 일괄 매칭')
})

it('provides live person autocomplete in DetailModal face inspector and links selected person_id', async () => {
  vi.spyOn(api, 'getPhotoStack').mockResolvedValue([])
  vi.spyOn(api, 'getMediaDetail').mockResolvedValue({
    ...AI_GEO_MEDIA,
    faces: [makeFace({ id: 501 })],
  })
  vi.spyOn(api, 'listPeople').mockResolvedValue({ people: SAMPLE_PEOPLE })
  const labelSpy = vi.spyOn(api, 'labelFace').mockResolvedValue({ ok: true, person_id: 11, reid: null })

  render(
    <DetailModal
      mediaId={77}
      reid={{
        state: 'queued',
        percent: 0,
        revision: 2,
        pending_changes: 2,
        auto_run_at: Date.now() / 1000 + 585,
      }}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={vi.fn()}
      onNotify={vi.fn()}
      isLocalClient
    />,
  )

  // Live minute/second countdown is displayed in DetailModal while queued
  expect(await screen.findByText(/미반영 인물 변경 2건 · 9분/)).toBeInTheDocument()

  // Open detected face editor
  fireEvent.click(await screen.findByRole('button', { name: /미지정/ }))
  const input = await screen.findByPlaceholderText('인물 이름 입력...')
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: '김' } })

  const listbox = await screen.findByRole('listbox', { name: '인물 자동완성' })
  expect(listbox).toHaveTextContent('김민수')
  expect(listbox).toHaveTextContent('김하늘')
  expect(listbox).not.toHaveTextContent('박서연')

  // IME composing Enter (keyCode 229) must be ignored
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
  expect(labelSpy).not.toHaveBeenCalled()

  // Keyboard navigation ArrowDown x2 + Enter selects '김하늘'
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
  expect(input).toHaveValue('김하늘')

  // Pressing Enter submits labelFace with linked person_id 11
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
  await waitFor(() =>
    expect(labelSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        face_id: 501,
        person_id: 11,
        name: undefined,
        add_as_prototype: true,
        background_reid: true,
      }),
    ),
  )
  vi.restoreAllMocks()
})

it('handles Escape layering, mouse selection, face switching, and unmount-safe people fetch', async () => {
  vi.spyOn(api, 'getPhotoStack').mockResolvedValue([])
  vi.spyOn(api, 'getMediaDetail').mockResolvedValue({
    ...AI_GEO_MEDIA,
    faces: [
      makeFace({ id: 501 }),
      makeFace({
        id: 502,
        bbox_x: 0.55,
        person_id: 12,
        person_name: '박서연',
        match_state: 'needs_review',
        crop_url: '/api/ai/faces/502/crop',
      }),
    ],
  })
  let resolveSecondFetch!: (v: { people: typeof SAMPLE_PEOPLE }) => void
  vi.spyOn(api, 'listPeople')
    .mockResolvedValueOnce({ people: SAMPLE_PEOPLE })
    .mockImplementationOnce(() => new Promise((resolve) => { resolveSecondFetch = resolve }))
  const labelSpy = vi.spyOn(api, 'labelFace').mockResolvedValue({ ok: true, person_id: 12, reid: null })
  const onClose = vi.fn()

  const { unmount } = render(
    <DetailModal
      mediaId={77}
      onClose={onClose}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={vi.fn()}
      onNotify={vi.fn()}
      isLocalClient
    />,
  )

  // Open unassigned face and type '김'
  fireEvent.click(await screen.findByRole('button', { name: /미지정/ }))
  const input = await screen.findByPlaceholderText('인물 이름 입력...')
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: '김' } })
  expect(await screen.findByRole('listbox', { name: '인물 자동완성' })).toBeInTheDocument()

  // 1st Escape dismisses autocomplete dropdown without closing editor or modal
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByRole('listbox', { name: '인물 자동완성' })).not.toBeInTheDocument()
  expect(screen.getByPlaceholderText('인물 이름 입력...')).toBeInTheDocument()
  expect(onClose).not.toHaveBeenCalled()

  // 2nd Escape closes the face editor without closing the photo modal
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByPlaceholderText('인물 이름 입력...')).not.toBeInTheDocument()
  expect(onClose).not.toHaveBeenCalled()

  // Reopen face 501, select via mouseDown, then clear linked person
  fireEvent.click(screen.getByRole('button', { name: /미지정/ }))
  const input2 = screen.getByPlaceholderText('인물 이름 입력...')
  fireEvent.focus(input2)
  fireEvent.change(input2, { target: { value: '김민' } })
  const option = await screen.findByRole('option', { name: /김민수/ })
  fireEvent.mouseDown(option)
  expect(input2).toHaveValue('김민수')
  fireEvent.click(screen.getByLabelText('연결된 인물 해제'))
  expect(input2).toHaveValue('')

  // Switch to existing needs_review face 502 (via photo face overlay button) — preserves person_id 12 until edited
  fireEvent.click(screen.getAllByRole('button', { name: /박서연\?/ })[0])
  expect(screen.getByPlaceholderText('인물 이름 입력...')).toHaveValue('박서연')
  fireEvent.click(screen.getByText('저장'))
  await waitFor(() =>
    expect(labelSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        face_id: 502,
        person_id: 12,
        name: undefined,
      }),
    ),
  )

  // Unmount while post-save listPeople refresh is still in-flight — resolving later must not throw
  unmount()
  resolveSecondFetch({ people: SAMPLE_PEOPLE })
  await Promise.resolve()
  vi.restoreAllMocks()
})

it('ignores out-of-order listPeople responses so older results never overwrite newer autocomplete data', async () => {
  vi.spyOn(api, 'getPhotoStack').mockResolvedValue([])
  vi.spyOn(api, 'getMediaDetail').mockResolvedValue({
    ...AI_GEO_MEDIA,
    faces: [makeFace({ id: 501 })],
  })
  let resolveFirst!: (v: { people: typeof SAMPLE_PEOPLE }) => void
  let resolveSecond!: (v: { people: typeof SAMPLE_PEOPLE }) => void
  vi.spyOn(api, 'listPeople')
    .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))
  vi.spyOn(api, 'labelFace').mockResolvedValue({ ok: true, person_id: 20, reid: null })

  render(
    <DetailModal
      mediaId={77}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={vi.fn()}
      onNotify={vi.fn()}
      isLocalClient
    />,
  )

  // Open face editor (triggers 1st listPeople request, still pending) and save a new name (triggers 2nd request)
  fireEvent.click(await screen.findByRole('button', { name: /미지정/ }))
  const input = await screen.findByPlaceholderText('인물 이름 입력...')
  fireEvent.change(input, { target: { value: '최신인물' } })
  fireEvent.click(screen.getByText('저장'))

  // Wait until post-save refresh starts, then resolve newer (2nd) before stale older (1st)
  await waitFor(() => expect(resolveSecond).toBeDefined())
  resolveSecond({
    people: [
      { id: 20, name: '최신인물', cover_face_id: 9, crop_url: '/c9', photo_count: 1, review_count: 0, prototype_count: 1 },
    ],
  })
  await Promise.resolve()
  resolveFirst({
    people: [
      { id: 99, name: '최신오래된값', cover_face_id: 8, crop_url: '/c8', photo_count: 1, review_count: 0, prototype_count: 1 },
    ],
  })
  await Promise.resolve()

  // Reopen face editor and type '최신' — only newer result '최신인물' should appear
  fireEvent.click(await screen.findByRole('button', { name: /미지정/ }))
  const reopened = await screen.findByPlaceholderText('인물 이름 입력...')
  fireEvent.focus(reopened)
  fireEvent.change(reopened, { target: { value: '최신' } })
  const listbox = await screen.findByRole('listbox', { name: '인물 자동완성' })
  expect(listbox).toHaveTextContent('최신인물')
  expect(listbox).not.toHaveTextContent('최신오래된값')
  vi.restoreAllMocks()
})

it('rotates supported original photos via toolbar buttons and R / Shift+R while ignoring Cmd+R and blocking RAW', async () => {
  vi.spyOn(api, 'getPhotoStack').mockResolvedValue([])
  vi.spyOn(api, 'getMediaDetail').mockResolvedValue({ ...AI_GEO_MEDIA, ext: '.jpg', width: 4000, height: 3000 })
  const rotateSpy = vi.spyOn(api, 'rotateMedia').mockResolvedValue({
    ok: true,
    degrees: 90,
    item: {
      ...AI_GEO_MEDIA,
      ext: '.jpg',
      width: 3000,
      height: 4000,
      preview_url: '/api/media/77/preview?v=rot1',
      thumb_url: '/api/media/77/thumb?v=rot1',
    },
  })
  const onUpdated = vi.fn()
  const onNotify = vi.fn()

  const { rerender } = render(
    <DetailModal
      mediaId={77}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={onUpdated}
      onNotify={onNotify}
      isLocalClient
    />,
  )

  const rotRight = await screen.findByRole('button', { name: '오른쪽 90도 회전' })
  const rotLeft = screen.getByRole('button', { name: '왼쪽 90도 회전' })
  expect(rotRight).toBeEnabled()
  expect(rotLeft).toBeEnabled()

  // Click rotate right -> calls rotateMedia(77, 90) and refreshes preview_url
  fireEvent.click(rotRight)
  await waitFor(() => expect(rotateSpy).toHaveBeenCalledWith(77, 90))
  await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1))
  expect(screen.getByAltText(AI_GEO_MEDIA.filename)).toHaveAttribute('src', '/api/media/77/preview?v=rot1')

  // Cmd+R and held-key repeat R must NOT trigger rotation
  rotateSpy.mockClear()
  fireEvent.keyDown(window, { key: 'r', metaKey: true })
  fireEvent.keyDown(window, { key: 'r', repeat: true })
  expect(rotateSpy).not.toHaveBeenCalled()

  // Shift+R triggers CCW (-90) rotation
  fireEvent.keyDown(window, { key: 'R', shiftKey: true })
  await waitFor(() => expect(rotateSpy).toHaveBeenCalledWith(77, -90))

  // Unsupported RAW and PNG disable rotate buttons (lossless metadata-only guard)
  vi.spyOn(api, 'getMediaDetail').mockResolvedValue({
    ...AI_GEO_MEDIA,
    id: 78,
    media_type: 'raw',
    ext: '.cr3',
    filename: 'IMG_78.CR3',
  })
  rerender(
    <DetailModal
      mediaId={78}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={onUpdated}
      onNotify={onNotify}
      isLocalClient
    />,
  )
  await waitFor(() => expect(screen.getByText('IMG_78.CR3')).toBeInTheDocument())
  expect(screen.getByRole('button', { name: '오른쪽 90도 회전' })).toBeDisabled()

  // Non-local web client hides desktop rotate controls
  rerender(
    <DetailModal
      mediaId={78}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onSelectId={vi.fn()}
      onUpdated={onUpdated}
      onNotify={onNotify}
      isLocalClient={false}
    />,
  )
  expect(screen.queryByRole('button', { name: '오른쪽 90도 회전' })).not.toBeInTheDocument()
  vi.restoreAllMocks()
})
