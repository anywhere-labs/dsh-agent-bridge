/**
 * Adaptive streaming flush throttling for whole-item AAP timeline upserts and log
 * slot snapshots. Keeps short responses snappy (leading edge 0ms TTFT + 40ms / 25Hz
 * cadence) while progressively backing off as accumulated payload size grows,
 * down to a 0.5Hz (2000ms) floor for large streaming outputs.
 */

import type { TimelineItem } from '@anywhere-labs/aap'

/** Minimum flush interval (25 Hz) for short streaming assistant/thinking items. */
export const DEFAULT_STREAM_FLUSH_MS = 40
/** Minimum flush interval (10 Hz) for short background job log snapshots. */
export const JOB_OUTPUT_FLUSH_MS = 100
/** Maximum flush interval (0.5 Hz floor) when streaming content grows large. */
export const MAX_STREAM_FLUSH_MS = 2_000
/** Target steady-state wire budget (~32 KiB/s); hits the 0.5 Hz floor at 64 KiB. */
export const STREAM_TARGET_BYTES_PER_SEC = 32 * 1024

/**
 * Computes the next cooldown interval (ms) for a whole-snapshot streaming update
 * given the UTF-8 byte size of the emitted payload.
 *
 * Clamped to `[minIntervalMs, maxIntervalMs]` so small outputs stay responsive
 * while large outputs smoothly back off to at most 0.5 Hz (`2000ms`).
 */
export function adaptiveStreamFlushMs(
  payloadBytes: number,
  minIntervalMs = DEFAULT_STREAM_FLUSH_MS,
  maxIntervalMs = MAX_STREAM_FLUSH_MS,
): number {
  const floor = Math.max(1, Math.round(minIntervalMs))
  const ceiling = Math.max(floor, Math.round(maxIntervalMs))
  if (!Number.isFinite(payloadBytes) || payloadBytes <= 0) return floor
  const scaled = Math.round((payloadBytes * 1_000) / STREAM_TARGET_BYTES_PER_SEC)
  return Math.min(ceiling, Math.max(floor, scaled))
}

/** Estimates UTF-8 byte length of the primary streaming text fields in one AAP TimelineItem. */
export function estimateTimelineItemBytes(item: TimelineItem): number {
  switch (item.type) {
    case 'thinking':
      return Buffer.byteLength(item.text, 'utf8')
    case 'message':
    case 'user': {
      let total = 0
      for (const part of item.parts) {
        if (part.type === 'text' || part.type === 'snippet') {
          total += Buffer.byteLength(part.text, 'utf8')
        }
      }
      return total
    }
    case 'tool': {
      let total = Buffer.byteLength(item.title, 'utf8')
      if (typeof item.output === 'string') {
        total += Buffer.byteLength(item.output, 'utf8')
      } else if (item.output !== undefined) {
        try {
          total += Buffer.byteLength(JSON.stringify(item.output), 'utf8')
        } catch {
          // Ignore non-serializable tool output payloads.
        }
      }
      if (item.diffs) {
        for (const diff of item.diffs) {
          if (diff.old_text) total += Buffer.byteLength(diff.old_text, 'utf8')
          total += Buffer.byteLength(diff.new_text, 'utf8')
        }
      }
      return total
    }
    case 'notice': {
      let total = Buffer.byteLength(item.title, 'utf8')
      if (item.detail) total += Buffer.byteLength(item.detail, 'utf8')
      return total
    }
    default:
      return 0
  }
}

/** Sums estimated UTF-8 payload bytes across a batch of streaming TimelineItem updates. */
export function estimateTimelineBatchBytes(batch: readonly { item: TimelineItem }[]): number {
  let total = 0
  for (const entry of batch) {
    total += estimateTimelineItemBytes(entry.item)
  }
  return total
}
