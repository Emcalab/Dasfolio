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

    fireEvent.click(screen.getByRole('button', { name: '인덱싱 · 날짜 · GPS' }))
    const interval = screen.getByLabelText(/새 파일 자동 확인 주기/)
    expect(interval).toHaveValue('24')
    fireEvent.change(interval, { target: { value: '6' } })

    // Switch to paths section and verify strict DAS read-only mode (unsaved change preserved!)
    fireEvent.click(screen.getByRole('button', { name: '저장 경로 · 백업' }))
    expect(screen.getByText(/엄격한 DAS 읽기 전용 모드/)).toBeInTheDocument()

    // Switch to auto-tags section and add folder tag rule "스냅사진"
    fireEvent.click(screen.getByRole('button', { name: '폴더 자동 태그' }))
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

    // Navigate to AI section in settings tree
    fireEvent.click(screen.getByRole('button', { name: '로컬 AI 모델 · 임계값' }))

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

    // Navigate to storage paths & backup section via tree
    fireEvent.click(screen.getByRole('button', { name: '저장 경로 · 백업' }))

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

  it('filters settings tree by keyword, collapses groups, and supports 1-click QR invite and device assignment on custom roles', async () => {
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
    vi.spyOn(api, 'listStorages').mockResolvedValue({ storages: [] })
    vi.spyOn(api, 'getMobileAdminStatus').mockResolvedValue({
      mobile_enabled: true,
      mobile_host: '127.0.0.1',
      mobile_port: 8766,
      server_id: 'srv-1',
      mobile_tailscale_origin: 'https://demo.ts.net',
      passphrase_configured: true,
      passphrase_hint: '힌트',
      catalog_epoch: 1,
      active_mobile_reads: 0,
      tailscale: {
        installed: true,
        connected: true,
        dns_name: 'demo.ts.net',
        recommended_origin: 'https://demo.ts.net',
        serve_command: 'tailscale serve --bg --https=443 http://127.0.0.1:8766',
        stop_command: 'tailscale serve --https=443 off',
      },
      presets: { owner: [], friend_curate: [], friend_readonly: [] },
      all_scopes: [],
      custom_roles: [
        {
          id: 'role-wife-1',
          name: '아내',
          base_preset: 'friend_readonly',
          allow_backup: true,
          backup_storage_id: 1,
          backup_volume_uuid: null,
          backup_volume_rel_path: 'MobileBackup/Wife',
          backup_target_subdir: 'MobileBackup/Wife',
          created_at: '2026-12-31T00:00:00Z',
          updated_at: '2026-12-31T00:00:00Z',
          device_count: 0,
        },
      ],
      pairings: [],
      devices: [
        {
          id: 'dev-1',
          display_name: '아내 iPhone',
          platform: 'ios',
          app_version: '0.2.2',
          preset: 'friend_readonly',
          role_id: null,
          scopes: [],
          created_at: '2026-12-31T00:00:00Z',
          last_seen_at: '2026-12-31T00:00:00Z',
          revoked_at: null,
          revoked_reason: null,
        },
      ],
      events: [],
    })
    const createPairSpy = vi.spyOn(api, 'createMobilePairing').mockResolvedValue({
      pair_id: 'p-1',
      code: '123456',
      secret: 'sec-1',
      preset: 'friend_readonly',
      role_id: 'role-wife-1',
      scopes: [],
      label: '아내 기기',
      server_id: 'srv-1',
      expires_at: '2026-12-31T12:00:00Z',
      qr_payload: {
        v: 1,
        origin: 'https://demo.ts.net',
        pair_id: 'p-1',
        secret: 'sec-1',
        server_id: 'srv-1',
        expires_at: '2026-12-31T12:00:00Z',
      },
    })
    const updateDevSpy = vi.spyOn(api, 'updateMobileDevice').mockResolvedValue({ ok: true })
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

    // Tree search filters to mobile connect item
    const searchInput = screen.getByLabelText('설정 항목 검색')
    fireEvent.change(searchInput, { target: { value: '커스텀' } })
    expect(screen.getByRole('button', { name: '모바일 연결 · 권한' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '폴더 자동 태그' })).not.toBeInTheDocument()

    // Open mobile section via tree
    fireEvent.click(screen.getByRole('button', { name: '모바일 연결 · 권한' }))
    const quickInviteBtn = await screen.findByRole('button', { name: '이 권한으로 QR 초대' })
    fireEvent.click(quickInviteBtn)

    await waitFor(() =>
      expect(createPairSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          preset: 'friend_readonly',
          role_id: 'role-wife-1',
          label: '아내 기기',
        }),
      ),
    )
    expect(await screen.findByText('발급된 권한: [독립 보관함] 아내')).toBeInTheDocument()

    // Direct existing device assignment from role card
    const assignSelect = screen.getByLabelText('아내 권한에 기존 기기 배정')
    fireEvent.change(assignSelect, { target: { value: 'dev-1' } })
    await waitFor(() =>
      expect(updateDevSpy).toHaveBeenCalledWith('dev-1', { role_id: 'role-wife-1' }),
    )
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('아내 iPhone'))

    // Clear search and test group collapse
    fireEvent.click(screen.getByRole('button', { name: '검색어 지우기' }))
    const orgGroupBtn = screen.getByRole('button', { name: /정리 & 로컬 AI/ })
    expect(orgGroupBtn).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(orgGroupBtn)
    expect(orgGroupBtn).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: '폴더 자동 태그' })).not.toBeInTheDocument()

    vi.restoreAllMocks()
  })

  it('displays per-device mobile backup summary, isolated vault status, and owner scope toggles', async () => {
    vi.spyOn(api, 'listBackups').mockResolvedValue({ backups: [] })
    vi.spyOn(api, 'listStorages').mockResolvedValue({ storages: [] })
    vi.spyOn(api, 'getMobileAdminStatus').mockResolvedValue({
      mobile_enabled: true,
      mobile_host: '127.0.0.1',
      mobile_port: 8766,
      mobile_tailscale_origin: 'https://demo.ts.net',
      server_id: 'srv-1',
      catalog_epoch: 1,
      passphrase_configured: true,
      passphrase_hint: '힌트',
      tailscale: {
        installed: true,
        connected: true,
        dns_name: 'demo.ts.net',
        recommended_origin: 'https://demo.ts.net',
        serve_command: 'tailscale serve --bg 8766',
        stop_command: 'tailscale serve reset',
      },
      presets: { owner: [], friend_curate: [], friend_readonly: [] },
      all_scopes: [],
      active_mobile_reads: 0,
      custom_roles: [
        {
          id: 'role-wife-1',
          name: '아내',
          base_preset: 'friend_readonly',
          allow_backup: true,
          backup_storage_id: 10,
          backup_volume_uuid: 'vol-10',
          backup_volume_rel_path: 'MobileBackup/Wife',
          backup_target_subdir: 'MobileBackup/Wife',
          created_at: '2026-12-31T00:00:00Z',
          updated_at: '2026-12-31T00:00:00Z',
          device_count: 1,
        },
      ],
      pairings: [],
      devices: [
        {
          id: 'dev-owner',
          display_name: '내 iPhone',
          platform: 'ios',
          app_version: '0.2.2',
          preset: 'owner',
          role_id: null,
          scopes: ['library:read', 'upload:append', 'curate:write'],
          created_at: '2026-12-29T00:00:00Z',
          last_seen_at: '2026-12-31T08:00:00Z',
          revoked_at: null,
          revoked_reason: null,
          backup_summary: {
            mode: 'owner_shared',
            configured: true,
            storage_id: 10,
            storage_name: '모바일 백업',
            target_subdir: 'MobileBackup/owner_folder',
            device_uploaded_count: 20,
            folder_uploaded_count: 868,
            last_backup_at: '2026-12-31T05:29:35Z',
            available_base_storages: [
              {
                storage_id: 10,
                storage_name: '모바일 백업',
                base_rel_path: 'MobileBackup',
                status: 'online',
              },
            ],
          },
        },
        {
          id: 'dev-wife',
          display_name: '아내 iPhone',
          platform: 'ios',
          app_version: '1.1.0',
          preset: 'friend_readonly',
          role_id: 'role-wife-1',
          role_name: '아내',
          role_allow_backup: true,
          role_backup_storage_id: 10,
          role_backup_subdir: 'MobileBackup/Wife',
          scopes: ['library:read', 'upload:append'],
          created_at: '2026-12-31T00:00:00Z',
          last_seen_at: '2026-12-31T08:10:00Z',
          revoked_at: null,
          revoked_reason: null,
          backup_summary: {
            mode: 'isolated_role',
            configured: true,
            storage_id: 10,
            storage_name: '모바일 백업',
            target_subdir: 'MobileBackup/Wife',
            device_uploaded_count: 12,
            folder_uploaded_count: 12,
            last_backup_at: '2026-12-31T07:00:00Z',
            available_base_storages: [],
          },
        },
      ],
      events: [],
    })
    const updateDevSpy = vi.spyOn(api, 'updateMobileDevice').mockResolvedValue({ ok: true })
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

    fireEvent.click(screen.getByRole('button', { name: '모바일 연결 · 권한' }))

    expect(await screen.findByText('모바일 백업 / MobileBackup/owner_folder')).toBeInTheDocument()
    expect(screen.getByText(/이 기기 20건 · 폴더 누적 868건/)).toBeInTheDocument()
    expect(screen.getByText('[아내] 모바일 백업 / MobileBackup/Wife')).toBeInTheDocument()
    expect(screen.getByText(/개인 보관함 12건/)).toBeInTheDocument()

    // Toggle metadata:write atomically on connected owner device (without resending preset/scopes)
    const metaToggle = screen.getByLabelText('내 iPhone 원본 회전 및 메타데이터 수정 허용')
    expect(metaToggle).not.toBeChecked()
    fireEvent.click(metaToggle)
    await waitFor(() =>
      expect(updateDevSpy).toHaveBeenCalledWith('dev-owner', {
        toggle_scope: 'metadata:write',
        toggle_enabled: true,
      }),
    )
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('원본 회전 · 촬영일/장소 수정'))

    // Clicking '기준 폴더 설정' jumps back to DAS Library section
    fireEvent.click(screen.getByRole('button', { name: '기준 폴더 설정' }))
    expect(await screen.findByText(/DAS 사진 라이브러리/)).toBeInTheDocument()

    vi.restoreAllMocks()
  })
})
