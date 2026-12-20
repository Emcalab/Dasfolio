import { Suspense, lazy } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App, { LazyErrorBoundary } from '../App'
import { api } from '../api'
import type { MobileBackupActivity } from '../types'

describe('Web P1-10: LazyErrorBoundary recovery on failed dynamic import', () => {
  it('renders fallback UI with reload button instead of crashing when a lazy chunk rejects', async () => {
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {})
    const BrokenLazy = lazy(
      () => Promise.reject(new Error('Failed to fetch dynamically imported module')),
    )

    render(
      <LazyErrorBoundary>
        <Suspense fallback={<div>로딩 중</div>}>
          <BrokenLazy />
        </Suspense>
      </LazyErrorBoundary>,
    )

    await waitFor(() =>
      expect(screen.getByText('화면을 불러오는 중 오류가 발생했습니다.')).toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: '새로고침' })).toBeInTheDocument()
    consoleErr.mockRestore()
  })
})

describe('Web P1-12: Stale REST mobile backup activity must not overwrite newer SSE completion', () => {
  it('ignores delayed REST active_count=1 after SSE already delivered active_count=0', async () => {
    let esInstance: { onmessage: ((ev: MessageEvent) => void) | null } | null = null
    class CapturingEventSource {
      onmessage: ((ev: MessageEvent) => void) | null = null
      constructor() {
        esInstance = this
      }
      close() {}
    }
    vi.stubGlobal('EventSource', CapturingEventSource)

    let resolveDelayedBackup!: (v: MobileBackupActivity) => void
    const delayedBackupPromise = new Promise<MobileBackupActivity>((resolve) => {
      resolveDelayedBackup = resolve
    })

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
      percent: 0,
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
    })
    vi.spyOn(api, 'listAlbums').mockResolvedValue({ albums: [] })
    vi.spyOn(api, 'listSmartCategories').mockResolvedValue({ smart_categories: [] })
    vi.spyOn(api, 'getTimelineBuckets').mockResolvedValue({ buckets: [] })
    vi.spyOn(api, 'queryMedia').mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null })
    vi.spyOn(api, 'getMobileBackupActivity').mockReturnValue(delayedBackupPromise)

    render(<App />)
    await waitFor(() => expect(esInstance?.onmessage).toBeTruthy())

    // 1. SSE delivers active upload -> then completion (active_count = 0) BEFORE delayed REST returns
    act(() => {
      esInstance!.onmessage!(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'mobile_backup_status',
            data: {
              active_count: 0,
              active_uploads: [],
              sha_backfill: { hashed_files: 10, total_files: 10, percent: 100 },
              recent_logs: [],
            },
          }),
        }),
      )
    })

    // 2. Now the stale REST response arrives with active_count=1 (IMG_STALE.DNG)
    await act(async () => {
      resolveDelayedBackup({
        active_count: 1,
        active_uploads: [
          {
            upload_id: 'stale-1',
            device_id: 'dev-1',
            device_name: 'iPhone',
            storage_id: 1,
            storage_name: 'DAS',
            target_subdir: 'MobileBackup/U',
            filename: 'IMG_STALE.DNG',
            file_size: 1000,
            accepted_offset: 500,
            percent: 50,
            phase: 'receiving',
            updated_at: '2026-12-20T00:00:00Z',
          },
        ],
        sha_backfill: { hashed_files: 5, total_files: 10, percent: 50 },
        recent_logs: [],
      })
      await delayedBackupPromise
    })

    // Stale REST must NOT revert the UI back to "백업 중 · IMG_STALE.DNG"!
    expect(screen.queryByText(/IMG_STALE\.DNG/)).not.toBeInTheDocument()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
})
