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

  it('controls SHA backfill pause/resume and distinguishes pause-only safe eject from volume ejection', async () => {
    const pauseShaSpy = vi.spyOn(api, 'pauseShaBackfill').mockResolvedValue({
      ok: true,
      sha_backfill: { hashed_files: 500, total_files: 1000, percent: 50, paused: true, running: false },
    })
    const safeEjectSpy = vi.spyOn(api, 'safeEject').mockResolvedValue({
      ...RUNNING_INDEXER,
      state: 'safe_to_eject',
      eject_requested: false,
      tasks_quiesced: true,
      volumes_ejected: false,
      safe_to_unplug: false,
      ejected: [],
      failed: [],
      message: 'Dasfolio 작업을 안전하게 일시정지했습니다. Finder에서 외장 DAS를 추출한 뒤 분리하세요.',
    })

    const onRefresh = vi.fn()
    render(
      <FooterStatusBar
        status={{ ...RUNNING_INDEXER, state: 'idle' }}
        aiStatus={IDLE_AI}
        aiReadiness={READY_AI}
        mobileBackupActivity={{
          active_count: 0,
          active_uploads: [],
          sha_backfill: {
            hashed_files: 500,
            total_files: 1000,
            percent: 50.0,
            paused: false,
            running: true,
            current_storage: 'BackupDAS',
            current_file: '2025/IMG_001.JPG',
          },
          recent_logs: [],
        }}
        storages={[]}
        onOpenAudit={vi.fn()}
        onOpenPeople={vi.fn()}
        onRefresh={onRefresh}
        onNotify={vi.fn()}
      />,
    )

    // Open Activity Monitor and pause SHA backfill
    fireEvent.click(screen.getByTitle('클릭하여 현재 인덱싱·AI 작업 상세 모니터 열기'))
    expect(screen.getByText(/\[BackupDAS\] 2025\/IMG_001\.JPG/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '일시정지' }))
    await waitFor(() => expect(pauseShaSpy).toHaveBeenCalledTimes(1))

    // Open Safe Eject modal and run pause-only mode (eject_volumes=false)
    fireEvent.click(screen.getByTitle('작업 중지 및 외장 DAS 디스크 자동 추출'))
    fireEvent.click(screen.getByText('안전 일시정지만 수행 (마운트 유지)'))
    await waitFor(() => expect(safeEjectSpy).toHaveBeenCalledWith(false))

    // Must NOT falsely say "이제 DAS를 분리해도 됩니다"
    expect(screen.getByText('안전 일시정지 완료 — Finder에서 추출하세요')).toBeInTheDocument()
    expect(screen.queryByText('이제 DAS를 분리해도 됩니다')).not.toBeInTheDocument()

    pauseShaSpy.mockRestore()
    safeEjectSpy.mockRestore()
  })

  it('shows live background Re-ID pill in footer bar and Re-ID progress card in Activity Monitor', () => {
    render(
      <FooterStatusBar
        status={{ ...RUNNING_INDEXER, state: 'completed' }}
        aiStatus={{
          ...IDLE_AI,
          total_faces: 155025,
          named_people_count: 73,
          reid: { state: 'running', percent: 42, revision: 90 },
        }}
        aiReadiness={READY_AI}
        storages={[]}
        onOpenAudit={vi.fn()}
        onOpenPeople={vi.fn()}
        onRefresh={vi.fn()}
        onNotify={vi.fn()}
      />,
    )

    // Bottom quick bar shows live Re-ID pill even when face/scene worker is idle
    const reidPill = screen.getByText('인물 일괄 매칭 42%')
    expect(reidPill).toBeInTheDocument()

    // Opening Activity Monitor shows Step 2 Re-ID progress instead of misleading "시작 대기"
    fireEvent.click(reidPill)
    expect(screen.getByRole('dialog', { name: '실시간 작업 모니터' })).toBeInTheDocument()
    expect(screen.getByText('전체 인물 일괄 매칭 (Re-ID)')).toBeInTheDocument()
    expect(screen.getByText('진행 중 42%')).toBeInTheDocument()
    expect(screen.getByText(/등록 인물 73명 기준 · 추출된 전체 얼굴 155,025개 자동 매칭/)).toBeInTheDocument()
    expect(screen.queryByText('시작 대기 (수동 실행)')).not.toBeInTheDocument()
  })
})
