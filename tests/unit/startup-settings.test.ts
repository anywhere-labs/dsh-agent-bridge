import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_ROUTER_SETTINGS, DEFAULT_STARTUP } from '../../src/management-contract.js'
import { parseRouterSettings, readRouterSettings, writeRouterSettings } from '../../src/router-settings.js'
import { parseStartup, readStartup, writeStartup } from '../../src/startup-settings.js'
import { checkProfile, cliLaunch, bundledCli, BRIDGE_PACKAGE } from '../../src/cli-launch.js'
import { applyCliWebDraft, normalizeCliWebOptions, parsePortInput, validateCliWebCommand, validateCliWebHost } from '../../src/cli-web-options.js'

test('startup preferences survive process restart and reject malformed configuration without enabling startup', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acp-settings-'))
  try {
    assert.deepEqual(await readStartup(home), DEFAULT_STARTUP)
    const settings = { enabled: false, mode: 'desktop', timeoutSeconds: 15, profile: '' }
    await writeStartup(home, settings)
    assert.deepEqual(await readStartup(home), settings)
    if (process.platform !== 'win32') assert.equal((await stat(join(home, 'startup.json'))).mode & 0o777, 0o600)
    await assert.rejects(writeStartup(home, { ...settings, timeoutSeconds: 0 }))
    assert.deepEqual(await readStartup(home), settings, 'invalid save preserves the previous settings')
    for (const profile of ['desktop', '../web', '/web', '']) assert.throws(() => parseStartup({ ...settings, mode: 'cli', profile }))
    await writeFile(join(home, 'startup.json'), '{broken')
    await assert.rejects(readStartup(home), /Cannot read/u)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('CLI launch uses the selected existing Web Profile and the installed runtime without creating a Profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acp-profile-'))
  try {
    const directory = join(root, 'profiles', 'work')
    await mkdir(directory, { recursive: true })
    assert.equal((await checkProfile(root, 'missing')).valid, false)
    assert.equal((await checkProfile(root, 'desktop')).valid, false)
    const pkg = { dependencies: { [BRIDGE_PACKAGE]: '1.0.0' }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-web-app', BRIDGE_PACKAGE] } } }
    await writeFile(join(directory, 'package.json'), JSON.stringify(pkg))
    assert.equal((await checkProfile(root, 'work')).valid, true)
    const executable = join(root, 'DSH.app', 'Contents', 'MacOS', 'DSH')
    const entry = bundledCli(executable, 'darwin')!
    await mkdir(join(entry, '..'), { recursive: true }); await writeFile(entry, '')
    const launch = await cliLaunch(executable, 'darwin', root, 'work')
    assert.deepEqual(launch.args.slice(-6), [entry, '--profile', 'work', '--no-open', '--port', '0'])
    assert.equal(launch.environment?.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(launch.environment?.DSH_HOME, root)
    assert.equal(launch.cwd, directory)
    assert.equal(launch.windowsHide, true, 'the CLI runs Electron in Node mode, without windows of its own')
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')), pkg)
    pkg.dsh.profile.bundles.pop()
    await writeFile(join(directory, 'package.json'), JSON.stringify(pkg))
    assert.equal((await checkProfile(root, 'work')).valid, false)
    await assert.rejects(cliLaunch(executable, 'darwin', root, 'work'), /Enable Agent Bridge/u)
    if (process.platform !== 'win32') {
      await symlink(root, join(root, 'profiles', 'outside'))
      assert.equal((await checkProfile(root, 'outside')).valid, false)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('concurrent editors serialize startup and a failed operation releases its lock', async () => {
  const { withStartupLock } = await import('../../src/startup-lock.js')
  const home = await mkdtemp(join(tmpdir(), 'acp-start-lock-'))
  const events: string[] = []
  try {
    await Promise.all([1, 2, 3].map(n => withStartupLock(home, 3_000, async () => {
      events.push(`start${n}`)
      await new Promise(resolve => setTimeout(resolve, 20))
      events.push(`end${n}`)
    })))
    for (let i = 0; i < events.length; i += 2) assert.equal(events[i + 1], events[i]?.replace('start', 'end'))
    await assert.rejects(withStartupLock(home, 1_000, async () => { throw new Error('failed') }))
    assert.equal(await withStartupLock(home, 1_000, async () => 7), 7)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('router settings accept 0 or 1024-65535 and reject privileged/invalid ports', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acp-router-settings-'))
  try {
    assert.deepEqual(await readRouterSettings(home), DEFAULT_ROUTER_SETTINGS)
    await writeRouterSettings(home, { port: 18765 })
    assert.deepEqual(await readRouterSettings(home), { port: 18765 })
    if (process.platform !== 'win32') assert.equal((await stat(join(home, 'router.json'))).mode & 0o777, 0o600)
    await writeRouterSettings(home, { port: 0 })
    assert.deepEqual(await readRouterSettings(home), { port: 0 })

    for (const bad of [-1, 1, 80, 1023, 65536, 1.5, '18765']) {
      assert.throws(() => parseRouterSettings({ port: bad }), /Invalid router port/u)
    }
    await writeFile(join(home, 'router.json'), '{broken')
    await assert.rejects(readRouterSettings(home), /Cannot read router settings/u)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('CLI web listen options validate hosts/ports, strip defaults, and persist cleanly in startup.json', () => {
  for (const host of ['', '   ', '127.0.0.1', '10.0.0.7', '::1', 'fe80::1%en0', '::ffff:127.0.0.1']) {
    const res = validateCliWebHost(host)
    assert.equal(res.valid, true, host)
    assert.equal(res.valid && res.host, host.trim())
  }
  for (const wildcard of ['0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0', '::0.0.0.0', '::ffff:0.0.0.0', '::ffff:0:0', '::%en0']) {
    assert.deepEqual(validateCliWebHost(wildcard), { valid: false, reason: 'wildcard' }, wildcard)
  }
  for (const bad of ['localhost', 'example.com', '127.0.0.1%en0', '256.0.0.1', '[::1]', '127.0.0.1:3080', ':::', '1:2:3']) {
    assert.deepEqual(validateCliWebHost(bad), { valid: false, reason: 'invalid' }, bad)
  }

  for (const [text, expected] of [['', { valid: true, port: undefined }], ['0', { valid: true, port: 0 }], ['3080', { valid: true, port: 3080 }], ['65535', { valid: true, port: 65535 }]] as const) {
    assert.deepEqual(parsePortInput(text), expected)
  }
  for (const bad of ['80', '1023', '65536', '-1', '1.5', '1e3', 'abc']) {
    assert.equal(parsePortInput(bad).valid, false, bad)
  }

  assert.equal(normalizeCliWebOptions({ host: '  ' }), undefined)
  assert.deepEqual(normalizeCliWebOptions({ port: 0 }), { port: 0 })
  assert.deepEqual(normalizeCliWebOptions({ host: ' 127.0.0.1 ', port: 8080 }), { host: '127.0.0.1', port: 8080 })
  assert.throws(() => normalizeCliWebOptions({ host: '0.0.0.0' }), /wildcard/u)
  assert.throws(() => normalizeCliWebOptions({ host: 'localhost' }), /Invalid CLI web listen host/u)
  assert.throws(() => normalizeCliWebOptions({ port: 80 }), /Invalid CLI web listen port/u)

  const appId = 'a'.repeat(24)
  const withCli = applyCliWebDraft(DEFAULT_STARTUP, appId, '10.0.0.7', '8080')
  assert.deepEqual(withCli.cliWeb, { [appId]: { host: '10.0.0.7', port: 8080 } })
  const parsed = parseStartup(withCli)
  assert.deepEqual(parsed.cliWeb, { [appId]: { host: '10.0.0.7', port: 8080 } })

  // Explicit 0 persists ephemeral port override; blank clears the entry and cliWeb map cleanly.
  const explicitZero = applyCliWebDraft(DEFAULT_STARTUP, appId, '', '0')
  assert.deepEqual(parseStartup(explicitZero).cliWeb, { [appId]: { port: 0 } })
  const cleared = applyCliWebDraft(parsed, appId, '', '')
  assert.equal(cleared.cliWeb, undefined)

  assert.throws(() => parseStartup({ ...DEFAULT_STARTUP, cliWeb: { 'bad-id': { port: 8080 } } }), /Invalid application ID/u)
  assert.throws(() => parseStartup({ ...DEFAULT_STARTUP, cliWeb: { [appId]: { host: '::' } } }), /wildcard/u)

  // Custom CLI launch command validation, trimming, coexistence, and clearing.
  assert.deepEqual(validateCliWebCommand('  dsh --profile work --no-open  '), { valid: true, command: 'dsh --profile work --no-open' })
  assert.deepEqual(validateCliWebCommand('   '), { valid: true, command: '' })
  assert.deepEqual(validateCliWebCommand('line1\nline2'), { valid: false, reason: 'multiline' })
  assert.deepEqual(validateCliWebCommand('a'.repeat(2049)), { valid: false, reason: 'too-long' })
  assert.deepEqual(normalizeCliWebOptions({ command: '  dsh --profile work --no-open  ' }), { command: 'dsh --profile work --no-open' })
  assert.equal(normalizeCliWebOptions({ command: '   ' }), undefined)
  assert.throws(() => normalizeCliWebOptions({ command: 123 }), /Invalid CLI launch command/u)
  assert.throws(() => normalizeCliWebOptions({ command: 'echo 1\necho 2' }), /multi-line/u)
  assert.throws(() => normalizeCliWebOptions({ command: 'x'.repeat(2049) }), /maximum length/u)

  const withCmdAndHost = applyCliWebDraft(DEFAULT_STARTUP, appId, '10.0.0.7', '8080', '  dsh --profile work --no-open  ')
  assert.deepEqual(parseStartup(withCmdAndHost).cliWeb, {
    [appId]: { host: '10.0.0.7', port: 8080, command: 'dsh --profile work --no-open' },
  })
  const clearedCmdOnly = applyCliWebDraft(withCmdAndHost, appId, '10.0.0.7', '8080', '')
  assert.deepEqual(parseStartup(clearedCmdOnly).cliWeb, {
    [appId]: { host: '10.0.0.7', port: 8080 },
  })
  const clearedAll = applyCliWebDraft(clearedCmdOnly, appId, '', '', '')
  assert.equal(clearedAll.cliWeb, undefined)
})
