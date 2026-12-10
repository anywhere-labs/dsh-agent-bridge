import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConnectorProxyStore } from '../../src/proxy/store.js'

test('ConnectorProxyStore persists bindings with 0600 permissions, reloads, and deletes cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proxy-store-test-'))
  try {
    const store = new ConnectorProxyStore(dir)
    assert.equal(await store.get('missing'), undefined)
    assert.deepEqual(await store.list(), [])

    await Promise.all([
      store.set('dsh-1', { agentId: 'pi', connectorSessionId: 'pi-sess-1', cwd: '/repo/a', title: 'Review PR #19', name: 'reviewer' }),
      store.set('dsh-2', { agentId: 'claude', connectorSessionId: 'cl-sess-2', cwd: '/repo/b' }),
    ])

    const list = await store.list()
    assert.equal(list.length, 2)
    const first = await store.get('dsh-1')
    assert.equal(first?.connectorSessionId, 'pi-sess-1')
    assert.equal(first?.title, 'Review PR #19')
    assert.equal(first?.name, 'reviewer')
    const second = await store.get('dsh-2')
    assert.equal(second?.agentId, 'claude')
    assert.equal(second?.title, undefined)
    assert.equal(second?.name, undefined)

    if (process.platform !== 'win32') {
      const mode = (await stat(store.filePath)).mode & 0o777
      assert.equal(mode, 0o600)
    }

    const raw = JSON.parse(await readFile(store.filePath, 'utf8')) as { v: number; sessions: Record<string, unknown> }
    assert.equal(raw.v, 1)
    assert.ok(raw.sessions['dsh-1'])

    const reloaded = new ConnectorProxyStore(dir)
    const reloadedFirst = await reloaded.get('dsh-1')
    assert.equal(reloadedFirst?.connectorSessionId, 'pi-sess-1')
    assert.equal(reloadedFirst?.title, 'Review PR #19')
    assert.equal(reloadedFirst?.name, 'reviewer')
    assert.equal((await reloaded.get('dsh-2'))?.cwd, '/repo/b')

    assert.equal(await reloaded.delete('dsh-1'), true)
    assert.equal(await reloaded.delete('dsh-1'), false)
    assert.equal(await reloaded.get('dsh-1'), undefined)

    const afterDelete = new ConnectorProxyStore(dir)
    assert.equal(await afterDelete.get('dsh-1'), undefined)
    assert.equal((await afterDelete.get('dsh-2'))?.connectorSessionId, 'cl-sess-2')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
