import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { api } from '../api'
import { SelfDiagnosticModal } from './SelfDiagnosticModal'
import { SelfDiagnosticSettings } from './SelfDiagnosticSettings'
import type { SystemDiagnosticsReport } from '../types'

const sampleReport: SystemDiagnosticsReport = {
  status: 'critical',
  auto_self_heal: false,
  checked_at: '2026-12-30T01:30:00Z',
  issues: [
    {
      code: 'preview_quiesce_fallback',
      severity: 'critical',
      feature: '사진 프리뷰',
      target: 'sample_photo.jpg',
      detail: '저장소 읽기 잠김으로 인해 고해상도 프리뷰 대신 400px 썸네일이 반환되었습니다.',
      heal_action: 'resume_storage',
      requires_restart: false,
      count: 1,
      detected_at: '2026-12-30T01:30:00Z',
    },
  ],
  metrics: {
    pid: 1234,
    instance_id: 'inst-1',
    db_ok: true,
    db_latency_ms: 0.4,
    wal_bytes: 1024,
    storage_quiesce_all: true,
    storage_quiesced_count: 0,
    active_storage_ops: 0,
    face_directory_alive: true,
    photo_stacks_alive: true,
    disk_free_bytes: 50_000_000_000,
    last_heal_at: null,
    last_heal_summary: null,
  },
}

describe('SelfDiagnosticModal', () => {
  it('displays exact feature and filename and passes auto-heal opt-in on confirm', () => {
    const onConfirmHeal = vi.fn()
    const onDismiss = vi.fn()

    render(
      <SelfDiagnosticModal
        report={sampleReport}
        healing={false}
        onConfirmHeal={onConfirmHeal}
        onDismiss={onDismiss}
      />,
    )

    expect(screen.getByText('멈춤 · 저하 현상이 확인되었습니다')).toBeInTheDocument()
    expect(screen.getByText('사진 프리뷰')).toBeInTheDocument()
    expect(screen.getByText('sample_photo.jpg')).toBeInTheDocument()

    // Opt in to automatic future healing before confirming
    const checkbox = screen.getByRole('checkbox')
    expect(checkbox).not.toBeChecked()
    fireEvent.click(checkbox)
    expect(checkbox).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: '자동 복구 시작' }))
    expect(onConfirmHeal).toHaveBeenCalledWith(true)
  })
})

describe('SelfDiagnosticSettings', () => {
  it('loads diagnostics, runs one-click self-heal, and persists auto_self_heal toggle', async () => {
    const getSpy = vi.spyOn(api, 'getSystemDiagnostics').mockResolvedValue(sampleReport)
    const healSpy = vi.spyOn(api, 'runSystemSelfHeal').mockResolvedValue({
      ok: true,
      healed_actions: ['저장소 읽기 잠금 해제'],
      summary: '저장소 읽기 잠금 해제',
      auto_self_heal: false,
      diagnostics: { ...sampleReport, status: 'ok', issues: [] },
    })
    const patchSpy = vi.spyOn(api, 'patchRuntimeSettings').mockResolvedValue({
      runtime: {} as never,
    })

    render(<SelfDiagnosticSettings isLocalClient={true} onNotify={vi.fn()} />)
    expect(await screen.findByText('sample_photo.jpg')).toBeInTheDocument()
    expect(getSpy).toHaveBeenCalled()

    // Toggle auto_self_heal setting
    const toggle = screen.getByRole('checkbox')
    fireEvent.click(toggle)
    await waitFor(() => expect(patchSpy).toHaveBeenCalledWith({ auto_self_heal: true }))

    // Trigger manual self-heal
    fireEvent.click(screen.getByRole('button', { name: '지금 자동 복구 실행' }))
    await waitFor(() => expect(healSpy).toHaveBeenCalledWith('all'))
    expect(await screen.findByText('현재 감지된 멈춤·잠김 이상이 없습니다.')).toBeInTheDocument()
    vi.restoreAllMocks()
  })
})
