import { useEffect, useState } from 'react'
import { ArrowRight, CheckCircle2, Download, Loader2, X } from 'lucide-react'
import { api, formatBytes } from '../api'
import type { AIModelCatalogPayload, AIModelComparison, AIModelSpec } from '../types'

interface Props {
  onModelSwitched: () => void
  onOpenInstallProgress: () => void
  onNotify: (msg: string) => void
}

function DeltaBadge({
  value,
  unit = '점',
  invertColor = false,
}: {
  value: number
  unit?: string
  invertColor?: boolean
}) {
  if (value === 0) return <span className="text-[11px] text-[#636366]">동일</span>
  const positive = invertColor ? value < 0 : value > 0
  return (
    <span
      className={`text-[11px] font-medium px-1.5 py-0.5 rounded tabular-nums ${
        positive ? 'bg-[#30D158]/15 text-[#30D158]' : 'bg-[#FF9F0A]/15 text-[#FF9F0A]'
      }`}
    >
      {value > 0 ? `+${value}` : value}
      {unit}
    </span>
  )
}

function CompareBar({
  label,
  currentVal,
  targetVal,
  delta,
}: {
  label: string
  currentVal: number
  targetVal: number
  delta: number
}) {
  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex items-center justify-between">
        <span className="text-[#E5E5EA] font-medium">{label}</span>
        <div className="flex items-center gap-2 tabular-nums">
          <span className="text-[#636366]">{currentVal}</span>
          <ArrowRight className="w-3 h-3 text-[#636366]" />
          <span className="font-semibold text-[#F5F5F7]">{targetVal}</span>
          <DeltaBadge value={delta} />
        </div>
      </div>
      <div className="space-y-1">
        <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
          <div className="h-full bg-[#636366]" style={{ width: `${currentVal}%` }} />
        </div>
        <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
          <div
            className="h-full bg-[#0A84FF] transition-all duration-500"
            style={{ width: `${targetVal}%` }}
          />
        </div>
      </div>
    </div>
  )
}

export function AIModelManager({ onModelSwitched, onOpenInstallProgress, onNotify }: Props) {
  const [catalog, setCatalog] = useState<AIModelCatalogPayload | null>(null)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [comparison, setComparison] = useState<AIModelComparison | null>(null)
  const [switching, setSwitching] = useState(false)

  async function loadCatalog() {
    try {
      const res = await api.listAIModels()
      setCatalog(res)
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    loadCatalog()
  }, [])

  async function handleDownload(model: AIModelSpec) {
    setDownloadingId(model.id)
    onOpenInstallProgress()
    try {
      await api.downloadAIModel(model.kind, model.id)
      onNotify(`'${model.name}' 모델 다운로드를 시작했습니다.`)
      await loadCatalog()
      onModelSwitched()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '모델 다운로드 실패')
    } finally {
      setDownloadingId(null)
    }
  }

  async function openCompare(model: AIModelSpec) {
    try {
      const cmp = await api.compareAIModels(model.kind, model.id)
      setComparison(cmp)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '모델 비교 정보를 불러올 수 없습니다.')
    }
  }

  async function confirmSwitch(reembedNow: boolean, downloadNow = true) {
    if (!comparison) return
    setSwitching(true)
    if (downloadNow) onOpenInstallProgress()
    try {
      await api.switchAIModel(comparison.kind, comparison.target.id, reembedNow, downloadNow)
      onNotify(
        downloadNow
          ? `'${comparison.target.name}' 업데이트를 시작했습니다. 완료될 때까지 관련 AI 기능은 비활성화됩니다.`
          : `'${comparison.target.name}'로 변경했습니다. 모델 설치 전까지 관련 AI 기능은 비활성화됩니다.`,
      )
      setComparison(null)
      await loadCatalog()
      onModelSwitched()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '모델 전환 실패')
    } finally {
      setSwitching(false)
    }
  }

  if (!catalog) return null

  function renderModelList(title: string, models: AIModelSpec[]) {
    return (
      <div className="space-y-2">
        <div className="text-xs font-medium text-[#98989D]">{title}</div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {models.map((m) => (
            <div
              key={m.id}
              className={`rounded-xl border p-3.5 flex flex-col justify-between gap-3 transition ${
                m.is_active
                  ? 'border-[#0A84FF]/60 bg-[#0A84FF]/[0.07]'
                  : 'border-white/[0.07] bg-[#141417]'
              }`}
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-xs text-[#F5F5F7]">{m.name}</div>
                    <div className="text-[10px] text-[#636366] mt-0.5">{m.architecture}</div>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-medium shrink-0 ${
                      m.is_active
                        ? 'bg-[#0A84FF]/20 text-[#64B5FF]'
                        : 'bg-white/[0.06] text-[#98989D]'
                    }`}
                  >
                    {m.is_active ? '사용 중' : m.tier_label}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5 text-[11px] pt-1">
                  <div className="space-y-1">
                    <div className="flex justify-between text-[#98989D]">
                      <span>정확도</span>
                      <span className="text-[#F5F5F7] tabular-nums">{m.accuracy_score}</span>
                    </div>
                    <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                      <div className="h-full bg-[#F5F5F7]" style={{ width: `${m.accuracy_score}%` }} />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <div className="flex justify-between text-[#98989D]">
                      <span>속도</span>
                      <span className="text-[#F5F5F7] tabular-nums">{m.speed_score}</span>
                    </div>
                    <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                      <div className="h-full bg-[#0A84FF]" style={{ width: `${m.speed_score}%` }} />
                    </div>
                  </div>
                </div>

                <div className="text-[10px] text-[#636366] flex flex-wrap gap-x-2.5 tabular-nums">
                  <span>
                    {m.download_size_mb >= 1000
                      ? `${(m.download_size_mb / 1000).toFixed(1)} GB`
                      : `${m.download_size_mb} MB`}
                  </span>
                  <span>RAM {m.ram_gb}GB</span>
                  <span className={m.downloaded ? 'text-[#30D158]' : 'text-[#636366]'}>
                    {m.downloaded ? `설치됨 (${formatBytes(m.disk_bytes)})` : '미설치'}
                  </span>
                </div>
                <p className="text-[11px] text-[#98989D] leading-relaxed">{m.recommended_for}</p>
              </div>

              <div className="flex items-center gap-1.5 pt-1">
                {!m.downloaded && (
                  <button
                    disabled={downloadingId !== null}
                    onClick={() => handleDownload(m)}
                    className="px-2.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-40 text-[11px] text-[#E5E5EA] inline-flex items-center gap-1"
                  >
                    {downloadingId === m.id ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Download className="w-3 h-3" />
                    )}
                    받기
                  </button>
                )}
                {!m.is_active ? (
                  <button
                    onClick={() => openCompare(m)}
                    className="flex-1 px-2.5 py-1.5 rounded-lg bg-white/[0.09] hover:bg-[#0A84FF] text-[11px] text-[#F5F5F7] font-medium transition"
                  >
                    성능 비교 후 변경
                  </button>
                ) : (
                  <div className="flex-1 text-center text-[11px] text-[#30D158] font-medium inline-flex items-center justify-center gap-1 py-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    활성 모델
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4 pt-4 border-t border-white/[0.06]">
      {catalog.readiness.any_busy && (
        <div className="rounded-xl border border-[#0A84FF]/30 bg-[#0A84FF]/10 px-4 py-3 flex items-center justify-between gap-2.5 text-xs text-[#E5E5EA]">
          <span className="inline-flex items-center gap-2.5">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0A84FF] shrink-0" />
            <span>AI 모델 설치/업데이트 진행 중 — 완료 전까지 관련 AI 기능이 비활성화됩니다.</span>
          </span>
          <button
            onClick={onOpenInstallProgress}
            className="px-2.5 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] text-white text-[11px] font-medium shrink-0"
          >
            진행 상태 · 로그 보기
          </button>
        </div>
      )}

      {!catalog.readiness.all_ready && !catalog.readiness.any_busy && (
        <div className="rounded-xl border border-white/[0.08] bg-[#141417] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <span className="text-[#98989D]">
            미설치된 활성 AI 모델이 있어 관련 AI 메뉴가 비활성화되어 있습니다.
          </span>
          <div className="relative group">
            <button
              onClick={async () => {
                onOpenInstallProgress()
                await api.installAIModels('both')
                onNotify('활성 AI 모델 1회성 설치를 시작했습니다.')
                await loadCatalog()
                onModelSwitched()
              }}
              title="1회성으로 동작됩니다. 최초 1회 다운로드 후 오프라인으로 동작합니다."
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium transition"
            >
              <Download className="w-3.5 h-3.5" />
              AI 모델 설치
            </button>
            <div className="pointer-events-none opacity-0 group-hover:opacity-100 transition absolute right-0 bottom-full mb-2 w-60 rounded-lg border border-white/[0.12] bg-[#232328] px-3 py-2 text-[11px] text-[#E5E5EA] shadow-xl z-20">
              1회성으로 동작됩니다. 최초 1회 설치 후에는 버튼이 사라지고 오프라인으로 동작합니다.
            </div>
          </div>
        </div>
      )}

      {renderModelList('얼굴 Re-ID 모델 (Apple Neural Engine / CoreML)', catalog.face_models)}
      {renderModelList('장면 검색 · AI 피처 모델 (SigLIP 2 / MPS)', catalog.scene_models)}
      {catalog.pet_models && catalog.pet_models.length > 0 &&
        renderModelList('반려동물 개체 Re-ID 모델 (Apple Vision 감지 + DINOv2-Reg · Apache 2.0 · 선택)', catalog.pet_models)}
      {catalog.geo_models && catalog.geo_models.length > 0 &&
        renderModelList('전용 AI 위치 추정 모델 (GeoCLIP · GPS/날짜 없는 옛날 사진용)', catalog.geo_models)}

      {/* Model Comparison Sheet Modal */}
      {comparison && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-white/[0.12] bg-[#1C1C20] shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-sm text-[#F5F5F7]">AI 모델 성능 비교</h3>
                <p className="text-[11px] text-[#98989D] mt-0.5">
                  현재 모델과 선택한 모델의 성능·속도·용량 차이를 확인하세요.
                </p>
              </div>
              <button
                onClick={() => setComparison(null)}
                className="p-1 rounded-md hover:bg-white/[0.08] text-[#98989D]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="rounded-xl border border-white/[0.07] bg-[#141417] p-3.5">
                  <div className="text-[10px] text-[#636366]">현재 모델</div>
                  <div className="font-semibold text-sm text-[#F5F5F7] mt-1">
                    {comparison.current.name}
                  </div>
                  <div className="text-[11px] text-[#98989D] mt-0.5">
                    {comparison.current.architecture}
                  </div>
                  <div className="text-[11px] text-[#636366] mt-1.5">
                    {comparison.current.download_size_mb} MB · RAM {comparison.current.ram_gb}GB ·{' '}
                    {comparison.current.relative_speed_text}
                  </div>
                </div>

                <div className="rounded-xl border border-[#0A84FF]/50 bg-[#0A84FF]/[0.07] p-3.5">
                  <div className="text-[10px] text-[#64B5FF]">업데이트 후보</div>
                  <div className="font-semibold text-sm text-white mt-1">
                    {comparison.target.name}
                  </div>
                  <div className="text-[11px] text-[#E5E5EA] mt-0.5">
                    {comparison.target.architecture}
                  </div>
                  <div className="text-[11px] text-[#98989D] mt-1.5">
                    {comparison.target.download_size_mb} MB · RAM {comparison.target.ram_gb}GB ·{' '}
                    {comparison.target.relative_speed_text}
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-white/[0.07] bg-[#141417] p-4 space-y-3.5">
                <CompareBar
                  label="인식 · 검색 정확도"
                  currentVal={comparison.current.accuracy_score}
                  targetVal={comparison.target.accuracy_score}
                  delta={comparison.deltas.accuracy}
                />
                <CompareBar
                  label="처리 속도"
                  currentVal={comparison.current.speed_score}
                  targetVal={comparison.target.speed_score}
                  delta={comparison.deltas.speed}
                />
                <CompareBar
                  label={comparison.target.specialty_label}
                  currentVal={comparison.current.specialty_score}
                  targetVal={comparison.target.specialty_score}
                  delta={comparison.deltas.specialty}
                />
                <div className="pt-2 border-t border-white/[0.06] flex flex-wrap gap-3 text-xs text-[#98989D]">
                  <span className="inline-flex items-center gap-1.5">
                    디스크:
                    <DeltaBadge value={comparison.deltas.download_size_mb} unit=" MB" invertColor />
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    RAM:
                    <DeltaBadge value={comparison.deltas.ram_gb} unit=" GB" invertColor />
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="rounded-xl border border-white/[0.07] bg-[#141417] p-3.5 space-y-1.5">
                  <div className="font-semibold text-[#F5F5F7]">장점</div>
                  <ul className="space-y-1 text-[#98989D] list-disc pl-4">
                    {comparison.target.strengths.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                </div>
                <div className="rounded-xl border border-white/[0.07] bg-[#141417] p-3.5 space-y-1.5">
                  <div className="font-semibold text-[#F5F5F7]">고려할 점</div>
                  <ul className="space-y-1 text-[#98989D] list-disc pl-4">
                    {comparison.target.tradeoffs.map((t, i) => (
                      <li key={i}>{t}</li>
                    ))}
                  </ul>
                </div>
              </div>

              <div className="rounded-xl border border-white/[0.07] bg-[#141417] p-3.5 text-xs text-[#98989D] space-y-1">
                <div className="font-medium text-[#F5F5F7]">
                  {comparison.requires_reembed
                    ? `기존 AI 분석 완료 ${comparison.affected_items.toLocaleString()}건의 임베딩이 재계산됩니다.`
                    : '분석된 기존 데이터가 없어 즉시 새 모델로 전환됩니다.'}
                </div>
                <p className="text-[11px] leading-relaxed">{comparison.preservation_note}</p>
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#161619] flex flex-wrap items-center justify-end gap-2">
              <button
                disabled={switching}
                onClick={() => setComparison(null)}
                className="px-3 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-xs text-[#E5E5EA]"
              >
                취소
              </button>
              <button
                disabled={switching}
                onClick={() => confirmSwitch(false, false)}
                className="px-3 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-xs text-[#E5E5EA]"
              >
                모델만 변경
              </button>
              <button
                disabled={switching}
                onClick={() => confirmSwitch(true, true)}
                className="px-4 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 text-xs text-white font-medium inline-flex items-center gap-1.5"
              >
                {switching && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                업데이트 + 재분석
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
