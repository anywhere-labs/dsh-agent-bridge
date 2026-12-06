/**
 * The launcher's wait for a DSH it started: it keeps trying until the plugin in that DSH
 * publishes its endpoint, then connects as to any running DSH.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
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
