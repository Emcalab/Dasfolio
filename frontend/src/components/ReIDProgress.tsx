import { useEffect, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { reidLabel, type ReIDStatus } from '../../../packages/shared/faceQueue'

interface Props {
  status?: ReIDStatus
  onRunNow?: () => void
  busy?: boolean
}

export function ReIDProgress({ status, onRunNow, busy = false }: Props) {
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (status?.state !== 'queued' || typeof status.auto_run_at !== 'number') return
    setNowMs(Date.now())
    const id = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [status?.state, status?.auto_run_at])

  if (!status || status.state === 'idle') return null

  const isQueued = status.state === 'queued'
  const isRunning = status.state === 'running'
  const isError = status.state === 'error'

  return (
    <div
      role="status"
      className={`rounded-xl border px-3.5 py-2.5 space-y-1.5 text-xs ${
        isError
          ? 'border-[#FF453A]/35 bg-[#FF453A]/10 text-red-400'
          : isRunning
            ? 'border-[#0A84FF]/40 bg-[#0A84FF]/12 text-[#E5E5EA]'
            : isQueued
              ? 'border-[#FF9F0A]/35 bg-[#FF9F0A]/10 text-[#F5F5F7]'
              : 'border-white/[0.08] bg-[#1B1B1F] text-[#B9B9C0]'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`inline-flex items-center gap-1.5 font-medium ${isError ? 'text-red-400' : ''}`}>
          {isRunning && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#64D2FF] shrink-0" />}
          {reidLabel(status, nowMs)}
        </span>
        {isQueued && onRunNow && (
          <button
            type="button"
            disabled={busy}
            onClick={onRunNow}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-45 text-white text-[11px] font-medium transition"
          >
            <RefreshCw className={busy ? 'w-3 h-3 animate-spin' : 'w-3 h-3'} />
            지금 일괄 매칭
          </button>
        )}
        {isRunning && (
          <span className="text-[11px] text-[#98989D]">
            완료될 때까지 추가 얼굴 지정이 잠시 잠깁니다
          </span>
        )}
      </div>
      {(isRunning || isQueued) && (
        <progress
          aria-label="Re-ID"
          className="block h-1.5 w-full accent-blue-500"
          max={100}
          value={isQueued ? undefined : status.percent}
        />
      )}
    </div>
  )
}
