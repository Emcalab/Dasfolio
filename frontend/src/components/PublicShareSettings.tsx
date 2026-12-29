import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, Cloud, KeyRound, Link2, Loader2, ShieldCheck, Trash2 } from 'lucide-react'
import { api, formatBytes } from '../api'
import type { PublicShareConfigStatus } from '../types'
import { useConfirmDialog } from './ConfirmDialog'

interface Props {
  isLocalClient: boolean
  onNotify: (msg: string) => void
}

export function PublicShareSettings({ isLocalClient, onNotify }: Props) {
  const [config, setConfig] = useState<PublicShareConfigStatus | null>(null)
  const [workerUrl, setWorkerUrl] = useState('')
  const [adminToken, setAdminToken] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<string | null>(null)
  const { confirmAction, dialog: confirmDialog } = useConfirmDialog()

  const loadConfig = useCallback(async () => {
    if (!isLocalClient) return
    try {
      const cfg = await api.getPublicShareConfig()
      setConfig(cfg)
      setWorkerUrl(cfg.worker_url || '')
    } catch {
      // ignore if unauthorized
    }
  }, [isLocalClient])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  if (!isLocalClient) return null

  const handleSave = async () => {
    setSaving(true)
    setTestResult(null)
    try {
      const next = await api.savePublicShareConfig({
        worker_url: workerUrl.trim(),
        admin_token: adminToken.trim() || undefined,
        provider: 'cloudflare_r2',
      })
      setConfig(next)
      setAdminToken('')
      onNotify('외부 링크 공유 설정을 저장했습니다. (토큰은 macOS Keychain에 안전하게 보관됨)')
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '설정 저장 실패')
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const res = await api.testPublicShareConnection()
      const usage = res.health?.usage as
        | { accounted_bytes?: number; active_shares?: number; limits?: { max_total_bytes?: number; max_active_shares?: number } }
        | undefined
      const usedStr = usage?.accounted_bytes != null ? formatBytes(usage.accounted_bytes) : '0 B'
      const maxStr = usage?.limits?.max_total_bytes != null ? formatBytes(usage.limits.max_total_bytes) : '3.0 GB'
      const msg = `연결 성공 · 사용량 ${usedStr} / ${maxStr} (활성 ${usage?.active_shares ?? 0}/${usage?.limits?.max_active_shares ?? 15}개)`
      setTestResult(msg)
      onNotify(msg)
    } catch (e) {
      const msg = e instanceof Error ? e.message : '연결 테스트 실패'
      setTestResult(`오류: ${msg}`)
      onNotify(msg)
    } finally {
      setTesting(false)
    }
  }

  const handleClear = async () => {
    const ok = await confirmAction({
      title: '외부 링크 공유 설정 초기화',
      message: '저장된 Cloudflare Worker URL과 macOS Keychain의 관리자 토큰을 삭제할까요? (이미 배포된 원격 공유 링크는 삭제되지 않습니다.)',
      confirmLabel: '초기화',
      destructive: true,
    })
    if (!ok) return
    try {
      const next = await api.clearPublicShareConfig()
      setConfig(next)
      setWorkerUrl('')
      setAdminToken('')
      setTestResult(null)
      onNotify('외부 링크 공유 설정과 Keychain 토큰을 초기화했습니다.')
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '초기화 실패')
    }
  }

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-[#161619] p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-[#F5F5F7] flex items-center gap-2">
            <Cloud className="w-4 h-4 text-[#64D2FF]" />
            외부 링크 공유 (Cloudflare R2 + Worker · BYOC)
          </h3>
          <p className="text-xs text-[#98989D] mt-1 leading-relaxed">
            내 Mac 포트를 단 1개도 열지 않고, 선택한 사진의 EXIF·GPS를 제거한 사본만 본인 Cloudflare R2에 임시 업로드해 만료 링크로 공유합니다.
          </p>
        </div>
        <span
          className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
            config?.configured
              ? 'bg-[#30D158]/15 border-[#30D158]/35 text-[#30D158]'
              : 'bg-white/[0.05] border-white/[0.1] text-[#98989D]'
          }`}
        >
          {config?.configured ? '연결 설정됨' : '미설정'}
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
        <label className="space-y-1.5">
          <span className="text-[#D1D1D6] font-medium flex items-center gap-1.5">
            <Link2 className="w-3.5 h-3.5 text-[#64B5FF]" />
            Share Worker URL (HTTPS)
          </span>
          <input
            type="url"
            value={workerUrl}
            onChange={(e) => setWorkerUrl(e.target.value)}
            placeholder="https://dasfolio-share.your-subdomain.workers.dev"
            className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-xs text-[#F5F5F7] focus:outline-none focus:border-[#0A84FF]"
          />
        </label>

        <label className="space-y-1.5">
          <span className="text-[#D1D1D6] font-medium flex items-center gap-1.5">
            <KeyRound className="w-3.5 h-3.5 text-[#FF9F0A]" />
            Admin Token ({config?.has_admin_token ? 'Keychain에 저장됨 · 변경 시만 입력' : '필수 입력'})
          </span>
          <input
            type="password"
            value={adminToken}
            onChange={(e) => setAdminToken(e.target.value)}
            placeholder={config?.has_admin_token ? '•••••••••••••••• (Keychain 보관 중)' : 'bootstrap.sh로 생성한 64자 토큰'}
            autoComplete="off"
            className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-xs text-[#F5F5F7] focus:outline-none focus:border-[#0A84FF]"
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="text-[11px] text-[#8E8E93] flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-[#30D158]" />
          <span>
            관리자 토큰은 평문 DB가 아닌 macOS Keychain에 격리 보관되며, URL 변경 시 기존 토큰은 자동 파기됩니다.
          </span>
        </div>

        <div className="flex items-center gap-2">
          {config?.configured && (
            <>
              <button
                type="button"
                onClick={handleClear}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-[#FF453A]/20 text-[#98989D] hover:text-[#FF6961] text-xs transition"
              >
                <Trash2 className="w-3.5 h-3.5" />
                초기화
              </button>
              <button
                type="button"
                onClick={handleTest}
                disabled={testing}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-xs font-medium transition disabled:opacity-50"
              >
                {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5 text-[#30D158]" />}
                연결 테스트
              </button>
            </>
          )}
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !workerUrl.trim()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium transition disabled:opacity-50"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            저장
          </button>
        </div>
      </div>

      {testResult && (
        <div
          className={`rounded-lg px-3 py-2 text-xs border ${
            testResult.startsWith('오류:')
              ? 'bg-[#FF453A]/10 border-[#FF453A]/30 text-[#FF6961]'
              : 'bg-[#30D158]/10 border-[#30D158]/30 text-[#30D158]'
          }`}
        >
          {testResult}
        </div>
      )}

      <div className="rounded-lg bg-[#111113] border border-white/[0.06] px-3 py-2.5 text-[11px] text-[#8E8E93] space-y-1">
        <div className="font-medium text-[#D1D1D6]">직접 배포 방법 (BYOC · 개인 Cloudflare 무료 티어)</div>
        <div>
          저장소의 <code className="text-[#64D2FF]">cloudflare/share-worker/scripts/bootstrap.sh</code>를 실행하면 비공개 R2 버킷·35일 자동 삭제 규칙·Worker가 한 번에 배포됩니다.
        </div>
      </div>
      {confirmDialog}
    </section>
  )
}
