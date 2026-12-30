import { afterEach, describe, expect, it, vi } from 'vitest'
import { subscribeSharedEvents } from './sharedEvents'

class FakeEventSource {
  static instances: FakeEventSource[] = []
  url: string
  closed = false
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }

  close() {
    this.closed = true
  }
}

describe('subscribeSharedEvents', () => {
  afterEach(() => {
    FakeEventSource.instances = []
    vi.unstubAllGlobals()
  })

  it('closes EventSource cleanly when backend emits sse_replaced', () => {
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('BroadcastChannel', undefined)

    const onMessage = vi.fn()
    const sub = subscribeSharedEvents('/api/events', { onMessage })
    expect(FakeEventSource.instances).toHaveLength(1)

    const es = FakeEventSource.instances[0]
    es.onmessage?.({ data: JSON.stringify({ type: 'albums_updated' }) } as MessageEvent)
    expect(onMessage).toHaveBeenCalledTimes(1)

    es.onmessage?.({ data: JSON.stringify({ type: 'sse_replaced' }) } as MessageEvent)
    expect(es.closed).toBe(true)
    expect(onMessage).toHaveBeenCalledTimes(1)

    sub.close()
  })

  it('opens only one EventSource across multiple tabs via Web Locks + BroadcastChannel', async () => {
    vi.stubGlobal('EventSource', FakeEventSource)

    const channels: Array<{ postMessage: (msg: unknown) => void; onmessage: ((ev: MessageEvent) => void) | null }> = []
    class FakeBroadcastChannel {
      onmessage: ((ev: MessageEvent) => void) | null = null
      constructor() {
        channels.push(this)
      }
      postMessage(msg: unknown) {
        for (const ch of channels) {
          if (ch !== this) ch.onmessage?.({ data: msg } as MessageEvent)
        }
      }
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)

    let held = false
    const waiters: Array<() => void> = []
    const fakeLocks = {
      request: async (_name: string, cb: () => Promise<void>) => {
        if (held) {
          await new Promise<void>((resolve) => waiters.push(resolve))
        }
        held = true
        try {
          await cb()
        } finally {
          held = false
          const next = waiters.shift()
          if (next) next()
        }
      },
    }
    Object.defineProperty(navigator, 'locks', { value: fakeLocks, configurable: true })

    const tab1Messages: string[] = []
    const tab2Messages: string[] = []
    const sub1 = subscribeSharedEvents('/api/events', { onMessage: (d) => tab1Messages.push(d) })
    const sub2 = subscribeSharedEvents('/api/events', { onMessage: (d) => tab2Messages.push(d) })

    await Promise.resolve()
    // Only leader (tab 1) opened a real EventSource!
    expect(FakeEventSource.instances).toHaveLength(1)

    // Message on leader fans out to both tabs
    const payload = JSON.stringify({ type: 'albums_updated' })
    FakeEventSource.instances[0].onmessage?.({ data: payload } as MessageEvent)
    expect(tab1Messages).toEqual([payload])
    expect(tab2Messages).toEqual([payload])

    // Closing leader hands leadership seamlessly to tab 2
    sub1.close()
    await Promise.resolve()
    await Promise.resolve()
    expect(FakeEventSource.instances).toHaveLength(2)
    expect(FakeEventSource.instances[0].closed).toBe(true)
    expect(FakeEventSource.instances[1].closed).toBe(false)

    sub2.close()
    expect(FakeEventSource.instances[1].closed).toBe(true)
  })

  it('retries with backoff when EventSource closes terminally (e.g. HTTP 204)', () => {
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('BroadcastChannel', undefined)
    vi.useFakeTimers()
    try {
      const sub = subscribeSharedEvents('/api/events', { onMessage: vi.fn() })
      expect(FakeEventSource.instances).toHaveLength(1)

      // Simulate browser setting readyState = CLOSED (2) after HTTP 204
      ;(FakeEventSource.instances[0] as unknown as { readyState: number }).readyState = 2
      FakeEventSource.instances[0].onerror?.()
      expect(FakeEventSource.instances[0].closed).toBe(true)

      // Controlled backoff reopens after 15s
      vi.advanceTimersByTime(15_000)
      expect(FakeEventSource.instances).toHaveLength(2)

      sub.close()
    } finally {
      vi.useRealTimers()
    }
  })
})
