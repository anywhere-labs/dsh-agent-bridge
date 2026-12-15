import type { TimelineItem } from '@anywhere-labs/aap'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  adaptiveStreamFlushMs,
  DEFAULT_STREAM_FLUSH_MS,
  estimateTimelineBatchBytes,
  estimateTimelineItemBytes,
  JOB_OUTPUT_FLUSH_MS,
  MAX_STREAM_FLUSH_MS,
  STREAM_TARGET_BYTES_PER_SEC,
} from '../../src/aap/stream-throttle.js'

test('adaptiveStreamFlushMs keeps small payloads snappy and scales large payloads down to 0.5Hz (2000ms)', () => {
  assert.equal(DEFAULT_STREAM_FLUSH_MS, 40)
  assert.equal(JOB_OUTPUT_FLUSH_MS, 100)
  assert.equal(MAX_STREAM_FLUSH_MS, 2_000)

  // Non-positive, non-finite and small payloads stay at floor interval.
  assert.equal(adaptiveStreamFlushMs(0), 40)
  assert.equal(adaptiveStreamFlushMs(-100), 40)
  assert.equal(adaptiveStreamFlushMs(Number.NaN), 40)
  assert.equal(adaptiveStreamFlushMs(Number.POSITIVE_INFINITY), 40)
  assert.equal(adaptiveStreamFlushMs(512), 40)
  assert.equal(adaptiveStreamFlushMs(1024), 40)

  // Custom minimum interval (background job log slots).
  assert.equal(adaptiveStreamFlushMs(0, JOB_OUTPUT_FLUSH_MS), 100)
  assert.equal(adaptiveStreamFlushMs(2048, JOB_OUTPUT_FLUSH_MS), 100)
  assert.equal(adaptiveStreamFlushMs(16 * 1024, JOB_OUTPUT_FLUSH_MS), 500)
  assert.equal(adaptiveStreamFlushMs(64 * 1024, JOB_OUTPUT_FLUSH_MS), 2_000)

  // Mid-range scales smoothly with the 32 KiB/s steady-state wire budget.
  assert.equal(adaptiveStreamFlushMs(4 * 1024), 125)
  assert.equal(adaptiveStreamFlushMs(8 * 1024), 250)
  assert.equal(adaptiveStreamFlushMs(16 * 1024), 500)
  assert.equal(adaptiveStreamFlushMs(STREAM_TARGET_BYTES_PER_SEC), 1_000)

  // Large payloads cap at 2000ms (0.5 Hz minimum frequency).
  assert.equal(adaptiveStreamFlushMs(64 * 1024), 2_000)
  assert.equal(adaptiveStreamFlushMs(128 * 1024), 2_000)
  assert.equal(adaptiveStreamFlushMs(256 * 1024), 2_000)
  assert.equal(adaptiveStreamFlushMs(1024 * 1024), 2_000)

  // Monotonically non-decreasing across the entire range.
  const samples = [0, 256, 1024, 2048, 4096, 8192, 16384, 32768, 49152, 65536, 131072, 262144]
  let prev = 0
  for (const bytes of samples) {
    const interval = adaptiveStreamFlushMs(bytes)
    assert.ok(interval >= prev, `expected interval(${bytes})=${interval} >= ${prev}`)
    prev = interval
  }
})

test('estimateTimelineItemBytes accounts for UTF-8 multi-byte payloads and batches', () => {
  const cjkMessage: TimelineItem = {
    id: 'msg-1',
    seq: 1,
    type: 'message',
    parts: [{ type: 'text', text: '中'.repeat(22_000) }],
  }
  const cjkBytes = estimateTimelineItemBytes(cjkMessage)
  assert.equal(cjkBytes, 66_000)
  assert.equal(adaptiveStreamFlushMs(cjkBytes), MAX_STREAM_FLUSH_MS)

  const thinking: TimelineItem = {
    id: 'thought-1',
    seq: 0,
    type: 'thinking',
    text: 'a'.repeat(16 * 1024),
  }
  const message: TimelineItem = {
    id: 'msg-2',
    seq: 1,
    type: 'message',
    parts: [
      { type: 'text', text: 'b'.repeat(16 * 1024) },
      { type: 'snippet', text: 'c'.repeat(32 * 1024) },
    ],
  }
  const batchBytes = estimateTimelineBatchBytes([{ item: thinking }, { item: message }])
  assert.equal(batchBytes, 64 * 1024)
  assert.equal(adaptiveStreamFlushMs(batchBytes), 2_000)

  const tool: TimelineItem = {
    id: 'tool-1',
    seq: 2,
    type: 'tool',
    kind: 'execute',
    title: 'run build',
    status: 'in_progress',
    output: 'x'.repeat(10_000),
    diffs: [{ path: 'a.ts', old_text: 'old', new_text: 'new!' }],
  }
  assert.equal(estimateTimelineItemBytes(tool), 9 + 10_000 + 3 + 4)

  const notice: TimelineItem = {
    id: 'notice-1',
    seq: 3,
    type: 'notice',
    kind: 'info',
    title: 'info',
    detail: 'details',
  }
  assert.equal(estimateTimelineItemBytes(notice), 4 + 7)
})
