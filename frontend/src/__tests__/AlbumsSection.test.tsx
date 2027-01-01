import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AlbumsSection } from '../components/AlbumsSection'
import { api } from '../api'
import type { Album, AlbumCategory } from '../types'

const sampleCategories: AlbumCategory[] = [
  { id: 10, name: '여행', color: '#0A84FF', sort_order: 0, album_count: 2 },
  { id: 20, name: '가족', color: '#30D158', sort_order: 1, album_count: 1 },
]

const sampleAlbums: Album[] = [
  {
    id: 1,
    name: '제주도 가족여행',
    description: '',
    cover_media_id: null,
    effective_cover_id: null,
    item_count: 42,
    category_ids: [10, 20],
    categories: [sampleCategories[0], sampleCategories[1]],
  },
  {
    id: 2,
    name: '도쿄 스냅',
    description: '',
    cover_media_id: null,
    effective_cover_id: null,
    item_count: 18,
    category_ids: [10],
    categories: [sampleCategories[0]],
  },
  {
    id: 3,
    name: '일상 기록',
    description: '',
    cover_media_id: null,
    effective_cover_id: null,
    item_count: 9,
    category_ids: [],
    categories: [],
  },
]

function renderSection(overrides: Partial<Parameters<typeof AlbumsSection>[0]> = {}) {
  const onRefreshAlbums = vi.fn().mockResolvedValue(undefined)
  const onNotify = vi.fn()
  const confirmAction = vi.fn().mockResolvedValue(true)
  render(
    <AlbumsSection
      albums={sampleAlbums}
      categories={sampleCategories}
      displayedAlbums={sampleAlbums}
      albumSort="updated"
      onChangeAlbumSort={vi.fn()}
      albumTileSize={200}
      onChangeAlbumTileSize={vi.fn()}
      newAlbumName=""
      onChangeNewAlbumName={vi.fn()}
      creatingAlbum={false}
      onCreateAlbum={vi.fn().mockResolvedValue(true)}
      onOpenCreateAlbumModal={vi.fn()}
      renamingAlbumId={null}
      renamingAlbumName=""
      savingAlbumRename={false}
      onStartRenameAlbum={vi.fn()}
      onChangeRenamingAlbumName={vi.fn()}
      onSaveAlbumRename={vi.fn().mockResolvedValue(undefined)}
      onCancelRenameAlbum={vi.fn()}
      onOpenAlbum={vi.fn()}
      onEditAlbumRule={vi.fn()}
      onRefreshAlbums={onRefreshAlbums}
      onNotify={onNotify}
      confirmAction={confirmAction}
      describeFilterLabel={() => '필터'}
      {...overrides}
    />,
  )
  return { onRefreshAlbums, onNotify, confirmAction }
}

describe('AlbumsSection multi-category UI', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('filters albums by category chip and uncategorized chip, supporting N:M membership', () => {
    renderSection()

    const filterRegion = screen.getByRole('region', { name: '앨범 카테고리 필터' })
    expect(filterRegion.textContent).toContain('전체')
    expect(filterRegion.textContent).toContain('여행')
    expect(filterRegion.textContent).toContain('가족')
    expect(filterRegion.textContent).toContain('미분류')

    // Click '가족' chip -> only '제주도 가족여행' (which belongs to BOTH 여행 & 가족) appears
    fireEvent.click(screen.getByRole('button', { name: /가족\s*1/ }))
    expect(screen.getByText('제주도 가족여행')).toBeTruthy()
    expect(screen.queryByText('도쿄 스냅')).toBeNull()
    expect(screen.queryByText('일상 기록')).toBeNull()

    // Click '미분류' chip -> only '일상 기록' appears
    fireEvent.click(screen.getByRole('button', { name: /미분류\s*1/ }))
    expect(screen.getByText('일상 기록')).toBeTruthy()
    expect(screen.queryByText('제주도 가족여행')).toBeNull()
  })

  it('toggles grouped collapsible view and displays N:M album under all assigned category sections', () => {
    renderSection()

    fireEvent.click(screen.getByRole('button', { name: '그룹별' }))

    // '제주도 가족여행' belongs to BOTH 여행 and 가족 -> appears twice in grouped view!
    expect(screen.getAllByText('제주도 가족여행').length).toBe(2)
    expect(screen.getByText('도쿄 스냅')).toBeTruthy()
    expect(screen.getByText('일상 기록')).toBeTruthy()

    // Collapse the '가족' section
    const familyHeader = screen.getByRole('button', { name: /가족\s*\(1\)/ })
    expect(familyHeader.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(familyHeader)
    expect(familyHeader.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getAllByText('제주도 가족여행').length).toBe(1)
  })

  it('toggles an album category atomically from the per-card popover', async () => {
    const batchSpy = vi.spyOn(api, 'batchUpdateAlbumCategories').mockResolvedValue({
      ok: true,
      updated_albums: 1,
      mode: 'add',
    })
    const { onRefreshAlbums } = renderSection()

    fireEvent.click(screen.getByRole('button', { name: '도쿄 스냅 카테고리 지정' }))
    const dialog = await screen.findByRole('dialog', { name: '도쿄 스냅 카테고리 설정' })
    const familyOption = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('가족'),
    )!
    fireEvent.click(familyOption)

    await waitFor(() => {
      expect(batchSpy).toHaveBeenCalledWith({
        album_ids: [2],
        category_ids: [20],
        mode: 'add',
      })
      expect(onRefreshAlbums).toHaveBeenCalled()
    })
  })

  it('supports multi-select batch categorization (add mode)', async () => {
    const batchSpy = vi.spyOn(api, 'batchUpdateAlbumCategories').mockResolvedValue({
      ok: true,
      updated_albums: 2,
      mode: 'add',
    })
    const { onRefreshAlbums } = renderSection()

    fireEvent.click(screen.getByRole('button', { name: '일괄 분류' }))
    // Select '도쿄 스냅' and '일상 기록'
    fireEvent.click(screen.getByText('도쿄 스냅'))
    fireEvent.click(screen.getByText('일상 기록'))
    expect(screen.getByText('2개 앨범 선택됨')).toBeTruthy()

    const batchBar = screen.getByRole('region', { name: '앨범 일괄 카테고리 분류' })
    const familyChip = Array.from(batchBar.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '가족',
    )!
    fireEvent.click(familyChip)
    fireEvent.click(screen.getByRole('button', { name: '카테고리 추가' }))

    await waitFor(() => {
      expect(batchSpy).toHaveBeenCalledWith({
        album_ids: [2, 3],
        category_ids: [20],
        mode: 'add',
      })
      expect(onRefreshAlbums).toHaveBeenCalled()
    })
  })

  it('creates, reorders, and deletes categories in the category manager modal', async () => {
    const createSpy = vi.spyOn(api, 'createAlbumCategory').mockResolvedValue({
      id: 30,
      name: '취미',
      color: '#0A84FF',
      sort_order: 2,
      album_count: 0,
    })
    const reorderSpy = vi.spyOn(api, 'reorderAlbumCategories').mockResolvedValue({ ok: true })
    const deleteSpy = vi.spyOn(api, 'deleteAlbumCategory').mockResolvedValue({ ok: true })
    const { onRefreshAlbums } = renderSection()

    fireEvent.click(screen.getByRole('button', { name: '카테고리 관리' }))
    const modal = await screen.findByRole('dialog', { name: '앨범 카테고리 관리' })
    const input = modal.querySelector('input[placeholder*="새 카테고리 이름"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '취미' } })
    fireEvent.click(screen.getByRole('button', { name: '추가' }))

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith('취미', '#0A84FF')
    })

    // Move '가족' up
    fireEvent.click(screen.getByRole('button', { name: '가족 위로 이동' }))
    await waitFor(() => {
      expect(reorderSpy).toHaveBeenCalledWith([20, 10])
    })

    // Delete '가족'
    fireEvent.click(screen.getByRole('button', { name: '가족 삭제' }))
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(20)
      expect(onRefreshAlbums).toHaveBeenCalled()
    })
  })
})
