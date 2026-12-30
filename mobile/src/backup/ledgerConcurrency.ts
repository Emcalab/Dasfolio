/**
 * Platform-agnostic (iOS + Android) concurrency guards for expo-sqlite backup ledger
 * and DAS presence cursor synchronization.
 *
 * expo-sqlite's `withExclusiveTransactionAsync()` opens a separate native SQLite
 * connection per call; if two write transactions overlap on iOS or Android, SQLite
 * immediately aborts the second one with `Error code 5: database is locked`
 * (`SQLITE_BUSY`, or extended codes like `517` `SQLITE_BUSY_SNAPSHOT`).
 * Serializing writes in JS plus configuring `PRAGMA busy_timeout`, generation-fenced
 * lifecycle guards, and bounded busy retries eliminates this race on both platforms.
 */

const SQLITE_BUSY_PRIMARY_CODE = 5
const SQLITE_BUSY_EXTENDED_CODES = new Set([5, 261, 517, 773])

export function isSqliteBusyError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rawCode = (err as { code?: unknown; errcode?: unknown }).code ??
      (err as { errcode?: unknown }).errcode
    if (typeof rawCode === 'number' && Number.isInteger(rawCode)) {
      if ((rawCode & 0xff) === SQLITE_BUSY_PRIMARY_CODE || SQLITE_BUSY_EXTENDED_CODES.has(rawCode)) {
        return true
      }
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '')
  // Match SQLITE_BUSY / database is locked / primary code 5 / extended busy codes (261, 517, 773).
  // Intentionally excludes SQLITE_LOCKED (code 6 / "database table is locked") so statement lifecycle bugs stay visible.
  return /database is locked|SQLITE_BUSY(?:_RECOVERY|_SNAPSHOT|_TIMEOUT)?|error code (?:5|261|517|773)\b/i.test(
    msg,
  )
}

/**
 * FIFO async mutex that strictly serializes operations while ensuring a failure
 * in one task never poisons subsequent queued tasks.
 */
export class AsyncSerialQueue {
  private tail: Promise<void> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.tail
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    // Advance tail synchronously so concurrent callers always chain behind us
    this.tail = prev.then(() => next, () => next)

    return prev
      .catch(() => {
        // Ignore prior task rejection so the queue stays healthy
      })
      .then(() => task())
      .finally(() => {
        release()
      })
  }
}

export async function retryOnSqliteBusy<T>(
  task: () => Promise<T>,
  opts: {
    maxRetries?: number
    baseDelayMs?: number
    sleep?: (ms: number) => Promise<void>
  } = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 3
  const baseDelayMs = opts.baseDelayMs ?? 60
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  let attempt = 0
  while (true) {
    try {
      return await task()
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= maxRetries) {
        throw err
      }
      attempt += 1
      await sleep(baseDelayMs * attempt)
    }
  }
}

/**
 * Tracks active async readers so database close/wipe waits for in-flight multi-chunk
 * read queries to finish before closing the native SQLite handle.
 */
export class ReaderDrainGate {
  private activeCount = 0
  private closed = false
  private drainResolvers: Array<() => void> = []

  enter(): boolean {
    if (this.closed) return false
    this.activeCount += 1
    return true
  }

  leave(): void {
    if (this.activeCount > 0) {
      this.activeCount -= 1
    }
    if (this.activeCount === 0 && this.drainResolvers.length > 0) {
      const resolvers = this.drainResolvers.splice(0, this.drainResolvers.length)
      for (const resolve of resolvers) resolve()
    }
  }

  reopen(): void {
    this.closed = false
  }

  async closeAndDrain(): Promise<void> {
    this.closed = true
    if (this.activeCount === 0) return
    await new Promise<void>((resolve) => {
      this.drainResolvers.push(resolve)
    })
  }

  getActiveCount(): number {
    return this.activeCount
  }
}

/**
 * Coalesces concurrent async operations under the same key into a single
 * in-flight execution. Optional caller AbortSignal lets a waiting caller exit
 * early without cancelling the shared work for other callers, while preventing
 * unhandled rejections if all waiters abort before the shared task settles.
 */
export class SingleFlightRunner<T> {
  private inFlight = new Map<string, Promise<T>>()

  run(key: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }

    let shared = this.inFlight.get(key)
    if (!shared) {
      shared = Promise.resolve()
        .then(task)
        .finally(() => {
          if (this.inFlight.get(key) === shared) {
            this.inFlight.delete(key)
          }
        })
      // Attach a noop rejection observer so even if every caller aborts before `shared` rejects,
      // Node/React Native never surfaces an UnhandledPromiseRejection.
      shared.catch(() => {})
      this.inFlight.set(key, shared)
    }

    if (!signal) {
      return shared
    }

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        cleanup()
        reject(createAbortError())
      }
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
      }
      if (signal.aborted) {
        reject(createAbortError())
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      shared!.then(
        (val) => {
          cleanup()
          resolve(val)
        },
        (err) => {
          cleanup()
          reject(err)
        },
      )
    })
  }

  async waitForAll(): Promise<void> {
    while (this.inFlight.size > 0) {
      const pending = Array.from(this.inFlight.values())
      await Promise.allSettled(pending)
    }
  }

  hasInFlight(key?: string): boolean {
    if (key === undefined) return this.inFlight.size > 0
    return this.inFlight.has(key)
  }
}

function createAbortError(): Error {
  const err = new Error('Aborted')
  err.name = 'AbortError'
  return err
}
