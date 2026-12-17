import { reidLabel, type ReIDStatus } from '../../../packages/shared/faceQueue'

export function ReIDProgress({ status }: { status?: ReIDStatus }) {
  if (!status || status.state === 'idle') return null
  return (
    <div role="status" className="space-y-1 text-xs text-[#B9B9C0]">
      <span className={status.state === 'error' ? 'text-red-400' : undefined}>{reidLabel(status)}</span>
      {(status.state === 'running' || status.state === 'queued') && (
        <progress aria-label="Re-ID" className="block h-1.5 w-full accent-blue-500"
          max={100} value={status.state === 'queued' ? undefined : status.percent} />
      )}
    </div>
  )
}
