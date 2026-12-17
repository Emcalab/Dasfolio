// Web and native each have their own queue. Serial writes keep overlapping
// Re-ID passes from applying snapshots taken before earlier user decisions.
type Job = { id: number; action: string; run: () => Promise<void>; fail: (error: unknown) => void }

export class FaceQueue {
  private jobs: Job[] = []
  private listeners = new Set<() => void>()
  private snapshot: readonly Pick<Job, 'id' | 'action'>[] = []

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  getSnapshot = () => this.snapshot

  private publish() {
    this.snapshot = this.jobs.map(({ id, action }) => ({ id, action }))
    this.listeners.forEach((listener) => listener())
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
}

export function reidLabel(status: ReIDStatus) {
  switch (status.state) {
    case 'queued': return 'Re-ID 대기 중'
    case 'running': return status.percent === 99 ? 'Re-ID 결과 저장 중 · 99%' : `Re-ID 진행 중 · ${status.percent}%`
    case 'completed': return 'Re-ID 완료 · 100%'
    case 'error': return '등록은 저장됐지만 Re-ID에 실패했습니다.'
    default: return ''
  }
}

export const proposalSizes = [100, 500, 1000] as const
export function proposalPages(total: number, size: number) {
  return Math.max(1, Math.ceil(total / size))
}
