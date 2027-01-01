import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowRight, Check, ExternalLink, Loader2, Trash2, Users, X } from 'lucide-react'
import { api } from '../api'
import { compareKoreanNames } from '../utils/koSort'
import type { PersonItem, PersonPrototypeItem, PersonPrototypesResponse } from '../types'

interface Props {
  personId: number
  allPeople: PersonItem[]
  reidRunning: boolean
  onClose: () => void
  onOpenPhoto: (mediaId: number, poolIds?: number[]) => void
  onChanged: () => void
  onNotify: (msg: string) => void
}

function pct(val: number | null): string {
  if (val == null || !Number.isFinite(val)) return '-'
  return `${Math.round(val * 100)}%`
}

export function PersonPrototypesModal({
  personId,
  allPeople,
  reidRunning,
  onClose,
  onOpenPhoto,
  onChanged,
  onNotify,
}: Props) {
  const [data, setData] = useState<PersonPrototypesResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [onlyOutliers, setOnlyOutliers] = useState(false)
  const [busyFaceId, setBusyFaceId] = useState<number | null>(null)
  const [bulkConfirming, setBulkConfirming] = useState(false)
  const [reassignTargets, setReassignTargets] = useState<Record<number, string>>({})
  const reqSeqRef = useRef(0)
  const mutatingRef = useRef(false)
  const mountedRef = useRef(true)
  const reidRunningRef = useRef(reidRunning)
  reidRunningRef.current = reidRunning

  const targetEntityType = data?.person.entity_type || 'person'
  const targetIsPet = targetEntityType === 'cat' || targetEntityType === 'dog'
  const otherPeople = useMemo(
    () =>
      allPeople
        .filter((p) => {
          if (p.id === personId) return false
          const pIsPet = p.entity_type === 'cat' || p.entity_type === 'dog'
          return pIsPet === targetIsPet
        })
        .sort((a, b) => {
          const aSame = (a.entity_type || 'person') === targetEntityType ? 0 : 1
          const bSame = (b.entity_type || 'person') === targetEntityType ? 0 : 1
          if (aSame !== bSame) return aSame - bSame
          return compareKoreanNames(a.name, b.name)
        }),
    [allPeople, personId, targetEntityType, targetIsPet],
  )

  async function load(opts?: { silentOnError?: boolean }) {
    const seq = ++reqSeqRef.current
    setLoading(true)
    if (!opts?.silentOnError) setError(null)
    try {
      const res = await api.getPersonPrototypes(personId)
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      setData(res)
      setError(null)
    } catch (e) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      const msg = e instanceof Error ? e.message : '대표 얼굴 목록을 불러오지 못했습니다.'
      if (opts?.silentOnError) {
        onNotify(msg)
      } else {
        setError(msg)
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
    }
  }, [personId])

  useEffect(() => {
    if (data && data.outlier_count === 0 && onlyOutliers) {
      setOnlyOutliers(false)
    }
  }, [data, onlyOutliers])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[data-detail-modal-open="true"]')) return
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const visibleItems = useMemo(() => {
    const list = data?.prototypes ?? []
    return onlyOutliers ? list.filter((x) => x.is_outlier) : list
  }, [data, onlyOutliers])

  const mediaPoolIds = useMemo(
    () => Array.from(new Set(visibleItems.map((x) => x.media_id))),
    [visibleItems],
  )

  async function handleConfirmSelf(item: PersonPrototypeItem) {
    if (mutatingRef.current || busyFaceId !== null || bulkConfirming || reidRunning || !data) return
    mutatingRef.current = true
    setBusyFaceId(item.face_id)
    try {
      await api.confirmPersonPrototypeOutlier(data.person.id, item.face_id)
      onNotify(
        `'${item.filename}'을(를) '${data.person.name}' 인물로 확정했습니다. (일괄 매칭 시 이 각도·시기도 함께 분류됩니다)`,
      )
      await load({ silentOnError: true })
      onChanged()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '확정 처리 실패')
    } finally {
      mutatingRef.current = false
      if (mountedRef.current) setBusyFaceId(null)
    }
  }

  async function handleConfirmAllOutliers() {
    if (mutatingRef.current || busyFaceId !== null || bulkConfirming || reidRunning || !data) return
    const targets = data.prototypes.filter((x) => x.is_outlier)
    if (targets.length === 0) return
    mutatingRef.current = true
    setBulkConfirming(true)
    let ok = 0
    let failed = 0
    try {
      for (const item of targets) {
        if (!mountedRef.current || reidRunningRef.current) break
        try {
          await api.confirmPersonPrototypeOutlier(data.person.id, item.face_id)
          ok += 1
        } catch {
          failed += 1
        }
      }
      if (failed > 0 && ok > 0) {
        onNotify(`${ok}건 확정 완료, ${failed}건 실패했습니다.`)
      } else if (failed > 0) {
        onNotify(`확정 처리에 실패했습니다. (${failed}건)`)
      } else if (ok > 0) {
        onNotify(
          `의심 ${ok}건을 모두 '${data.person.name}' 인물로 확정했습니다. (일괄 매칭 시 적극 반영됩니다)`,
        )
      }
      if (mountedRef.current) {
        await load({ silentOnError: true })
      }
      if (ok > 0) onChanged()
    } finally {
      mutatingRef.current = false
      if (mountedRef.current) setBulkConfirming(false)
    }
  }

  async function handleReassign(item: PersonPrototypeItem, targetPersonId: number, targetName: string) {
    if (mutatingRef.current || busyFaceId !== null || bulkConfirming || reidRunning || !data) return
    mutatingRef.current = true
    setBusyFaceId(item.face_id)
    try {
      await api.labelFace({
        face_id: item.face_id,
        person_id: targetPersonId,
        expected_person_id: data.person.id,
        add_as_prototype: true,
        background_reid: true,
      })
      onNotify(`'${item.filename}' 얼굴을 '${targetName}'(으)로 이동했습니다. (작업 내역에서 되돌리기 가능)`)
      await load({ silentOnError: true })
      onChanged()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '인물 변경 실패')
    } finally {
      mutatingRef.current = false
      if (mountedRef.current) setBusyFaceId(null)
    }
  }

  async function handleRemovePrototype(item: PersonPrototypeItem) {
    if (mutatingRef.current || busyFaceId !== null || bulkConfirming || reidRunning || !data) return
    mutatingRef.current = true
    setBusyFaceId(item.face_id)
    try {
      await api.reviewFace(item.face_id, 'reject', data.person.id, false)
      onNotify(`'${item.filename}' 대표 얼굴 지정을 해제했습니다. (작업 내역에서 되돌리기 가능)`)
      await load({ silentOnError: true })
      onChanged()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '대표 얼굴 해제 실패')
    } finally {
      mutatingRef.current = false
      if (mountedRef.current) setBusyFaceId(null)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="대표 얼굴 점검"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[85vh] rounded-2xl border border-white/[0.12] bg-[#16161A] shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-[#F5F5F7] truncate">
                {data ? `${data.person.name} 대표 얼굴 점검` : '대표 얼굴 점검'}
              </h3>
              {data && (
                <span className="px-2 py-0.5 rounded-full bg-white/[0.07] text-[11px] text-[#D1D1D6] tabular-nums">
                  총 {data.total}장
                </span>
              )}
              {data && data.person.is_group && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#0A84FF]/15 text-[11px] text-[#64B5FF]">
                  <Users className="w-3 h-3" /> 그룹 모드
                </span>
              )}
              {data && data.outlier_count > 0 && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FF9F0A]/20 border border-[#FF9F0A]/40 text-[11px] font-medium text-[#FFD60A] tabular-nums">
                  <AlertTriangle className="w-3 h-3" />
                  다른 인물 의심 {data.outlier_count}건
                </span>
              )}
            </div>
            <p className="text-[11px] text-[#98989D]">
              평균 유사도가 낮은 얼굴부터 맨 위에 표시됩니다. 같은 인물이 맞다면 <strong className="text-[#30D158]">이 인물 맞음</strong>을 눌러 이 특징도 적극 학습시키고, 잘못 지정된 얼굴은 다른 인물로 옮기거나 해제하세요.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="대표 얼굴 점검 닫기"
            className="p-1.5 rounded-lg text-[#98989D] hover:text-white hover:bg-white/[0.08] transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {data && data.outlier_count > 0 && (
          <div className="px-5 py-2.5 border-b border-white/[0.06] bg-white/[0.02] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="inline-flex rounded-lg bg-white/[0.06] p-0.5">
              <button
                type="button"
                onClick={() => setOnlyOutliers(false)}
                className={`px-2.5 py-1 rounded-md transition ${
                  !onlyOutliers ? 'bg-white/[0.14] text-white font-medium' : 'text-[#98989D] hover:text-white'
                }`}
              >
                전체 ({data.total})
              </button>
              <button
                type="button"
                onClick={() => setOnlyOutliers(true)}
                className={`px-2.5 py-1 rounded-md transition ${
                  onlyOutliers ? 'bg-[#FF9F0A]/25 text-[#FFD60A] font-medium' : 'text-[#98989D] hover:text-white'
                }`}
              >
                의심 얼굴만 ({data.outlier_count})
              </button>
            </div>
            <div className="flex items-center gap-2">
              {data.outlier_count >= 2 && (
                <button
                  type="button"
                  disabled={busyFaceId !== null || bulkConfirming || reidRunning}
                  onClick={() => void handleConfirmAllOutliers()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#30D158]/20 border border-[#30D158]/40 hover:bg-[#30D158]/30 disabled:opacity-45 text-[#30D158] text-[11px] font-medium transition"
                >
                  {bulkConfirming ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                  의심 {data.outlier_count}건 모두 맞음
                </button>
              )}
              {reidRunning && (
                <span className="text-[11px] text-[#64D2FF] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" /> 일괄 매칭 중에는 수정이 잠시 잠깁니다
                </span>
              )}
            </div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {loading && !data ? (
            <div className="py-12 flex items-center justify-center gap-2 text-xs text-[#98989D]">
              <Loader2 className="w-4 h-4 animate-spin" /> 대표 얼굴 유사도를 분석하는 중…
            </div>
          ) : error ? (
            <div className="py-10 text-center text-xs text-[#FF6961]">{error}</div>
          ) : visibleItems.length === 0 ? (
            <div className="py-10 text-center text-xs text-[#636366]">
              표시할 대표 얼굴이 없습니다.
            </div>
          ) : (
            visibleItems.map((item) => {
              const isBusy = busyFaceId === item.face_id
              const disabled = busyFaceId !== null || bulkConfirming || reidRunning
              const selectedTarget = reassignTargets[item.face_id] || ''
              const selectedPerson = selectedTarget
                ? otherPeople.find((p) => String(p.id) === selectedTarget)
                : undefined
              return (
                <div
                  key={item.face_id}
                  className={`rounded-xl border p-3 flex flex-col sm:flex-row sm:items-center gap-3 transition ${
                    item.is_outlier
                      ? 'border-[#FF9F0A]/45 bg-[#FF9F0A]/[0.07]'
                      : 'border-white/[0.07] bg-[#1B1B1F]'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => onOpenPhoto(item.media_id, mediaPoolIds)}
                      title="원본 사진 열기"
                      className="relative shrink-0 group"
                    >
                      <img
                        src={item.crop_url}
                        alt={item.filename}
                        className={`w-14 h-14 rounded-full object-cover bg-[#111113] border-2 ${
                          item.is_outlier ? 'border-[#FF9F0A]' : 'border-white/[0.12]'
                        }`}
                      />
                      {item.is_cover && (
                        <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 px-1.5 py-0.2 rounded-full bg-[#0A84FF] text-[9px] font-semibold text-white whitespace-nowrap">
                          커버
                        </span>
                      )}
                    </button>

                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-medium text-[#F5F5F7] truncate max-w-[220px]">
                          {item.filename}
                        </span>
                        {item.capture_year && (
                          <span className="text-[11px] text-[#636366] tabular-nums">{item.capture_year}년</span>
                        )}
                        {item.is_outlier && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#FF9F0A]/20 text-[10px] font-semibold text-[#FFD60A]">
                            <AlertTriangle className="w-2.5 h-2.5" /> 다른 인물 의심
                          </span>
                        )}
                        {item.outlier_dismissed && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#30D158]/20 text-[10px] font-medium text-[#30D158]">
                            <Check className="w-2.5 h-2.5" /> 확인됨 (특징 반영)
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#98989D] tabular-nums">
                        <span>
                          평균 유사도{' '}
                          <strong className={item.is_outlier ? 'text-[#FFD60A]' : 'text-[#E5E5EA]'}>
                            {pct(item.sim_to_centroid)}
                          </strong>
                        </span>
                        <span>·</span>
                        <span>
                          가장 닮은 대표{' '}
                          <strong className={item.is_outlier ? 'text-[#FFD60A]' : 'text-[#E5E5EA]'}>
                            {pct(item.nearest_sim)}
                          </strong>
                        </span>
                      </div>
                      {item.suggested_person_id && item.suggested_person_name && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          <button
                            type="button"
                            disabled={disabled}
                            onClick={() =>
                              void handleReassign(
                                item,
                                item.suggested_person_id!,
                                item.suggested_person_name!,
                              )
                            }
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#0A84FF]/20 border border-[#0A84FF]/45 hover:bg-[#0A84FF]/30 disabled:opacity-45 text-[11px] font-medium text-[#64B5FF] transition"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <ArrowRight className="w-3 h-3" />
                            )}
                            '{item.suggested_person_name}'(으)로 바로 이동 ({pct(item.suggested_person_sim)})
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {item.is_outlier && (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => void handleConfirmSelf(item)}
                        title="이 얼굴이 같은 인물이 맞음을 확정합니다. 의심 표시가 사라지고 이 각도·시기의 특징도 인물 분류에 적극 반영됩니다."
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#30D158]/20 border border-[#30D158]/40 hover:bg-[#30D158]/30 disabled:opacity-45 text-[11px] font-medium text-[#30D158] transition"
                      >
                        {isBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                        이 인물 맞음
                      </button>
                    )}
                    {otherPeople.length > 0 && (
                      <div className="inline-flex items-center gap-1">
                        <select
                          aria-label={`${item.filename} 변경할 인물`}
                          disabled={disabled}
                          value={selectedTarget}
                          onChange={(e) =>
                            setReassignTargets((m) => ({ ...m, [item.face_id]: e.target.value }))
                          }
                          className="max-w-[130px] rounded-lg bg-[#111113] border border-white/[0.1] px-2 py-1 text-[11px] text-[#E5E5EA] disabled:opacity-45"
                        >
                          <option value="">다른 인물 선택…</option>
                          {otherPeople.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.entity_type === 'cat' ? '🐱 ' : p.entity_type === 'dog' ? '🐶 ' : ''}
                              {p.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={disabled || !selectedPerson}
                          onClick={() =>
                            selectedPerson &&
                            void handleReassign(item, selectedPerson.id, selectedPerson.name)
                          }
                          className="px-2 py-1 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:bg-white/[0.06] disabled:text-[#636366] text-[11px] font-medium text-white transition"
                        >
                          이동
                        </button>
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenPhoto(item.media_id, mediaPoolIds)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[11px] text-[#E5E5EA] transition"
                      title="사진 상세에서 확인"
                    >
                      <ExternalLink className="w-3 h-3" />
                      사진
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => void handleRemovePrototype(item)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#FF453A]/15 hover:bg-[#FF453A]/25 disabled:opacity-45 text-[11px] text-[#FF6961] transition"
                      title="이 얼굴의 인물 지정을 해제하고 미지정으로 되돌립니다"
                    >
                      {isBusy ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Trash2 className="w-3 h-3" />
                      )}
                      해제
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
