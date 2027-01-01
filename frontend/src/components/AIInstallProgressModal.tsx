import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Copy,
  Cpu,
  Loader2,
  RefreshCw,
  Sparkles,
  Terminal,
  X,
  XCircle,
} from 'lucide-react'
import type { AIInstallStep, AIModelReadinessItem, AIReadiness } from '../types'

interface Props {
  open: boolean
  readiness: AIReadiness
  onClose: () => void
  onRetry: () => void
  onOpenPeople?: () => void
}

const FALLBACK_STEPS: AIInstallStep[] = [
  { id: 'prepare', title: '캐시 확인 및 다운로드 준비', status: 'pending', detail: null },
  { id: 'download', title: '모델 가중치 다운로드', status: 'pending', detail: null },
  { id: 'load', title: '무결성 검증 · Apple Silicon 엔진 로딩', status: 'pending', detail: null },
  { id: 'ready', title: '준비 완료 · AI 기능 활성화', status: 'pending', detail: null },
]

function StepRow({ step, index }: { step: AIInstallStep; index: number }) {
  const isError = step.status === 'error'
  const isRunning = step.status === 'running'
  const isDone = step.status === 'done'

  return (
    <div
      className={`flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-lg text-[11px] transition ${
        isError
          ? 'bg-[#FF453A]/12 border border-[#FF453A]/35 text-[#FF6961]'
          : isRunning
            ? 'bg-[#0A84FF]/10 border border-[#0A84FF]/25 text-[#F5F5F7]'
            : isDone
              ? 'text-[#D1D1D6]'
              : 'text-[#636366]'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        {isDone ? (
          <CheckCircle2 className="w-3.5 h-3.5 text-[#30D158] shrink-0" />
        ) : isRunning ? (
          <Loader2 className="w-3.5 h-3.5 text-[#0A84FF] animate-spin shrink-0" />
        ) : isError ? (
          <XCircle className="w-3.5 h-3.5 text-[#FF453A] shrink-0" />
        ) : (
          <Circle className="w-3.5 h-3.5 text-[#48484A] shrink-0" />
        )}
        <span className="truncate font-medium">
          {index + 1}. {step.title}
        </span>
      </div>
      {step.detail && (
        <span
          className={`shrink-0 max-w-[52%] truncate tabular-nums text-[10.5px] ${
            isError
              ? 'text-[#FF453A] font-medium'
              : isRunning
                ? 'text-[#64B5FF]'
                : isDone
                  ? 'text-[#8E8E93]'
                  : 'text-[#636366]'
          }`}
          title={step.detail}
        >
          {step.detail}
        </span>
      )}
    </div>
  )
}

function ModelProgressCard({
  title,
  subtitle,
  item,
}: {
  title: string
  subtitle: string
  item: AIModelReadinessItem
}) {
  const isError = item.op_state === 'error'
  const isBusy = item.op_state === 'installing' || item.op_state === 'updating'
  const isReady = item.ready && !isBusy && !isError
  const pct = isReady ? 100 : Math.max(0, Math.min(100, item.percent ?? 0))
  const steps = item.steps && item.steps.length > 0 ? item.steps : FALLBACK_STEPS
  const displayName = item.target_model_name || item.target_model_id || item.model_id

  return (
    <div
      className={`rounded-xl border p-3.5 space-y-3 transition ${
        isError
          ? 'border-[#FF453A]/45 bg-[#FF453A]/[0.05]'
          : isReady
            ? 'border-[#30D158]/25 bg-[#141417]'
            : isBusy
              ? 'border-[#0A84FF]/35 bg-[#141417]'
              : 'border-white/[0.07] bg-[#141417]'
      }`}
    >
      {/* Card Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-[#F5F5F7]">{title}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.06] text-[#98989D]">
              {subtitle}
            </span>
          </div>
          <div className="text-[11px] text-[#98989D] truncate mt-0.5 font-mono">{displayName}</div>
        </div>

        <div className="text-right shrink-0">
          {isReady ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#30D158]">
              <CheckCircle2 className="w-3.5 h-3.5" />
              완료 (100%)
            </span>
          ) : isError ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#FF453A]">
              <AlertCircle className="w-3.5 h-3.5" />
              오류 발생
            </span>
          ) : isBusy ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#409CFF] tabular-nums">
              <Loader2 className="w-3 h-3 animate-spin" />
              {pct.toFixed(0)}%
            </span>
          ) : (
            <span className="text-[11px] text-[#636366]">대기 중</span>
          )}
          {item.expected_mb ? (
            <div className="text-[10px] text-[#636366] tabular-nums mt-0.5">
              {(item.downloaded_mb ?? 0).toFixed(0)} MB / ~{item.expected_mb} MB
            </div>
          ) : null}
        </div>
      </div>

      {/* Smooth Growing Progress Bar */}
      <div className="h-2 rounded-full bg-white/[0.07] overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-500 ease-out ${
            isError
              ? 'bg-[#FF453A]'
              : isReady
                ? 'bg-[#30D158]'
                : 'bg-gradient-to-r from-[#0A84FF] to-[#5AC8FA]'
          }`}
          style={{ width: `${Math.max(isBusy ? 4 : 0, pct)}%` }}
        />
      </div>

      {/* 4 Step Rows */}
      <div className="space-y-1">
        {steps.map((st, idx) => (
          <StepRow key={st.id} step={st} index={idx} />
        ))}
      </div>

      {/* Red Error Detail Box */}
      {isError && item.message && (
        <div className="rounded-lg bg-[#FF453A]/12 border border-[#FF453A]/35 px-3 py-2 text-[11px] text-[#FF6961] flex items-start gap-2">
          <AlertCircle className="w-3.5 h-3.5 text-[#FF453A] shrink-0 mt-0.5" />
          <span className="break-all leading-relaxed">{item.message}</span>
        </div>
      )}
    </div>
  )
}

export function AIInstallProgressModal({
  open,
  readiness,
  onClose,
  onRetry,
  onOpenPeople,
}: Props) {
  const [showLogs, setShowLogs] = useState(false)
  const [copied, setCopied] = useState(false)
  const logEndRef = useRef<HTMLDivElement | null>(null)

  const logs = readiness.logs || []
  const errorCount = logs.filter((l) => l.level === 'error').length
  const hasError =
    Boolean(readiness.has_error) ||
    readiness.face.op_state === 'error' ||
    readiness.scene.op_state === 'error' ||
    readiness.geo?.op_state === 'error' ||
    readiness.pet?.op_state === 'error'
  const isBusy = readiness.any_busy
  const showGeoCard = Boolean(
    readiness.geo &&
      (readiness.geo.op_state !== 'idle' ||
        readiness.geo.installed ||
        logs.some((l) => l.kind === 'geo')),
  )
  const showPetCard = Boolean(
    readiness.pet &&
      (readiness.pet.op_state !== 'idle' ||
        readiness.pet.installed ||
        logs.some((l) => l.kind === 'pet')),
  )
  const allDone =
    readiness.all_ready &&
    (!showGeoCard || Boolean(readiness.geo?.ready)) &&
    (!showPetCard || Boolean(readiness.pet?.ready)) &&
    !isBusy &&
    !hasError

  // Auto-open log viewer if an error occurs so the user sees the red error immediately
  useEffect(() => {
    if (hasError) {
      setShowLogs(true)
    }
  }, [hasError])

  useEffect(() => {
    if (showLogs) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [logs.length, showLogs])

  if (!open) return null

  const facePct = readiness.face.ready ? 100 : (readiness.face.percent ?? 0)
  const scenePct = readiness.scene.ready ? 100 : (readiness.scene.percent ?? 0)
  const geoPct = readiness.geo ? (readiness.geo.ready ? 100 : (readiness.geo.percent ?? 0)) : 0
  const petPct = readiness.pet ? (readiness.pet.ready ? 100 : (readiness.pet.percent ?? 0)) : 0
  const activePcts = [
    facePct,
    scenePct,
    ...(showGeoCard ? [geoPct] : []),
    ...(showPetCard ? [petPct] : []),
  ]
  const overallPct = Math.round(
    activePcts.reduce((acc, v) => acc + v, 0) / Math.max(1, activePcts.length),
  )

  async function copyLogs() {
    const text = logs
      .map((l) => `[${l.ts}][${l.kind.toUpperCase()}][${l.level.toUpperCase()}] ${l.text}`)
      .join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      // ignore
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl border border-white/[0.11] bg-[#1B1B1F] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                hasError
                  ? 'bg-[#FF453A]/15 text-[#FF453A]'
                  : allDone
                    ? 'bg-[#30D158]/15 text-[#30D158]'
                    : 'bg-[#0A84FF]/15 text-[#0A84FF]'
              }`}
            >
              {hasError ? (
                <AlertCircle className="w-5 h-5" />
              ) : allDone ? (
                <Sparkles className="w-5 h-5" />
              ) : (
                <Cpu className="w-5 h-5" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold text-[#F5F5F7] truncate">
                {hasError
                  ? 'AI 모델 설치 중 오류가 발생했습니다'
                  : allDone
                    ? '로컬 AI 모델 준비 완료!'
                    : '로컬 AI 모델 설치 · 준비 중'}
              </h2>
              <p className="text-[11px] text-[#98989D] mt-0.5 truncate">
                {hasError
                  ? '아래 빨간색 오류 항목과 상세 로그를 확인한 뒤 다시 시도해 주세요.'
                  : allDone
                    ? '이제 모든 사진에서 얼굴 Re-ID 및 자연어 장면 검색을 오프라인으로 사용할 수 있습니다.'
                    : '최초 1회 다운로드 후 100% 오프라인으로 동작합니다. 백그라운드로 닫아도 계속 진행됩니다.'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`px-2.5 py-1 rounded-full text-xs font-semibold tabular-nums ${
                hasError
                  ? 'bg-[#FF453A]/15 text-[#FF453A]'
                  : allDone
                    ? 'bg-[#30D158]/15 text-[#30D158]'
                    : 'bg-[#0A84FF]/15 text-[#409CFF]'
              }`}
            >
              {overallPct}%
            </span>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-white/[0.08] text-[#98989D] hover:text-white transition"
              title="닫기"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Overall Smooth Progress Bar */}
        <div className="px-5 pt-3.5 pb-1 shrink-0">
          <div className="h-2.5 rounded-full bg-white/[0.07] overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ease-out ${
                hasError
                  ? 'bg-[#FF453A]'
                  : allDone
                    ? 'bg-[#30D158]'
                    : 'bg-gradient-to-r from-[#0A84FF] via-[#409CFF] to-[#5AC8FA]'
              }`}
              style={{ width: `${Math.max(isBusy ? 4 : 0, overallPct)}%` }}
            />
          </div>
        </div>

        {/* Body (Scrollable) */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <ModelProgressCard
              title="얼굴 Re-ID"
              subtitle="CoreML / ANE"
              item={readiness.face}
            />
            <ModelProgressCard
              title="장면 검색 · AI 피처"
              subtitle="SigLIP 2 / MPS BF16"
              item={readiness.scene}
            />
            {showPetCard && readiness.pet && (
              <div className={showGeoCard ? '' : 'md:col-span-2'}>
                <ModelProgressCard
                  title="반려동물 개체 Re-ID (DINOv2)"
                  subtitle="Apple Vision + DINOv2-Reg / MPS"
                  item={readiness.pet}
                />
              </div>
            )}
            {showGeoCard && readiness.geo && (
              <div className={showPetCard ? '' : 'md:col-span-2'}>
                <ModelProgressCard
                  title="전용 위치 추정 (GeoCLIP)"
                  subtitle="CLIP ViT-L/14 + 100K GPS / MPS"
                  item={readiness.geo}
                />
              </div>
            )}
          </div>

          {/* Expandable Detailed Step Log Viewer */}
          <div className="rounded-xl border border-white/[0.08] bg-[#141417] overflow-hidden">
            <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
              <button
                onClick={() => setShowLogs((v) => !v)}
                className="flex items-center gap-2 text-xs font-medium text-[#E5E5EA] hover:text-white transition"
              >
                <Terminal className="w-3.5 h-3.5 text-[#98989D]" />
                <span>상세 로그 보기</span>
                <span className="text-[10.5px] text-[#636366] tabular-nums">({logs.length}줄)</span>
                {errorCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded bg-[#FF453A]/20 text-[#FF453A] text-[10px] font-semibold">
                    오류 {errorCount}건
                  </span>
                )}
                {showLogs ? (
                  <ChevronUp className="w-3.5 h-3.5 text-[#98989D]" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 text-[#98989D]" />
                )}
              </button>

              {showLogs && logs.length > 0 && (
                <button
                  onClick={copyLogs}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-[10.5px] text-[#D1D1D6] transition"
                >
                  <Copy className="w-3 h-3" />
                  {copied ? '복사됨' : '로그 복사'}
                </button>
              )}
            </div>

            {showLogs && (
              <div className="border-t border-white/[0.07] bg-[#0B0C0F] px-3 py-2.5 max-h-52 overflow-y-auto font-mono text-[11px] space-y-1">
                {logs.length === 0 ? (
                  <div className="text-[#636366] py-3 text-center">
                    아직 기록된 설치 로그가 없습니다.
                  </div>
                ) : (
                  logs.map((entry, i) => {
                    const isErr = entry.level === 'error'
                    const isSucc = entry.level === 'success'
                    const isStep = entry.level === 'step'
                    return (
                      <div
                        key={`${entry.ts}-${i}`}
                        className={`px-2 py-1 rounded leading-relaxed break-all ${
                          isErr
                            ? 'bg-[#FF453A]/15 border-l-2 border-[#FF453A] text-[#FF6961] font-medium'
                            : isSucc
                              ? 'text-[#30D158]'
                              : isStep
                                ? 'text-[#64B5FF]'
                                : 'text-[#C7C7CC]'
                        }`}
                      >
                        <span className="text-[#636366] mr-2 select-none">{entry.ts}</span>
                        <span
                          className={`uppercase text-[10px] mr-2 px-1 py-0.2 rounded ${
                            isErr
                              ? 'bg-[#FF453A]/25 text-[#FF453A]'
                              : 'bg-white/[0.06] text-[#8E8E93]'
                          }`}
                        >
                          {entry.kind}
                        </span>
                        <span>{entry.text}</span>
                      </div>
                    )
                  })
                )}
                <div ref={logEndRef} />
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#161619] flex items-center justify-between gap-3 shrink-0">
          <div className="text-[11px] text-[#636366]">
            {isBusy
              ? '다운로드 및 Apple Silicon 엔진 초기화가 백그라운드에서 실행 중입니다.'
              : hasError
                ? '네트워크 상태 확인 후 다시 시도해 주세요.'
                : allDone
                  ? '모든 AI 기능이 활성화되었습니다.'
                  : '필요한 모델을 설치하면 인물 · AI 검색이 활성화됩니다.'}
          </div>

          <div className="flex items-center gap-2">
            {hasError && !isBusy && (
              <button
                onClick={onRetry}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#FF453A] hover:bg-[#FF3B30] text-white text-xs font-medium transition"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                다시 시도
              </button>
            )}
            {allDone && onOpenPeople && (
              <button
                onClick={() => {
                  onClose()
                  onOpenPeople()
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium transition"
              >
                <Sparkles className="w-3.5 h-3.5" />
                인물 · AI 열기
              </button>
            )}
            <button
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-xs font-medium transition"
            >
              {isBusy ? '백그라운드에서 계속' : '닫기'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
