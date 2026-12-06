import assert from 'node:assert/strict'
import { execFile as execFileCallback, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { Mesh, Router } from 'meshcall'
import { readRecords, writeRecord, type EndpointRecord } from '../../src/endpoint.js'
import { launcherPath, routerAuthDirectory, routerAuthPath, RPC_SERVICE } from '../../src/paths.js'
import { stdioScript } from '../fixtures/client.js'
import { startHost } from '../fixtures/host.js'

const execFile = promisify(execFileCallback)

test('the local Router answers only with its token, and the stdio helpers find the running DSH', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const [stored] = await readRecords(host.acpHome)
    assert.ok(stored, 'the plugin published an endpoint record')
    assert.equal(stored.record.pid, process.pid)
    assert.match(stored.record.router_url, /^ws:\/\/127\.0\.0\.1:\d+$/u)
    assert.match(stored.record.http_url, /^http:\/\/127\.0\.0\.1:\d+$/u)
    const authPath = routerAuthPath(host.acpHome, stored.record.instance_id)
    assert.equal(existsSync(authPath), true)
    if (process.platform !== 'win32') {
      assert.equal((await stat(stored.path)).mode & 0o777, 0o600, 'only the owner can read the token')
      assert.equal((await stat(authPath)).mode & 0o777, 0o600, 'only the owner can read the router auth file')
    }

    // Unauthenticated Mesh cannot call info
    const anon = await Mesh.connect(new Router(stored.record.router_url), { retry: false })
    try {
      await assert.rejects(anon.unary(RPC_SERVICE, 'info', {}, { instance: stored.record.instance_id, timeoutMs: 3_000 }))
    } finally {
      await anon.close()
    }

    // Wrong token is rejected
    const bad = new Mesh(new Router(stored.record.router_url), { token: `mk_client_${randomBytes(32).toString('hex')}`, retry: false })
    await assert.rejects(bad.connect())
    await bad.close().catch(() => undefined)

    // Valid token calls info
    const mesh = await Mesh.connect(new Router(stored.record.router_url), { token: stored.record.token, retry: false })
    try {
      const info = await mesh.unary<object, { bridgeVersion: string, acpProtocolVersion: number, aap?: { instanceId: string } }>(
        RPC_SERVICE,
        'info',
        {},
        { instance: stored.record.instance_id, timeoutMs: 3_000 },
      )
      assert.equal(info.acpProtocolVersion, 1)
      assert.equal(info.aap?.instanceId, stored.record.instance_id)
    } finally {
      await mesh.close()
    }

    const listed = await execFile(process.execPath, [stdioScript, '--home', host.acpHome, '--list'])
    assert.match(listed.stdout, new RegExp(stored.record.instance_id, 'u'))
    const checked = JSON.parse((await execFile(process.execPath, [stdioScript, '--home', host.acpHome, '--check'])).stdout) as Record<string, unknown>
    assert.equal(checked.instanceId, stored.record.instance_id)
    assert.deepEqual(checked.interactions, { approvals: true, questions: true })
    if (process.platform !== 'win32') {
      const launched = JSON.parse((await execFile(launcherPath(host.acpHome), ['--home', host.acpHome, '--check'])).stdout) as Record<string, unknown>
      assert.equal(launched.instanceId, stored.record.instance_id, 'the generated launcher runs the bridge with this DSH runtime')
    }

    await host.dispose()
    assert.deepEqual(await readRecords(host.acpHome), [], 'unloading the plugin withdraws the endpoint')
    assert.equal(existsSync(authPath), false, 'unloading the plugin removes the router auth file')
  } finally {
    await host.close()
  }
})

test('the launcher skips an endpoint whose token or identity does not match', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const [real] = await readRecords(host.acpHome)
    assert.ok(real)
    // A newer record pointing at the live router with a wrong token, as after PID reuse or a stale record.
    await writeRecord(host.acpHome, {
      ...real.record,
      instance_id: 'impostor',
      token: `mk_client_${randomBytes(32).toString('hex')}`,
      started_at: new Date(Date.parse(real.record.started_at) + 60_000).toISOString(),
    })
    const checked = JSON.parse((await execFile(process.execPath, [stdioScript, '--home', host.acpHome, '--check'])).stdout) as Record<string, unknown>
    assert.equal(checked.instanceId, real.record.instance_id, 'the newest valid record is used')
    const refused = await execFile(process.execPath, [stdioScript, '--home', host.acpHome, '--instance', 'impostor', '--check'])
      .then(() => undefined, (error: { code?: number, stderr?: string }) => error)
    assert.equal(refused?.code, 1)
    assert.match(refused?.stderr ?? '', /无法连接 DSH/u)
  } finally {
    await host.close()
  }
})

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''])
  await new Promise(resolve => child.once('exit', resolve))
  return child.pid!
}

function staleRecord(pid: number, instanceId = 'stale-instance'): EndpointRecord {
  return {
    v: 1,
    protocol: 'meshcall',
    instance_id: instanceId,
    pid,
    started_at: new Date().toISOString(),
    router_url: 'ws://127.0.0.1:49999',
    http_url: 'http://127.0.0.1:49999',
    token: `mk_client_${'a'.repeat(64)}`,
    services: ['aap.v1.Agents', 'aap.v1.Sessions', RPC_SERVICE],
    aap_protocol_version: '0.1',
    bridge_version: '0.0.0',
  }
}

test('without a running DSH the launcher fails clearly and never offers exited processes', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'aa-dsh-bridge-home-'))
  try {
    const failed = await execFile(process.execPath, [stdioScript, '--home', home]).then(() => undefined, (error: { code?: number, stderr?: string }) => error)
    assert.equal(failed?.code, 1)
    assert.match(failed?.stderr ?? '', /没有找到正在运行的 DSH/u)
    await writeRecord(home, staleRecord(await exitedPid()))
    const listed = await execFile(process.execPath, [stdioScript, '--home', home, '--list'])
    assert.match(listed.stdout, /没有正在运行的 DSH 实例/u)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a starting plugin removes records and router auth files left by DSH processes that exited', { timeout: 60_000 }, async () => {
  const pid = await exitedPid()
  const host = await startHost({
    prepare: async acpHome => {
      await writeRecord(acpHome, staleRecord(pid, 'stale-instance'))
      await mkdir(routerAuthDirectory(acpHome), { recursive: true, mode: 0o700 })
      await writeFile(routerAuthPath(acpHome, 'stale-instance'), '{"api_keys":[]}', { mode: 0o600 })
    },
  })
  try {
    const records = await readRecords(host.acpHome)
    assert.deepEqual(records.map(item => item.record.pid), [process.pid], 'only the live instance remains')
    assert.equal(existsSync(routerAuthPath(host.acpHome, 'stale-instance')), false, 'stale router auth file was cleaned up')
  } finally {
    await host.close()
  }
})
