import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SelfDiagnosticModal } from './SelfDiagnosticModal'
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
      target: 'photo_2015-05-02_19-46-23.jpg',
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
    expect(screen.getByText('photo_2015-05-02_19-46-23.jpg')).toBeInTheDocument()

    // Opt in to automatic future healing before confirming
    const checkbox = screen.getByRole('checkbox')
    expect(checkbox).not.toBeChecked()
    fireEvent.click(checkbox)
    expect(checkbox).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: '자동 복구 시작' }))
    expect(onConfirmHeal).toHaveBeenCalledWith(true)
  })
})
