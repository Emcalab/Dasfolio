import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  AsyncSerialQueue,
  ReaderDrainGate,
  SingleFlightRunner,
  isSqliteBusyError,
  retryOnSqliteBusy,
} from '../backup/ledgerConcurrency.ts'

describe('AsyncSerialQueue (iOS + Android SQLite write serialization)', () => {
  it('strictly serializes overlapping exclusive write transactions in FIFO order', async () => {
    const queue = new AsyncSerialQueue()
    let activeWriters = 0
    let maxConcurrentWriters = 0
    const order: string[] = []

    const tasks = [1, 2, 3, 4].map((id) =>
      queue.run(async () => {
        activeWriters += 1
        maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters)
        order.push(`start:${id}`)
        await new Promise((r) => setTimeout(r, 10))
        order.push(`end:${id}`)
        activeWriters -= 1
        return id * 10
      }),
    )

    const results = await Promise.all(tasks)
    assert.deepEqual(results, [10, 20, 30, 40])
    assert.equal(maxConcurrentWriters, 1)
    assert.deepEqual(order, [
      'start:1',
      'end:1',
      'start:2',
      'end:2',
      'start:3',
      'end:3',
      'start:4',
      'end:4',
    ])
  })

  it('does not poison subsequent writes when an earlier write throws', async () => {
    const queue = new AsyncSerialQueue()
    await assert.rejects(
      () =>
        queue.run(async () => {
          throw new Error('simulated write error')
        }),
      /simulated write error/,
    )
    const next = await queue.run(async () => 'recovered')
    assert.equal(next, 'recovered')
  })

  it('rejects a queued write from scope A after scope switches to B, leaving B untouched', async () => {
    const queue = new AsyncSerialQueue()
    let currentScope = 'A'
    let generation = 1
    const writtenByScope: Record<string, string[]> = { A: [], B: [] }

    let releaseFirstWrite!: () => void
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve
    })

    // 1. Write already executing on scope A
    const first = queue.run(async () => {
      await firstWriteGate
      writtenByScope[currentScope].push('from-A-first')
    })

    // 2. Scope switch to B is queued next
    const switchToB = queue.run(async () => {
      currentScope = 'B'
      generation += 1
    })

    // 3. Delayed write originating from scope A (captured gen=1, scope='A') queues behind switchToB
    const capturedGen = generation
    const capturedScope = currentScope
    const staleWrite = queue.run(async () => {
      if (generation !== capturedGen || currentScope !== capturedScope) {
        throw new Error('BackupLedger scope changed or closed before queued write executed')
      }
      writtenByScope[currentScope].push('stale-from-A')
    })

    releaseFirstWrite()
    await first
    await switchToB
    await assert.rejects(() => staleWrite, /scope changed or closed/)

    assert.deepEqual(writtenByScope.A, ['from-A-first'])
    assert.deepEqual(writtenByScope.B, [])
  })
})

describe('ReaderDrainGate (close/wipe waits for active multi-chunk reads)', () => {
  it('blocks new readers immediately and waits for active readers to finish before closing', async () => {
    const gate = new ReaderDrainGate()
    const timeline: string[] = []

    assert.equal(gate.enter(), true)
    timeline.push('reader-start')

    const closePromise = gate.closeAndDrain().then(() => {
      timeline.push('closed')
    })

    // New reader arriving while closing is rejected immediately
    assert.equal(gate.enter(), false)
    assert.equal(gate.getActiveCount(), 1)

    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(timeline, ['reader-start'])

    timeline.push('reader-chunk-2-done')
    gate.leave()

    await closePromise
    assert.deepEqual(timeline, ['reader-start', 'reader-chunk-2-done', 'closed'])

    gate.reopen()
    assert.equal(gate.enter(), true)
    gate.leave()
  })
})

describe('isSqliteBusyError & retryOnSqliteBusy', () => {
  it('detects expo-sqlite iOS/Android primary & extended busy codes without masking SQLITE_LOCKED', () => {
    assert.equal(isSqliteBusyError(new Error('Error code 5: database is locked')), true)
    assert.equal(isSqliteBusyError(new Error('Error code 517: database is locked')), true)
    assert.equal(isSqliteBusyError(new Error('Error code 261: SQLITE_BUSY_RECOVERY')), true)
    assert.equal(isSqliteBusyError(new Error('Error code 773: SQLITE_BUSY_TIMEOUT')), true)
    assert.equal(isSqliteBusyError(new Error('SQLITE_BUSY_SNAPSHOT')), true)
    assert.equal(isSqliteBusyError({ code: 517, message: 'busy' }), true)
    assert.equal(isSqliteBusyError({ errcode: 5, message: 'busy' }), true)

    // Must NOT match SQLITE_LOCKED (code 6) or unrelated error codes
    assert.equal(isSqliteBusyError(new Error('Error code 6: database table is locked')), false)
    assert.equal(isSqliteBusyError({ code: 6, message: 'SQLITE_LOCKED' }), false)
    assert.equal(isSqliteBusyError(new Error('Error code 50: unrelated')), false)
    assert.equal(isSqliteBusyError(new Error('no such table: foo')), false)
  })

  it('retries transient SQLITE_BUSY errors with backoff and succeeds', async () => {
    let attempts = 0
    const sleeps: number[] = []
    const val = await retryOnSqliteBusy(
      async () => {
        attempts += 1
        if (attempts < 3) {
          throw new Error('Error code 5: database is locked')
        }
        return 'ok'
      },
      {
        maxRetries: 3,
        baseDelayMs: 25,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      },
    )
    assert.equal(val, 'ok')
    assert.equal(attempts, 3)
    assert.deepEqual(sleeps, [25, 50])
  })

  it('does not retry non-busy errors and rethrows after maxRetries', async () => {
    let nonBusyAttempts = 0
    await assert.rejects(
      () =>
        retryOnSqliteBusy(
          async () => {
            nonBusyAttempts += 1
            throw new Error('constraint failed')
          },
          { maxRetries: 3, sleep: async () => {} },
        ),
      /constraint failed/,
    )
    assert.equal(nonBusyAttempts, 1)

    let busyAttempts = 0
    await assert.rejects(
      () =>
        retryOnSqliteBusy(
          async () => {
            busyAttempts += 1
            throw new Error('Error code 5: database is locked')
          },
          { maxRetries: 2, sleep: async () => {} },
        ),
      /database is locked/,
    )
    assert.equal(busyAttempts, 3)
  })

  it('recovers from a real two-connection WAL SQLITE_BUSY_SNAPSHOT read-to-write conflict', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasfolio-wal-'))
    const dbPath = path.join(tmpDir, 'test.db')
    const conn1 = new DatabaseSync(dbPath)
    const conn2 = new DatabaseSync(dbPath)
    try {
      conn1.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
      conn2.exec('PRAGMA busy_timeout = 5000;')
      conn1.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)')
      conn1.exec("INSERT INTO kv (k, v) VALUES ('rev', '1')")

      let attempts = 0
      await retryOnSqliteBusy(
        async () => {
          attempts += 1
          // Mirror expo-sqlite's deferred BEGIN transaction: read first, then upgrade to write
          conn1.exec('BEGIN')
          try {
            conn1.prepare("SELECT v FROM kv WHERE k = 'rev'").get()
            if (attempts === 1) {
              // Concurrent connection commits while conn1 holds a read snapshot -> SQLITE_BUSY_SNAPSHOT!
              conn2.exec("UPDATE kv SET v = '2' WHERE k = 'rev'")
            }
            conn1.exec("UPDATE kv SET v = '3' WHERE k = 'rev'")
            conn1.exec('COMMIT')
          } catch (e) {
            try {
              conn1.exec('ROLLBACK')
            } catch {
              // ignore rollback error
            }
            throw e
          }
        },
        { maxRetries: 3, baseDelayMs: 5 },
      )

      assert.equal(attempts, 2)
      const row = conn1.prepare("SELECT v FROM kv WHERE k = 'rev'").get() as { v: string }
      assert.equal(row.v, '3')
    } finally {
      conn1.close()
      conn2.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('allows PRAGMA busy_timeout inside an active SQLite transaction', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('BEGIN EXCLUSIVE')
    db.exec('PRAGMA busy_timeout = 5000;')
    const row = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number; busy_timeout?: number }
    assert.equal(row.timeout ?? row.busy_timeout, 5000)
    db.exec('COMMIT')
    db.close()
  })
})

describe('SingleFlightRunner (syncPresenceCursor deduplication & teardown drain)', () => {
  it('coalesces simultaneous calls for the same scope key into one execution', async () => {
    const runner = new SingleFlightRunner<number>()
    let executions = 0
    let resolveTask!: (v: number) => void
    const gate = new Promise<number>((resolve) => {
      resolveTask = resolve
    })

    const p1 = runner.run('scope-a', async () => {
      executions += 1
      return gate
    })
    const p2 = runner.run('scope-a', async () => {
      executions += 1
      return 999
    })
    const p3 = runner.run('scope-a', async () => {
      executions += 1
      return 888
    })

    assert.equal(runner.hasInFlight('scope-a'), true)
    resolveTask(42)
    const results = await Promise.all([p1, p2, p3])
    assert.deepEqual(results, [42, 42, 42])
    assert.equal(executions, 1)
    assert.equal(runner.hasInFlight('scope-a'), false)

    // Subsequent call after completion runs fresh
    const fresh = await runner.run('scope-a', async () => {
      executions += 1
      return 77
    })
    assert.equal(fresh, 77)
    assert.equal(executions, 2)
  })

  it('allows an aborted caller to exit without cancelling the shared sync for other callers', async () => {
    const runner = new SingleFlightRunner<string>()
    let resolveTask!: (v: string) => void
    const gate = new Promise<string>((resolve) => {
      resolveTask = resolve
    })

    const pShared = runner.run('scope-b', () => gate)
    const ctrl = new AbortController()
    const pAborted = runner.run('scope-b', () => gate, ctrl.signal)

    ctrl.abort()
    await assert.rejects(() => pAborted, (err: Error) => err.name === 'AbortError')

    resolveTask('done')
    assert.equal(await pShared, 'done')
  })

  it('causes zero unhandled rejections if every waiter aborts before the shared task rejects', async () => {
    const runner = new SingleFlightRunner<string>()
    let rejectTask!: (err: Error) => void
    const gate = new Promise<string>((_, reject) => {
      rejectTask = reject
    })

    const ctrl1 = new AbortController()
    const ctrl2 = new AbortController()
    const p1 = runner.run('scope-c', () => gate, ctrl1.signal)
    const p2 = runner.run('scope-c', () => gate, ctrl2.signal)

    ctrl1.abort()
    ctrl2.abort()
    await assert.rejects(() => p1, (err: Error) => err.name === 'AbortError')
    await assert.rejects(() => p2, (err: Error) => err.name === 'AbortError')

    let unhandled: unknown = null
    const listener = (reason: unknown) => {
      unhandled = reason
    }
    process.once('unhandledRejection', listener)
    try {
      rejectTask(new Error('late network error after all waiters aborted'))
      await runner.waitForAll()
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(unhandled, null)
      assert.equal(runner.hasInFlight('scope-c'), false)
    } finally {
      process.removeListener('unhandledRejection', listener)
    }
  })
})

describe('Serialized session lifecycle (hydrateForSession vs abortAndResetSession)', () => {
  it('never closes the active DB when two hydrateForSession calls overlap for the same scope', async () => {
    const lifecycleQueue = new AsyncSerialQueue()
    let sessionGen = 0
    let dbOpenScope: string | null = null
    let scopeSerialized: string | null = null
    let openCalls = 0
    let teardownCalls = 0
    let syncPresenceCalls = 0

    const hydrate = async (scope: string) => {
      const myGen = ++sessionGen
      await lifecycleQueue.run(async () => {
        if (myGen !== sessionGen) return
        const alreadyOpenSameScope = scopeSerialized === scope && dbOpenScope === scope
        if (scopeSerialized && scopeSerialized !== scope) {
          teardownCalls += 1
          dbOpenScope = null
        }
        await new Promise((r) => setTimeout(r, 10))
        if (myGen !== sessionGen) return
        if (!alreadyOpenSameScope) {
          openCalls += 1
          dbOpenScope = scope
          await new Promise((r) => setTimeout(r, 10))
          if (myGen !== sessionGen) return
        }
        scopeSerialized = scope
        if (!alreadyOpenSameScope) {
          syncPresenceCalls += 1
        }
      })
    }

    // Simulate cold launch: sessionStore.hydrate() + refreshSessionMeta() firing back-to-back
    await Promise.all([hydrate('srv:role1:dev1:1:ws:role1'), hydrate('srv:role1:dev1:1:ws:role1')])
    assert.equal(dbOpenScope, 'srv:role1:dev1:1:ws:role1')
    assert.equal(teardownCalls, 0)
    assert.equal(openCalls, 1)
    assert.equal(syncPresenceCalls, 1)

    // Subsequent sequential refresh for the same scope is a no-op (no duplicate DB open or presence sync)
    await hydrate('srv:role1:dev1:1:ws:role1')
    assert.equal(dbOpenScope, 'srv:role1:dev1:1:ws:role1')
    assert.equal(teardownCalls, 0)
    assert.equal(openCalls, 1)
    assert.equal(syncPresenceCalls, 1)
  })
})
