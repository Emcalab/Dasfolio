import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DetailModal } from '../components/DetailModal'
import { api } from '../api'
import type { MediaItem } from '../types'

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

  expect(await screen.findByText('전체 라이브러리 Re-ID 진행 중 · 15%')).toBeInTheDocument()
  expect(screen.getByText(/이 사진 개별 상태가 아니라 전체 인물 자동 매칭 진행률/)).toBeInTheDocument()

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

  expect(screen.queryByText(/전체 라이브러리 Re-ID/)).not.toBeInTheDocument()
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
