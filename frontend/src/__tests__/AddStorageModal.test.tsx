import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AddStorageModal } from '../components/AddStorageModal'
import { api } from '../api'
import type { IndexerStatus } from '../types'

describe('AddStorageModal', () => {
  it('validates empty path, browses directories, and submits createStorage', async () => {
    const createSpy = vi.spyOn(api, 'createStorage').mockResolvedValue({ id: 1 })
    const browseSpy = vi.spyOn(api, 'browseDirs').mockResolvedValue({
      current: '/Volumes',
      parent: '/',
      entries: [{ name: 'PhotoDAS', path: '/Volumes/PhotoDAS' }],
      shortcuts: [{ name: 'Volumes', path: '/Volumes' }],
      mounted_volumes: [],
    })
    const onAdded = vi.fn()
    const onClose = vi.fn()
    const onNotify = vi.fn()

    render(<AddStorageModal open={true} onAdded={onAdded} onClose={onClose} onNotify={onNotify} />)

    // Empty submit displays validation message
    fireEvent.click(screen.getByText('경로 등록'))
    expect(screen.getByText(/폴더 경로를 선택하거나 입력/)).toBeInTheDocument()
    expect(createSpy).not.toHaveBeenCalled()

    // Open folder picker and select /Volumes/PhotoDAS
    fireEvent.click(screen.getByText('폴더 탐색'))
    await waitFor(() => expect(browseSpy).toHaveBeenCalled())
    fireEvent.click(await screen.findByText('PhotoDAS'))
    fireEvent.click(screen.getByText('선택'))

    // Submit calls api.createStorage
    fireEvent.click(screen.getByText('경로 등록'))
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          root_abs_path: '/Volumes',
          thumb_location: 'local',
          auto_sync_enabled: true,
          start_scan_now: true,
        }),
      ),
    )
    expect(onAdded).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
    createSpy.mockRestore()
    browseSpy.mockRestore()
  })

  it('supports selecting multiple folders in DirPicker and batch registering them with one indexer trigger', async () => {
    const createSpy = vi
      .spyOn(api, 'createStorage')
      .mockResolvedValueOnce({ id: 1 })
      .mockResolvedValueOnce({ id: 2 })
    const startIdxSpy = vi
      .spyOn(api, 'startIndexer')
      .mockResolvedValue({ state: 'running' } as IndexerStatus)
    const browseSpy = vi.spyOn(api, 'browseDirs').mockResolvedValue({
      current: '/Volumes/PhotoDAS',
      parent: '/Volumes',
      entries: [
        { name: '2024_Travel', path: '/Volumes/PhotoDAS/2024_Travel' },
        { name: '2025_Snap', path: '/Volumes/PhotoDAS/2025_Snap' },
        { name: 'Backup', path: '/Volumes/PhotoDAS/Backup' },
      ],
      shortcuts: [{ name: 'Volumes', path: '/Volumes' }],
      mounted_volumes: [],
    })
    const onAdded = vi.fn()
    const onClose = vi.fn()
    const onNotify = vi.fn()

    render(<AddStorageModal open={true} onAdded={onAdded} onClose={onClose} onNotify={onNotify} />)

    fireEvent.click(screen.getByText('폴더 탐색'))
    await waitFor(() => expect(browseSpy).toHaveBeenCalled())

    // Check two specific folders while skipping Backup
    fireEvent.click(await screen.findByRole('checkbox', { name: '2024_Travel 선택' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '2025_Snap 선택' }))

    // Confirm multi-selection
    fireEvent.click(screen.getByText('2개 폴더 선택'))

    // Batch mode displays selected folders and batch submit button
    expect(screen.getByText('일괄 등록할 폴더 2개')).toBeInTheDocument()
    fireEvent.click(screen.getByText('2개 경로 일괄 등록'))

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2))
    expect(createSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        name: '2024_Travel',
        root_abs_path: '/Volumes/PhotoDAS/2024_Travel',
        start_scan_now: false,
      }),
    )
    expect(createSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        name: '2025_Snap',
        root_abs_path: '/Volumes/PhotoDAS/2025_Snap',
        start_scan_now: false,
      }),
    )
    expect(startIdxSpy).toHaveBeenCalledWith(undefined, 'incremental')
    expect(onAdded).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()

    createSpy.mockRestore()
    startIdxSpy.mockRestore()
    browseSpy.mockRestore()
  })
})
