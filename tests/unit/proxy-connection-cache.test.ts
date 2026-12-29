import assert from 'node:assert/strict'
import test from 'node:test'
import { createConnectionCache } from '../../src/proxy/connection-cache.js'

function connection() {
  return { closed: 0, async close() { this.closed++ } }
}

function deferredConnection() {
  let resolve!: (conn: ReturnType<typeof connection>) => void
  const promise = new Promise<ReturnType<typeof connection>>(done => { resolve = done })
  return { promise, resolve }
}

test('shares a connection until the managed Connector restarts, even at the same address', async () => {
  let epoch = 1
  let calls = 0
  const provider = createConnectionCache(async () => {
    calls++
    return connection()
  }, () => epoch)
  const first = await provider.getConnection()
  assert.equal(await provider.getConnection(), first)
  epoch++
  const [next, same] = await Promise.all([provider.getConnection(), provider.getConnection()])
  assert.notEqual(next, first)
  assert.equal(next, same)
  assert.equal(first.closed, 1)
  provider.resetConnection(first)
  assert.equal(await provider.getConnection(), next)
  assert.equal(calls, 2)
  await provider.close()
  assert.equal(next.closed, 1)
})

test('a late connection cannot replace or clear the next in-flight connection', async () => {
  let epoch = 0
  const old = deferredConnection()
  const current = deferredConnection()
  let calls = 0
  const provider = createConnectionCache(() => ++calls === 1 ? old.promise : current.promise, () => epoch)
  const stale = provider.getConnection()
  epoch++
  const pending = provider.getConnection()
  const retired = connection()
  old.resolve(retired)
  await assert.rejects(stale, /Connector/)
  assert.equal(retired.closed, 1)
  const shared = provider.getConnection()
  const ready = connection()
  current.resolve(ready)
  assert.equal(await pending, ready)
  assert.equal(await shared, ready)
  assert.equal(calls, 2)
  await provider.close()
})

test('a late discovery error cannot evict an already connected replacement', async () => {
  let epoch = 1
  let reject!: (error: Error) => void
  const old = new Promise<ReturnType<typeof connection>>((_, fail) => { reject = fail })
  const provider = createConnectionCache(() => epoch === 1 ? old : Promise.resolve(connection()), () => epoch)
  const pending = provider.getConnection()
  epoch++
  const current = await provider.getConnection()
  reject(new Error('old endpoint gone'))
  await assert.rejects(pending, /old endpoint gone/)
  assert.equal(await provider.getConnection(), current)
  assert.equal(current.closed, 0)
  await provider.close()
})

test('a restart or disposal invalidates an in-flight connection before the next lookup', async () => {
  for (const dispose of [false, true]) {
    let epoch = 1
    const attempt = deferredConnection()
    const provider = createConnectionCache(() => attempt.promise, () => epoch)
    const pending = provider.getConnection()
    if (dispose) await provider.close()
    else epoch++
    const late = connection()
    attempt.resolve(late)
    await assert.rejects(pending, /Connector/)
    assert.equal(late.closed, 1)
  }
})

test('cancellation, failed discovery and explicit reset do not poison the cache', async () => {
  let calls = 0
  const provider = createConnectionCache(async () => {
    if (++calls === 1) throw new Error('not ready')
    return connection()
  }, () => undefined)
  await assert.rejects(provider.getConnection(AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(calls, 0)
  await assert.rejects(provider.getConnection(), /not ready/)
  const ready = await provider.getConnection()
  provider.resetConnection(ready)
  assert.equal(ready.closed, 1)
  assert.notEqual(await provider.getConnection(), ready)
  assert.equal(calls, 3)
  await provider.close()
})
