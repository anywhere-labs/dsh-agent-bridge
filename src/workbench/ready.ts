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
