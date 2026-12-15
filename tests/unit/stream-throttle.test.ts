import type { TimelineItem } from '@anywhere-labs/aap'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  adaptiveStreamFlushMs,
  estimateTimelineBatchChars,
  estimateTimelineItemChars,
  OPTIMIZED_STREAM_MAX_CHARS,
  OPTIMIZED_STREAM_MAX_FLUSH_MS,
  OPTIMIZED_STREAM_MIN_FLUSH_MS,
  UNOPTIMIZED_JOB_OUTPUT_FLUSH_MS,
  UNOPTIMIZED_STREAM_FLUSH_MS,
} from '../../src/aap/stream-throttle.js'
import { parseStreamSettings, readStreamSettings, writeStreamSettings } from '../../src/stream-settings.js'

test('adaptiveStreamFlushMs scales from 5Hz (200ms) down to 0.5Hz (2000ms) at 3k chars when enabled', () => {
  assert.equal(OPTIMIZED_STREAM_MIN_FLUSH_MS, 200)
  assert.equal(OPTIMIZED_STREAM_MAX_FLUSH_MS, 2_000)
  assert.equal(OPTIMIZED_STREAM_MAX_CHARS, 3_000)

  // Non-positive, non-finite and short outputs stay at the 5Hz (200ms) ceiling.
  assert.equal(adaptiveStreamFlushMs(0), 200)
  assert.equal(adaptiveStreamFlushMs(-50), 200)
  assert.equal(adaptiveStreamFlushMs(Number.NaN), 200)
  assert.equal(adaptiveStreamFlushMs(Number.POSITIVE_INFINITY), 200)
  assert.equal(adaptiveStreamFlushMs(100), 200)
  assert.equal(adaptiveStreamFlushMs(300), 200)

  // Mid-range scales smoothly up to the 3k-char 0.5Hz floor.
  assert.equal(adaptiveStreamFlushMs(600), 400)
  assert.equal(adaptiveStreamFlushMs(1_500), 1_000)
  assert.equal(adaptiveStreamFlushMs(2_250), 1_500)

  // At and above 3,000 characters, cadence stays at 0.5Hz (2000ms).
  assert.equal(adaptiveStreamFlushMs(3_000), 2_000)
  assert.equal(adaptiveStreamFlushMs(5_000), 2_000)
  assert.equal(adaptiveStreamFlushMs(20_000), 2_000)
  assert.equal(adaptiveStreamFlushMs(200_000), 2_000)

  // Monotonically non-decreasing across the full spectrum.
  const samples = [0, 100, 300, 500, 1_000, 1_500, 2_000, 2_500, 3_000, 10_000, 100_000]
  let prev = 0
  for (const chars of samples) {
    const interval = adaptiveStreamFlushMs(chars)
    assert.ok(interval >= prev, `expected interval(${chars})=${interval} >= ${prev}`)
    prev = interval
  }

  // When disabled, returns the fixed unoptimized interval regardless of length.
  assert.equal(adaptiveStreamFlushMs(0, { optimized: false }), UNOPTIMIZED_STREAM_FLUSH_MS)
  assert.equal(adaptiveStreamFlushMs(3_000, { optimized: false }), UNOPTIMIZED_STREAM_FLUSH_MS)
  assert.equal(adaptiveStreamFlushMs(100_000, { optimized: false }), UNOPTIMIZED_STREAM_FLUSH_MS)
  assert.equal(
    adaptiveStreamFlushMs(50_000, { optimized: false, unoptimizedIntervalMs: UNOPTIMIZED_JOB_OUTPUT_FLUSH_MS }),
    UNOPTIMIZED_JOB_OUTPUT_FLUSH_MS,
  )
})

test('estimateTimelineItemChars measures character counts across item types and batches', () => {
  const cjkMessage: TimelineItem = {
    id: 'msg-1',
    seq: 1,
    type: 'message',
    parts: [{ type: 'text', text: '中'.repeat(3_000) }],
  }
  const cjkChars = estimateTimelineItemChars(cjkMessage)
  assert.equal(cjkChars, 3_000)
  assert.equal(adaptiveStreamFlushMs(cjkChars), OPTIMIZED_STREAM_MAX_FLUSH_MS)

  const thinking: TimelineItem = {
    id: 'thought-1',
    seq: 0,
    type: 'thinking',
    text: 'a'.repeat(1_000),
  }
  const message: TimelineItem = {
    id: 'msg-2',
    seq: 1,
    type: 'message',
    parts: [
      { type: 'text', text: 'b'.repeat(1_000) },
      { type: 'snippet', text: 'c'.repeat(1_000) },
    ],
  }
  const batchChars = estimateTimelineBatchChars([{ item: thinking }, { item: message }])
  assert.equal(batchChars, 3_000)
  assert.equal(adaptiveStreamFlushMs(batchChars), 2_000)

  const tool: TimelineItem = {
    id: 'tool-1',
    seq: 2,
    type: 'tool',
    kind: 'execute',
    title: 'run build',
    status: 'in_progress',
    output: 'x'.repeat(1_000),
    diffs: [{ path: 'a.ts', old_text: 'old', new_text: 'new!' }],
  }
  assert.equal(estimateTimelineItemChars(tool), 9 + 1_000 + 3 + 4)

  const notice: TimelineItem = {
    id: 'notice-1',
    seq: 3,
    type: 'notice',
    kind: 'info',
    title: 'info',
    detail: 'details',
  }
  assert.equal(estimateTimelineItemChars(notice), 4 + 7)
})

test('stream-settings defaults to enabled, persists toggles, and rejects invalid payloads', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-stream-settings-'))
  try {
    assert.deepEqual(await readStreamSettings(home), { optimizeLargeOutput: true })
    assert.deepEqual(await writeStreamSettings(home, { optimizeLargeOutput: false }), { optimizeLargeOutput: false })
    assert.deepEqual(await readStreamSettings(home), { optimizeLargeOutput: false })
    assert.deepEqual(await writeStreamSettings(home, {}), { optimizeLargeOutput: false })
    assert.deepEqual(await writeStreamSettings(home, { optimizeLargeOutput: true }), { optimizeLargeOutput: true })
    assert.throws(() => parseStreamSettings('bad'), /Invalid stream settings/u)
    assert.throws(() => parseStreamSettings({ optimizeLargeOutput: 'yes' }), /must be a boolean/u)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
