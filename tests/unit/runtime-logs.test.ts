import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseStructuredEntry, RuntimeLogStore, validateRuntimeLogQuery } from '../../src/logs/runtime-logs.js'

test('validateRuntimeLogQuery and parseStructuredEntry enforce spec constraints', () => {
  assert.deepEqual(
    validateRuntimeLogQuery({ source: 'plugin', minLevel: 'warn', beforeSeq: 50, limit: 100 }),
    { source: 'plugin', minLevel: 'warn', beforeSeq: 50, afterSeq: null, limit: 100 },
  )
  assert.throws(() => validateRuntimeLogQuery({ source: 'other' as never }))
  assert.throws(() => validateRuntimeLogQuery({ minLevel: 'fatal' as never }))
  assert.throws(() => validateRuntimeLogQuery({ beforeSeq: 0 }))
  assert.throws(() => validateRuntimeLogQuery({ afterSeq: -1 }))
  assert.throws(() => validateRuntimeLogQuery({ beforeSeq: 5, afterSeq: 2 }))
  assert.throws(() => validateRuntimeLogQuery({ limit: 0 }))

  const completed = parseStructuredEntry({ level: 'info', message: 'session.read.completed', fields: { method: 'getSessionState' } })
  assert.equal(completed.method, 'getSessionState')
  assert.equal(completed.outcome, 'success')

  const started = parseStructuredEntry({ level: 'debug', message: 'sync.batch.started' })
  assert.equal(started.method, 'sync.batch')
  assert.equal(started.outcome, 'pending')

  const failed = parseStructuredEntry({ level: 'warning', message: 'rpc.rejected', details: '{"code":"SESSION_NOT_FOUND"}' })
  assert.equal(failed.level, 'warn')
  assert.equal(failed.outcome, 'failure')
  assert.equal(JSON.parse(failed.details!).code, 'SESSION_NOT_FOUND')
})

test('RuntimeLogStore merges bridge/plugin/connector logs, paginates incrementally, and persists rotation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-logs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const logsDir = join(root, 'bridge-logs')
  const connectorLogsDir = join(root, 'connector-logs')
  await mkdir(logsDir, { recursive: true })
  await mkdir(connectorLogsDir, { recursive: true })

  // Seed initial connector-v3 NDJSON log file before store initializes.
  const t0 = new Date(Date.now() - 10_000).toISOString()
  await writeFile(
    join(connectorLogsDir, 'connector-000001.ndjson'),
    `${JSON.stringify({ seq: 1, ts: t0, level: 'info', source: 'connector', message: 'connector.started', fields: { api_key: 'should-redact', port: 9001 } })}\n`,
  )

  const store = new RuntimeLogStore({
    logsDir,
    connectorLogsDir,
    maxSegmentBytes: 1024,
    maxSegments: 3,
    maxEntries: 500,
  })
  store.addSecret('super-secret-router-token')

  // Record early plugin & bridge logs before first read/flush.
  store.record({ source: 'plugin', level: 'info', name: 'dsh-plugin', message: 'plugin.started token=super-secret-router-token' })
  store.record({ source: 'bridge', level: 'warn', name: 'dsh-bridge', message: 'bridge.port_fallback', error: new Error('PRIVATE_ERR_MSG') })
  await store.flush()

  const all = await store.read()
  assert.equal(all.available, true)
  assert.equal(all.items.length, 3)
  assert.deepEqual(all.items.map(i => i.seq), [1, 2, 3])
  assert.equal(all.items[0]!.source, 'connector')
  assert.equal(JSON.parse(all.items[0]!.details!).api_key, '[REDACTED]')
  assert.doesNotMatch(JSON.stringify(all), /super-secret-router-token|PRIVATE_ERR_MSG|should-redact/u)

  // Append a new line to connector-v3 NDJSON dynamically (and include partial trailing bytes first).
  const t1 = new Date().toISOString()
  const partialLine = `${JSON.stringify({ seq: 2, ts: t1, level: 'error', source: 'connector', message: 'connector.disconnected', fields: { token: 'mt_live_secret' } })}\n`
  const cut = Math.floor(partialLine.length / 2)
  await appendFile(join(connectorLogsDir, 'connector-000001.ndjson'), partialLine.slice(0, cut))

  const emptyIncremental = await store.read({ afterSeq: all.lastSeq })
  assert.equal(emptyIncremental.items.length, 0)

  await appendFile(join(connectorLogsDir, 'connector-000001.ndjson'), partialLine.slice(cut))
  const incremental = await store.read({ afterSeq: all.lastSeq })
  assert.equal(incremental.items.length, 1)
  assert.equal(incremental.items[0]!.seq, 4)
  assert.equal(incremental.items[0]!.source, 'connector')
  assert.equal(incremental.items[0]!.level, 'error')
  assert.equal(JSON.parse(incremental.items[0]!.details!).token, '[REDACTED]')

  // Source and minLevel filters.
  const warnAndAbove = await store.read({ minLevel: 'warn' })
  assert.equal(warnAndAbove.items.every(i => i.level === 'warn' || i.level === 'error'), true)
  assert.equal(warnAndAbove.items.length, 2)

  const connectorOnly = await store.read({ source: 'connector' })
  assert.equal(connectorOnly.items.length, 2)
  assert.equal(connectorOnly.logsPath, connectorLogsDir)

  // Pagination by limit + beforeSeq.
  const page1 = await store.read({ limit: 2 })
  assert.deepEqual(page1.items.map(i => i.seq), [3, 4])
  assert.equal(page1.hasMoreBefore, true)
  assert.equal(page1.hasMoreAfter, false)

  const page2 = await store.read({ beforeSeq: page1.firstSeq, limit: 2 })
  assert.deepEqual(page2.items.map(i => i.seq), [1, 2])
  assert.equal(page2.hasMoreBefore, false)
  assert.equal(page2.hasMoreAfter, true)

  // Write enough bridge records to trigger segment rotation and bounded segment retention.
  for (let i = 0; i < 40; i += 1) {
    store.record({ source: 'bridge', level: 'info', name: 'dsh-bridge', message: `burst-${i}-${'x'.repeat(80)}` })
  }
  await store.flush()
  const bridgeSegs = (await readdir(logsDir)).filter(name => /^bridge-\d{6}\.ndjson$/u.test(name))
  assert.ok(bridgeSegs.length >= 1 && bridgeSegs.length <= 3)

  // Re-open store from disk: survives restart with monotonic seqs.
  const reopened = new RuntimeLogStore({ logsDir, connectorLogsDir })
  const restored = await reopened.read()
  assert.ok(restored.items.some(i => i.source === 'connector' && i.message === 'connector.disconnected'))
  assert.ok(restored.items.some(i => i.source === 'bridge' && i.message.startsWith('burst-39-')))
})

test('RuntimeLogStore reports connector view unavailable when connector has no files and is not active', async t => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-logs-unavail-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new RuntimeLogStore({
    logsDir: join(root, 'bridge-logs'),
    connectorLogsDir: join(root, 'missing-connector-logs'),
    isConnectorAvailable: () => false,
  })
  const connectorView = await store.read({ source: 'connector' })
  assert.equal(connectorView.available, false)
  assert.equal(connectorView.items.length, 0)

  const bridgeView = await store.read({ source: 'bridge' })
  assert.equal(bridgeView.available, true)
})
