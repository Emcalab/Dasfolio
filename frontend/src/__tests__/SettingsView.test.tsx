import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SettingsView } from '../components/SettingsView'
import { api } from '../api'
import type { SettingsPayload } from '../types'

const MOCK_SETTINGS: SettingsPayload = {
  bootstrap: {
    db_path: '~/Library/Application Support/Dasfolio/dasfolio.db',
    local_thumb_dir: '~/Library/Caches/Dasfolio/thumbs',
    local_preview_dir: '~/Library/Caches/Dasfolio/previews',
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
    global_exclude_patterns: ['.DS_Store'],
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
    db_size_bytes: 1024,
    local_thumb_size_bytes: 2048,
    local_preview_size_bytes: 0,
    mounted_volumes: [],
    binaries: { exiftool: '/opt/homebrew/bin/exiftool', ffmpeg: '/opt/homebrew/bin/ffmpeg', ffprobe: '/opt/homebrew/bin/ffprobe' },
  },
}

describe('SettingsView', () => {
  it('adds a folder-name auto-tag rule and applies it immediately across existing photos', async () => {
    vi.spyOn(api, 'listBackups').mockResolvedValue({ backups: [] })
    vi.spyOn(api, 'listAIModels').mockResolvedValue({
      active: { face_model_id: 'buffalo_l', scene_model_id: 'google/siglip2-base-patch16-256' },
      readiness: {
        face: { model_id: 'buffalo_l', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        scene: { model_id: 'google/siglip2-base-patch16-256', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        any_ready: false,
        all_ready: false,
        any_busy: false,
      },
      affected_counts: { face: 0, scene: 0 },
      face_models: [],
      scene_models: [],
    })
    const patchSpy = vi.spyOn(api, 'patchRuntimeSettings').mockResolvedValue({ runtime: MOCK_SETTINGS.runtime })
    const applySpy = vi.spyOn(api, 'applyFolderTagRules').mockResolvedValue({
      ok: true,
      scanned_media: 120,
      matched_media: 34,
      tags_attached: 34,
    })
    const onNotify = vi.fn()

    render(
      <SettingsView
        settings={MOCK_SETTINGS}
        storages={[]}
        onReloadAll={vi.fn()}
        onOpenInstallProgress={vi.fn()}
        onNotify={onNotify}
      />,
    )

    const interval = screen.getByLabelText(/새 파일 자동 확인 주기/)
    expect(interval).toHaveValue('24')
    fireEvent.change(interval, { target: { value: '6' } })

    // Toggle strict DAS read-only mode
    expect(screen.getByText(/엄격한 DAS 읽기 전용 모드/)).toBeInTheDocument()

    // Add folder tag rule "스냅사진"
    fireEvent.change(screen.getByPlaceholderText('폴더명 키워드 (예: 스냅사진)'), {
      target: { value: '스냅사진' },
    })
    fireEvent.click(screen.getByText('추가'))
    expect(screen.getByText('"스냅사진"')).toBeInTheDocument()

    // Save & apply immediately
    fireEvent.click(screen.getByText('규칙 저장 & 기존 사진 즉시 적용'))
    await waitFor(() => expect(applySpy).toHaveBeenCalledTimes(1))
    expect(patchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        album_scan_hours: 6,
        folder_tag_rules: [
          { keyword: '스냅사진', tag_name: '스냅사진', match_mode: 'contains', enabled: true },
        ],
      }),
    )
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('34건'))

    vi.restoreAllMocks()
  })

  it('shows sticky floating save bar on threshold change, protects unsaved edits from SSE refresh, and supports save + Re-ID', async () => {
    vi.spyOn(api, 'listBackups').mockResolvedValue({ backups: [] })
    vi.spyOn(api, 'listAIModels').mockResolvedValue({
      active: { face_model_id: 'buffalo_l', scene_model_id: 'google/siglip2-base-patch16-256' },
      readiness: {
        face: { model_id: 'buffalo_l', installed: true, disk_bytes: 100, op_state: 'idle', target_model_id: null, message: null, ready: true },
        scene: { model_id: 'google/siglip2-base-patch16-256', installed: true, disk_bytes: 100, op_state: 'idle', target_model_id: null, message: null, ready: true },
        any_ready: true,
        all_ready: true,
        any_busy: false,
      },
      affected_counts: { face: 0, scene: 0 },
      face_models: [],
      scene_models: [],
    })
    const patchSpy = vi.spyOn(api, 'patchRuntimeSettings').mockResolvedValue({
      runtime: { ...MOCK_SETTINGS.runtime, face_reid_auto_threshold: 0.75 },
    })
    const reidSpy = vi.spyOn(api, 'runReID').mockResolvedValue({
      ok: true,
      reid: { auto_confirmed: 12, needs_review: 3, unassigned: 5 },
    })
    const onNotify = vi.fn()
    const onReloadAll = vi.fn()

    const { rerender, container } = render(
      <SettingsView
        settings={MOCK_SETTINGS}
        storages={[]}
        onReloadAll={onReloadAll}
        onOpenInstallProgress={vi.fn()}
        onNotify={onNotify}
      />,
    )

    // Initially no unsaved banner
    expect(screen.queryByText('저장되지 않은 설정이 있습니다')).not.toBeInTheDocument()

    // Find the Face Re-ID auto threshold range input (min=0.5, max=0.9)
    const autoSlider = container.querySelector('input[type="range"][min="0.5"][max="0.9"]') as HTMLInputElement
    expect(autoSlider).not.toBeNull()

    fireEvent.change(autoSlider, { target: { value: '0.75' } })

    // Floating sticky bar appears with Save + Re-ID button
    expect(screen.getByText('저장되지 않은 설정이 있습니다')).toBeInTheDocument()
    expect(screen.getByText('저장 + Re-ID 재실행')).toBeInTheDocument()
    expect(screen.getByText('0.75')).toBeInTheDocument()

    // Simulate background SSE settings refresh with old value -> must NOT overwrite unsaved draft
    rerender(
      <SettingsView
        settings={{ ...MOCK_SETTINGS, runtime: { ...MOCK_SETTINGS.runtime } }}
        storages={[]}
        onReloadAll={onReloadAll}
        onOpenInstallProgress={vi.fn()}
        onNotify={onNotify}
      />,
    )
    expect(screen.getByText('0.75')).toBeInTheDocument()
    expect(screen.getByText('저장되지 않은 설정이 있습니다')).toBeInTheDocument()

    // Discard restores original value and hides floating bar
    fireEvent.click(screen.getByText('되돌리기'))
    expect(screen.queryByText('저장되지 않은 설정이 있습니다')).not.toBeInTheDocument()
    expect(screen.getByText('0.65')).toBeInTheDocument()

    // Change again and click Save + Re-ID
    fireEvent.change(autoSlider, { target: { value: '0.75' } })
    fireEvent.click(screen.getByText('저장 + Re-ID 재실행'))

    await waitFor(() => expect(reidSpy).toHaveBeenCalledTimes(1))
    expect(patchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ face_reid_auto_threshold: 0.75 }),
    )
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('자동 확정 12건'))
    expect(onReloadAll).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('저장되지 않은 설정이 있습니다')).not.toBeInTheDocument()

    vi.restoreAllMocks()
  })

  it('displays per-storage mobile backup base folder and clears it via updateStorage', async () => {
    vi.spyOn(api, 'listBackups').mockResolvedValue({ backups: [] })
    vi.spyOn(api, 'listAIModels').mockResolvedValue({
      active: { face_model_id: 'buffalo_l', scene_model_id: 'google/siglip2-base-patch16-256' },
      readiness: {
        face: { model_id: 'buffalo_l', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        scene: { model_id: 'google/siglip2-base-patch16-256', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        any_ready: false,
        all_ready: false,
        any_busy: false,
      },
      affected_counts: { face: 0, scene: 0 },
      face_models: [],
      scene_models: [],
    })
    const updateStorageSpy = vi.spyOn(api, 'updateStorage').mockResolvedValue({ ok: true })
    const onReloadAll = vi.fn()
    const onNotify = vi.fn()

    render(
      <SettingsView
        settings={MOCK_SETTINGS}
        storages={[
          {
            id: 10,
            name: '모바일 백업 DAS',
            root_abs_path: '/Volumes/TestDAS/Users',
            root_rel_path: 'Users',
            volume_uuid: 'UUID-10',
            volume_name: 'TestDAS',
            last_mount_path: '/Volumes/TestDAS',
            thumb_location: 'local',
            preview_cache_dir: null,
            status: 'online',
            auto_sync_enabled: 1,
            item_count: 400,
            raw_count: 100,
            total_bytes: 5_000_000_000,
            exclude_patterns: [],
            last_seen_at: null,
            last_synced_at: null,
            last_backup_at: null,
            mobile_backup_base_rel_path: 'MobileBackup',
          },
        ]}
        onReloadAll={onReloadAll}
        onOpenInstallProgress={vi.fn()}
        onNotify={onNotify}
      />,
    )

    expect(screen.getByText('모바일 백업 기준 폴더:')).toBeInTheDocument()
    expect(screen.getByText('MobileBackup')).toBeInTheDocument()

    fireEvent.click(screen.getByText('해제'))
    await waitFor(() =>
      expect(updateStorageSpy).toHaveBeenCalledWith(10, { mobile_backup_base_rel_path: '' }),
    )
    expect(onReloadAll).toHaveBeenCalledTimes(1)
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('기준 폴더 지정을 해제'))
    vi.restoreAllMocks()
  })

  it('deletes a storage via in-app confirm dialog without relying on window.confirm', async () => {
    vi.spyOn(api, 'listBackups').mockResolvedValue({ backups: [] })
    vi.spyOn(api, 'listAIModels').mockResolvedValue({
      active: { face_model_id: 'buffalo_l', scene_model_id: 'google/siglip2-base-patch16-256' },
      readiness: {
        face: { model_id: 'buffalo_l', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        scene: { model_id: 'google/siglip2-base-patch16-256', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        any_ready: false,
        all_ready: false,
        any_busy: false,
      },
      affected_counts: { face: 0, scene: 0 },
      face_models: [],
      scene_models: [],
    })
    // Simulate macOS WKWebView where window.confirm silently returns false
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const deleteStorageSpy = vi.spyOn(api, 'deleteStorage').mockResolvedValue({ ok: true })
    const onReloadAll = vi.fn()
    const onNotify = vi.fn()

    render(
      <SettingsView
        settings={MOCK_SETTINGS}
        storages={[
          {
            id: 50,
            name: '50. 사진',
            root_abs_path: '/Volumes/LegacyBacku/50. 사진',
            root_rel_path: '50. 사진',
            volume_uuid: 'VOL-50',
            volume_name: 'LegacyBacku',
            last_mount_path: '/Volumes/LegacyBacku',
            thumb_location: 'local',
            preview_cache_dir: null,
            status: 'online',
            auto_sync_enabled: 1,
            item_count: 25060,
            raw_count: 0,
            total_bytes: 107_800_000_000,
            exclude_patterns: [],
            last_seen_at: null,
            last_synced_at: null,
            last_backup_at: null,
            mobile_backup_base_rel_path: null,
          },
        ]}
        onReloadAll={onReloadAll}
        onOpenInstallProgress={vi.fn()}
        onNotify={onNotify}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '50. 사진 등록 해제' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('저장소 등록 해제')).toBeInTheDocument()
    expect(deleteStorageSpy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '등록 해제' }))
    await waitFor(() => expect(deleteStorageSpy).toHaveBeenCalledWith(50))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(onReloadAll).toHaveBeenCalledTimes(1)
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('50. 사진'))
    vi.restoreAllMocks()
  })

  it('exports full DB backup to a chosen directory and restores from any .db file', async () => {
    vi.spyOn(api, 'listBackups').mockResolvedValue({ backups: [] })
    vi.spyOn(api, 'listAIModels').mockResolvedValue({
      active: { face_model_id: 'buffalo_l', scene_model_id: 'google/siglip2-base-patch16-256' },
      readiness: {
        face: { model_id: 'buffalo_l', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        scene: { model_id: 'google/siglip2-base-patch16-256', installed: false, disk_bytes: 0, op_state: 'idle', target_model_id: null, message: null, ready: false },
        any_ready: false,
        all_ready: false,
        any_busy: false,
      },
      affected_counts: { face: 0, scene: 0 },
      face_models: [],
      scene_models: [],
    })
    const browseSpy = vi.spyOn(api, 'browseDirs').mockImplementation(async (_path, opts) => ({
      current: '/Volumes/BackupDrive',
      parent: '/Volumes',
      entries: [],
      files: opts?.fileExt
        ? [
            {
              name: 'dasfolio_20261230_120000.db',
              path: '/Volumes/BackupDrive/dasfolio_20261230_120000.db',
              size_bytes: 4_194_304,
              mtime: 1700000000,
            },
          ]
        : [],
      shortcuts: [],
      mounted_volumes: [],
    }))
    const exportSpy = vi.spyOn(api, 'exportBackup').mockResolvedValue({
      ok: true,
      path: '/Volumes/BackupDrive/dasfolio_20261230_120000.db',
      filename: 'dasfolio_20261230_120000.db',
      size_bytes: 4_194_304,
    })
    const restoreSpy = vi.spyOn(api, 'restoreBackup').mockResolvedValue({ ok: true })
    const onReloadAll = vi.fn()
    const onNotify = vi.fn()

    render(
      <SettingsView
        settings={MOCK_SETTINGS}
        storages={[]}
        onReloadAll={onReloadAll}
        onOpenInstallProgress={vi.fn()}
        onNotify={onNotify}
      />,
    )

    // 1) Export backup to chosen directory
    fireEvent.click(screen.getByRole('button', { name: /백업 파일로 내보내기/ }))
    const exportDialog = await screen.findByRole('dialog', {
      name: 'DB 백업 파일(.db)을 내보낼 폴더 선택',
    })
    fireEvent.click(within(exportDialog).getByRole('button', { name: '선택' }))
    await waitFor(() => expect(exportSpy).toHaveBeenCalledWith('/Volumes/BackupDrive'))
    expect(await screen.findByText(/저장 완료:.*dasfolio_20261230_120000\.db/)).toBeInTheDocument()

    // 2) Restore from arbitrary .db file even with 0 storages registered
    fireEvent.click(screen.getByRole('button', { name: /백업 파일에서 복원/ }))
    expect(await screen.findByText('복원할 DB 백업 파일(.db) 선택')).toBeInTheDocument()
    expect(browseSpy).toHaveBeenCalledWith('/Volumes', { fileExt: '.db', includeHidden: true })

    const dbFileBtn = await screen.findByText('dasfolio_20261230_120000.db')
    const confirmFileBtn = screen.getByRole('button', { name: '이 백업 파일 선택' })
    expect(confirmFileBtn).toBeDisabled()
    fireEvent.click(dbFileBtn)
    expect(confirmFileBtn).not.toBeDisabled()
    fireEvent.click(confirmFileBtn)

    // Confirmation dialog before replacing DB
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '복원 시작' }))
    await waitFor(() =>
      expect(restoreSpy).toHaveBeenCalledWith('/Volumes/BackupDrive/dasfolio_20261230_120000.db'),
    )
    expect(onReloadAll).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })
})
