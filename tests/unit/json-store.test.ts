import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createJsonStore } from '../../src/json-store.js'

interface SampleConfig {
  enabled: boolean
  count: number
}

function parseSample(raw: unknown, base: SampleConfig = { enabled: false, count: 1 }): SampleConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid sample')
  const obj = raw as Record<string, unknown>
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') throw new Error('enabled must be boolean')
  if (obj.count !== undefined && (typeof obj.count !== 'number' || !Number.isInteger(obj.count) || obj.count < 0)) {
    throw new Error('count must be non-negative integer')
  }
  return {
    enabled: obj.enabled ?? base.enabled,
    count: obj.count ?? base.count,
  }
}

test('createJsonStore provides fresh defaults on ENOENT, atomic 0600 writes, repair hints, and safe patching', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-json-store-test-'))
  try {
    const store = createJsonStore<SampleConfig>({
      filename: 'sample.json',
      defaults: () => ({ enabled: false, count: 1 }),
      parse: raw => parseSample(raw),
      repairHint: 'Cannot read sample settings; save again to repair sample.json',
    })

    const initial = await store.read(dir)
    assert.deepEqual(initial, { enabled: false, count: 1 })
    initial.count = 999
    assert.deepEqual(await store.read(dir), { enabled: false, count: 1 })

    const saved = await store.write(dir, { enabled: true, count: 5 })
    assert.deepEqual(saved, { enabled: true, count: 5 })
    assert.deepEqual(await store.read(dir), { enabled: true, count: 5 })
    if (process.platform !== 'win32') {
      assert.equal((await stat(store.path(dir))).mode & 0o777, 0o600)
    }

    await assert.rejects(store.write(dir, { enabled: true, count: -1 }), /non-negative integer/u)
    assert.deepEqual(await store.read(dir), { enabled: true, count: 5 })

    const patched = await store.patch(dir, { count: 12 }, parseSample)
    assert.deepEqual(patched, { enabled: true, count: 12 })

    await writeFile(store.path(dir), '{corrupt', 'utf8')
    await assert.rejects(store.read(dir), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /Cannot read sample settings/u)
      assert.ok(error.cause !== undefined)
      return true
    })

    const recovered = await store.patch(dir, { enabled: true }, parseSample)
    assert.deepEqual(recovered, { enabled: true, count: 1 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
