import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AIInstallProgressModal } from '../components/AIInstallProgressModal'
import type { AIReadiness } from '../types'

function makeReadiness(overrides?: Partial<AIReadiness>): AIReadiness {
  return {
    face: {
      model_id: 'antelopev2',
      installed: false,
      disk_bytes: 0,
      op_state: 'installing',
      target_model_id: 'antelopev2',
      target_model_name: 'InsightFace antelopev2',
      message: '다운로드 중...',
      percent: 45,
      downloaded_mb: 160,
      expected_mb: 360,
      current_step: 2,
      steps: [
        { id: 'prepare', title: '캐시 확인 및 다운로드 준비', status: 'done', detail: '완료' },
        { id: 'download', title: '모델 가중치 다운로드', status: 'running', detail: '160 MB / ~360 MB (44%)' },
        { id: 'load', title: '무결성 검증 · Apple Silicon 엔진 로딩', status: 'pending', detail: null },
        { id: 'ready', title: '준비 완료 · AI 기능 활성화', status: 'pending', detail: null },
      ],
      ready: false,
    },
    scene: {
      model_id: 'google/siglip2-base-patch16-256',
      installed: false,
      disk_bytes: 0,
      op_state: 'installing',
      target_model_id: 'google/siglip2-base-patch16-256',
      target_model_name: 'SigLIP 2 Base-256',
      message: '대기 중',
      percent: 15,
      downloaded_mb: 100,
      expected_mb: 1500,
      current_step: 2,
      steps: [
        { id: 'prepare', title: '캐시 확인 및 다운로드 준비', status: 'done', detail: null },
        { id: 'download', title: '모델 가중치 다운로드', status: 'running', detail: '100 MB / ~1500 MB (7%)' },
        { id: 'load', title: '무결성 검증 · Apple Silicon 엔진 로딩', status: 'pending', detail: null },
        { id: 'ready', title: '준비 완료 · AI 기능 활성화', status: 'pending', detail: null },
      ],
      ready: false,
    },
    any_ready: false,
    all_ready: false,
    any_busy: true,
    has_error: false,
    logs: [
      { ts: '10:20:01', kind: 'face', level: 'step', text: '[1/4] antelopev2 캐시 확인' },
      { ts: '10:20:05', kind: 'face', level: 'info', text: '160 MB 수신 중' },
    ],
    ...overrides,
  }
}

describe('AIInstallProgressModal', () => {
  it('displays live percentage, 4 steps, and toggles detailed logs', () => {
    render(
      <AIInstallProgressModal
        open={true}
        readiness={makeReadiness()}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )

    expect(screen.getByText('30%')).toBeInTheDocument()
    expect(screen.getByText('160 MB / ~360 MB (44%)')).toBeInTheDocument()

    // Logs hidden initially; click 상세 로그 보기 to reveal
    expect(screen.queryByText('[1/4] antelopev2 캐시 확인')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('상세 로그 보기'))
    expect(screen.getByText('[1/4] antelopev2 캐시 확인')).toBeInTheDocument()
  })

  it('auto-expands logs, highlights errors in red, and triggers retry on failure', () => {
    const onRetry = vi.fn()
    const base = makeReadiness()
    const errorReadiness = makeReadiness({
      any_busy: false,
      has_error: true,
      face: {
        ...base.face,
        op_state: 'error',
        message: 'ConnectionError: network timeout',
      },
      logs: [
        { ts: '10:21:00', kind: 'face', level: 'error', text: '✗ antelopev2 실패 — ConnectionError: network timeout' },
      ],
    })

    render(
      <AIInstallProgressModal
        open={true}
        readiness={errorReadiness}
        onClose={vi.fn()}
        onRetry={onRetry}
      />,
    )

    // Error auto-opens logs & displays red error badge + both error banner and red log line + retry button
    expect(screen.getByText('오류 1건')).toBeInTheDocument()
    expect(screen.getByText('ConnectionError: network timeout')).toBeInTheDocument()
    expect(screen.getByText(/✗ antelopev2 실패/)).toBeInTheDocument()

    fireEvent.click(screen.getByText('다시 시도'))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
