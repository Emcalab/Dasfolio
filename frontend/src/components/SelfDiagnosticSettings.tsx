import { useEffect, useState } from 'react'
import { Activity, AlertTriangle, CheckCircle2, Loader2, RefreshCw, Wrench } from 'lucide-react'
import { api, formatBytes } from '../api'
import type { SystemDiagnosticsReport } from '../types'

interface Props {
  isLocalClient: boolean
  onNotify: (msg: string) => void
  onAutoHealChanged?: (enabled: boolean) => void
}

export function SelfDiagnosticSettings({
  isLocalClient,
  onNotify,
  onAutoHealChanged,
}: Props) {
  const [report, setReport] = useState<SystemDiagnosticsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [healing, setHealing] = useState(false)
  const [savingPref, setSavingPref] = useState(false)

  const runCheck = async (silent = false) => {
    if (typeof api.getSystemDiagnostics !== 'function') return
    setLoading(true)
    try {
      const res = await api.getSystemDiagnostics()
      setReport(res)
    } catch (e) {
      if (!silent) onNotify(e instanceof Error ? e.message : '자가진단 조회 실패')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void runCheck(true)
  }, [])

  const handleToggleAutoHeal = async (enabled: boolean) => {
    setSavingPref(true)
    try {
      await api.patchRuntimeSettings({ auto_self_heal: enabled })
      setReport((prev) => (prev ? { ...prev, auto_self_heal: enabled } : prev))
      onAutoHealChanged?.(enabled)
      onNotify(
        enabled
          ? '문제 감지 시 묻지 않고 자동 복구하도록 설정했습니다.'
          : '문제 감지 시 복구 전에 항상 확인을 받도록 설정했습니다.',
      )
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '자동 복구 설정 저장 실패')
    } finally {
      setSavingPref(false)
    }
  }

  const handleHeal = async () => {
    setHealing(true)
    try {
      const res = await api.runSystemSelfHeal('all')
      setReport(res.diagnostics)
      onNotify(`자가진단 복구 완료: ${res.summary}`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '자동 복구 실패')
    } finally {
      setHealing(false)
    }
  }

  const statusTone =
    !report || report.status === 'ok'
      ? 'bg-[#30D158]/15 border-[#30D158]/35 text-[#30D158]'
      : report.status === 'critical'
        ? 'bg-[#FF453A]/15 border-[#FF453A]/35 text-[#FF6961]'
        : 'bg-[#FF9F0A]/15 border-[#FF9F0A]/35 text-[#FFD60A]'

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-[#161619] p-5 space-y-4 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-[#F5F5F7] flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#30D158]" />
            시스템 자가진단 (Self-Diagnostic)
          </h3>
          <p className="text-xs text-[#98989D] mt-1 leading-relaxed">
            저장소 읽기 잠김(프리뷰 썸네일 폴백), DB 응답·WAL, 백그라운드 워커 스레드 멈춤을 실시간으로 진단하고 안전하게 복구합니다.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${statusTone}`}>
            {!report
              ? '점검 중'
              : report.status === 'ok'
                ? '정상'
                : `이상 감지 (${report.issues.length}건)`}
          </span>
          <button
            type="button"
            disabled={loading}
            onClick={() => void runCheck(false)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] disabled:opacity-45"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            지금 진단
          </button>
        </div>
      </div>

      {report && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-[11px]">
          <div className="rounded-xl bg-[#111113] border border-white/[0.06] px-3 py-2">
            <div className="text-[#8E8E93]">DB 응답 속도</div>
            <div className="text-[#F5F5F7] font-semibold tabular-nums mt-0.5">
              {report.metrics.db_ok ? `${report.metrics.db_latency_ms} ms` : '오류'}
            </div>
          </div>
          <div className="rounded-xl bg-[#111113] border border-white/[0.06] px-3 py-2">
            <div className="text-[#8E8E93]">저장소 잠김</div>
            <div className="text-[#F5F5F7] font-semibold mt-0.5">
              {report.metrics.storage_quiesce_all
                ? '전체 잠김'
                : report.metrics.storage_quiesced_count > 0
                  ? `${report.metrics.storage_quiesced_count}개 잠김`
                  : '정상 (없음)'}
            </div>
          </div>
          <div className="rounded-xl bg-[#111113] border border-white/[0.06] px-3 py-2">
            <div className="text-[#8E8E93]">백그라운드 워커</div>
            <div className="text-[#F5F5F7] font-semibold mt-0.5">
              {report.metrics.face_directory_alive && report.metrics.photo_stacks_alive
                ? '정상 동작'
                : '확인 필요'}
            </div>
          </div>
          <div className="rounded-xl bg-[#111113] border border-white/[0.06] px-3 py-2">
            <div className="text-[#8E8E93]">로컬 여유 공간</div>
            <div className="text-[#F5F5F7] font-semibold tabular-nums mt-0.5">
              {formatBytes(report.metrics.disk_free_bytes)}
            </div>
          </div>
        </div>
      )}

      {report && report.issues.length > 0 ? (
        <div className="space-y-2">
          {report.issues.map((issue) => (
            <div
              key={`${issue.code}:${issue.target}`}
              className="rounded-xl border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.06] p-3 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="space-y-0.5 min-w-0">
                <div className="font-semibold text-[#F5F5F7] flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-[#FFD60A] shrink-0" />
                  <span>{issue.feature}</span>
                  <span className="text-[#636366]">—</span>
                  <span className="text-[#64D2FF] font-mono text-[11px]">{issue.target}</span>
                </div>
                <p className="text-[11px] text-[#AEAEB2]">{issue.detail}</p>
              </div>
            </div>
          ))}
          {isLocalClient && (
            <div className="flex justify-end">
              <button
                type="button"
                disabled={healing}
                onClick={handleHeal}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium disabled:opacity-45"
              >
                {healing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
                {healing ? '복구 중…' : '지금 자동 복구 실행'}
              </button>
            </div>
          )}
        </div>
      ) : report ? (
        <div className="rounded-xl border border-[#30D158]/20 bg-[#30D158]/[0.05] px-3.5 py-2.5 flex items-center gap-2 text-[#30D158]">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>현재 감지된 멈춤·잠김 이상이 없습니다.</span>
        </div>
      ) : null}

      {isLocalClient && (
        <label className="flex items-center justify-between gap-3 pt-2 border-t border-white/[0.06] cursor-pointer">
          <div>
            <div className="font-medium text-[#E5E5EA]">문제 감지 시 묻지 않고 자동 복구</div>
            <div className="text-[11px] text-[#8E8E93]">
              끄면(기본값) 멈춤·저하가 감지될 때 원인과 파일을 먼저 보여주고 확인을 받은 뒤 복구합니다.
            </div>
          </div>
          <input
            type="checkbox"
            disabled={savingPref || !report}
            checked={Boolean(report?.auto_self_heal)}
            onChange={(e) => handleToggleAutoHeal(e.target.checked)}
            className="accent-[#0A84FF] w-4 h-4 shrink-0"
          />
        </label>
      )}
    </section>
  )
}
