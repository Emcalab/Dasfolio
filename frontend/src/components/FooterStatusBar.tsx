import { useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronUp,
  CloudUpload,
  Cpu,
  FileImage,
  Folder,
  HardDrive,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Unplug,
  X,
} from 'lucide-react'
import { api, formatBytes, formatEta } from '../api'
import { faceQueue } from '../../../packages/shared/faceQueue'
import type {
  AIReadiness,
  AIWorkerStatus,
  IndexerStatus,
  MobileBackupActivity,
  StorageItem,
} from '../types'

interface Props {
  status: IndexerStatus
  aiStatus: AIWorkerStatus
  aiReadiness: AIReadiness
  mobileBackupActivity?: MobileBackupActivity | null
  storages: StorageItem[]
  onOpenAudit: () => void
  onOpenPeople: () => void
  onRefresh: () => void
  onNotify: (msg: string) => void
}

function formatLogTime(iso: string): string {
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleTimeString('ko-KR', { hour12: false })
  } catch {
    return ''
  }
}

function backupEventLabel(event: string): { label: string; cls: string } {
  switch (event) {
    case 'uploaded':
      return { label: '업로드 완료', cls: 'bg-[#30D158]/15 text-[#30D158]' }
    case 'dedup_skipped':
      return { label: '중복 건너뜀', cls: 'bg-[#0A84FF]/15 text-[#64D2FF]' }
    case 'check_batch':
      return { label: '중복 확인', cls: 'bg-[#0A84FF]/15 text-[#64D2FF]' }
    case 'upload_started':
      return { label: '전송 시작', cls: 'bg-[#0A84FF]/15 text-[#409CFF]' }
    case 'upload_resumed':
      return { label: '이어서 전송', cls: 'bg-[#0A84FF]/15 text-[#409CFF]' }
    case 'folder_created':
      return { label: '폴더 생성', cls: 'bg-white/[0.09] text-[#E5E5EA]' }
    case 'aborted':
      return { label: '취소됨', cls: 'bg-[#FF9F0A]/15 text-[#FF9F0A]' }
    default:
      return { label: event, cls: 'bg-white/[0.08] text-[#98989D]' }
  }
}

export function FooterStatusBar({
  status,
  aiStatus,
  aiReadiness,
  mobileBackupActivity,
  storages,
  onOpenAudit,
  onOpenPeople,
  onRefresh,
  onNotify,
}: Props) {
  const [activityOpen, setActivityOpen] = useState(false)
  const [ejectModalOpen, setEjectModalOpen] = useState(false)
  const [ejectBusy, setEjectBusy] = useState(false)
  const [ejectResult, setEjectResult] = useState<{
    safe_to_unplug: boolean
    tasks_quiesced: boolean
    eject_requested: boolean
    message: string
    ejected: Array<{ storage_name: string; mount_point: string }>
    failed: Array<{ storage_name: string; error: string }>
  } | null>(null)
  const [shaBusy, setShaBusy] = useState(false)

  const isRunning = status.state === 'running' || status.state === 'pausing'
  const isPaused = status.state === 'paused' || status.state === 'paused_disconnected'
  const isSafeEject = status.state === 'safe_to_eject'
  const isCompleted = status.state === 'completed'
  const onlineCount = storages.filter((s) => s.status === 'online').length
  const pct = Number.isFinite(status.percent) ? Math.max(0, Math.min(100, status.percent)) : 0

  const aiIsRunning = aiStatus.state === 'running' || aiStatus.state === 'loading_models'
  const aiIsPaused = aiStatus.state === 'paused'
  const aiPct = Number.isFinite(aiStatus.percent)
    ? Math.max(0, Math.min(100, aiStatus.percent))
    : 0
  const reid = aiStatus.reid
  const reidRunning = reid?.state === 'running'
  const reidQueued = reid?.state === 'queued'
  const reidActive = reidQueued || reidRunning
  const reidError = reid?.state === 'error'
  const reidPending = reid?.pending_changes ?? 0
  const reidPct = Number.isFinite(reid?.percent)
    ? Math.max(0, Math.min(100, Math.round(reid!.percent)))
    : 0
  const reidShortLabel =
    reidQueued
      ? reidPending > 0
        ? `인물 매칭 대기 (${reidPending}건)`
        : '인물 매칭 대기'
      : reidRunning
        ? reidPct === 99
          ? '인물 매칭 저장 중 99%'
          : `인물 일괄 매칭 ${reidPct}%`
        : reidError
          ? '인물 매칭 실패'
          : ''
  const eligible = Math.max(aiStatus.total_eligible, status.total_library_items > 0 ? aiStatus.total_eligible : 0)
  const facePct = eligible > 0 ? Math.min(100, (aiStatus.face_done_count / eligible) * 100) : 0
  const scenePct = eligible > 0 ? Math.min(100, (aiStatus.scene_done_count / eligible) * 100) : 0
  const geoEligible = aiStatus.geo_eligible ?? 0
  const geoDone = aiStatus.geo_done_count ?? 0
  const geoEstimated = aiStatus.geo_estimated_count ?? 0
  const geoPct = geoEligible > 0 ? Math.min(100, (geoDone / geoEligible) * 100) : 0
  const geoReady = Boolean(aiReadiness.geo?.ready)
  const pendingAI = Math.max(
    0,
    eligible - Math.min(aiStatus.face_done_count, aiStatus.scene_done_count),
  )

  async function handleAction(fn: () => Promise<unknown>, msg?: string) {
    try {
      await fn()
      if (msg) onNotify(msg)
      onRefresh()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '작업 요청 실패')
    }
  }

  async function runSafeEject(ejectVolumes: boolean) {
    setEjectBusy(true)
    setEjectResult(null)
    try {
      const res = await api.safeEject(ejectVolumes)
      setEjectResult({
        safe_to_unplug: Boolean(res.safe_to_unplug),
        tasks_quiesced: Boolean(res.tasks_quiesced ?? res.safe_to_unplug),
        eject_requested: Boolean(res.eject_requested ?? ejectVolumes),
        message:
          res.message ||
          (ejectVolumes
            ? 'DAS를 안전하게 분리할 수 있습니다.'
            : '작업 일시정지를 완료했습니다. Finder에서 DAS를 추출해 주세요.'),
        ejected: res.ejected || [],
        failed: res.failed || [],
      })
      onNotify(
        res.message ||
          (ejectVolumes ? 'DAS 안전 분리 완료' : 'DAS 작업 일시정지 완료'),
      )
      onRefresh()
    } catch (e) {
      const msg = e instanceof Error ? e.message : '안전 분리 실패'
      setEjectResult({
        safe_to_unplug: false,
        tasks_quiesced: false,
        eject_requested: ejectVolumes,
        message: msg,
        ejected: [],
        failed: [{ storage_name: 'DAS', error: msg }],
      })
      onNotify(msg)
    } finally {
      setEjectBusy(false)
    }
  }

  return (
    <>
      {/* Live Activity Monitor Popover (1단계 인덱싱 + 2단계 로컬 AI 상세) */}
      {activityOpen && (
        <div
          role="dialog"
          aria-label="실시간 작업 모니터"
          className="fixed bottom-12 left-4 z-50 w-[min(480px,calc(100vw-2rem))] rounded-2xl border border-white/[0.12] bg-[#1A1A1E]/96 backdrop-blur-2xl shadow-2xl overflow-hidden text-xs"
        >
          <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-[#0A84FF]" />
              <span className="font-semibold text-[#F5F5F7]">실시간 작업 모니터</span>
            </div>
            <button
              type="button"
              onClick={() => setActivityOpen(false)}
              aria-label="작업 모니터 닫기"
              className="p-1 rounded-md hover:bg-white/[0.08] text-[#98989D] hover:text-white"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="p-4 space-y-3.5 max-h-[70vh] overflow-y-auto">
            {/* Step 1: File & Metadata Indexing */}
            <div className="rounded-xl border border-white/[0.08] bg-[#141417] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="px-1.5 py-0.5 rounded bg-[#0A84FF]/15 text-[#409CFF] text-[10px] font-semibold">
                    1단계
                  </span>
                  <span className="font-semibold text-[#F5F5F7]">
                    파일 인덱싱 (메타데이터 · 썸네일 · GPS)
                  </span>
                </div>
                <span
                  className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                    isRunning
                      ? 'bg-[#0A84FF]/20 text-[#409CFF]'
                      : isPaused
                        ? 'bg-[#FF9F0A]/20 text-[#FF9F0A]'
                        : isCompleted || status.total_library_items > 0
                          ? 'bg-[#30D158]/15 text-[#30D158]'
                          : 'bg-white/[0.07] text-[#98989D]'
                  }`}
                >
                  {isRunning
                    ? `진행 중 ${pct.toFixed(1)}%`
                    : isPaused
                      ? `일시정지 ${pct.toFixed(1)}%`
                      : isCompleted || status.total_library_items > 0
                        ? '완료'
                        : '대기'}
                </span>
              </div>

              {(isRunning || isPaused) && (
                <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      isPaused ? 'bg-[#FF9F0A]' : 'bg-[#0A84FF]'
                    }`}
                    style={{ width: `${Math.max(2, pct)}%` }}
                  />
                </div>
              )}

              <div className="space-y-1 text-[11px] text-[#98989D]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#E5E5EA] font-medium truncate">{status.stage_label}</span>
                  {status.total > 0 && (
                    <span className="tabular-nums shrink-0 text-[#D1D1D6]">
                      {status.processed.toLocaleString()} / {status.total.toLocaleString()}건
                    </span>
                  )}
                </div>

                {status.storage_name && (
                  <div className="flex items-center gap-1.5 truncate">
                    <Folder className="w-3 h-3 text-[#636366] shrink-0" />
                    <span className="truncate">대상 경로: {status.storage_name}</span>
                  </div>
                )}

                {status.current_file && (
                  <div className="flex items-center gap-1.5 truncate">
                    <FileImage className="w-3 h-3 text-[#636366] shrink-0" />
                    <span className="font-mono text-[10.5px] text-[#D1D1D6] truncate">
                      처리 중: {status.current_file}
                    </span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-[#636366] tabular-nums pt-0.5">
                  {status.items_per_sec > 0 && <span>속도: {status.items_per_sec.toFixed(1)}건/초</span>}
                  {status.eta_seconds != null && isRunning && (
                    <span>남은 시간: {formatEta(status.eta_seconds)}</span>
                  )}
                  <span>누적 라이브러리: {status.total_library_items.toLocaleString()}건</span>
                  {status.total_failed_items > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setActivityOpen(false)
                        onOpenAudit()
                      }}
                      className="text-[#FF9F0A] hover:underline"
                    >
                      실패 {status.total_failed_items}건 확인
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Step 2: Local AI Analysis */}
            <div className="rounded-xl border border-white/[0.08] bg-[#141417] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="px-1.5 py-0.5 rounded bg-[#BF5AF2]/15 text-[#DA8FFF] text-[10px] font-semibold">
                    2단계
                  </span>
                  <span className="font-semibold text-[#F5F5F7]">
                    로컬 AI 분석 (얼굴 Re-ID · 장면 검색/태그)
                  </span>
                </div>
                <span
                  className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                    aiIsRunning
                      ? 'bg-[#BF5AF2]/20 text-[#DA8FFF]'
                      : reidActive
                        ? 'bg-[#0A84FF]/20 text-[#64D2FF]'
                        : reidError
                          ? 'bg-[#FF453A]/20 text-[#FF6961]'
                          : aiIsPaused
                            ? 'bg-[#FF9F0A]/20 text-[#FF9F0A]'
                            : aiReadiness.any_ready && eligible > 0 && pendingAI === 0
                              ? 'bg-[#30D158]/15 text-[#30D158]'
                              : 'bg-white/[0.07] text-[#98989D]'
                  }`}
                >
                  {aiReadiness.any_busy
                    ? '모델 설치/업데이트 중'
                    : !aiReadiness.any_ready
                      ? '모델 미설치'
                      : aiIsRunning
                        ? `분석 중 ${aiPct.toFixed(1)}%`
                        : reidActive
                          ? reidShortLabel
                          : reidError
                            ? 'Re-ID 오류'
                            : aiIsPaused
                              ? `일시정지 ${aiPct.toFixed(1)}%`
                              : eligible > 0 && pendingAI === 0
                                ? '분석 완료'
                                : '시작 대기 (수동 실행)'}
                </span>
              </div>

              {aiReadiness.any_ready ? (
                <>
                  <p className="text-[11px] text-[#98989D] leading-relaxed">
                    {aiIsRunning
                      ? `${aiStatus.stage_label}${aiStatus.current_file ? ` · ${aiStatus.current_file}` : ''}`
                      : pendingAI > 0
                        ? `AI 분석은 1단계 인덱싱과 별도로 실행됩니다. 이미 인덱싱된 사진 중 ${pendingAI.toLocaleString()}건이 분석 대기 중이며, 지금 바로 시작하거나 인덱싱 완료 후 시작할 수 있습니다.`
                        : eligible > 0
                          ? `인덱싱된 사진 ${eligible.toLocaleString()}건의 AI 분석이 완료되었습니다.`
                          : '사진이 인덱싱되면 여기서 AI 얼굴·장면 분석을 시작할 수 있습니다.'}
                  </p>

                  {/* Face & Scene breakdown progress */}
                  <div className="grid grid-cols-2 gap-2.5 pt-0.5">
                    <div className="rounded-lg bg-white/[0.03] border border-white/[0.06] p-2.5 space-y-1.5">
                      <div className="flex items-center justify-between text-[10.5px]">
                        <span className="text-[#D1D1D6] font-medium">얼굴 인식 (CoreML)</span>
                        <span className="text-[#98989D] tabular-nums">
                          {aiStatus.face_done_count.toLocaleString()} / {eligible.toLocaleString()}
                        </span>
                      </div>
                      <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                        <div
                          className="h-full bg-[#0A84FF] transition-all duration-300"
                          style={{ width: `${facePct}%` }}
                        />
                      </div>
                      <div className="text-[10px] text-[#636366] tabular-nums">
                        얼굴 {aiStatus.total_faces.toLocaleString()}개 · 인물 {aiStatus.named_people_count}명
                      </div>
                    </div>

                    <div className="rounded-lg bg-white/[0.03] border border-white/[0.06] p-2.5 space-y-1.5">
                      <div className="flex items-center justify-between text-[10.5px]">
                        <span className="text-[#D1D1D6] font-medium">장면·태그 (SigLIP 2)</span>
                        <span className="text-[#98989D] tabular-nums">
                          {aiStatus.scene_done_count.toLocaleString()} / {eligible.toLocaleString()}
                        </span>
                      </div>
                      <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                        <div
                          className="h-full bg-[#BF5AF2] transition-all duration-300"
                          style={{ width: `${scenePct}%` }}
                        />
                      </div>
                      <div className="text-[10px] text-[#636366] tabular-nums">
                        {aiIsRunning && aiStatus.items_per_sec > 0
                          ? `${aiStatus.items_per_sec.toFixed(1)}장/초${aiStatus.eta_seconds != null ? ` · ${formatEta(aiStatus.eta_seconds)}` : ''}`
                          : `AI 태그 +${aiStatus.tags_added.toLocaleString()}개`}
                      </div>
                    </div>

                    {((aiStatus.pet_done_count ?? 0) > 0 || (aiStatus.total_pets ?? 0) > 0 || aiStatus.mode === 'pet') && (
                      <div className="col-span-2 rounded-lg bg-white/[0.03] border border-white/[0.06] p-2.5 space-y-1.5">
                        <div className="flex items-center justify-between text-[10.5px]">
                          <span className="text-[#D1D1D6] font-medium">반려동물 인식 (Apple Vision + DINOv2)</span>
                          <span className="text-[#98989D] tabular-nums">
                            {(aiStatus.pet_done_count ?? 0).toLocaleString()} / {eligible.toLocaleString()}
                          </span>
                        </div>
                        <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                          <div
                            className="h-full bg-[#FF9F0A] transition-all duration-300"
                            style={{
                              width: `${eligible > 0 ? Math.min(100, ((aiStatus.pet_done_count ?? 0) / eligible) * 100) : 0}%`,
                            }}
                          />
                        </div>
                        <div className="text-[10px] text-[#636366] tabular-nums">
                          감지 {(aiStatus.total_pets ?? 0).toLocaleString()}건 · 등록 반려동물 {aiStatus.named_pets_count ?? 0}마리
                        </div>
                      </div>
                    )}

                    {(reidActive || reidError || reid?.state === 'completed' || aiStatus.named_people_count > 0) && (
                      <div className="col-span-2 rounded-lg bg-white/[0.03] border border-white/[0.06] p-2.5 space-y-1.5">
                        <div className="flex items-center justify-between text-[10.5px]">
                          <span className="text-[#D1D1D6] font-medium inline-flex items-center gap-1.5">
                            {reidRunning && <Loader2 className="w-3 h-3 animate-spin text-[#64D2FF]" />}
                            전체 인물 일괄 매칭 (Re-ID)
                          </span>
                          <div className="inline-flex items-center gap-2">
                            {reidQueued && (
                              <button
                                type="button"
                                onClick={() =>
                                  void handleAction(
                                    () => faceQueue.waitUntilIdle().then(() => api.flushReIDNow()),
                                    '인물 일괄 매칭을 즉시 시작했습니다.',
                                  )
                                }
                                className="px-1.5 py-0.5 rounded bg-[#0A84FF] hover:bg-[#0071E3] text-white text-[10px] font-medium transition"
                              >
                                지금 실행
                              </button>
                            )}
                            <span
                              className={`tabular-nums font-medium ${
                                reidError
                                  ? 'text-[#FF6961]'
                                  : reidRunning
                                    ? 'text-[#64D2FF]'
                                    : reidQueued
                                      ? 'text-[#FFD60A]'
                                      : reid?.state === 'completed'
                                        ? 'text-[#30D158]'
                                        : 'text-[#98989D]'
                              }`}
                            >
                              {reidQueued
                                ? reidPending > 0
                                  ? `${reidPending}건 대기 중`
                                  : '대기 중'
                                : reidRunning
                                  ? reidPct === 99
                                    ? '결과 저장 중 99%'
                                    : `진행 중 ${reidPct}%`
                                  : reid?.state === 'completed'
                                    ? '완료 100%'
                                    : reidError
                                      ? '매칭 실패'
                                      : '대기'}
                            </span>
                          </div>
                        </div>
                        <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                          <div
                            className={`h-full transition-all duration-300 ${
                              reidError
                                ? 'bg-[#FF453A]'
                                : reid?.state === 'completed'
                                  ? 'bg-[#30D158]'
                                  : reid?.state === 'queued'
                                    ? 'bg-[#0A84FF]/70 animate-pulse'
                                    : 'bg-[#0A84FF]'
                            }`}
                            style={{
                              width:
                                reid?.state === 'completed'
                                  ? '100%'
                                  : reid?.state === 'queued'
                                    ? '100%'
                                    : reid?.state === 'running'
                                      ? `${Math.max(4, reidPct)}%`
                                      : reidError
                                        ? '100%'
                                        : '0%',
                            }}
                          />
                        </div>
                        <div className="text-[10px] text-[#636366] tabular-nums">
                          {reidError
                            ? '등록은 저장됐지만 전체 Re-ID 재매칭에 실패했습니다. 인물·AI 탭에서 다시 시도할 수 있습니다.'
                            : `등록 인물 ${aiStatus.named_people_count}명 기준 · 추출된 전체 얼굴 ${aiStatus.total_faces.toLocaleString()}개 자동 매칭`}
                        </div>
                      </div>
                    )}

                    {(geoReady || geoEstimated > 0) && (
                      <div className="col-span-2 rounded-lg bg-white/[0.03] border border-white/[0.06] p-2.5 space-y-1.5">
                        <div className="flex items-center justify-between text-[10.5px]">
                          <span className="text-[#D1D1D6] font-medium">
                            AI 위치 추정 (GeoCLIP · GPS 없는 사진)
                          </span>
                          <span className="text-[#98989D] tabular-nums">
                            {geoDone.toLocaleString()} / {geoEligible.toLocaleString()}
                          </span>
                        </div>
                        <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                          <div
                            className="h-full bg-[#30D158] transition-all duration-300"
                            style={{ width: `${geoPct}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[10px] text-[#636366] tabular-nums">
                          <span>AI 추정 위치 확정 {geoEstimated.toLocaleString()}건</span>
                          {geoReady && !aiIsRunning && geoEligible > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                handleAction(
                                  () => api.startAI({ mode: 'geo' }),
                                  'GPS 없는 사진에 대해 GeoCLIP 위치 추정을 시작했습니다.',
                                )
                              }
                              className="text-[#DA8FFF] hover:underline font-medium"
                            >
                              위치 추정 실행 →
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Quick AI controls */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-1.5">
                      {aiIsRunning ? (
                        <button
                          type="button"
                          onClick={() =>
                            handleAction(() => api.pauseAI(), 'AI 분석을 일시정지했습니다.')
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-[11px] font-medium transition"
                        >
                          <Pause className="w-3 h-3" />
                          AI 일시정지
                        </button>
                      ) : aiIsPaused ? (
                        <button
                          type="button"
                          onClick={() =>
                            handleAction(() => api.resumeAI(), 'AI 분석을 이어서 시작합니다.')
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#BF5AF2] hover:bg-[#A644DC] text-white text-[11px] font-medium transition"
                        >
                          <Play className="w-3 h-3" />
                          AI 이어하기
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={eligible === 0}
                          onClick={() =>
                            handleAction(
                              () => api.startAI({ mode: 'both' }),
                              '로컬 AI 분석(얼굴 Re-ID + 장면 태그)을 시작했습니다.',
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#BF5AF2] hover:bg-[#A644DC] disabled:opacity-40 text-white text-[11px] font-medium transition"
                        >
                          <Sparkles className="w-3 h-3" />
                          {pendingAI > 0 ? `지금 AI 분석 시작 (${pendingAI.toLocaleString()}건)` : 'AI 분석 다시 확인'}
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setActivityOpen(false)
                        onOpenPeople()
                      }}
                      className="text-[11px] text-[#409CFF] hover:underline"
                    >
                      인물 · AI 탭 열기 →
                    </button>
                  </div>
                </>
              ) : (
                <div className="text-[11px] text-[#98989D]">
                  사이드바의 <strong>AI 모델 설치</strong>를 완료하면 얼굴 Re-ID와 한국어 장면 검색·자동 태깅을 실행할 수 있습니다.
                </div>
              )}
            </div>

            {/* Mobile Auto Backup Live Status & Recent Logs */}
            {mobileBackupActivity && (
              <div className="rounded-xl border border-white/[0.08] bg-[#141417] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CloudUpload className="w-3.5 h-3.5 text-[#30D158]" />
                    <span className="font-semibold text-[#F5F5F7]">모바일 자동 백업</span>
                  </div>
                  <span
                    className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                      mobileBackupActivity.active_count > 0
                        ? 'bg-[#30D158]/20 text-[#30D158]'
                        : 'bg-white/[0.07] text-[#98989D]'
                    }`}
                  >
                    {mobileBackupActivity.active_count > 0
                      ? `전송 중 ${mobileBackupActivity.active_count}건`
                      : '대기'}
                  </span>
                </div>

                {mobileBackupActivity.active_uploads.length > 0 && (
                  <div className="space-y-2">
                    {mobileBackupActivity.active_uploads.map((u) => (
                      <div
                        key={u.upload_id}
                        className="rounded-lg bg-white/[0.04] border border-white/[0.06] px-2.5 py-2 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[#F5F5F7] font-mono text-[11px] truncate">
                            {u.filename}
                          </span>
                          <span className="text-[#30D158] font-medium tabular-nums shrink-0">
                            {u.phase === 'publishing' ? '저장 중' : `${u.percent.toFixed(0)}%`}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[10.5px] text-[#98989D]">
                          <span className="truncate">
                            {u.device_name ? `${u.device_name} · ` : ''}
                            {u.storage_name} / {u.target_subdir}
                          </span>
                          <span className="tabular-nums shrink-0">
                            {formatBytes(u.accepted_offset)} / {formatBytes(u.file_size)}
                          </span>
                        </div>
                        <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                          <div
                            className="h-full bg-[#30D158] transition-all duration-300"
                            style={{ width: `${Math.max(4, u.percent)}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {mobileBackupActivity.sha_backfill.total_files > 0 &&
                  mobileBackupActivity.sha_backfill.percent < 100 && (
                    <div className="rounded-lg bg-white/[0.03] border border-white/[0.06] px-2.5 py-2 space-y-1.5 text-[11px] text-[#98989D] tabular-nums">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          전체 DAS 중복 판별용 해시 색인:{' '}
                          <span className="text-[#E5E5EA]">
                            {mobileBackupActivity.sha_backfill.percent.toFixed(1)}%
                          </span>{' '}
                          ({mobileBackupActivity.sha_backfill.hashed_files.toLocaleString()} /{' '}
                          {mobileBackupActivity.sha_backfill.total_files.toLocaleString()})
                          {mobileBackupActivity.sha_backfill.paused && (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded bg-[#FF9F0A]/15 text-[#FF9F0A] text-[10px]">
                              일시정지됨
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={shaBusy}
                          onClick={async () => {
                            setShaBusy(true)
                            try {
                              if (mobileBackupActivity.sha_backfill.paused) {
                                await api.resumeShaBackfill()
                                onNotify('해시 색인을 재개했습니다.')
                              } else {
                                await api.pauseShaBackfill()
                                onNotify('해시 색인을 일시정지했습니다.')
                              }
                              onRefresh()
                            } catch (e) {
                              onNotify(e instanceof Error ? e.message : '해시 색인 제어 실패')
                            } finally {
                              setShaBusy(false)
                            }
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-[10.5px] shrink-0 disabled:opacity-50"
                        >
                          {mobileBackupActivity.sha_backfill.paused ? (
                            <>
                              <Play className="w-2.5 h-2.5" />
                              재개
                            </>
                          ) : (
                            <>
                              <Pause className="w-2.5 h-2.5" />
                              일시정지
                            </>
                          )}
                        </button>
                      </div>
                      {(mobileBackupActivity.sha_backfill.current_storage ||
                        mobileBackupActivity.sha_backfill.current_file) && (
                        <div className="text-[10px] font-mono text-[#636366] truncate">
                          {mobileBackupActivity.sha_backfill.current_storage
                            ? `[${mobileBackupActivity.sha_backfill.current_storage}] `
                            : ''}
                          {mobileBackupActivity.sha_backfill.current_file || ''}
                        </div>
                      )}
                    </div>
                  )}

                {mobileBackupActivity.recent_logs.length > 0 ? (
                  <div className="space-y-1">
                    <div className="text-[10.5px] text-[#98989D]">최근 백업 로그</div>
                    <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
                      {mobileBackupActivity.recent_logs.slice(0, 20).map((log) => {
                        const badge = backupEventLabel(log.event)
                        return (
                          <div
                            key={log.id}
                            className="flex items-center justify-between gap-2 text-[11px] rounded bg-white/[0.03] px-2 py-1"
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-[10px] font-mono text-[#636366] shrink-0 tabular-nums">
                                {formatLogTime(log.at)}
                              </span>
                              <span className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${badge.cls}`}>
                                {badge.label}
                              </span>
                              <span className="text-[#E5E5EA] font-mono truncate">
                                {log.filename || log.rel_path || log.detail}
                              </span>
                            </div>
                            <span className="text-[10px] text-[#636366] shrink-0 truncate max-w-[90px]">
                              {log.device_name || (log.file_size ? formatBytes(log.file_size) : '')}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="text-[11px] text-[#636366]">
                    최근 모바일 백업 기록이 없습니다. 모바일에서 백업을 시작하면 실시간 전송 현황과 로그가 표시됩니다.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      <footer className="fixed bottom-0 left-0 right-0 z-40 h-10 border-t border-white/[0.08] bg-[#161619]/92 backdrop-blur-xl px-4 flex items-center justify-between gap-3 text-[11px] select-none">
        {/* Left: Clickable live activity summary */}
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setActivityOpen((v) => !v)}
            aria-expanded={activityOpen}
            title="클릭하여 현재 인덱싱·AI 작업 상세 모니터 열기"
            className={`flex items-center gap-2 min-w-0 rounded-md px-2 py-1 -ml-2 transition ${
              activityOpen ? 'bg-white/[0.1]' : 'hover:bg-white/[0.06]'
            }`}
          >
            {isRunning && (
              <>
                <Loader2 className="w-3.5 h-3.5 text-[#0A84FF] animate-spin shrink-0" />
                <span className="font-semibold text-[#F5F5F7] tabular-nums shrink-0">
                  {pct.toFixed(1)}%
                </span>
                <div className="w-24 sm:w-28 h-1.5 rounded-full bg-white/[0.1] overflow-hidden shrink-0">
                  <div
                    className="h-full bg-[#0A84FF] transition-all duration-300"
                    style={{ width: `${Math.max(2, pct)}%` }}
                  />
                </div>
                <span className="text-[#E5E5EA] truncate max-w-[160px] xl:max-w-[240px]">
                  {status.storage_name ? `[${status.storage_name}] ` : ''}
                  {status.stage_label}
                </span>
                {status.current_file && (
                  <span className="text-[#636366] font-mono text-[10.5px] hidden xl:inline truncate max-w-[150px]">
                    {status.current_file}
                  </span>
                )}
                {status.total > 0 && (
                  <span className="text-[#98989D] tabular-nums shrink-0">
                    {status.processed.toLocaleString()}/{status.total.toLocaleString()}
                  </span>
                )}
                {status.items_per_sec > 0 && (
                  <span className="text-[#636366] tabular-nums hidden md:inline shrink-0">
                    · {status.items_per_sec.toFixed(1)}/s
                  </span>
                )}
                {status.eta_seconds != null && (
                  <span className="text-[#636366] hidden lg:inline shrink-0">
                    · {formatEta(status.eta_seconds)}
                  </span>
                )}
              </>
            )}

            {isPaused && (
              <>
                <Pause className="w-3.5 h-3.5 text-[#FF9F0A] shrink-0" />
                <span className="font-semibold text-[#F5F5F7] tabular-nums">{pct.toFixed(1)}%</span>
                <div className="w-20 h-1.5 rounded-full bg-white/[0.1] overflow-hidden shrink-0">
                  <div className="h-full bg-[#FF9F0A]" style={{ width: `${Math.max(2, pct)}%` }} />
                </div>
                <span className="text-[#98989D] truncate">{status.stage_label}</span>
              </>
            )}

            {isSafeEject && (
              <>
                <span className="w-2 h-2 rounded-full bg-[#30D158] shrink-0" />
                <span className="text-[#E5E5EA] font-medium truncate">
                  DAS를 안전하게 분리할 수 있습니다
                </span>
              </>
            )}

            {isCompleted && (
              <>
                <span className="w-2 h-2 rounded-full bg-[#30D158] shrink-0" />
                <span className="font-medium text-[#F5F5F7] tabular-nums">100%</span>
                <span className="text-[#98989D] truncate">
                  인덱싱 완료 · {status.total_library_items.toLocaleString()}항목
                </span>
              </>
            )}

            {(status.state === 'idle' || status.state === 'error') && (
              <>
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    status.state === 'error' ? 'bg-[#FF453A]' : 'bg-[#636366]'
                  }`}
                />
                <span className={status.state === 'error' ? 'text-[#FF453A]' : 'text-[#98989D]'}>
                  {status.state === 'error'
                    ? status.stage_label
                    : status.total_library_items > 0
                      ? `인덱싱 완료 (${status.total_library_items.toLocaleString()}항목)`
                      : '대기 중 · DAS 경로를 연결하세요'}
                </span>
              </>
            )}

            <ChevronUp
              className={`w-3.5 h-3.5 text-[#636366] shrink-0 transition-transform ${
                activityOpen ? 'rotate-180 text-[#F5F5F7]' : ''
              }`}
            />
          </button>

          {status.total_failed_items > 0 && (
            <button
              onClick={onOpenAudit}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 bg-[#FF9F0A]/15 text-[#FF9F0A] hover:bg-[#FF9F0A]/25 transition shrink-0"
            >
              <AlertTriangle className="w-3 h-3" />
              실패 {status.total_failed_items}
            </button>
          )}

          {aiReadiness.any_busy && (
            <button
              type="button"
              onClick={() => setActivityOpen(true)}
              className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 bg-white/[0.07] text-[#E5E5EA] shrink-0"
            >
              <Loader2 className="w-3 h-3 animate-spin text-[#0A84FF]" />
              <span>
                {aiReadiness.face.op_state === 'updating' ||
                aiReadiness.scene.op_state === 'updating'
                  ? 'AI 모델 업데이트 중'
                  : 'AI 모델 설치 중'}
              </span>
            </button>
          )}

          {!aiReadiness.any_busy && (aiIsRunning || aiIsPaused) && (
            <button
              type="button"
              onClick={() => setActivityOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 bg-[#BF5AF2]/18 hover:bg-[#BF5AF2]/28 text-[#E5E5EA] transition shrink-0"
              title="클릭하여 AI 분석 상세 진행률 보기"
            >
              {aiIsRunning ? (
                <Loader2 className="w-3 h-3 animate-spin text-[#DA8FFF]" />
              ) : (
                <Pause className="w-3 h-3 text-[#FF9F0A]" />
              )}
              <span className="tabular-nums font-medium">AI {aiPct.toFixed(1)}%</span>
            </button>
          )}

          {!aiReadiness.any_busy && !aiIsRunning && !aiIsPaused && aiReadiness.any_ready && pendingAI > 0 && (
            <button
              type="button"
              onClick={() => setActivityOpen(true)}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 bg-[#BF5AF2]/15 hover:bg-[#BF5AF2]/25 text-[#DA8FFF] transition shrink-0"
              title="AI 분석은 수동으로 시작할 수 있습니다. 클릭하여 작업 모니터 열기"
            >
              <Cpu className="w-3 h-3" />
              <span className="tabular-nums">AI 대기 {pendingAI.toLocaleString()}건</span>
            </button>
          )}

          {reidActive && (
            <button
              type="button"
              onClick={() => setActivityOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 bg-[#0A84FF]/18 hover:bg-[#0A84FF]/28 text-[#64D2FF] transition shrink-0"
              title="대표 얼굴 기준으로 전체 얼굴을 자동 매칭 중입니다. 클릭하여 상세 모니터 열기"
            >
              <Loader2 className="w-3 h-3 animate-spin text-[#64D2FF]" />
              <span className="tabular-nums font-medium">{reidShortLabel}</span>
            </button>
          )}

          {reidError && (
            <button
              type="button"
              onClick={() => setActivityOpen(true)}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 bg-[#FF453A]/18 hover:bg-[#FF453A]/28 text-[#FF6961] transition shrink-0"
              title="전체 인물 Re-ID 매칭 중 오류가 발생했습니다. 클릭하여 확인"
            >
              <AlertTriangle className="w-3 h-3" />
              <span>Re-ID 실패</span>
            </button>
          )}

          {mobileBackupActivity && mobileBackupActivity.active_count > 0 && (
            <button
              type="button"
              onClick={() => setActivityOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 bg-[#30D158]/18 hover:bg-[#30D158]/28 text-[#E5E5EA] transition shrink-0 max-w-[240px]"
              title="클릭하여 모바일 백업 실시간 로그 보기"
            >
              <Loader2 className="w-3 h-3 animate-spin text-[#30D158] shrink-0" />
              <span className="truncate font-medium">
                백업 중 · {mobileBackupActivity.active_uploads[0]?.filename || ''}
                {mobileBackupActivity.active_uploads[0]
                  ? ` ${Math.round(mobileBackupActivity.active_uploads[0].percent)}%`
                  : ''}
                {mobileBackupActivity.active_count > 1
                  ? ` 외 ${mobileBackupActivity.active_count - 1}`
                  : ''}
              </span>
            </button>
          )}
        </div>

        {/* Right: Quiet macOS Toolbar Controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          {isRunning ? (
            <>
              <button
                onClick={() =>
                  handleAction(() => api.pauseIndexer(), '인덱싱 일시정지를 요청했습니다.')
                }
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.07] hover:bg-white/[0.12] px-2 py-1 text-[#E5E5EA] transition"
              >
                <Pause className="w-3 h-3" />
                일시정지
              </button>
              <button
                onClick={() => {
                  setEjectResult(null)
                  setEjectModalOpen(true)
                }}
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.09] hover:bg-white/[0.15] px-2 py-1 text-[#F5F5F7] transition"
              >
                <Unplug className="w-3 h-3" />
                DAS 안전 분리
              </button>
            </>
          ) : (
            <>
              {isPaused && (
                <button
                  onClick={() =>
                    handleAction(() => api.resumeIndexer(), '중단된 지점부터 이어서 인덱싱합니다.')
                  }
                  className="inline-flex items-center gap-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] px-2.5 py-1 text-white font-medium transition"
                >
                  <Play className="w-3 h-3" />
                  이어서 시작
                </button>
              )}
              <button
                onClick={() => handleAction(() => api.startIndexer(), '증분 스캔을 시작했습니다.')}
                disabled={storages.length === 0}
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] hover:bg-white/[0.11] disabled:opacity-35 px-2 py-1 text-[#E5E5EA] transition"
              >
                <RefreshCw className="w-3 h-3" />
                동기화
              </button>
              <button
                onClick={() => {
                  setEjectResult(null)
                  setEjectModalOpen(true)
                }}
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] hover:bg-white/[0.11] px-2 py-1 text-[#E5E5EA] transition"
                title="작업 중지 및 외장 DAS 디스크 자동 추출"
              >
                <Unplug className="w-3 h-3" />
                <span className="hidden sm:inline">안전 분리</span>
              </button>
            </>
          )}

          <div className="h-3.5 w-px bg-white/[0.09] mx-1" />

          <div className="inline-flex items-center gap-1.5 text-[#98989D] tabular-nums">
            <HardDrive className="w-3.5 h-3.5" />
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                onlineCount > 0 ? 'bg-[#30D158]' : 'bg-[#636366]'
              }`}
            />
            <span>
              DAS {onlineCount}/{storages.length}
            </span>
          </div>
        </div>
      </footer>

      {/* macOS Sheet-style Safe Eject Modal */}
      {ejectModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-white/[0.12] bg-[#1C1C20] shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm text-[#F5F5F7]">DAS 안전 분리</h3>
              <button
                onClick={() => setEjectModalOpen(false)}
                className="p-1 rounded-md hover:bg-white/[0.08] text-[#98989D]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!ejectResult ? (
              <>
                <p className="text-xs text-[#98989D] leading-relaxed">
                  진행 중인 인덱싱과 SQLite DB 체크포인트를 안전하게 마무리합니다. 외장 볼륨(/Volumes)은 macOS 자동 추출까지 함께 진행할 수 있습니다.
                </p>
                <div className="space-y-2">
                  <button
                    disabled={ejectBusy}
                    onClick={() => runSafeEject(true)}
                    className="w-full rounded-xl bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 px-4 py-3 text-left transition"
                  >
                    <div className="text-xs font-semibold text-white flex items-center gap-1.5">
                      {ejectBusy ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Unplug className="w-3.5 h-3.5" />
                      )}
                      안전 분리 + 외장 DAS 자동 추출
                    </div>
                    <div className="text-[11px] text-white/80 mt-0.5">
                      작업 정리·DB 저장 후 macOS diskutil eject 실행
                    </div>
                  </button>

                  <button
                    disabled={ejectBusy}
                    onClick={() => runSafeEject(false)}
                    className="w-full rounded-xl bg-white/[0.06] hover:bg-white/[0.1] disabled:opacity-50 border border-white/[0.08] px-4 py-3 text-left transition"
                  >
                    <div className="text-xs font-medium text-[#F5F5F7] flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 text-[#98989D]" />
                      안전 일시정지만 수행 (마운트 유지)
                    </div>
                    <div className="text-[11px] text-[#98989D] mt-0.5">
                      Dasfolio 작업만 중지하고 Finder에서 직접 추출
                    </div>
                  </button>
                </div>
              </>
            ) : (
              <div className="space-y-3">
                <div className="rounded-xl border border-white/[0.08] bg-[#141417] p-4 text-xs leading-relaxed space-y-1.5">
                  <div className="font-semibold text-sm text-[#F5F5F7] flex items-center gap-1.5">
                    {ejectResult.safe_to_unplug ? (
                      <>
                        <CheckCircle2 className="w-4 h-4 text-[#30D158]" />
                        이제 DAS를 분리해도 됩니다
                      </>
                    ) : !ejectResult.eject_requested && ejectResult.tasks_quiesced ? (
                      <>
                        <ShieldCheck className="w-4 h-4 text-[#0A84FF]" />
                        안전 일시정지 완료 — Finder에서 추출하세요
                      </>
                    ) : (
                      <>
                        <AlertTriangle className="w-4 h-4 text-[#FF9F0A]" />
                        일부 볼륨이 사용 중입니다
                      </>
                    )}
                  </div>
                  <p className="text-[#98989D]">{ejectResult.message}</p>
                </div>

                {ejectResult.ejected.length > 0 && (
                  <div className="text-[11px] text-[#98989D] space-y-1">
                    {ejectResult.ejected.map((e) => (
                      <div key={e.mount_point}>
                        추출 완료: <span className="text-[#F5F5F7]">{e.storage_name}</span> ({e.mount_point})
                      </div>
                    ))}
                  </div>
                )}

                {ejectResult.failed.length > 0 && (
                  <div className="text-[11px] text-[#FF453A] space-y-1">
                    {ejectResult.failed.map((f, i) => (
                      <div key={i}>
                        {f.storage_name}: {f.error}
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex justify-end">
                  <button
                    onClick={() => setEjectModalOpen(false)}
                    className="px-4 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-xs text-white font-medium"
                  >
                    확인
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
