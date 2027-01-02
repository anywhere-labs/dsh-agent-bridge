import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  readRecords,
  recordPath,
  removeRecordIfOwned,
  removeRecordIfOwnedSync,
  writeRecord,
  type EndpointRecord,
} from '../../src/endpoint.js'
import { routerAuthDirectory, routerAuthPath } from '../../src/paths.js'

function sampleRecord(instanceId: string, pid: number, startedAt = '2026-12-28T00:51:21.765Z'): EndpointRecord {
  return {
    v: 1,
    protocol: 'meshcall',
    instance_id: instanceId,
    pid,
    started_at: startedAt,
    router_url: 'ws://127.0.0.1:49999',
    http_url: 'http://127.0.0.1:49999',
    token: `mk_client_${'a'.repeat(64)}`,
    services: ['aap.v1.Agents', 'aap.v1.Sessions', 'aa.dsh.bridge.v1.Acp'],
    aap_protocol_version: '0.1',
    bridge_version: '1.2.1',
  }
}

test('removeRecordIfOwned deletes only matching instance_id and pid', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'aa-ep-own-async-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  const owned = sampleRecord('inst-owned', 11111)
  const ownedPath = await writeRecord(home, owned)
  const live = sampleRecord('inst-live', 22222)
  const livePath = await writeRecord(home, live)

  // Missing file returns false cleanly.
  assert.equal(await removeRecordIfOwned(recordPath(home, 'inst-missing'), 'inst-missing', 11111), false)

  // Wrong instance_id or wrong pid refuses to delete.
  assert.equal(await removeRecordIfOwned(ownedPath, 'inst-other', 11111), false)
  assert.equal(await removeRecordIfOwned(ownedPath, 'inst-owned', 99999), false)
  assert.equal(existsSync(ownedPath), true)

  // Matching owner deletes cleanly; repeat call is idempotent.
  assert.equal(await removeRecordIfOwned(ownedPath, 'inst-owned', 11111), true)
  assert.equal(existsSync(ownedPath), false)
  assert.equal(await removeRecordIfOwned(ownedPath, 'inst-owned', 11111), false)

  // Delayed cleanup cannot delete another live instance's record.
  assert.equal(await removeRecordIfOwned(livePath, 'inst-owned', 11111), false)
  assert.equal(existsSync(livePath), true)
  assert.deepEqual((await readRecords(home)).map(r => r.record.instance_id), ['inst-live'])

  // Corrupt file is left untouched.
  const corruptPath = recordPath(home, 'inst-corrupt')
  await writeFile(corruptPath, '{not-json')
  assert.equal(await removeRecordIfOwned(corruptPath, 'inst-corrupt', 11111), false)
  assert.equal(await readFile(corruptPath, 'utf8'), '{not-json')
})

test('removeRecordIfOwnedSync enforces ownership and handles missing/corrupt files', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'aa-ep-own-sync-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  const owned = sampleRecord('inst-sync', 33333)
  const ownedPath = await writeRecord(home, owned)
  const replacement = sampleRecord('inst-sync', 44444)

  assert.equal(removeRecordIfOwnedSync(recordPath(home, 'absent'), 'absent', 33333), false)
  assert.equal(removeRecordIfOwnedSync(ownedPath, 'different-id', 33333), false)
  assert.equal(removeRecordIfOwnedSync(ownedPath, 'inst-sync', 44444), false)
  assert.equal(existsSync(ownedPath), true)

  // Corrupt file is left untouched by sync cleanup as well.
  const corruptPath = recordPath(home, 'inst-sync-corrupt')
  await writeFile(corruptPath, '{corrupt')
  assert.equal(removeRecordIfOwnedSync(corruptPath, 'inst-sync-corrupt', 33333), false)
  assert.equal(await readFile(corruptPath, 'utf8'), '{corrupt')

  // Simulate replacement instance overwriting same path with newer PID before delayed cleanup.
  await writeRecord(home, replacement)
  assert.equal(removeRecordIfOwnedSync(ownedPath, 'inst-sync', 33333), false)
  assert.equal(existsSync(ownedPath), true)

  // Matching replacement owner removes cleanly.
  assert.equal(removeRecordIfOwnedSync(ownedPath, 'inst-sync', 44444), true)
  assert.equal(existsSync(ownedPath), false)
})

test('exit cleanup removes failed process endpoint and auth file while preserving sibling live instance', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'aa-ep-exit-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  const sibling = sampleRecord('inst-sibling', process.pid)
  const siblingPath = await writeRecord(home, sibling)
  await mkdir(routerAuthDirectory(home), { recursive: true, mode: 0o700 })
  const failedId = 'inst-eaddrinuse'
  const failedAuth = routerAuthPath(home, failedId)
  await writeFile(failedAuth, '{"api_keys":[]}', { mode: 0o600 })

  const script = `
    import { rmSync } from 'node:fs';
    import { removeRecordIfOwnedSync, writeRecord } from ${JSON.stringify(new URL('../../src/endpoint.ts', import.meta.url).href)};
    const home = process.argv[1];
    const instanceId = process.argv[2];
    const authPath = process.argv[3];
    const path = await writeRecord(home, {
      v: 1,
      protocol: 'meshcall',
      instance_id: instanceId,
      pid: process.pid,
      started_at: new Date().toISOString(),
      router_url: 'ws://127.0.0.1:49998',
      http_url: 'http://127.0.0.1:49998',
      token: 'mk_client_' + 'b'.repeat(64),
      services: ['aap.v1.Agents', 'aap.v1.Sessions', 'aa.dsh.bridge.v1.Acp'],
      aap_protocol_version: '0.1',
      bridge_version: '1.2.1',
    });
    process.once('exit', () => {
      if (removeRecordIfOwnedSync(path, instanceId, process.pid)) {
        try { rmSync(authPath, { force: true }); } catch {}
      }
    });
    // Simulate fatal startup failure (e.g. Web port EADDRINUSE) exiting without fiber dispose.
    process.exit(42);
  `
  const child = spawn(process.execPath, [...process.execArgv, '--input-type=module', '-e', script, home, failedId, failedAuth], {
    stdio: 'pipe',
  })
  let childStderr = ''
  child.stderr.on('data', chunk => { childStderr += String(chunk) })
  const [code] = await new Promise<[number | null]>((resolve) => {
    child.once('exit', (exitCode) => resolve([exitCode]))
  })
  assert.equal(code, 42, `expected simulated exit code 42; stderr: ${childStderr}`)
  assert.equal(existsSync(recordPath(home, failedId)), false, 'failed instance endpoint must be removed on exit')
  assert.equal(existsSync(failedAuth), false, 'failed instance auth file must be removed on exit')
  assert.equal(existsSync(siblingPath), true, 'sibling live instance endpoint must remain intact')
})

test('repeated close and concurrent exit listeners stay isolated across two live records', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'aa-ep-multi-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  const a = sampleRecord('inst-a', process.pid)
  const b = sampleRecord('inst-b', process.pid)
  const pathA = await writeRecord(home, a)
  const pathB = await writeRecord(home, b)
  const beforeListeners = process.listenerCount('exit')

  const cleanupA = () => { removeRecordIfOwnedSync(pathA, a.instance_id, a.pid) }
  const cleanupB = () => { removeRecordIfOwnedSync(pathB, b.instance_id, b.pid) }
  process.once('exit', cleanupA)
  process.once('exit', cleanupB)
  t.after(() => {
    process.removeListener('exit', cleanupA)
    process.removeListener('exit', cleanupB)
  })
  assert.equal(process.listenerCount('exit'), beforeListeners + 2)

  // Normal close of A unregisters only A and leaves B intact.
  process.removeListener('exit', cleanupA)
  assert.equal(await removeRecordIfOwned(pathA, a.instance_id, a.pid), true)
  assert.equal(await removeRecordIfOwned(pathA, a.instance_id, a.pid), false)
  assert.equal(process.listenerCount('exit'), beforeListeners + 1)
  assert.equal(existsSync(pathA), false)
  assert.equal(existsSync(pathB), true)

  // Cleanup B restores exact original exit listener count.
  process.removeListener('exit', cleanupB)
  assert.equal(await removeRecordIfOwned(pathB, b.instance_id, b.pid), true)
  assert.equal(process.listenerCount('exit'), beforeListeners)
})
