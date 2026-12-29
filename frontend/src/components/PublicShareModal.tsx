import { useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  Settings,
  ShieldCheck,
  X,
} from 'lucide-react'
import { api, formatBytes } from '../api'
import type { PublicShareJob, PublicSharePreflight } from '../types'

interface Props {
  albumId?: number
  mediaIds?: number[]
  sourceLabel: string
  onClose: () => void
  onOpenSettings: () => void
  onShareCreated: () => void
  onNotify: (msg: string) => void
}

function generateSixDigitPin(): string {
  const arr = new Uint32Array(1)
  crypto.getRandomValues(arr)
  return String(100000 + (arr[0] % 900000))
}

export function PublicShareModal({
  albumId,
  mediaIds,
  sourceLabel,
  onClose,
  onOpenSettings,
  onShareCreated,
  onNotify,
}: Props) {
  const [preflight, setPreflight] = useState<PublicSharePreflight | null>(null)
  const [loadingPre, setLoadingPre] = useState(true)
  const [preError, setPreError] = useState<string | null>(null)

  const [title, setTitle] = useState('공유 사진첩')
  const [ttlHours, setTtlHours] = useState(72)
  const [pinEnabled, setPinEnabled] = useState(false)
  const [pinValue, setPinValue] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [allowDownload, setAllowDownload] = useState(true)
  const [showCapturedDate, setShowCapturedDate] = useState(false)

  const [job, setJob] = useState<PublicShareJob | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const backdropMouseDownRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    setLoadingPre(true)
    api
      .preflightPublicShare({ album_id: albumId, media_ids: mediaIds })
      .then((res) => {
        if (!cancelled) {
          setPreflight(res)
          setPreError(null)
        }
      })
      .catch((err) => {
        if (!cancelled) setPreError(err instanceof Error ? err.message : '사전 확인 실패')
      })
      .finally(() => {
        if (!cancelled) setLoadingPre(false)
      })
    return () => {
      cancelled = true
    }
  }, [albumId, mediaIds])

  useEffect(() => {
    if (!job) return
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      if (job.status === 'done') {
        onShareCreated()
      }
      return
    }
    const timer = window.setInterval(async () => {
      try {
        const next = await api.getPublicShareJob(job.job_id)
        setJob(next)
        if (next.status === 'done') {
          onShareCreated()
        }
      } catch {
        // retry on next tick
      }
    }, 600)
    return () => window.clearInterval(timer)
  }, [job, onShareCreated])

  useEffect(() => {
    if (!job?.share_url || job.status !== 'done') {
      setQrDataUrl(null)
      return
    }
    let cancelled = false
    QRCode.toDataURL(job.share_url, {
      width: 196,
      margin: 2,
      color: { dark: '#111113', light: '#FFFFFF' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [job?.share_url, job?.status])

  const handleTogglePin = (checked: boolean) => {
    setPinEnabled(checked)
    if (checked && !pinValue) {
      setPinValue(generateSixDigitPin())
    }
  }

  const startShare = async (skipOffline: boolean) => {
    if (pinEnabled && !/^[A-Za-z0-9]{6,16}$/.test(pinValue.trim())) {
      onNotify('비밀번호(PIN)는 영문/숫자 6~16자로 입력해 주세요.')
      return
    }
    setSubmitting(true)
    try {
      const started = await api.createPublicShare({
        album_id: albumId,
        media_ids: mediaIds,
        title: title.trim() || '공유 사진첩',
        ttl_hours: ttlHours,
        allow_download: allowDownload,
        show_captured_date: showCapturedDate,
        pin: pinEnabled ? pinValue.trim() : null,
        skip_offline: skipOffline,
      })
      setJob(started)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '공유 생성 실패')
    } finally {
      setSubmitting(false)
    }
  }

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(null), 2000)
    } catch {
      onNotify('클립보드 복사에 실패했습니다.')
    }
  }

  const handleClose = () => {
    if (job?.status === 'done' && job.ephemeral_pin) {
      void api.ackPublicShareJobPin(job.job_id).catch(() => {})
    }
    onClose()
  }

  const isRunning =
    job != null &&
    ['queued', 'converting', 'uploading', 'finalizing', 'unknown_commit'].includes(job.status)

  const progressPct = (() => {
    if (!job) return 0
    if (job.status === 'done') return 100
    if (job.phase === 'converting' && job.total_items > 0) {
      return Math.round((job.converted_items / job.total_items) * 50)
    }
    if (job.phase === 'uploading' && job.total_bytes > 0) {
      return 50 + Math.round((job.uploaded_bytes / job.total_bytes) * 45)
    }
    if (job.phase === 'finalizing') return 96
    return 5
  })()

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        const startedOnBackdrop = backdropMouseDownRef.current
        backdropMouseDownRef.current = false
        if (startedOnBackdrop && e.target === e.currentTarget && !isRunning) handleClose()
      }}
    >
      <div className="w-full max-w-lg rounded-2xl border border-white/[0.12] bg-[#16161A] shadow-2xl overflow-hidden text-xs">
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.08]">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-[#64D2FF]" />
            <h2 className="text-sm font-semibold text-[#F5F5F7]">외부 링크 공유</h2>
            <span className="text-[11px] text-[#8E8E93] truncate max-w-[200px]">· {sourceLabel}</span>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1 rounded-lg hover:bg-white/[0.08] text-[#98989D] hover:text-white"
            aria-label="닫기"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {loadingPre ? (
            <div className="py-10 flex items-center justify-center gap-2 text-[#98989D]">
              <Loader2 className="w-4 h-4 animate-spin text-[#0A84FF]" />
              공유 가능 사진을 확인하는 중...
            </div>
          ) : preError ? (
            <div className="rounded-xl bg-[#FF453A]/10 border border-[#FF453A]/30 p-4 text-[#FF6961]">
              {preError}
            </div>
          ) : preflight && !preflight.configured ? (
            <div className="rounded-xl bg-[#1C1C22] border border-white/[0.08] p-4 space-y-3">
              <div className="font-semibold text-[#F5F5F7]">Cloudflare 외부 공유 설정이 필요합니다</div>
              <p className="text-[#98989D] leading-relaxed">
                Dasfolio는 본인 Cloudflare 계정의 비공개 R2·Worker(무료 티어)를 연결해 Mac 포트를 열지 않고 안전하게 공유합니다. 설정에서 Worker URL과 토큰을 먼저 등록해 주세요.
              </p>
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onOpenSettings()
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium"
              >
                <Settings className="w-3.5 h-3.5" />
                설정 → 외부 링크 공유로 이동
              </button>
            </div>
          ) : job?.status === 'done' && job.share_url ? (
            <div className="space-y-4">
              <div className="rounded-xl bg-[#30D158]/10 border border-[#30D158]/30 px-3.5 py-2.5 flex items-center gap-2 text-[#30D158]">
                <Check className="w-4 h-4 shrink-0" />
                <span>
                  공유 링크가 생성되었습니다! (사진 {job.total_items}장 · {formatBytes(job.uploaded_bytes)})
                </span>
              </div>

              <div className="flex flex-col sm:flex-row items-center gap-4">
                {qrDataUrl && (
                  <img
                    src={qrDataUrl}
                    alt="공유 QR 코드"
                    className="w-36 h-36 rounded-xl bg-white p-1.5 shrink-0"
                  />
                )}
                <div className="flex-1 w-full space-y-2.5">
                  <div className="rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 font-mono text-[11px] text-[#E5E5EA] break-all">
                    {job.share_url}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => handleCopy('url', job.share_url!)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium"
                    >
                      {copiedKey === 'url' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'url' ? '링크 복사됨' : '링크만 복사'}
                    </button>
                    {job.ephemeral_pin && (
                      <button
                        type="button"
                        onClick={() => handleCopy('pin', job.ephemeral_pin!)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.15] text-[#F5F5F7] font-medium"
                      >
                        {copiedKey === 'pin' ? <Check className="w-3.5 h-3.5" /> : <KeyRound className="w-3.5 h-3.5 text-[#FF9F0A]" />}
                        {copiedKey === 'pin' ? '비밀번호 복사됨' : `비밀번호만 복사 (${job.ephemeral_pin})`}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {job.ephemeral_pin && (
                <div className="rounded-lg bg-[#FF9F0A]/10 border border-[#FF9F0A]/30 px-3 py-2 text-[11px] text-[#FFD60A] space-y-1">
                  <div>보안을 위해 링크와 비밀번호는 별도 메시지/채널로 전달하는 것을 권장합니다.</div>
                  <div>이 창을 닫으면 비밀번호는 서버와 로컬 DB에 남지 않아 다시 확인할 수 없습니다. (분실 시 「외부 공유」 탭에서 재설정 가능)</div>
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-4 py-2 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] font-medium"
                >
                  완료
                </button>
              </div>
            </div>
          ) : job ? (
            <div className="space-y-4 py-2">
              <div className="flex items-center justify-between text-[#E5E5EA]">
                <span className="font-medium">
                  {job.status === 'failed'
                    ? '공유 생성 실패'
                    : job.status === 'cancelled'
                      ? '공유 취소됨'
                      : job.phase === 'converting'
                        ? `EXIF 제거 · 웹 변환 중 (${job.converted_items}/${job.total_items})`
                        : job.phase === 'uploading'
                          ? `Cloudflare R2 업로드 중 (${job.uploaded_items}/${job.total_items} · ${formatBytes(job.uploaded_bytes)})`
                          : '공유 링크 게시 확정 중...'}
                </span>
                <span className="tabular-nums text-[#64D2FF]">{progressPct}%</span>
              </div>

              <div className="h-2 rounded-full bg-white/[0.08] overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    job.status === 'failed' ? 'bg-[#FF453A]' : 'bg-[#0A84FF]'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>

              {job.error && (
                <div className="rounded-lg bg-[#FF453A]/10 border border-[#FF453A]/30 px-3 py-2 text-[#FF6961]">
                  {job.error}
                </div>
              )}

              <div className="flex items-center justify-between">
                <span className="text-[11px] text-[#8E8E93]">
                  {isRunning ? '창을 닫아도 백그라운드에서 계속 진행됩니다.' : ''}
                </span>
                <div className="flex gap-2">
                  {isRunning && (
                    <button
                      type="button"
                      onClick={() => api.cancelPublicShareJob(job.job_id).catch(() => {})}
                      className="px-3 py-1.5 rounded-lg bg-[#FF453A]/20 hover:bg-[#FF453A]/30 text-[#FF6961] font-medium"
                    >
                      취소
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleClose}
                    className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7]"
                  >
                    닫기
                  </button>
                </div>
              </div>
            </div>
          ) : preflight ? (
            <div className="space-y-4">
              {/* Summary & Quota Guardrail */}
              <div className="rounded-xl bg-[#111113] border border-white/[0.08] p-3 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[#E5E5EA] font-medium">
                    공유 대상 사진 <strong className="text-[#64D2FF]">{preflight.shareable_photos}장</strong> / 최대 {preflight.max_items}장
                  </span>
                  <span className="text-[#98989D] tabular-nums">
                    예상 약 {formatBytes(preflight.estimated_bytes)}
                  </span>
                </div>
                <div className="text-[11px] text-[#30D158] flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Display P3 → sRGB 색감 보존 · GPS/EXIF/폴더명 100% 제거 후 비공개 R2 업로드</span>
                </div>
                {preflight.skipped_videos > 0 && (
                  <div className="text-[11px] text-[#FF9F0A]">
                    안내: v1.0은 사진·RAW만 지원하여 동영상 {preflight.skipped_videos}개는 자동 제외됩니다.
                  </div>
                )}
              </div>

              {preflight.offline_count > 0 && (
                <div className="rounded-xl bg-[#FF9F0A]/10 border border-[#FF9F0A]/30 p-3 space-y-1 text-[#FFD60A]">
                  <div className="font-medium flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    오프라인 DAS 사진 {preflight.offline_count}장 포함
                  </div>
                  <div className="text-[11px] text-[#FFD60A]/90">
                    {preflight.offline_storages.map((s) => `${s.name} (${s.count}장)`).join(', ')}가 연결되어 있지 않습니다.
                  </div>
                </div>
              )}

              {/* Basic fields */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1.5">
                  <span className="text-[#D1D1D6] font-medium">공유 제목 (수신자에게 표시)</span>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    maxLength={100}
                    placeholder="공유 사진첩"
                    className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-xs text-[#F5F5F7]"
                  />
                </label>

                <label className="space-y-1.5">
                  <span className="text-[#D1D1D6] font-medium">만료 기한 (자동 영구 삭제)</span>
                  <select
                    value={ttlHours}
                    onChange={(e) => setTtlHours(Number(e.target.value))}
                    className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-xs text-[#F5F5F7]"
                  >
                    <option value={24}>24시간</option>
                    <option value={72}>3일 (기본)</option>
                    <option value={168}>7일</option>
                    <option value={336}>14일</option>
                    <option value={720}>30일</option>
                  </select>
                </label>
              </div>

              {/* PIN Toggle */}
              <div className="rounded-xl bg-[#111113] border border-white/[0.08] p-3 space-y-2.5">
                <label className="flex items-center justify-between cursor-pointer">
                  <span className="flex items-center gap-2 font-medium text-[#E5E5EA]">
                    <Lock className="w-3.5 h-3.5 text-[#FF9F0A]" />
                    비밀번호(PIN) 보호 (6~16자)
                  </span>
                  <input
                    type="checkbox"
                    checked={pinEnabled}
                    onChange={(e) => handleTogglePin(e.target.checked)}
                    className="accent-[#0A84FF]"
                  />
                </label>
                {pinEnabled && (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={pinValue}
                      onChange={(e) => setPinValue(e.target.value)}
                      placeholder="영문/숫자 6~16자"
                      maxLength={16}
                      className="flex-1 rounded-lg bg-[#16161A] border border-white/[0.12] px-3 py-1.5 font-mono text-xs text-[#F5F5F7]"
                    />
                    <button
                      type="button"
                      onClick={() => setPinValue(generateSixDigitPin())}
                      className="px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#D1D1D6]"
                    >
                      랜덤 생성
                    </button>
                  </div>
                )}
              </div>

              {/* Collapsible Advanced Options */}
              <div>
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-[#98989D] hover:text-white"
                >
                  {showAdvanced ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  고급 설정 (다운로드 · 촬영일)
                </button>
                {showAdvanced && (
                  <div className="mt-2 rounded-xl bg-[#111113] border border-white/[0.06] p-3 space-y-2 text-[11px]">
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[#D1D1D6]">
                        다운로드 버튼 제공 <span className="text-[#8E8E93]">(끄더라도 화면 캡처 방지는 불가)</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={allowDownload}
                        onChange={(e) => setAllowDownload(e.target.checked)}
                        className="accent-[#0A84FF]"
                      />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[#D1D1D6]">촬영 날짜(YYYY-MM-DD) 표시</span>
                      <input
                        type="checkbox"
                        checked={showCapturedDate}
                        onChange={(e) => setShowCapturedDate(e.target.checked)}
                        className="accent-[#0A84FF]"
                      />
                    </label>
                  </div>
                )}
              </div>

              {/* Action buttons */}
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/[0.06]">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#D1D1D6]"
                >
                  취소
                </button>
                {preflight.offline_count > 0 ? (
                  <button
                    type="button"
                    disabled={submitting || preflight.shareable_photos === 0 || preflight.shareable_photos > preflight.max_items}
                    onClick={() => startShare(true)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium disabled:opacity-45"
                  >
                    {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    온라인 {preflight.shareable_photos}장만 계속 공유
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={submitting || preflight.shareable_photos === 0 || preflight.shareable_photos > preflight.max_items}
                    onClick={() => startShare(false)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium disabled:opacity-45"
                  >
                    {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    공유 링크 만들기 ({preflight.shareable_photos}장)
                  </button>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
