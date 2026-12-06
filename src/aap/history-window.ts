/**
 * Bounded turn-boundary alignment helpers for DSH `controller.follow()` / `controller.events()` history pages.
 *
 * When a single long turn exceeds `maxMessages`, a page can start mid-turn (after `turn/start`).
 * Pre-aligning backwards to `turn/start` before feeding `DshTimelineProjector` prevents partial-turn
 * item ordering inversion while keeping common aligned pages at zero extra RPC/copy cost.
 */

import type { SessionHistoryRecord, SessionPage } from '@deepseek-ai/dsh-api-session-controller'

export const ALIGN_PAGE_MAX_MESSAGES = 256
export const MAX_TURN_ALIGN_PAGES = 16

const TURN_SCOPED_EVENTS = new Set([
  'turn/start',
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'turn/end',
])

export function oldestSeqOf(records: readonly SessionHistoryRecord[]): number | undefined {
  let min: number | undefined
  for (const entry of records) {
    if (entry.type !== 'event') continue
    const seq = Number(entry.event.seq)
    if (min === undefined || seq < min) min = seq
  }
  return min
}

/**
 * True if the page contains no turn-scoped events or its earliest turn-scoped event is `turn/start`.
 * Non-turn events (e.g. `session/title`, `model/selection`) before `turn/start` are ignored here.
 */
export function startsWithTurnBoundary(records: readonly SessionHistoryRecord[]): boolean {
  for (const entry of records) {
    if (entry.type !== 'event') continue
    const type = entry.event.type
    if (!TURN_SCOPED_EVENTS.has(type)) continue
    return type === 'turn/start'
  }
  return true
}

export interface CompleteLeadingTurnWindowOptions {
  readonly initialRecords: readonly SessionHistoryRecord[]
  readonly hasMore: boolean
  readonly oldestSeq: number | undefined
  readonly signal: AbortSignal
  fetchPage(beforeSeq: number, maxMessages: number): Promise<SessionPage>
  readonly maxAlignPages?: number
  readonly alignPageMaxMessages?: number
}

export interface CompleteLeadingTurnWindowResult {
  /** Chunks ordered newest-chunk-first; replay in reverse order (`length - 1 -> 0`) for ascending `event.seq`. */
  readonly chunks: readonly (readonly SessionHistoryRecord[])[]
  readonly hasMore: boolean
  readonly oldestSeq: number | undefined
}

/**
 * Ensures the earliest turn inside `initialRecords` reaches its `turn/start` (within a bounded page cap)
 * when `hasMore` is true. Fast path returns zero extra RPCs and zero copies when already aligned.
 */
export async function completeLeadingTurnWindow(
  options: CompleteLeadingTurnWindowOptions,
): Promise<CompleteLeadingTurnWindowResult> {
  const { initialRecords, fetchPage, signal } = options
  let hasMore = options.hasMore
  let oldestSeq = options.oldestSeq
  if (!hasMore || oldestSeq === undefined || oldestSeq <= 0 || startsWithTurnBoundary(initialRecords)) {
    return { chunks: [initialRecords], hasMore, oldestSeq }
  }

  const maxAlignPages = options.maxAlignPages ?? MAX_TURN_ALIGN_PAGES
  const alignPageMaxMessages = options.alignPageMaxMessages ?? ALIGN_PAGE_MAX_MESSAGES
  const chunks: (readonly SessionHistoryRecord[])[] = [initialRecords]

  for (let i = 0; i < maxAlignPages; i++) {
    if (!hasMore || oldestSeq === undefined || oldestSeq <= 0 || signal.aborted) break
    if (startsWithTurnBoundary(chunks[chunks.length - 1]!)) break

    const page = await fetchPage(oldestSeq, alignPageMaxMessages)
    const nextOldest = oldestSeqOf(page.records)
    if (page.records.length === 0 || nextOldest === undefined || nextOldest >= oldestSeq) {
      hasMore = false
      break
    }
    chunks.push(page.records)
    oldestSeq = nextOldest
    hasMore = page.hasMore
  }

  return { chunks, hasMore, oldestSeq }
}
