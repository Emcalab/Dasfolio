import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  Settings,
  ShieldAlert,
  Trash2,
} from 'lucide-react'
import { api, formatBytes } from '../api'
import type { PublicShareRecord, PublicSharesPayload } from '../types'
import { useConfirmDialog } from './ConfirmDialog'

interface Props {
  isLocalClient: boolean
  onOpenSettings: () => void
  onNotify: (msg: string) => void
}

function formatExpiry(iso: string): string {
  try {
    return new Intl.DateTimeFormat('ko-KR', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso))
  } catch {
    return iso
  }
}

export function PublicSharesView({ isLocalClient, onOpenSettings, onNotify }: Props) {
  const [data, setData] = useState<PublicSharesPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [pinEditingId, setPinEditingId] = useState<string | null>(null)
  const [newPinInput, setNewPinInput] = useState('')
  const [savingPin, setSavingPin] = useState(false)
  const { confirmAction, dialog: confirmDialog } = useConfirmDialog()

  const load = useCallback(async () => {
    if (!isLocalClient) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const res = await api.listPublicShares(true)
      setData(res)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '공유 목록 불러오기 실패')
    } finally {
      setLoading(false)
    }
  }, [isLocalClient, onNotify])

  useEffect(() => {
    void load()
  }, [load])

  if (!isLocalClient) {
    return (
      <div className="p-8 max-w-2xl mx-auto text-center text-xs text-[#98989D] space-y-2">
        <ShieldAlert className="w-8 h-8 text-[#FF9F0A] mx-auto" />
        <p className="text-sm font-semibold text-[#F5F5F7]">로컬 Mac 전용 기능입니다</p>
        <p>보안을 위해 외부 링크 공유 관리는 로컬 Mac 브라우저/앱에서만 사용할 수 있습니다.</p>
      </div>
    )
  }

  const handleCopy = async (share: PublicShareRecord) => {
    try {
      await navigator.clipboard.writeText(share.share_url)
      setCopiedId(share.share_id)
      onNotify('공유 링크를 클립보드에 복사했습니다.')
      window.setTimeout(() => setCopiedId(null), 2000)
    } catch {
      onNotify('복사 실패')
    }
  }

  const handleRevoke = async (share: PublicShareRecord) => {
    const ok = await confirmAction({
      title: '공유 링크 즉시 폐기',
      message: `‘${share.title}’ 링크를 즉시 차단하고 Cloudflare R2의 사본 파일을 삭제할까요? (이미 수신자가 저장한 파일은 회수할 수 없습니다.)`,
      confirmLabel: '즉시 폐기',
      destructive: true,
    })
    if (!ok) return
    setRevokingId(share.share_id)
    try {
      await api.revokePublicShare(share.share_id)
      onNotify('공유 링크를 즉시 폐기하고 R2 파일을 정리했습니다.')
      void load()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '폐기 실패')
      void load()
    } finally {
      setRevokingId(null)
    }
  }

  const handleSavePin = async (shareId: string, pin: string | null) => {
    if (pin !== null && !/^[A-Za-z0-9]{6,16}$/.test(pin)) {
      onNotify('비밀번호는 영문/숫자 6~16자로 입력해 주세요.')
      return
    }
    setSavingPin(true)
    try {
      await api.resetPublicSharePin(shareId, pin)
      onNotify(
        pin
          ? '새 비밀번호를 설정하고 기존 세션을 모두 무효화했습니다.'
          : '비밀번호 보호를 해제했습니다.',
      )
      setPinEditingId(null)
      setNewPinInput('')
      void load()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : 'PIN 변경 실패')
    } finally {
      setSavingPin(false)
    }
  }

  const usedBytes = data?.usage?.accounted_bytes ?? 0
  const maxBytes = data?.usage?.limits?.max_total_bytes ?? 3_000_000_000
  const usagePct = Math.min(100, Math.round((usedBytes / Math.max(1, maxBytes)) * 100))
  const activeShares = (data?.shares || []).filter(
    (s) => s.status === 'active' || s.status === 'revoke_pending' || s.status === 'uploading',
  )
  const pastShares = (data?.shares || []).filter(
    (s) => s.status !== 'active' && s.status !== 'revoke_pending' && s.status !== 'uploading',
  )

  return (
    <div className="flex-1 overflow-y-auto p-6 max-w-5xl w-full mx-auto space-y-6 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[#F5F5F7] flex items-center gap-2">
            <Link2 className="w-5 h-5 text-[#64D2FF]" />
            외부 공유 관리
          </h1>
          <p className="text-xs text-[#98989D] mt-0.5">
            만료 기한이 있는 비공개 R2 스냅샷 공유 링크를 확인하고 즉시 폐기할 수 있습니다.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#D1D1D6]"
          >
            <Settings className="w-3.5 h-3.5" />
            Cloudflare 설정
          </button>
          <button
            type="button"
            onClick={() => load()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            동기화
          </button>
        </div>
      </div>

      {data && !data.config.configured ? (
        <div className="rounded-2xl border border-white/[0.08] bg-[#161619] p-6 space-y-3">
          <div className="text-sm font-semibold text-[#F5F5F7]">아직 외부 링크 공유가 설정되지 않았습니다</div>
          <p className="text-[#98989D] leading-relaxed">
            내 Mac 포트를 열지 않고 본인 Cloudflare 무료 R2·Worker로 안전하게 공유할 수 있습니다.
            설정에서 Worker URL과 관리자 토큰을 등록하면 앨범이나 선택한 사진을 바로 링크로 공유할 수 있습니다.
          </p>
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium"
          >
            <Settings className="w-3.5 h-3.5" />
            지금 설정하기
          </button>
        </div>
      ) : (
        <>
          {/* Quota Bar */}
          <div className="rounded-2xl border border-white/[0.08] bg-[#161619] p-4 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[#E5E5EA]">
                Cloudflare R2 공유 용량: <strong className="text-[#64D2FF]">{formatBytes(usedBytes)}</strong> / {formatBytes(maxBytes)} 상한
              </span>
              <span className="text-[#98989D] tabular-nums">
                활성 {data?.usage?.active_shares ?? activeShares.length} / {data?.usage?.limits?.max_active_shares ?? 15}개 · R2 무료 10 GB 내 안전 운영
              </span>
            </div>
            <div className="h-2 rounded-full bg-white/[0.07] overflow-hidden">
              <div
                className={`h-full transition-all ${usagePct > 85 ? 'bg-[#FF9F0A]' : 'bg-[#0A84FF]'}`}
                style={{ width: `${usagePct}%` }}
              />
            </div>
            {data?.sync_error && (
              <div className="text-[11px] text-[#FF9F0A] flex items-center gap-1.5 pt-1">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>원격 동기화 경고: {data.sync_error}</span>
              </div>
            )}
          </div>

          {/* Active Shares */}
          <div className="space-y-2.5">
            <h2 className="text-xs font-semibold text-[#98989D] uppercase tracking-wider">
              활성 공유 링크 ({activeShares.length})
            </h2>
            {loading && !data ? (
              <div className="py-12 flex items-center justify-center gap-2 text-[#8E8E93]">
                <Loader2 className="w-4 h-4 animate-spin" />
                불러오는 중...
              </div>
            ) : activeShares.length === 0 ? (
              <div className="rounded-xl border border-white/[0.06] bg-[#161619] p-6 text-center text-[#8E8E93]">
                현재 활성화된 외부 공유 링크가 없습니다. 앨범이나 사진 선택 바에서 「링크 공유」를 눌러 시작하세요.
              </div>
            ) : (
              activeShares.map((s) => (
                <div
                  key={s.share_id}
                  className="rounded-xl border border-white/[0.08] bg-[#161619] p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-[#F5F5F7]">{s.title}</span>
                        {s.pin_required && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FF9F0A]/15 text-[#FFD60A] text-[10.5px]">
                            <Lock className="w-3 h-3" />
                            {s.pin_locked ? 'PIN 잠김 (재설정 필요)' : 'PIN 보호'}
                          </span>
                        )}
                        {s.status === 'revoke_pending' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FF453A]/20 text-[#FF6961] text-[10.5px]">
                            폐기 재시도 필요
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[#98989D] flex flex-wrap items-center gap-2.5">
                        <span>사진 {s.item_count}장</span>
                        <span>· {formatBytes(s.committed_bytes)}</span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          {formatExpiry(s.expires_at)} 만료
                        </span>
                      </div>
                      <div className="font-mono text-[11px] text-[#64B5FF] truncate max-w-xl">
                        {s.share_url}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleCopy(s)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.14] text-[#F5F5F7]"
                      >
                        {copiedId === s.share_id ? <Check className="w-3.5 h-3.5 text-[#30D158]" /> : <Copy className="w-3.5 h-3.5" />}
                        링크 복사
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setPinEditingId(pinEditingId === s.share_id ? null : s.share_id)
                          setNewPinInput('')
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.14] text-[#D1D1D6]"
                      >
                        <KeyRound className="w-3.5 h-3.5 text-[#FF9F0A]" />
                        PIN 재설정
                      </button>
                      <button
                        type="button"
                        disabled={revokingId === s.share_id}
                        onClick={() => handleRevoke(s)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#FF453A]/15 hover:bg-[#FF453A]/25 border border-[#FF453A]/35 text-[#FF6961] font-medium disabled:opacity-50"
                      >
                        {revokingId === s.share_id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                        즉시 폐기
                      </button>
                    </div>
                  </div>

                  {pinEditingId === s.share_id && (
                    <div className="pt-2 border-t border-white/[0.06] flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={newPinInput}
                        onChange={(e) => setNewPinInput(e.target.value)}
                        placeholder="새 PIN (영문/숫자 6~16자)"
                        maxLength={16}
                        className="rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-1.5 font-mono text-xs text-[#F5F5F7]"
                      />
                      <button
                        type="button"
                        disabled={savingPin || !newPinInput.trim()}
                        onClick={() => handleSavePin(s.share_id, newPinInput.trim())}
                        className="px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium disabled:opacity-45"
                      >
                        PIN 적용 (기존 쿠키 만료)
                      </button>
                      {s.pin_required && (
                        <button
                          type="button"
                          disabled={savingPin}
                          onClick={() => handleSavePin(s.share_id, null)}
                          className="px-2.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.14] text-[#D1D1D6]"
                        >
                          PIN 해제
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          {/* Past / Revoked History */}
          {pastShares.length > 0 && (
            <div className="space-y-2">
              <h2 className="text-xs font-semibold text-[#636366] uppercase tracking-wider">
                종료 · 폐기된 이력 ({pastShares.length})
              </h2>
              <div className="rounded-xl border border-white/[0.06] bg-[#161619] divide-y divide-white/[0.05]">
                {pastShares.slice(0, 15).map((s) => (
                  <div key={s.share_id} className="px-4 py-2.5 flex items-center justify-between text-[#8E8E93]">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-[#AEAEB2] truncate">{s.title}</span>
                      <span>· {s.item_count}장</span>
                    </div>
                    <span className="px-2 py-0.5 rounded bg-white/[0.05] text-[10.5px]">
                      {s.status === 'deleted' || s.status === 'revoked' ? '폐기·삭제됨' : '만료됨'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
      {confirmDialog}
    </div>
  )
}
