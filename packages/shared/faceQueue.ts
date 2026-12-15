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
