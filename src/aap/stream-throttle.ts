/**
 * Adaptive streaming flush throttling for whole-item AAP timeline upserts and log
 * slot snapshots.
 *
 * When streaming optimization is enabled (default):
 * - Leading edge still delivers the first burst immediately (0ms TTFT).
 * - Cooldown scales smoothly from 5Hz (200ms) for short outputs down to a 0.5Hz
 *   (2000ms) floor once the streamed content reaches 3,000 characters.
 * - Terminal events (`end`, committed events, job settlement) still flush immediately.
 *
 * When streaming optimization is disabled:
 * - Falls back to fixed fast cadence (40ms / 25Hz for timeline items, 100ms / 10Hz
 *   for background job logs) with no long-text backoff.
 */

import type { TimelineItem } from '@anywhere-labs/aap'

/** Fastest flush interval (5 Hz) when streaming optimization is enabled. */
export const OPTIMIZED_STREAM_MIN_FLUSH_MS = 200
/** Slowest flush interval (0.5 Hz floor) when streaming optimization is enabled. */
export const OPTIMIZED_STREAM_MAX_FLUSH_MS = 2_000
/** Character threshold at which optimized streaming reaches the 0.5 Hz floor. */
export const OPTIMIZED_STREAM_MAX_CHARS = 3_000

/** Baseline flush interval (25 Hz) when streaming optimization is disabled. */
export const UNOPTIMIZED_STREAM_FLUSH_MS = 40
/** Baseline job log flush interval (10 Hz) when streaming optimization is disabled. */
export const UNOPTIMIZED_JOB_OUTPUT_FLUSH_MS = 100

export interface AdaptiveStreamFlushOptions {
  /** Whether long-text streaming optimization is enabled (default `true`). */
  optimized?: boolean
  /** Fixed flush interval (ms) used when `optimized` is `false`. */
  unoptimizedIntervalMs?: number
}

/**
 * Computes the next cooldown interval (ms) for a whole-snapshot streaming update
 * given the character length of the emitted payload.
 */
export function adaptiveStreamFlushMs(
  payloadChars: number,
  options?: AdaptiveStreamFlushOptions,
): number {
  const optimized = options?.optimized ?? true
  if (!optimized) {
    return Math.max(1, Math.round(options?.unoptimizedIntervalMs ?? UNOPTIMIZED_STREAM_FLUSH_MS))
  }
  if (!Number.isFinite(payloadChars) || payloadChars <= 0) {
    return OPTIMIZED_STREAM_MIN_FLUSH_MS
  }
  if (payloadChars >= OPTIMIZED_STREAM_MAX_CHARS) {
    return OPTIMIZED_STREAM_MAX_FLUSH_MS
  }
  const scaled = Math.round((payloadChars * OPTIMIZED_STREAM_MAX_FLUSH_MS) / OPTIMIZED_STREAM_MAX_CHARS)
  return Math.min(OPTIMIZED_STREAM_MAX_FLUSH_MS, Math.max(OPTIMIZED_STREAM_MIN_FLUSH_MS, scaled))
}

/** Estimates character count of the primary streaming text fields in one AAP TimelineItem. */
export function estimateTimelineItemChars(item: TimelineItem): number {
  switch (item.type) {
    case 'thinking':
      return item.text.length
    case 'message':
    case 'user': {
      let total = 0
      for (const part of item.parts) {
        if (part.type === 'text' || part.type === 'snippet') {
          total += part.text.length
        }
      }
      return total
    }
    case 'tool': {
      let total = item.title.length
      if (typeof item.output === 'string') {
        total += item.output.length
      } else if (item.output !== undefined) {
        try {
          total += JSON.stringify(item.output).length
        } catch {
          // Ignore non-serializable tool output payloads.
        }
      }
      if (item.diffs) {
        for (const diff of item.diffs) {
          if (diff.old_text) total += diff.old_text.length
          total += diff.new_text.length
        }
      }
      return total
    }
    case 'notice': {
      let total = item.title.length
      if (item.detail) total += item.detail.length
      return total
    }
    default:
      return 0
  }
}

/** Sums character lengths across a batch of streaming TimelineItem updates. */
export function estimateTimelineBatchChars(batch: readonly { item: TimelineItem }[]): number {
  let total = 0
  for (const entry of batch) {
    total += estimateTimelineItemChars(entry.item)
  }
  return total
}
