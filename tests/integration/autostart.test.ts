/**
 * The launcher's wait for a DSH it started: it keeps trying until the plugin in that DSH
 * publishes its endpoint, then connects as to any running DSH.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applicationId, registerApplication, type Application } from '../../src/applications.js'
import { waitForDsh } from '../../src/autostart.js'
import { connectDsh, DshBridgeError, type DshConnection } from '../../src/client.js'
import { writeStartup } from '../../src/startup-settings.js'
import { ready, startHost } from '../fixtures/host.js'

const runExecFile = promisify(execFile)
const STDIO_BIN = fileURLToPath(new URL('../../lib/stdio.js', import.meta.url))

test('the launcher connects once the DSH it started has loaded the plugin', { timeout: 60_000 }, async () => {
  const failures: string[] = []
  let waiting: Promise<DshConnection> | undefined
  const host = await startHost({
    prepare: async acpHome => {
      waiting = waitForDsh(async () => {
        try {
          return await connectDsh({ home: acpHome })
        } catch (error) {
          if (error instanceof DshBridgeError) failures.push(error.code)
          throw error
        }
      }, error => error instanceof DshBridgeError, { timeoutMs: 30_000, intervalMs: 20 })
      // The plugin starts only after the launcher has looked and found no DSH.
      while (!failures.length) await new Promise(resolve => setTimeout(resolve, 10))
    },
  })
  try {
    const connection = await waiting!
    try {
      assert.equal(failures[0], 'no-instance')
      assert.equal(typeof connection.info.bridgeVersion, 'string')
    } finally {
      await connection.close()
    }
  } finally {
    await host.close()
  }
})

test('--ensure-started prints instance JSON and exits without blocking on stdin', { timeout: 30_000 }, async () => {
  const host = await startHost()
  try {
    const endpoint = await ready(host.acpHome)
    const { stdout } = await runExecFile(process.execPath, [STDIO_BIN, '--ensure-started', '--home', host.acpHome], {
      timeout: 15_000,
    })
    const parsed = JSON.parse(stdout) as { instanceId?: unknown; bridgeVersion?: unknown }
    assert.equal(parsed.instanceId, endpoint.instance_id)
    assert.equal(typeof parsed.bridgeVersion, 'string')
  } finally {
    await host.close()
  }
})

test('--ensure-started exits non-zero when auto-start is disabled and no DSH is running', { timeout: 15_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ensure-disabled-'))
  t.after(async () => { await rm(home, { recursive: true, force: true }) })
  await writeStartup(home, { enabled: false, mode: 'desktop', timeoutSeconds: 90, profile: '' })

  await assert.rejects(
    runExecFile(process.execPath, [STDIO_BIN, '--ensure-started', '--home', home], { timeout: 10_000 }),
    (error: unknown) => {
      const err = error as { code?: number; stderr?: string }
      assert.notEqual(err.code, 0)
      assert.match(err.stderr ?? '', /没有找到正在运行的 DSH/)
      return true
    },
  )
})

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

test('--ensure-started auto-starts registered CLI Web UI with headless flags and cleans up timed-out child processes', { timeout: 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-cli-autostart-')))
  let spawnedPid: number | undefined
  t.after(async () => {
    if (spawnedPid && isPidAlive(spawnedPid)) {
      try { process.kill(spawnedPid, 'SIGKILL') } catch {}
    }
    await rm(root, { recursive: true, force: true })
  })

  const dshHome = join(root, 'dsh-home')
  const profileDir = join(dshHome, 'profiles', 'web')
  const cliDir = join(root, 'cli-pkg')
  const cliEntry = join(cliDir, 'lib', 'bin.mjs')
  const acpHome = join(root, 'acp-home')
  const receiptFile = join(root, 'cli-started.json')

  await mkdir(profileDir, { recursive: true })
  await mkdir(join(cliEntry, '..'), { recursive: true })
  await writeFile(join(cliDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: '0.2.3-alpha.4',
    bin: { dsh: 'lib/bin.mjs' },
  }))
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }))

  const pluginUrl = pathToFileURL(fileURLToPath(new URL('../../lib/index.js', import.meta.url))).href
  const cordisUrl = pathToFileURL(join(process.cwd(), 'node_modules/@deepseek-ai/cordis/lib/index.js')).href
  await writeFile(cliEntry, `
import { writeFileSync } from 'node:fs'
import { Context } from ${JSON.stringify(cordisUrl)}
import * as bridge from ${JSON.stringify(pluginUrl)}

writeFileSync(${JSON.stringify(receiptFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  dshHome: process.env.DSH_HOME,
  cwd: process.cwd(),
  pid: process.pid,
}))

const ctx = new Context()
ctx.provide('sessionController', {})
ctx.provide('workspaceRegistry', {})
ctx.provide('profileContext', {
  name: 'web',
  dir: ${JSON.stringify(profileDir)},
  patchPath: ${JSON.stringify(join(profileDir, 'cordis.patch.yml'))},
  installAnchor: ${JSON.stringify(join(cliDir, 'package.json'))},
  cwd: process.cwd(),
  home: ${JSON.stringify(dshHome)},
  startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
  overlayPaths: [],
  telemetryDisabledEnv: undefined,
})
const shutdown = () => { void ctx.fiber.dispose().finally(() => process.exit(0)) }
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
await ctx.plugin(bridge, { home: ${JSON.stringify(acpHome)}, connectorAutoStart: false }).await()
setInterval(() => {}, 10_000)
`)

  const cliApp: Application = {
    id: applicationId(process.execPath, dshHome, profileDir),
    kind: 'cli',
    bundleId: '@deepseek-ai/dsh',
    name: 'DSH CLI',
    version: '0.2.3-alpha.4',
    bridgeVersion: '1.0.3',
    dshHome,
    profileDirectory: profileDir,
    profile: 'web',
    background: true,
    registeredAt: '2026-12-11T00:00:00Z',
    launcher: { runtime: process.execPath, electron: false, script: STDIO_BIN, dshHome },
    cliEntry,
  }
  await registerApplication(acpHome, cliApp)
  await writeStartup(acpHome, { enabled: true, mode: 'desktop', timeoutSeconds: 20, profile: '', defaultApp: cliApp.id })

  const { stdout } = await runExecFile(process.execPath, [STDIO_BIN, '--ensure-started', '--home', acpHome], {
    timeout: 25_000,
  })
  const parsed = JSON.parse(stdout) as { instanceId?: unknown; bridgeVersion?: unknown }
  assert.ok(typeof parsed.instanceId === 'string' && parsed.instanceId.length > 0)
  assert.equal(typeof parsed.bridgeVersion, 'string')

  const receipt = JSON.parse(await readFile(receiptFile, 'utf8')) as {
    argv: string[]
    dshHome: string
    cwd: string
    pid: number
  }
  spawnedPid = receipt.pid
  assert.deepEqual(receipt.argv, ['--profile', 'web', '--no-open'])
  assert.equal(receipt.dshHome, dshHome)
  assert.equal(receipt.cwd, profileDir)

  // Terminate the mock CLI process and wait for it to exit before testing custom cliWeb options.
  process.kill(spawnedPid, 'SIGTERM')
  for (let i = 0; i < 40 && isPidAlive(spawnedPid); i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  spawnedPid = undefined
  await rm(join(acpHome, 'endpoints'), { recursive: true, force: true })
  await rm(receiptFile, { force: true })

  // Custom cliWeb host & port are forwarded when the configured port is free.
  const holder = createServer()
  t.after(() => new Promise<void>(resolve => holder.close(() => resolve())))
  await new Promise<void>(resolve => holder.listen(0, '127.0.0.1', resolve))
  const freePort = (holder.address() as AddressInfo).port
  await new Promise<void>(resolve => holder.close(() => resolve()))

  await writeStartup(acpHome, {
    enabled: true,
    mode: 'desktop',
    timeoutSeconds: 20,
    profile: '',
    defaultApp: cliApp.id,
    cliWeb: { [cliApp.id]: { host: '127.0.0.1', port: freePort } },
  })
  await runExecFile(process.execPath, [STDIO_BIN, '--ensure-started', '--home', acpHome], {
    timeout: 25_000,
  })
  const customReceipt = JSON.parse(await readFile(receiptFile, 'utf8')) as { argv: string[]; pid: number }
  spawnedPid = customReceipt.pid
  assert.deepEqual(customReceipt.argv, ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', String(freePort)])

  process.kill(spawnedPid, 'SIGTERM')
  for (let i = 0; i < 40 && isPidAlive(spawnedPid); i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  spawnedPid = undefined
  await rm(join(acpHome, 'endpoints'), { recursive: true, force: true })
  await rm(receiptFile, { force: true })

  // Busy configured fixed port automatically falls back to --port 0 and warns on stderr.
  const blocker = createServer()
  t.after(() => new Promise<void>(resolve => blocker.close(() => resolve())))
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
  const busyPort = (blocker.address() as AddressInfo).port
  await writeStartup(acpHome, {
    enabled: true,
    mode: 'desktop',
    timeoutSeconds: 20,
    profile: '',
    defaultApp: cliApp.id,
    cliWeb: { [cliApp.id]: { host: '127.0.0.1', port: busyPort } },
  })
  const fallbackRun = await runExecFile(process.execPath, [STDIO_BIN, '--ensure-started', '--home', acpHome], {
    timeout: 25_000,
  })
  assert.match(fallbackRun.stderr, new RegExp(`Web 端口 ${busyPort} 已被占用，已自动改用随机端口`))
  const fallbackReceipt = JSON.parse(await readFile(receiptFile, 'utf8')) as { argv: string[]; pid: number }
  spawnedPid = fallbackReceipt.pid
  assert.deepEqual(fallbackReceipt.argv, ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'])

  process.kill(spawnedPid, 'SIGTERM')
  for (let i = 0; i < 40 && isPidAlive(spawnedPid); i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  spawnedPid = undefined

  // Custom cliWeb.command takes highest priority: skips host/port checks & connects to custom profile.
  await rm(join(acpHome, 'endpoints'), { recursive: true, force: true })
  await rm(receiptFile, { force: true })
  const customWorkDir = join(dshHome, 'profiles', 'custom-work')
  const customCmdEntry = join(root, 'custom-cmd.mjs')
  await mkdir(customWorkDir, { recursive: true })
  await writeFile(customCmdEntry, `
import { writeFileSync } from 'node:fs'
import { Context } from ${JSON.stringify(cordisUrl)}
import * as bridge from ${JSON.stringify(pluginUrl)}

writeFileSync(${JSON.stringify(receiptFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  pid: process.pid,
}))

const ctx = new Context()
ctx.provide('sessionController', {})
ctx.provide('workspaceRegistry', {})
ctx.provide('profileContext', {
  name: 'custom-work',
  dir: ${JSON.stringify(customWorkDir)},
  patchPath: ${JSON.stringify(join(customWorkDir, 'cordis.patch.yml'))},
  installAnchor: ${JSON.stringify(join(cliDir, 'package.json'))},
  cwd: process.cwd(),
  home: ${JSON.stringify(dshHome)},
  startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
  overlayPaths: [],
  telemetryDisabledEnv: undefined,
})
const shutdown = () => { void ctx.fiber.dispose().finally(() => process.exit(0)) }
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
await ctx.plugin(bridge, { home: ${JSON.stringify(acpHome)}, connectorAutoStart: false }).await()
setInterval(() => {}, 10_000)
`)
  const customCmd = `"${process.execPath}" "${customCmdEntry}" --profile custom-work --no-open`
  await writeStartup(acpHome, {
    enabled: true,
    mode: 'desktop',
    timeoutSeconds: 20,
    profile: '',
    defaultApp: cliApp.id,
    cliWeb: { [cliApp.id]: { host: '127.0.0.1', port: busyPort, command: customCmd } },
  })
  const customCmdRun = await runExecFile(process.execPath, [STDIO_BIN, '--ensure-started', '--home', acpHome], {
    timeout: 25_000,
  })
  assert.doesNotMatch(customCmdRun.stderr, /已被占用/)
  const cmdReceipt = JSON.parse(await readFile(receiptFile, 'utf8')) as { argv: string[]; pid: number }
  spawnedPid = cmdReceipt.pid
  assert.deepEqual(cmdReceipt.argv, ['--profile', 'custom-work', '--no-open'])

  process.kill(spawnedPid, 'SIGTERM')
  for (let i = 0; i < 40 && isPidAlive(spawnedPid); i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  spawnedPid = undefined

  // Clean up any stale endpoints before testing timeout termination of a non-ready CLI process.
  await writeStartup(acpHome, { enabled: true, mode: 'desktop', timeoutSeconds: 20, profile: '', defaultApp: cliApp.id })
  await rm(join(acpHome, 'endpoints'), { recursive: true, force: true })
  await rm(receiptFile, { force: true })
  await writeFile(cliEntry, `
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(receiptFile)}, JSON.stringify({ pid: process.pid }))
setInterval(() => {}, 10_000)
`)
  await assert.rejects(
    runExecFile(process.execPath, [STDIO_BIN, '--ensure-started', '--home', acpHome, '--start-timeout', '1'], {
      timeout: 15_000,
    }),
  )
  const stuck = JSON.parse(await readFile(receiptFile, 'utf8')) as { pid: number }
  spawnedPid = stuck.pid
  for (let i = 0; i < 40 && isPidAlive(stuck.pid); i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(isPidAlive(stuck.pid), false, 'timed-out headless CLI process must be terminated')
  spawnedPid = undefined
})
