import { useState } from 'react'
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert, Wrench, X } from 'lucide-react'
import type { SystemDiagnosticsReport } from '../types'

interface Props {
  report: SystemDiagnosticsReport
  healing: boolean
  onConfirmHeal: (enableAutoHeal: boolean) => void
  onDismiss: () => void
}

export function SelfDiagnosticModal({
  report,
  healing,
  onConfirmHeal,
  onDismiss,
}: Props) {
  const [autoHealNext, setAutoHealNext] = useState(Boolean(report.auto_self_heal))
  const needsRestart = report.issues.some((i) => i.requires_restart)

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="시스템 자가진단 복구 확인"
      className="fixed inset-0 z-[75] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-lg rounded-2xl border border-[#FF9F0A]/35 bg-[#16161A] shadow-2xl overflow-hidden text-xs">
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.08] bg-[#FF9F0A]/[0.07]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-[#FF9F0A]/20 text-[#FFD60A] flex items-center justify-center shrink-0">
              <ShieldAlert className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[#F5F5F7]">
                멈춤 · 저하 현상이 확인되었습니다
              </h2>
              <p className="text-[11px] text-[#98989D]">
                {needsRestart
                  ? '일부 항목은 복구 후 앱 재시작이 필요할 수 있습니다.'
                  : '앱을 끄지 않고 무중단으로 안전하게 자동 복구할 수 있습니다.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={healing}
            onClick={onDismiss}
            className="p-1 rounded-lg hover:bg-white/[0.08] text-[#98989D] hover:text-white disabled:opacity-40"
            aria-label="닫기"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
            {report.issues.map((issue) => (
              <div
                key={`${issue.code}:${issue.target}`}
                className="rounded-xl border border-white/[0.08] bg-[#111113] p-3 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1.5 font-semibold text-[#F5F5F7]">
                    <AlertTriangle
                      className={`w-3.5 h-3.5 shrink-0 ${
                        issue.severity === 'critical' ? 'text-[#FF453A]' : 'text-[#FF9F0A]'
                      }`}
                    />
                    <span>{issue.feature}</span>
                    <span className="text-[#636366]">—</span>
                    <span className="text-[#64D2FF] font-mono text-[11px] break-all">
                      {issue.target}
                    </span>
                  </div>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                      issue.requires_restart
                        ? 'bg-[#FF453A]/15 text-[#FF6961]'
                        : 'bg-[#30D158]/15 text-[#30D158]'
                    }`}
                  >
                    {issue.requires_restart ? '재시작 필요' : '무중단 복구'}
                  </span>
                </div>
                <p className="text-[11px] text-[#AEAEB2] leading-relaxed">{issue.detail}</p>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-white/[0.07] bg-white/[0.03] px-3.5 py-2.5 flex items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-[#D1D1D6] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoHealNext}
                onChange={(e) => setAutoHealNext(e.target.checked)}
                disabled={healing}
                className="accent-[#0A84FF]"
              />
              <span>다음부터 묻지 않고 자동으로 복구 (설정에서 언제든 변경 가능)</span>
            </label>
          </div>

          <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
            <span className="text-[11px] text-[#8E8E93] inline-flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-[#30D158]" />
              자동 복구를 시작하시겠습니까?
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={healing}
                onClick={onDismiss}
                className="px-3.5 py-2 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#D1D1D6] disabled:opacity-45"
              >
                나중에
              </button>
              <button
                type="button"
                disabled={healing}
                onClick={() => onConfirmHeal(autoHealNext)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium disabled:opacity-45"
              >
                {healing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Wrench className="w-3.5 h-3.5" />
                )}
                {healing ? '복구 중…' : '자동 복구 시작'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
