import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PublicShareModal } from './PublicShareModal'

vi.mock('qrcode', () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,ZmFrZQ=='),
  },
}))

const mockPreflight = vi.fn()
const mockCreate = vi.fn()
const mockGetJob = vi.fn()
const mockAckPin = vi.fn()

vi.mock('../api', () => ({
  formatBytes: (b: number) => `${Math.round(b / 1024)} KB`,
  api: {
    preflightPublicShare: (...args: unknown[]) => mockPreflight(...args),
    createPublicShare: (...args: unknown[]) => mockCreate(...args),
    getPublicShareJob: (...args: unknown[]) => mockGetJob(...args),
    ackPublicShareJobPin: (...args: unknown[]) => mockAckPin(...args),
    cancelPublicShareJob: vi.fn(),
  },
}))

describe('PublicShareModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows setup CTA when Cloudflare share is not configured yet', async () => {
    mockPreflight.mockResolvedValue({
      shareable_photos: 10,
      skipped_videos: 0,
      offline_count: 0,
      offline_storages: [],
      estimated_bytes: 10_000_000,
      max_items: 150,
      max_share_bytes: 500_000_000,
      configured: false,
    })
    const onOpenSettings = vi.fn()
    render(
      <PublicShareModal
        albumId={1}
        sourceLabel="앨범 ‘제주’"
        onClose={vi.fn()}
        onOpenSettings={onOpenSettings}
        onShareCreated={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    expect(await screen.findByText('Cloudflare 외부 공유 설정이 필요합니다')).toBeInTheDocument()
    fireEvent.click(screen.getByText('설정 → 외부 링크 공유로 이동'))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('offers partial continue when offline DAS items exist and displays split URL/PIN copy on completion', async () => {
    mockPreflight.mockResolvedValue({
      shareable_photos: 8,
      skipped_videos: 2,
      offline_count: 3,
      offline_storages: [{ name: 'ArchiveDAS', count: 3 }],
      estimated_bytes: 12_000_000,
      max_items: 150,
      max_share_bytes: 500_000_000,
      configured: true,
    })
    mockCreate.mockResolvedValue({
      job_id: 'job-1',
      provider: 'cloudflare_r2',
      share_id: 'AbCdEfGhIjKlMnOpQrStUvWxYz012345',
      title: '공유 사진첩',
      status: 'done',
      phase: 'done',
      total_items: 8,
      converted_items: 8,
      uploaded_items: 8,
      total_bytes: 4_000_000,
      uploaded_bytes: 4_000_000,
      skipped_videos: 2,
      skipped_offline: 3,
      error: null,
      share_url: 'https://dasfolio-share.emcalab.workers.dev/s/AbCdEfGhIjKlMnOpQrStUvWxYz012345',
      expires_at: '2099-01-01T00:00:00Z',
      pin_required: true,
      ephemeral_pin: '654321',
      created_at: '2026-12-29T05:00:00Z',
      updated_at: '2026-12-29T05:00:00Z',
    })
    mockAckPin.mockResolvedValue({ ok: true })

    const onClose = vi.fn()
    render(
      <PublicShareModal
        mediaIds={[1, 2, 3]}
        sourceLabel="선택한 13장"
        onClose={onClose}
        onOpenSettings={vi.fn()}
        onShareCreated={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    expect(await screen.findByText(/오프라인 DAS 사진 3장 포함/)).toBeInTheDocument()
    expect(screen.getByText(/동영상 2개는 자동 제외됩니다/)).toBeInTheDocument()

    fireEvent.click(screen.getByText('온라인 8장만 계속 공유'))
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ skip_offline: true })))

    expect(await screen.findByText('링크만 복사')).toBeInTheDocument()
    expect(screen.getByText('비밀번호만 복사 (654321)')).toBeInTheDocument()

    fireEvent.click(screen.getByText('완료'))
    expect(mockAckPin).toHaveBeenCalledWith('job-1')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not close modal when dragging text from input out onto the backdrop', async () => {
    mockPreflight.mockResolvedValue({
      shareable_photos: 5,
      skipped_videos: 0,
      offline_count: 0,
      offline_storages: [],
      estimated_bytes: 5_000_000,
      max_items: 150,
      max_share_bytes: 500_000_000,
      configured: true,
    })
    const onClose = vi.fn()
    const { container } = render(
      <PublicShareModal
        mediaIds={[1]}
        sourceLabel="선택한 1장"
        onClose={onClose}
        onOpenSettings={vi.fn()}
        onShareCreated={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    const titleInput = await screen.findByPlaceholderText('공유 사진첩')
    const backdrop = container.firstElementChild as HTMLElement

    // Simulate mousedown inside input -> mouseup/click on backdrop
    fireEvent.mouseDown(titleInput)
    fireEvent.click(backdrop)
    expect(onClose).not.toHaveBeenCalled()

    // Genuine click starting and ending on backdrop still closes
    fireEvent.mouseDown(backdrop)
    fireEvent.click(backdrop)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
