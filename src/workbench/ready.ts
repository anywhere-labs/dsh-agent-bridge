export interface ReadyScheduler<Timer = unknown> {
  visibilityState: string
  requestAnimationFrame: (callback: () => void) => number
  setTimeout: (callback: () => void, ms: number) => Timer
  clearTimeout: (timer: Timer) => void
}

/** Notify once after styles settle, with a non-rAF fallback so hidden or throttled windows never stall. */
export function scheduleReadySignal<Timer = number>(
  onReady: () => void,
  env: ReadyScheduler<Timer> = {
    visibilityState: document.visibilityState,
    requestAnimationFrame: cb => requestAnimationFrame(cb),
    setTimeout: (cb, ms) => window.setTimeout(cb, ms) as unknown as Timer,
    clearTimeout: timer => window.clearTimeout(timer as unknown as number),
  },
  fallbackMs = 120,
) {
  let sent = false
  let fallbackTimer: Timer | undefined
  const emit = () => {
    if (sent) return
    sent = true
    if (fallbackTimer !== undefined) {
      env.clearTimeout(fallbackTimer)
      fallbackTimer = undefined
    }
    onReady()
  }
  if (env.visibilityState === 'visible') {
    fallbackTimer = env.setTimeout(emit, fallbackMs)
    env.requestAnimationFrame(emit)
  } else {
    fallbackTimer = env.setTimeout(emit, 0)
  }
}

export interface AvailabilityGuardOptions<Timer = unknown> {
  threshold?: number
  retryDelayMs?: number
  isActive?: () => boolean
  onRetry: () => void
  onUnavailable: (reason: 'not-found' | 'timeout') => void
  setTimeout?: (callback: () => void, ms: number) => Timer
  clearTimeout?: (timer: Timer) => void
}

/** Distinguish transient 503 blips from persistent Connector unavailability while failing fast on 404. */
export function createAvailabilityGuard<Timer = number>(options: AvailabilityGuardOptions<Timer>) {
  const threshold = Math.max(1, options.threshold ?? 3)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 1000)
  const schedule = options.setTimeout ?? ((cb, ms) => window.setTimeout(cb, ms) as unknown as Timer)
  const clear = options.clearTimeout ?? (timer => window.clearTimeout(timer as unknown as number))
  let consecutive503 = 0
  let retryTimer: Timer | undefined
  let unavailable = false

  const cancel = () => {
    if (retryTimer !== undefined) {
      clear(retryTimer)
      retryTimer = undefined
    }
  }

  return {
    recordOk() {
      consecutive503 = 0
      unavailable = false
      cancel()
    },
    recordStatus(status: number) {
      if (status >= 200 && status < 300) {
        consecutive503 = 0
        unavailable = false
        cancel()
        return
      }
      if (status === 404) {
        cancel()
        unavailable = true
        options.onUnavailable('not-found')
        return
      }
      if (status !== 503) return
      if (unavailable) return
      consecutive503 += 1
      if (consecutive503 >= threshold) {
        cancel()
        unavailable = true
        options.onUnavailable('timeout')
        if (options.isActive ? options.isActive() : true) {
          retryTimer = schedule(() => {
            retryTimer = undefined
            unavailable = false
            consecutive503 = 0
            if (!options.isActive || options.isActive()) options.onRetry()
          }, retryDelayMs)
        }
        return
      }
      if (retryTimer === undefined && (options.isActive ? options.isActive() : true)) {
        retryTimer = schedule(() => {
          retryTimer = undefined
          if (!options.isActive || options.isActive()) options.onRetry()
        }, retryDelayMs)
      }
    },
    reset() {
      consecutive503 = 0
      unavailable = false
      cancel()
    },
    cancel,
  }
}
