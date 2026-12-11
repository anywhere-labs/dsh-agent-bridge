/**
 * Registering the app, so that connections can prefer it and editors can start it, is an extra on top of
 * serving ACP: whatever goes wrong with it, the clients of this DSH still connect.
 */

import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applications } from '../../src/applications.js'
import { readRecords } from '../../src/endpoint.js'
import { interactionPeer } from '../../src/host/interaction-stream.js'
import { MANAGEMENT_PATH, type ManagementState } from '../../src/management-contract.js'
import { readStartup } from '../../src/startup-settings.js'
import { startHost, type Host } from '../fixtures/host.js'

/** A Host inside DSH Desktop, Electron in Node mode: the only kind that registers an app. */
async function desktopHost(prepare: (acpHome: string) => Promise<void>): Promise<Host> {
  const versions = Object.getOwnPropertyDescriptor(process, 'versions')!
  const mode = process.env.ELECTRON_RUN_AS_NODE
  try {
    return await startHost({
      prepare: async acpHome => {
        await mkdir(acpHome, { recursive: true, mode: 0o700 })
        await prepare(acpHome)
        Object.defineProperty(process, 'versions', { ...versions, value: { ...process.versions, electron: '44.0.0' } })
        process.env.ELECTRON_RUN_AS_NODE = '1'
      },
    })
  } finally {
    Object.defineProperty(process, 'versions', versions)
    if (mode === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = mode
  }
}

test('a lock a killed process left empty neither stops the endpoint nor the registration', { timeout: 60_000 }, async () => {
  const host = await desktopHost(acpHome => writeFile(join(acpHome, 'applications.lock'), ''))
  try {
    const [stored] = await readRecords(host.acpHome)
    const [registered] = await applications(host.acpHome)
    assert.ok(registered)
    assert.equal(stored?.record.application?.id, registered.id)
    assert.equal((await readStartup(host.acpHome)).defaultApp, registered.id, 'the first registration is the default app')
  } finally {
    await host.close()
  }
})

test('an app that cannot be registered still serves ACP', { timeout: 60_000 }, async () => {
  // A file where the registrations belong: nothing can be written there.
  const host = await desktopHost(acpHome => writeFile(join(acpHome, 'apps'), ''))
  try {
    assert.deepEqual(await applications(host.acpHome), [])
    const [stored] = await readRecords(host.acpHome)
    assert.equal(stored?.record.profile_directory, await realpath(process.cwd()),
      'the record still says which app this is, so a registration from before keeps its preference')
  } finally {
    await host.close()
  }
})

test('CLI Web UI host registers using profileContext instead of process.cwd()', { timeout: 30_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'acp-cli-reg-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const dshHome = join(root, 'dsh-home')
  const profileDir = join(dshHome, 'profiles', 'web')
  const cliDir = join(root, 'cli-pkg')
  const installAnchor = join(cliDir, 'package.json')
  const cliBin = join(cliDir, 'lib', 'bin.js')
  const acpHome = join(root, 'acp-home')

  await mkdir(profileDir, { recursive: true })
  await mkdir(join(cliBin, '..'), { recursive: true })
  await writeFile(cliBin, 'export {}\n')
  await writeFile(installAnchor, JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: '0.2.3-alpha.4',
    bin: { dsh: 'lib/bin.js' },
  }))
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }))

  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose().catch(() => undefined) })

  ctx.provide('sessionController', {})
  ctx.provide('workspaceRegistry', {})
  ctx.provide('profileContext', {
    name: 'web',
    dir: profileDir,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    installAnchor,
    cwd: process.cwd(),
    home: dshHome,
    startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  })
  new ConnectionAuthentication(ctx)
  await new Promise<void>(resolve => {
    ctx.inject(['connection.authentication'], connectionCtx => {
      new HostConnectionService(connectionCtx, [])
      resolve()
    })
  })

  const plugin = await import(new URL('../../lib/index.js', import.meta.url).href) as typeof import('../../src/index.js')
  await ctx.plugin(plugin, { home: acpHome, connectorAutoStart: false }).await()

  const handler = ctx.connection.createSharedFetchHandler('/api')
  const res = await handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`), interactionPeer(ctx.connection))
  assert.equal(res.status, 200)
  const state = await res.json() as ManagementState

  const [registered] = await applications(acpHome)
  assert.ok(registered)
  assert.equal(registered.kind, 'cli')
  assert.equal(registered.profile, 'web')
  assert.equal(registered.profileDirectory, profileDir)
  assert.equal(registered.cliEntry, cliBin)
  assert.equal(registered.background, true)

  const [stored] = await readRecords(acpHome)
  assert.equal(stored?.record.profile_directory, profileDir)
  assert.equal(stored?.record.application?.id, registered.id)

  assert.equal(state.profile, 'web')
  assert.equal(state.currentApp, registered.id)
})
