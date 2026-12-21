import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DshHost } from '../../src/host/dsh-host.js'

const silentLog = {
  info() {},
  warn() {},
  error() {},
  debug() {},
}

function makeHost(options: {
  contextWindow?: number
  sessionProjections?: Record<string, unknown>
  tokenMeter?: Record<string, unknown>
}): DshHost {
  const session = {
    requestContext: () => (options.contextWindow === undefined ? undefined : { contextWindow: options.contextWindow }),
  }
  const services: Record<string, unknown> = {
    sessions: {
      get: (id: string) => (id === 'sess-1' ? session : undefined),
    },
    ...(options.sessionProjections ? { sessionProjections: options.sessionProjections } : {}),
    ...(options.tokenMeter ? { tokenMeter: options.tokenMeter } : {}),
  }
  const ctx = {
    get: (name: string) => services[name],
    on: () => () => {},
  }
  return new DshHost(ctx as never, silentLog as never)
}

test('DshHost.usage prefers contextPressure projection over tokenMeter.measure() for external context-folding plugins', () => {
  let measureCalls = 0
  const host = makeHost({
    contextWindow: 1_000_000,
    sessionProjections: {
      getProjections: (_session: unknown, keys?: readonly string[]) => {
        assert.deepEqual(keys, ['contextPressure'])
        return {
          values: {
            contextPressure: {
              pressureTokens: 160_325,
              projectedTokens: 160_325,
              contextWindow: 1_000_000,
            },
          },
        }
      },
    },
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: 160_325, contextWindow: 1_000_000 }),
      measure: () => {
        measureCalls += 1
        // Simulates conservative fallback to unfolded raw-log estimate when billion-context shrinks prompt
        return { totalTokens: 1_353_000 }
      },
    },
  })

  assert.deepEqual(host.usage('sess-1', undefined), { used: 160_325, size: 1_000_000 })
  assert.equal(measureCalls, 0)
})

test('DshHost.usage reads projectedTokens via DSH 0.2.x sessionProjections.snapshot() and reflects post-compaction drop', () => {
  const host = makeHost({
    contextWindow: 1_000_000,
    sessionProjections: {
      snapshot: (_session: unknown, keys?: readonly string[]) => {
        assert.deepEqual(keys, ['contextPressure'])
        return {
          values: {
            contextPressure: {
              pressureTokens: 850_000,
              projectedTokens: 120_400.6,
              contextWindow: 1_000_000,
            },
          },
        }
      },
    },
    tokenMeter: {
      // Upstream tokenMeter.contextPressure() omits projectedTokens and keeps pre-compaction pressureTokens.
      contextPressure: () => ({ pressureTokens: 850_000, contextWindow: 1_000_000 }),
      measure: () => ({ totalTokens: 1_353_000 }),
    },
  })

  assert.deepEqual(host.usage('sess-1', undefined), { used: 120_401, size: 1_000_000 })
})

test('DshHost.usage prefers tokenMeter.contextPressure() over tokenMeter.measure() when sessionProjections is absent', () => {
  const host = makeHost({
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: 160_325, contextWindow: 1_000_000 }),
      measure: () => ({ totalTokens: 1_353_000 }),
    },
  })

  assert.deepEqual(host.usage('sess-1', undefined), { used: 160_325, size: 1_000_000 })
})

test('DshHost.usage preserves 0 projectedTokens without falling back to measure()', () => {
  const host = makeHost({
    contextWindow: 128_000,
    sessionProjections: {
      getProjections: () => ({
        values: {
          contextPressure: {
            pressureTokens: 10_000,
            projectedTokens: 0,
            contextWindow: 128_000,
          },
        },
      }),
    },
    tokenMeter: {
      measure: () => ({ totalTokens: 50_000 }),
    },
  })

  assert.deepEqual(host.usage('sess-1', undefined), { used: 0, size: 128_000 })
})

test('DshHost.usage falls back to tokenMeter.measure() and step usage only when contextPressure is absent', () => {
  const withMeasure = makeHost({
    contextWindow: 200_000,
    sessionProjections: {
      getProjections: () => ({ values: { contextPressure: { contextWindow: 200_000 } } }),
    },
    tokenMeter: {
      contextPressure: () => ({ contextWindow: 200_000 }),
      measure: () => ({ totalTokens: 4_200 }),
    },
  })
  assert.deepEqual(withMeasure.usage('sess-1', { inputTokens: 100 }), { used: 4_200, size: 200_000 })

  const stepOnly = makeHost({
    contextWindow: 200_000,
    tokenMeter: {
      contextPressure: () => ({ contextWindow: 200_000 }),
    },
  })
  assert.deepEqual(
    stepOnly.usage('sess-1', { inputTokens: 1_000, cacheReadTokens: 2_500, cacheWriteTokens: 500, outputTokens: 300 }),
    { used: 4_000, size: 200_000 },
  )
})
