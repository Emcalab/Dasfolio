export interface SharedEventHandlers {
  onMessage: (rawData: string) => void
  onReconnect?: () => void
}

export interface SharedEventSubscription {
  close: () => void
}

const CHANNEL_NAME = 'dasfolio_sse_v1'
const LOCK_NAME = 'dasfolio_sse_leader_v1'

/**
 * Coordinates a single real EventSource connection across all open browser tabs
 * of the same origin using Web Locks + BroadcastChannel so HTTP/1.1's 6-socket
 * per-host limit is never exhausted by background/duplicate tabs.
 *
 * Falls back to a visibility-aware single EventSource when Web Locks or
 * BroadcastChannel are unavailable (e.g. test runners or older WebViews).
 */
export function subscribeSharedEvents(
  url: string,
  handlers: SharedEventHandlers,
): SharedEventSubscription {
  let closed = false
  let es: EventSource | null = null
  let hadError = false
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryDelayMs = 15_000
  let channel: BroadcastChannel | null = null
  let releaseLock: (() => void) | null = null
  let visibilityHandler: (() => void) | null = null

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const closeEventSource = () => {
    clearRetryTimer()
    if (es) {
      try {
        es.close()
      } catch {
        // ignore close errors
      }
      es = null
    }
  }

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null) return
    const wait = retryDelayMs
    retryDelayMs = Math.min(60_000, retryDelayMs * 2)
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!closed && !es) {
        openEventSource()
      }
    }, wait)
  }

  const openEventSource = () => {
    if (closed || es) return
    clearRetryTimer()
    const nextEs = new EventSource(url)
    es = nextEs
    nextEs.onopen = () => {
      if (closed || es !== nextEs) return
      retryDelayMs = 15_000
      if (hadError) {
        hadError = false
        handlers.onReconnect?.()
        channel?.postMessage({ type: 'sse_reconnected' })
      }
    }
    nextEs.onerror = () => {
      if (closed || es !== nextEs) return
      hadError = true
      // If the server returned HTTP 204 (SSE cap reached) or closed terminally,
      // EventSource switches to CLOSED and stops native retries. Schedule controlled
      // exponential backoff so tabs recover once a slot frees up without storming.
      if (nextEs.readyState === 2) {
        closeEventSource()
        scheduleReconnect()
      }
    }
    nextEs.onmessage = (ev) => {
      if (closed || es !== nextEs) return
      try {
        const parsed = JSON.parse(ev.data)
        if (parsed?.type === 'sse_replaced') {
          closeEventSource()
          return
        }
      } catch {
        // ignore non-JSON keepalive
      }
      handlers.onMessage(ev.data)
      channel?.postMessage({ type: 'sse_message', data: ev.data })
    }
  }

  const supportsCoordination =
    typeof BroadcastChannel !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.locks && typeof navigator.locks.request === 'function')

  if (supportsCoordination) {
    channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = (ev: MessageEvent) => {
      if (closed) return
      const msg = ev.data
      if (msg?.type === 'sse_message' && typeof msg.data === 'string') {
        handlers.onMessage(msg.data)
      } else if (msg?.type === 'sse_reconnected') {
        handlers.onReconnect?.()
      }
    }

    // Acquire exclusive browser-wide lock; only the leader opens /api/events.
    void navigator.locks
      .request(LOCK_NAME, () => {
        if (closed) return Promise.resolve()
        openEventSource()
        return new Promise<void>((resolve) => {
          releaseLock = resolve
        })
      })
      .catch(() => {
        // Fallback if Web Locks throws in restricted contexts; close BroadcastChannel
        // first so events are not delivered twice from another tab + direct socket.
        if (channel) {
          try {
            channel.close()
          } catch {
            // ignore
          }
          channel = null
        }
        if (!closed) openEventSource()
      })
  } else {
    // Fallback: open directly when visible, pause while tab is hidden
    const syncVisibility = () => {
      if (closed) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        closeEventSource()
      } else {
        openEventSource()
      }
    }
    visibilityHandler = syncVisibility
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', syncVisibility)
    }
    syncVisibility()
  }

  return {
    close() {
      if (closed) return
      closed = true
      closeEventSource()
      if (releaseLock) {
        releaseLock()
        releaseLock = null
      }
      if (channel) {
        try {
          channel.close()
        } catch {
          // ignore
        }
        channel = null
      }
      if (visibilityHandler && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', visibilityHandler)
        visibilityHandler = null
      }
    },
  }
}
