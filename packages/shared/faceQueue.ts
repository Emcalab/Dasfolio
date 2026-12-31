// Web and native each have their own queue. Serial writes keep overlapping
// Re-ID passes from applying snapshots taken before earlier user decisions.
type Job = { id: number; action: string; run: () => Promise<void>; fail: (error: unknown) => void }

export class FaceQueue {
  private jobs: Job[] = []
  private listeners = new Set<() => void>()
  private idleResolvers: Array<() => void> = []
  private snapshot: readonly Pick<Job, 'id' | 'action'>[] = []

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  getSnapshot = () => this.snapshot

  waitUntilIdle(): Promise<void> {
    if (this.jobs.length === 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve)
    })
  }

  private publish() {
    this.snapshot = this.jobs.map(({ id, action }) => ({ id, action }))
    this.listeners.forEach((listener) => listener())
    if (this.jobs.length === 0 && this.idleResolvers.length > 0) {
      const resolvers = this.idleResolvers.splice(0, this.idleResolvers.length)
      for (const resolve of resolvers) resolve()
    }
  }

  enqueue(job: Job) {
    if (this.jobs.some((j) => j.id === job.id)) return
    this.jobs.push(job)
    this.publish()
    if (this.jobs.length === 1) void this.drain()
  }

  private async drain() {
    while (this.jobs.length) {
      const job = this.jobs[0]
      try {
        await job.run()
      } catch (error) {
        job.fail(error)
      } finally {
        this.jobs.shift()
        this.publish()
      }
    }
  }
}

export const faceQueue = new FaceQueue()

export interface ReIDStatus {
  state: 'idle' | 'queued' | 'running' | 'completed' | 'error'
  percent: number
  revision: number
  pending_changes?: number
  auto_run_at?: number | null
}

export function formatCountdownKo(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds))
  if (s >= 60) {
    const mins = Math.floor(s / 60)
    const rem = s % 60
    return rem > 0 ? `${mins}분 ${rem}초` : `${mins}분`
  }
  return `${s}초`
}

export function reidLabel(status: ReIDStatus, nowMs = Date.now()) {
  switch (status.state) {
    case 'queued': {
      const pending = status.pending_changes ?? 0
      const remainSec =
        typeof status.auto_run_at === 'number'
          ? Math.max(0, Math.ceil((status.auto_run_at * 1000 - nowMs) / 1000))
          : null
      if (pending > 0 && remainSec !== null && remainSec > 0) {
        return `미반영 인물 변경 ${pending}건 · ${formatCountdownKo(remainSec)} 후 자동 일괄 매칭`
      }
      if (pending > 0) {
        return `미반영 인물 변경 ${pending}건 · 일괄 매칭 시작 준비 중…`
      }
      return '인물 일괄 매칭 대기 중'
    }
    case 'running':
      return status.percent === 99
        ? '인물 일괄 매칭 결과 저장 중 · 99%'
        : `인물 일괄 매칭 중 · ${status.percent}%`
    case 'completed':
      return '인물 일괄 매칭 완료 · 100%'
    case 'error':
      return '등록은 저장됐지만 Re-ID에 실패했습니다.'
    default:
      return ''
  }
}

export const proposalSizes = [100, 500, 1000] as const
export function proposalPages(total: number, size: number) {
  return Math.max(1, Math.ceil(total / size))
}
