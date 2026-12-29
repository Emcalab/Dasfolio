import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FolderTreeView } from '../components/FolderTreeView'
import type { DirectoryEntry } from '../types'

const DIRECTORIES: DirectoryEntry[] = [
  {
    storage_id: 1,
    storage_name: 'MainDAS',
    storage_status: 'online',
    dir_path: '2025/Tokyo',
    item_count: 42,
    raw_count: 12,
    video_count: 3,
    total_bytes: 500_000_000,
    cover_media_id: 101,
  },
  {
    storage_id: 1,
    storage_name: 'MainDAS',
    storage_status: 'online',
    dir_path: '2025/Seoul',
    item_count: 18,
    raw_count: 0,
    video_count: 1,
    total_bytes: 120_000_000,
    cover_media_id: 202,
  },
]

describe('FolderTreeView', () => {
  it('renders hierarchical folders expanded by default, collapses/expands, and selects leaf folders', () => {
    const onSelectFolder = vi.fn()
    render(
      <FolderTreeView
        directories={DIRECTORIES}
        isLocalClient={true}
        onSelectFolder={onSelectFolder}
        onLink={vi.fn()}
        onRevealFinder={vi.fn()}
      />,
    )

    // Default expanded: storage root, 2025 branch, and both leaf folders are visible
    expect(screen.getByText('MainDAS')).toBeInTheDocument()
    expect(screen.getByText('2025')).toBeInTheDocument()
    expect(screen.getByText('Tokyo')).toBeInTheDocument()
    expect(screen.getByText('Seoul')).toBeInTheDocument()

    // Clicking leaf folder selects (storage_id, dir_path)
    fireEvent.click(screen.getByText('Tokyo'))
    expect(onSelectFolder).toHaveBeenCalledWith(1, '2025/Tokyo')

    // Collapse all hides leaf folders, expand all restores them
    fireEvent.click(screen.getByText('모두 접기'))
    expect(screen.queryByText('Tokyo')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('모두 펼치기'))
    expect(screen.getByText('Tokyo')).toBeInTheDocument()
  })

  it('P1-11: links exact (storage_id, dir_path) when two different DAS storages share identical folder paths', () => {
    const onLink = vi.fn()
    const multiStorageDirs: DirectoryEntry[] = [
      {
        storage_id: 1,
        storage_name: 'DAS_Alpha',
        storage_status: 'online',
        dir_path: '2025/Tokyo',
        item_count: 10,
        raw_count: 0,
        video_count: 0,
        total_bytes: 100_000,
        cover_media_id: 1,
      },
      {
        storage_id: 2,
        storage_name: 'DAS_Beta',
        storage_status: 'online',
        dir_path: '2025/Tokyo',
        item_count: 20,
        raw_count: 0,
        video_count: 0,
        total_bytes: 200_000,
        cover_media_id: 2,
      },
    ]

    render(
      <FolderTreeView
        directories={multiStorageDirs}
        isLocalClient={true}
        onSelectFolder={vi.fn()}
        onLink={onLink}
        onRevealFinder={vi.fn()}
      />,
    )

    // Both storages have a '2025/Tokyo' leaf checkbox; pick ONLY the second one (storage_id=2)
    const checkboxes = screen.getAllByRole('checkbox')
    const tokyoBoxes = checkboxes.filter((cb) =>
      cb.getAttribute('aria-label')?.includes('Tokyo'),
    )
    expect(tokyoBoxes.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(tokyoBoxes[1])
    fireEvent.click(screen.getByRole('button', { name: /연동/ }))

    expect(onLink).toHaveBeenCalledTimes(1)
    expect(onLink).toHaveBeenCalledWith([{ storage_id: 2, dir_path: '2025/Tokyo' }])
  })

  it('clears checked folder selections when clearSelectionKey increments', () => {
    const { rerender } = render(
      <FolderTreeView
        directories={DIRECTORIES}
        isLocalClient={true}
        clearSelectionKey={0}
        onSelectFolder={vi.fn()}
        onLink={vi.fn()}
        onRevealFinder={vi.fn()}
      />,
    )

    const tokyoBox = screen.getByLabelText('Tokyo 연동 선택') as HTMLInputElement
    fireEvent.click(tokyoBox)
    expect(tokyoBox.checked).toBe(true)

    rerender(
      <FolderTreeView
        directories={DIRECTORIES}
        isLocalClient={true}
        clearSelectionKey={1}
        onSelectFolder={vi.fn()}
        onLink={vi.fn()}
        onRevealFinder={vi.fn()}
      />,
    )
    expect((screen.getByLabelText('Tokyo 연동 선택') as HTMLInputElement).checked).toBe(false)
  })

  it('cascades parent checkbox selection to all descendants, supports partial uncheck (indeterminate), and resets via 선택 초기화', () => {
    const onLink = vi.fn()
    render(
      <FolderTreeView
        directories={DIRECTORIES}
        isLocalClient={true}
        onSelectFolder={vi.fn()}
        onLink={onLink}
        onRevealFinder={vi.fn()}
      />,
    )

    const parentBox = screen.getByLabelText('2025 연동 선택') as HTMLInputElement
    const tokyoBox = screen.getByLabelText('Tokyo 연동 선택') as HTMLInputElement
    const seoulBox = screen.getByLabelText('Seoul 연동 선택') as HTMLInputElement

    // Checking parent '2025' checks ALL descendants (Tokyo & Seoul)
    fireEvent.click(parentBox)
    expect(parentBox.checked).toBe(true)
    expect(tokyoBox.checked).toBe(true)
    expect(seoulBox.checked).toBe(true)

    // Compacted link payload sends only the parent '2025' instead of 3 redundant rules
    fireEvent.click(screen.getByRole('button', { name: /연동/ }))
    expect(onLink).toHaveBeenLastCalledWith([{ storage_id: 1, dir_path: '2025' }])

    // Unchecking one child ('Seoul') turns parent indeterminate and leaves only 'Tokyo'
    fireEvent.click(seoulBox)
    expect(seoulBox.checked).toBe(false)
    expect(tokyoBox.checked).toBe(true)
    expect(parentBox.checked).toBe(false)
    expect(parentBox.indeterminate).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: /연동/ }))
    expect(onLink).toHaveBeenLastCalledWith([{ storage_id: 1, dir_path: '2025/Tokyo' }])

    // Clicking '선택 초기화' clears all remaining selections
    fireEvent.click(screen.getByRole('button', { name: '선택 초기화' }))
    expect(tokyoBox.checked).toBe(false)
    expect(parentBox.indeterminate).toBe(false)
  })

  it('does not include hidden non-matching siblings when selecting a parent under search filter', () => {
    const onLink = vi.fn()
    // Simulate search filter 'Tokyo': visible directories has ONLY 2025/Tokyo, while allDirectories also has 2025/Seoul
    render(
      <FolderTreeView
        directories={[DIRECTORIES[0]]}
        allDirectories={DIRECTORIES}
        isLocalClient={true}
        onSelectFolder={vi.fn()}
        onLink={onLink}
        onRevealFinder={vi.fn()}
      />,
    )

    const parentBox = screen.getByLabelText('2025 연동 선택') as HTMLInputElement
    const tokyoBox = screen.getByLabelText('Tokyo 연동 선택') as HTMLInputElement

    fireEvent.click(parentBox)
    expect(tokyoBox.checked).toBe(true)
    expect(parentBox.checked).toBe(false)
    expect(parentBox.indeterminate).toBe(true)

    // Link payload MUST emit ONLY '2025/Tokyo', NOT parent '2025' (which would grab hidden '2025/Seoul'!)
    fireEvent.click(screen.getByRole('button', { name: /연동/ }))
    expect(onLink).toHaveBeenLastCalledWith([{ storage_id: 1, dir_path: '2025/Tokyo' }])
  })
})
