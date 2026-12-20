import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FooterStatusBar } from '../components/FooterStatusBar'
import { api } from '../api'
import type { AIReadiness, AIWorkerStatus, IndexerStatus } from '../types'

const RUNNING_INDEXER: IndexerStatus = {
  state: 'running',
  job_id: 1,
  job_type: 'incremental',
  storage_id: 7,
  storage_name: 'BackupHDD1 · Film Scan',
  stage_label: '메타데이터·썸네일 생성 중',
  total: 15817,
  processed: 4200,
  failed: 0,
  percent: 26.6,
  items_per_sec: 11.4,
  eta_seconds: 1019,
  current_file: 'IMG_7001.CR3',
  message: null,
  last_completed_at: null,
  total_library_items: 15817,
  total_failed_items: 0,
}

const IDLE_AI: AIWorkerStatus = {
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
  total_eligible: 4200,
  face_done_count: 0,
  scene_done_count: 0,
  total_faces: 0,
  named_people_count: 0,
  needs_review_count: 0,
}

const READY_AI: AIReadiness = {
  face: {
    model_id: 'antelopev2',
    installed: true,
    disk_bytes: 427000000,
    op_state: 'idle',
    target_model_id: null,
    message: null,
    ready: true,
  },
  scene: {
    model_id: 'google/siglip2-so400m-patch14-384',
    installed: true,
    disk_bytes: 9157000000,
    op_state: 'idle',
    target_model_id: null,
    message: null,
    ready: true,
  },
  any_ready: true,
  all_ready: true,
  any_busy: false,
}

describe('FooterStatusBar Activity Monitor', () => {
  it('shows live indexing folder/file/speed and opens Activity Monitor to start AI analysis', async () => {
    const startAISpy = vi.spyOn(api, 'startAI').mockResolvedValue({ ...IDLE_AI, state: 'running' })
    const onRefresh = vi.fn()
    const onNotify = vi.fn()

    render(
      <FooterStatusBar
        status={RUNNING_INDEXER}
        aiStatus={IDLE_AI}
        aiReadiness={READY_AI}
        storages={[]}
        onOpenAudit={vi.fn()}
        onOpenPeople={vi.fn()}
        onRefresh={onRefresh}
        onNotify={onNotify}
      />,
    )

    // Shows AI waiting pill & current file in footer bar
    expect(screen.getByText('AI 대기 4,200건')).toBeInTheDocument()
    expect(screen.getByText('IMG_7001.CR3')).toBeInTheDocument()

    // Click AI waiting pill to open live Activity Monitor popover
    fireEvent.click(screen.getByText('AI 대기 4,200건'))
    expect(screen.getByRole('dialog', { name: '실시간 작업 모니터' })).toBeInTheDocument()
    expect(screen.getByText(/대상 경로: BackupHDD1 · Film Scan/)).toBeInTheDocument()
    expect(screen.getByText(/처리 중: IMG_7001\.CR3/)).toBeInTheDocument()

    // One-click start AI analysis right from Activity Monitor
    fireEvent.click(screen.getByText('지금 AI 분석 시작 (4,200건)'))
    await waitFor(() => expect(startAISpy).toHaveBeenCalledWith({ mode: 'both' }))
    expect(onRefresh).toHaveBeenCalled()
    startAISpy.mockRestore()
  })

  it('displays live mobile auto-backup pill and upload logs inside Activity Monitor', () => {
    render(
      <FooterStatusBar
        status={{ ...RUNNING_INDEXER, state: 'idle' }}
        aiStatus={IDLE_AI}
        aiReadiness={READY_AI}
        mobileBackupActivity={{
          active_count: 1,
          active_uploads: [
            {
              upload_id: 'u-1',
              device_id: 'dev-1',
              device_name: '내 iPhone',
              storage_id: 10,
              storage_name: '모바일 백업',
              target_subdir: 'MobileBackup/UserA',
              filename: 'IMG_9999.DNG',
              file_size: 16_000_000,
              accepted_offset: 10_000_000,
              percent: 62.5,
              phase: 'receiving',
              updated_at: '2026-12-20T05:00:00Z',
            },
          ],
          sha_backfill: { hashed_files: 500, total_files: 1000, percent: 50.0 },
          recent_logs: [
            {
              id: 1,
              at: '2026-12-20T05:00:00Z',
              event: 'upload_started',
              device_id: 'dev-1',
              device_name: '내 iPhone',
              storage_id: 10,
              storage_name: '모바일 백업',
              filename: 'IMG_9999.DNG',
              rel_path: 'MobileBackup/UserA',
              file_size: 16_000_000,
              detail: '업로드 시작',
            },
          ],
        }}
        storages={[]}
        onOpenAudit={vi.fn()}
        onOpenPeople={vi.fn()}
        onRefresh={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    // Bottom pill shows live mobile backup filename
    const pill = screen.getByText(/백업 중 · IMG_9999\.DNG/)
    expect(pill).toBeInTheDocument()

    // Clicking opens Activity Monitor with mobile backup section & active upload progress
    fireEvent.click(pill)
    expect(screen.getByRole('dialog', { name: '실시간 작업 모니터' })).toBeInTheDocument()
    expect(screen.getByText('모바일 자동 백업')).toBeInTheDocument()
    expect(screen.getAllByText(/63%/).length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('최근 백업 로그')).toBeInTheDocument()
    expect(screen.getByText('50.0%')).toBeInTheDocument()
  })
})
