import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { realpath } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applicationId, applications, applicationsInProcesses, registerApplication, unregisterApplication, removeApplication, detectApplications, defaultApplication, selectApplication, orderedInstances, applicationLaunch, parseTasklistCsv, hasOtherWindowsProcess, runningApplications, supportsBackgroundVersion, applicationSupportsBackground, parseApplication, isBareElectronApplication, identifyApplication, readAsarPackageJson, readPackagedMetadata, extractDshCliProfile, type Application } from '../../src/applications.js'
import { DEFAULT_STARTUP } from '../../src/management-contract.js'
import { readStartup, writeStartup } from '../../src/startup-settings.js'
import type { EndpointRecord } from '../../src/endpoint.js'
function app(kind: Application['kind'], root = '/apps'): Application {
  const runtime = `${root}/${kind}.app/Contents/MacOS/DSH`
  const dshHome = kind === 'beta' ? '/data/beta' : '/data/shared'
  const profileDirectory = `${dshHome}/profiles/desktop`
  return { id: applicationId(runtime, dshHome, profileDirectory), kind, name: kind, bundleId: `test.${kind}`, version: '1', bridgeVersion: '1',
    dshHome, profileDirectory, profile: 'desktop', background: kind === 'next' || kind === 'beta', registeredAt: '2026-11-20T00:00:00Z',
    launcher: { runtime, script: `${root}/${kind}.js`, electron: true, dshHome } }
}
const next = app('next'), beta = app('beta'), official = app('official')
const record = (a: Application, startedAt = '') => ({ application: a, instance_id: a.id, profile_directory: a.profileDirectory, started_at: startedAt }) as EndpointRecord

test('selection is independent of launch order; same Profile fallback precedes another home; pinning never falls back', () => {
  for (const apps of [[next, beta, official], [official, next, beta], [beta, official, next]]) {
    assert.equal(selectApplication(apps, undefined, next.id)?.id, next.id)
    assert.deepEqual(orderedInstances(apps.map(a => record(a)), next).map(r => r.application?.kind), ['next', 'official', 'beta'])
    assert.deepEqual(orderedInstances(apps.map(a => record(a)), beta, true).map(r => r.application?.kind), ['beta'])
  }
  assert.equal(orderedInstances([record(beta), record(official)], next)[0]?.application?.kind, 'official')
  assert.equal(orderedInstances([record(beta)], next, true).length, 0)
  assert.throws(() => selectApplication([next, { ...next, id: 'another' }], 'next'), /multiple installations/u)
  assert.throws(() => selectApplication([next], 'official'), /not registered/u)
})
test('official launch does not force a second instance or pass Next flags; each app supplies its own home', () => {
  const o = applicationLaunch(official, 'darwin')!
  assert.ok(!o.args.includes('-n')); assert.ok(!o.args.includes('--next-background'))
  assert.ok(o.args.includes(`DSH_HOME=${official.dshHome}`))
  assert.equal(o.inspectorHiddenStart, true)
  const b = applicationLaunch(beta, 'darwin')!
  assert.ok(b.args.includes('--next-background'))
  assert.ok(b.args.includes(`DSH_HOME=${beta.dshHome}`))
  assert.equal(b.inspectorHiddenStart, undefined)
  assert.equal(applicationLaunch(next, 'darwin')?.inspectorHiddenStart, undefined)
  assert.deepEqual(applicationLaunch(official, 'win32')?.args, [])
  assert.deepEqual(applicationLaunch(official, 'win32')?.hiddenStart, { dshHome: official.dshHome }, 'on Windows explorer starts it hidden')
  assert.equal(applicationLaunch(official, 'win32')?.inspectorHiddenStart, undefined)
  assert.equal(applicationLaunch(official, 'darwin')?.hiddenStart, undefined)
  for (const background of [next, beta]) {
    const launch = applicationLaunch(background, 'win32')!
    assert.deepEqual([launch.args, launch.hiddenStart, launch.inspectorHiddenStart, launch.windowsHide], [['--next-background'], undefined, undefined, undefined],
      'Next/Beta start without a window by themselves')
  }
})
test('Windows process rows survive non-ASCII paths, empty outputs, nulls, and executablePath fallback', async () => {
  const { windowsProcessRows, applicationsInProcesses } = await import('../../src/applications.js')
  const runtime = 'C:\\Users\\张三\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
  const encode = (value: unknown) => `${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}\r\n`
  const rows = windowsProcessRows(encode([
    null,
    { ProcessId: 'bad' },
    { ProcessId: 7, ExecutablePath: runtime, CommandLine: `"${runtime}" ` },
    { ProcessId: 8, CommandLine: null },
  ]))
  assert.deepEqual(rows, [
    { pid: 7, executablePath: runtime, command: `"${runtime}" ` },
    { pid: 8, command: '' },
  ])
  assert.deepEqual(windowsProcessRows(Buffer.from('', 'utf8').toString('base64')), [])
  const installed = { ...official, launcher: { ...official.launcher, runtime } }
  assert.deepEqual(applicationsInProcesses([installed], rows, 99).map(a => a.kind), ['official'])
  assert.deepEqual(windowsProcessRows(encode({ ProcessId: 9, CommandLine: runtime })), [{ pid: 9, command: runtime }])
})

test('Windows excludes orphan Crashpad handlers, helpers, and Node-mode children while matching real GUI apps', async () => {
  const { applicationsInProcesses } = await import('../../src/applications.js')
  const runtime = 'C:\\Program Files\\DSH NEXT\\DSH NEXT.exe'
  const nextApp = { ...next, launcher: { ...next.launcher, runtime } }

  // Orphan Crashpad handler / helper / Node-mode subprocesses must NOT count as a running DSH.
  assert.deepEqual(applicationsInProcesses([nextApp], [
    { pid: 101, command: `"${runtime}" --no-rate-limit --database=C:\\Users\\a\\Crashpad --initial-client-data=0x1,0x2` },
    { pid: 102, command: `"${runtime}" --monitor-self-annotation=ptype=browser` },
    { pid: 103, command: `"${runtime}" --database=C:\\Crashpad --metrics-dir=C:\\Crashpad` },
    { pid: 104, command: `"${runtime}" --type renderer --no-sandbox` },
    { pid: 105, command: `"${runtime}" --utility-sub-type=network.mojom.NetworkService` },
    { pid: 106, command: `"${runtime}" --mojo-platform-channel-handle=42 --gpu-preferences=abc` },
    { pid: 107, command: `"${runtime}" -e "setTimeout(() => {}, 9999)"` },
    { pid: 108, command: `"${runtime}" --eval "1"` },
    { pid: 109, command: `"${runtime}" --require ./preload.mts` },
    { pid: 110, command: `"${runtime}" C:\\repo\\node_modules\\.bin\\dsh-agent-bridge` },
    { pid: 111, command: `"${runtime}" "C:\\Users\\Alice\\aa-connector" serve` },
    { pid: 113, command: `"${runtime}" "C:\\Users\\Alice\\anywhere-cli" serve` },
    { pid: 112, executablePath: runtime, command: '' },
  ], 99), [])

  // Real main GUI invocations (bare, --next-background, --inspect, dsh://, case-insensitive, executablePath fallback) match.
  for (const row of [
    { pid: 201, command: `"${runtime}"` },
    { pid: 202, command: `"c:\\program files\\dsh next\\dsh next.exe" --next-background` },
    { pid: 203, command: `"${runtime}" --inspect=127.0.0.1:45678` },
    { pid: 204, command: `"${runtime}" dsh://open/workspace` },
    { pid: 205, executablePath: runtime.toLowerCase(), command: 'dsh-next.exe --next-background' },
  ]) {
    assert.deepEqual(applicationsInProcesses([nextApp], [row], 99).map(a => a.kind), ['next'], row.command)
  }
})
test('Windows finds a registered executable by name then distinguishes its installation path', { skip: process.platform !== 'win32' }, async () => {
  const { runningApplications } = await import('../../src/applications.js')
  const root = await mkdtemp(join(tmpdir(), 'acp-process-'))
  const name = `ACP 测试 ${process.pid}.exe`
  const runtime = join(root, name)
  const target = { ...official, launcher: { ...official.launcher, runtime } }
  const other = { ...next, launcher: { ...next.launcher, runtime: join(root, 'other', name) } }
  try {
    await copyFile(join(process.env.SystemRoot!, 'System32', 'cmd.exe'), runtime)
    assert.deepEqual(await runningApplications([target]), [])
    const child = spawn(runtime, ['/d', '/q'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
    await once(child, 'spawn')
    const exited = once(child, 'exit')
    try {
      assert.deepEqual(await runningApplications([other, target]), [target])
    } finally {
      child.kill()
      await exited
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
test('first registration remains default across restarts and concurrent registrations; uninstall falls back to Next/Beta', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acp-apps-'))
  try {
    const apps = [app('official', home), app('next', home), app('beta', home)]
    for (const a of apps) {
      await mkdir(join(a.launcher.runtime, '..'), { recursive: true }); await writeFile(a.launcher.runtime, '')
      await writeFile(a.launcher.script, '')
    }
    await registerApplication(home, apps[0]!)
    await Promise.all(apps.slice(1).map(a => registerApplication(home, a)))
    assert.equal((await readStartup(home)).defaultApp, apps[0]!.id)
    await registerApplication(home, { ...apps[2]!, registeredAt: '2099-01-01T00:00:00Z' })
    assert.equal((await readStartup(home)).defaultApp, apps[0]!.id)
    await unregisterApplication(home, apps[0]!.id)
    const remaining = await applications(home)
    assert.equal(remaining.length, 2)
    assert.ok(defaultApplication(remaining, apps[0]!.id)?.background)
    const settings = await readStartup(home)
    await writeStartup(home, { ...settings, defaultApp: apps[1]!.id, applications: {
      [apps[1]!.id]: { mode: 'cli', profile: 'work', dshHome: '/data/shared' },
      [apps[2]!.id]: { mode: 'cli', profile: 'work', dshHome: '/data/beta' },
    } })
    await registerApplication(home, apps[2]!)
    assert.equal((await readStartup(home)).applications?.[apps[1]!.id]?.dshHome, '/data/shared')
    assert.equal((await readStartup(home)).applications?.[apps[2]!.id]?.dshHome, '/data/beta')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('process inspection recognizes a pending app but excludes Node-mode launchers and helper processes', async () => {
  const { applicationsInProcesses, parseApplication } = await import('../../src/applications.js')
  const rows = [
    { pid: 10, command: `${next.launcher.runtime} /plugin/stdio.js` },
    { pid: 11, command: `${beta.launcher.runtime} --expose-internals /host/index.js` },
    { pid: 12, command: `${official.launcher.runtime} --type=renderer` },
    // The Windows launcher, dsh-agent-bridge.cmd, quotes the script path: another editor's launcher is not the app running.
    { pid: 14, command: `"${official.launcher.runtime}" "C:\\Users\\张三\\dsh-agent-bridge\\lib\\stdio.js" --home "C:\\Users\\张三\\.agents-anywhere\\dsh-agent-bridge"` },
  ]
  assert.deepEqual(applicationsInProcesses([next, beta, official], rows, 99), [])
  rows.push({ pid: 13, command: `"${official.launcher.runtime}"` })
  assert.deepEqual(applicationsInProcesses([next, beta, official], rows, 99).map(a => a.kind), ['official'])
  assert.deepEqual(applicationsInProcesses([next, beta, official], rows, 13), [])
  assert.equal(parseApplication({ ...next, id: 42 }), undefined)
  assert.equal(parseApplication({ ...next, launcher: null }), undefined)
})

test('applicationLaunch forwards DSH_AGENT_BRIDGE_PORT when configured', () => {
  const darwinOfficial = applicationLaunch(official, 'darwin', { DSH_AGENT_BRIDGE_PORT: '18765' })!
  assert.equal(darwinOfficial.environment?.DSH_AGENT_BRIDGE_PORT, '18765')
  assert.ok(darwinOfficial.args.includes('DSH_AGENT_BRIDGE_PORT=18765'))
  const darwinBeta = applicationLaunch(beta, 'darwin', { DSH_AGENT_BRIDGE_PORT: '18765' })!
  const portEnvIdx = darwinBeta.args.indexOf('DSH_AGENT_BRIDGE_PORT=18765')
  const argsIdx = darwinBeta.args.indexOf('--args')
  assert.ok(portEnvIdx > 0 && argsIdx > portEnvIdx, 'macOS open --env must precede --args')

  const winOfficial = applicationLaunch(official, 'win32', { DSH_AGENT_BRIDGE_PORT: 'invalid' })!
  assert.equal(winOfficial.environment?.DSH_AGENT_BRIDGE_PORT, undefined)
})

test('Windows tasklist fast-path skips PowerShell when no other matching exe is running and falls back otherwise', async () => {
  const winOfficial: Application = {
    ...official,
    launcher: { ...official.launcher, runtime: 'C:\\Users\\Alice\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe' },
  }
  const winNonAscii: Application = {
    ...official,
    launcher: { ...official.launcher, runtime: 'C:\\Users\\张三\\Programs\\ACP 测试.exe' },
  }

  const csvRows = parseTasklistCsv('"System Idle Process","0","Services","0","8 K"\r\n"deepseek harness.exe","42","Console","1","10,000 K"\r\n\r\n"bad-line"\r\n')
  assert.deepEqual(csvRows, [{ image: 'system idle process', pid: 0 }, { image: 'deepseek harness.exe', pid: 42 }])
  assert.equal(hasOtherWindowsProcess([winOfficial], csvRows, 42), false)
  assert.equal(hasOtherWindowsProcess([winOfficial], csvRows, 99), true)

  // 1. Only ownPid matches -> returns [] without invoking PowerShell.
  let psCalls = 0
  const foundNone = await runningApplications([winOfficial], {
    platform: 'win32',
    ownPid: 42,
    env: {},
    tasklist: async () => ({ code: 0, stdout: '"explorer.exe","12"\r\n"DeepSeek Harness.exe","42"\r\n', stderr: '' }),
    powershell: async () => { psCalls++; return { code: 0, stdout: '', stderr: '' } },
  })
  assert.deepEqual(foundNone, [])
  assert.equal(psCalls, 0)

  // 2. Another PID shares image name -> invokes PowerShell CIM to inspect command line.
  const encode = (value: unknown) => `${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}\r\n`
  let psCalls2 = 0
  const foundOther = await runningApplications([winOfficial], {
    platform: 'win32',
    ownPid: 42,
    env: {},
    tasklist: async () => ({ code: 0, stdout: '"DeepSeek Harness.exe","42"\r\n"DeepSeek Harness.exe","77"\r\n', stderr: '' }),
    powershell: async () => {
      psCalls2++
      return { code: 0, stdout: encode([{ ProcessId: 77, CommandLine: `"${winOfficial.launcher.runtime}"` }]), stderr: '' }
    },
  })
  assert.equal(psCalls2, 1)
  assert.deepEqual(foundOther.map(a => a.id), [winOfficial.id])

  // 3. Non-ASCII executable basename -> skips tasklist and invokes PowerShell directly.
  let tasklistCalls3 = 0
  let psCalls3 = 0
  await runningApplications([winNonAscii], {
    platform: 'win32',
    ownPid: 42,
    env: {},
    tasklist: async () => { tasklistCalls3++; return { code: 0, stdout: '"explorer.exe","12"\r\n', stderr: '' } },
    powershell: async () => { psCalls3++; return { code: 0, stdout: encode([]), stderr: '' } },
  })
  assert.equal(tasklistCalls3, 0)
  assert.equal(psCalls3, 1)

  // 4. tasklist failure or zero parseable CSV rows -> falls back to PowerShell.
  for (const fastResult of [
    { code: 1, stdout: '', stderr: 'failed' },
    { code: 0, stdout: 'INFO: No tasks are running.\r\n', stderr: '' },
  ]) {
    let psFallback = 0
    await runningApplications([winOfficial], {
      platform: 'win32',
      ownPid: 42,
      env: {},
      tasklist: async () => fastResult,
      powershell: async () => { psFallback++; return { code: 0, stdout: encode([]), stderr: '' } },
    })
    assert.equal(psFallback, 1)
  }
})

test('removeApplication deletes registration and reconciles startup settings safely', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acp-remove-'))
  try {
    const a1 = app('official', home)
    const a2 = app('next', home)
    for (const a of [a1, a2]) {
      await mkdir(join(a.launcher.runtime, '..'), { recursive: true })
      await writeFile(a.launcher.runtime, '')
      await writeFile(a.launcher.script, '')
    }

    // Absent startup.json stays absent when removing a registered app.
    await registerApplication(home, a1)
    await rm(join(home, 'startup.json'), { force: true })
    await removeApplication(home, a1.id)
    assert.equal((await applications(home)).length, 0)
    await assert.rejects(() => readStartup(home).then(() => { throw new Error('expected ENOENT check') }), /expected ENOENT check/u)
    // Verify startup.json was not created on disk.
    const { access } = await import('node:fs/promises')
    await assert.rejects(() => access(join(home, 'startup.json')))

    // Rejects invalid IDs.
    await assert.rejects(() => removeApplication(home, 'not-a-valid-id'), /Invalid application ID/u)

    // Re-register both apps, set defaultApp + per-app config, then remove defaultApp -> falls back to remaining app and cleans applications map.
    await registerApplication(home, a1)
    await registerApplication(home, a2)
    await writeStartup(home, {
      ...DEFAULT_STARTUP,
      defaultApp: a1.id,
      applications: {
        [a1.id]: { mode: 'cli', profile: 'work', dshHome: a1.dshHome },
        [a2.id]: { mode: 'cli', profile: 'play', dshHome: a2.dshHome },
      },
    })
    await removeApplication(home, a1.id)
    const afterFirst = await readStartup(home)
    assert.equal(afterFirst.defaultApp, a2.id)
    assert.equal(afterFirst.applications?.[a1.id], undefined)
    assert.equal(afterFirst.applications?.[a2.id]?.profile, 'play')

    // Remove the last remaining app -> clears defaultApp and deletes empty applications map.
    await removeApplication(home, a2.id)
    const afterLast = await readStartup(home)
    assert.equal(afterLast.defaultApp, undefined)
    assert.equal(afterLast.applications, undefined)

    // Damaged startup.json is left untouched by removeApplication.
    await registerApplication(home, a1)
    await writeFile(join(home, 'startup.json'), '{broken')
    await removeApplication(home, a1.id)
    const { readFile } = await import('node:fs/promises')
    assert.equal(await readFile(join(home, 'startup.json'), 'utf8'), '{broken')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('detectApplications prunes stale files, flags issues, and isolates running state per profile', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acp-detect-'))
  try {
    const validProfile = join(home, 'profile-valid')
    const missingProfile = join(home, 'profile-missing')
    await mkdir(validProfile, { recursive: true })

    const sharedRuntime = join(home, 'Shared.app', 'Contents', 'MacOS', 'Electron')
    const sharedScript = join(home, 'shared-stdio.js')
    await mkdir(join(sharedRuntime, '..'), { recursive: true })
    await writeFile(sharedRuntime, '')
    await writeFile(sharedScript, '')

    const appOk: Application = {
      id: applicationId(sharedRuntime, join(home, 'dsh'), validProfile),
      kind: 'official',
      bundleId: 'test.official',
      name: 'Electron',
      version: '1',
      bridgeVersion: '1',
      dshHome: join(home, 'dsh'),
      profileDirectory: validProfile,
      profile: 'valid',
      background: false,
      registeredAt: '2026-11-20T00:00:00Z',
      launcher: { runtime: sharedRuntime, script: sharedScript, electron: true, dshHome: join(home, 'dsh') },
    }
    const appMissingProfile: Application = {
      ...appOk,
      id: applicationId(sharedRuntime, join(home, 'dsh'), missingProfile),
      profileDirectory: missingProfile,
      profile: 'missing',
    }
    const nonElectronRuntime = join(home, 'plain-node')
    await writeFile(nonElectronRuntime, '')
    const appInvalidLaunch: Application = {
      ...appOk,
      id: applicationId(nonElectronRuntime, join(home, 'dsh2'), validProfile),
      kind: 'other',
      name: 'Node',
      dshHome: join(home, 'dsh2'),
      profileDirectory: validProfile,
      profile: 'valid',
      launcher: { runtime: nonElectronRuntime, script: sharedScript, electron: false, dshHome: join(home, 'dsh2') },
    }
    const staleMissingRuntime: Application = {
      ...appOk,
      id: applicationId(join(home, 'gone'), join(home, 'dsh'), validProfile),
      launcher: { runtime: join(home, 'gone'), script: sharedScript, electron: true, dshHome: join(home, 'dsh') },
    }

    await registerApplication(home, appOk)
    await registerApplication(home, appMissingProfile)
    await registerApplication(home, appInvalidLaunch)
    await mkdir(join(home, 'apps'), { recursive: true })
    await writeFile(join(home, 'apps', `${staleMissingRuntime.id}.json`), JSON.stringify(staleMissingRuntime))
    await writeFile(join(home, 'apps', `${'a'.repeat(24)}.json`), '{corrupt')
    await writeFile(join(home, 'apps', `${'b'.repeat(24)}.json`), JSON.stringify({ ...appOk, id: 'c'.repeat(24) }))
    // Non-matching filename should be ignored, not pruned.
    await writeFile(join(home, 'apps', 'notes.txt'), 'keep')

    await writeStartup(home, {
      ...DEFAULT_STARTUP,
      defaultApp: staleMissingRuntime.id,
      applications: {
        [staleMissingRuntime.id]: { mode: 'desktop', profile: '', dshHome: staleMissingRuntime.dshHome },
        [appOk.id]: { mode: 'desktop', profile: '', dshHome: appOk.dshHome },
      },
    })

    const checkedProcessIds: string[] = []
    const detected = await detectApplications(home, {
      currentAppId: appOk.id,
      platform: 'darwin',
      liveRecords: [{
        instance_id: 'live-1',
        pid: process.pid,
        started_at: '2026-11-20T00:00:00Z',
        v: 1,
        protocol: 'meshcall',
        router_url: 'ws://127.0.0.1:1',
        http_url: 'http://127.0.0.1:2',
        token: 'mk_client_' + '0'.repeat(32),
        services: ['aap.v1.Agents'],
        aap_protocol_version: '0.1',
        bridge_version: '1',
        profile_directory: validProfile,
        application: appOk,
        launcher: appOk.launcher,
      }],
      runningProcesses: async apps => {
        checkedProcessIds.push(...apps.map(a => a.id))
        return []
      },
    })

    assert.equal(detected.detection.pruned, 3)
    assert.deepEqual(detected.applications.map(a => a.id).sort(), [appInvalidLaunch.id, appMissingProfile.id, appOk.id].sort())
    // Sibling profile sharing sharedRuntime must NOT be passed to runningProcesses or marked running.
    assert.deepEqual(checkedProcessIds, [appInvalidLaunch.id])

    const byId = new Map(detected.detection.results.map(r => [r.id, r]))
    assert.deepEqual(byId.get(appOk.id), { id: appOk.id, ok: true, running: true, current: true, issues: [] })
    assert.deepEqual(byId.get(appMissingProfile.id), {
      id: appMissingProfile.id,
      ok: false,
      running: false,
      current: false,
      issues: [{ code: 'missing-profile', path: missingProfile }],
    })
    assert.deepEqual(byId.get(appInvalidLaunch.id), {
      id: appInvalidLaunch.id,
      ok: false,
      running: false,
      current: false,
      issues: [{ code: 'invalid-launch' }],
    })

    // Reconciled startup settings removed the pruned app and reassigned defaultApp.
    const reconciled = await readStartup(home)
    assert.notEqual(reconciled.defaultApp, staleMissingRuntime.id)
    assert.equal(reconciled.applications?.[staleMissingRuntime.id], undefined)
    assert.ok(reconciled.applications?.[appOk.id])
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('Next and Beta check SemVer for native --next-background support and fall back to official hidden start otherwise', async () => {
  for (const [ver, expected] of [
    ['2.0.23-next', false],
    ['2.0.24-next', false],
    ['2.0.24-next.0', false],
    ['2.0.24-next.1', true],
    ['2.0.24-next.2', true],
    ['2.0.24-next.10', true],
    ['2.0.25-next', true],
    ['2.0.24', true],
  ] as const) {
    assert.equal(supportsBackgroundVersion('next', ver), expected, `next ${ver}`)
  }
  for (const [ver, expected] of [
    ['2.0.23-beta.1', false],
    ['2.0.24-beta', false],
    ['2.0.24-beta.1', false],
    ['2.0.24-beta.2', true],
    ['2.0.24-beta.3', true],
    ['2.0.24-beta.10', true],
    ['2.0.25-beta.1', true],
  ] as const) {
    assert.equal(supportsBackgroundVersion('beta', ver), expected, `beta ${ver}`)
  }
  assert.equal(supportsBackgroundVersion('official', '2.0.25'), false)
  assert.equal(supportsBackgroundVersion('other', '2.0.25'), false)
  assert.equal(supportsBackgroundVersion('next', '1'), undefined)
  assert.equal(supportsBackgroundVersion('beta', ''), undefined)
  assert.equal(applicationSupportsBackground({ kind: 'next', version: '1', background: true }), true)
  assert.equal(applicationSupportsBackground({ kind: 'next', version: '', background: true }), false)
  assert.equal(applicationSupportsBackground({ kind: 'beta', version: '', background: true }), false)
  assert.equal(applicationSupportsBackground({ kind: 'next', version: '2.0.24-next', background: true }), false)

  // Stale registration from older bridge with background: true is normalized on read.
  const staleNext: Application = { ...next, version: '2.0.24-next', background: true }
  const staleBeta: Application = { ...beta, version: '2.0.24-beta.1', background: true }
  assert.equal(parseApplication(staleNext)?.background, false)
  assert.equal(parseApplication({ ...next, version: '', background: true })?.background, false)
  assert.equal(parseApplication(staleBeta)?.background, false)

  const home = await mkdtemp(join(tmpdir(), 'acp-stale-next-'))
  try {
    await mkdir(join(home, 'apps'), { recursive: true })
    const runtime = join(home, 'DSH NEXT.app', 'Contents', 'MacOS', 'DSH NEXT')
    const script = join(home, 'bridge.js')
    await mkdir(join(runtime, '..'), { recursive: true })
    await writeFile(runtime, '')
    await writeFile(script, '')
    const staleStored: Application = {
      ...next,
      id: applicationId(runtime, next.dshHome, next.profileDirectory),
      version: '2.0.24-next',
      background: true,
      launcher: { ...next.launcher, runtime, script },
    }
    await writeFile(join(home, 'apps', `${staleStored.id}.json`), JSON.stringify(staleStored))
    const loaded = await applications(home)
    assert.equal(loaded[0]?.background, false)
  } finally { await rm(home, { recursive: true, force: true }) }

  // Older Next (2.0.24-next) and Beta (2.0.24-beta.1) fall back to inspector hidden-start on both macOS and Windows.
  const darwinOldNext = applicationLaunch(staleNext, 'darwin')!
  assert.ok(!darwinOldNext.args.includes('-n'))
  assert.ok(!darwinOldNext.args.includes('--next-background'))
  assert.ok(darwinOldNext.args.includes(`DSH_DESKTOP_NEXT_HOME=${staleNext.dshHome}`))
  assert.equal(darwinOldNext.environment?.DSH_DESKTOP_NEXT_HOME, staleNext.dshHome)
  assert.equal(darwinOldNext.inspectorHiddenStart, true)

  const darwinOldBeta = applicationLaunch(staleBeta, 'darwin')!
  assert.ok(!darwinOldBeta.args.includes('-n'))
  assert.ok(!darwinOldBeta.args.includes('--next-background'))
  assert.ok(darwinOldBeta.args.includes(`DSH_DESKTOP_NEXT_HOME=${staleBeta.dshHome}`))
  assert.equal(darwinOldBeta.environment?.DSH_DESKTOP_NEXT_HOME, staleBeta.dshHome)
  assert.equal(darwinOldBeta.inspectorHiddenStart, true)

  const winOldNext = applicationLaunch(staleNext, 'win32')!
  assert.deepEqual(winOldNext.args, [])
  assert.equal(winOldNext.hiddenStart, undefined)
  assert.equal(winOldNext.inspectorHiddenStart, true)
  assert.equal(winOldNext.environment?.DSH_DESKTOP_NEXT_HOME, staleNext.dshHome)

  const winOldBeta = applicationLaunch(staleBeta, 'win32')!
  assert.deepEqual(winOldBeta.args, [])
  assert.equal(winOldBeta.hiddenStart, undefined)
  assert.equal(winOldBeta.inspectorHiddenStart, true)
  assert.equal(winOldBeta.environment?.DSH_DESKTOP_NEXT_HOME, staleBeta.dshHome)

  // Official Desktop does not set DSH_DESKTOP_NEXT_HOME and keeps Explorer SW_HIDE on Windows.
  const winOfficial = applicationLaunch(official, 'win32')!
  assert.equal(winOfficial.environment?.DSH_DESKTOP_NEXT_HOME, undefined)
  assert.deepEqual(winOfficial.hiddenStart, { dshHome: official.dshHome })
  assert.equal(winOfficial.inspectorHiddenStart, undefined)

  // Newer Next (>= 2.0.24-next.1) and Beta (>= 2.0.24-beta.2) keep native --next-background.
  for (const newer of [
    { ...next, version: '2.0.24-next.1', background: false },
    { ...next, version: '2.0.25-next', background: true },
    { ...beta, version: '2.0.24-beta.2', background: false },
  ]) {
    const darwinNew = applicationLaunch(newer, 'darwin')!
    assert.ok(darwinNew.args.includes('-n'))
    assert.ok(darwinNew.args.includes('--next-background'))
    const nextHomeIdx = darwinNew.args.indexOf(`DSH_DESKTOP_NEXT_HOME=${newer.dshHome}`)
    const argsIdx = darwinNew.args.indexOf('--args')
    assert.ok(nextHomeIdx > 0 && argsIdx > nextHomeIdx)
    assert.equal(darwinNew.environment?.DSH_DESKTOP_NEXT_HOME, newer.dshHome)
    assert.equal(darwinNew.inspectorHiddenStart, undefined)

    const winNew = applicationLaunch(newer, 'win32')!
    assert.deepEqual(winNew.args, ['--next-background'])
    assert.equal(winNew.environment?.DSH_DESKTOP_NEXT_HOME, newer.dshHome)
    assert.equal(winNew.hiddenStart, undefined)
    assert.equal(winNew.inspectorHiddenStart, undefined)
  }
})

function buildMockAsar(pkgJson: Record<string, unknown>): Buffer {
  const payload = Buffer.from(JSON.stringify(pkgJson), 'utf8')
  const headerJson = Buffer.from(JSON.stringify({
    files: { 'package.json': { size: payload.length, offset: '0' } },
  }), 'utf8')
  const paddedJsonLength = Math.ceil(headerJson.length / 4) * 4
  const headerSize = 8 + paddedJsonLength
  const header = Buffer.alloc(8 + headerSize)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(headerSize, 4)
  header.writeUInt32LE(4 + paddedJsonLength, 8)
  header.writeUInt32LE(headerJson.length, 12)
  headerJson.copy(header, 16)
  return Buffer.concat([header, payload])
}

test('readPackagedMetadata parses binary app.asar archives in plain Node and falls back to unpacked app/package.json', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'acp-asar-meta-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const appDir = join(root, 'DSH NEXT')
  const resources = join(appDir, 'resources')
  const runtime = join(appDir, 'DSH NEXT.exe')
  await mkdir(resources, { recursive: true })
  await writeFile(runtime, '')

  // 1. Corrupt/truncated app.asar returns undefined without throwing.
  await writeFile(join(resources, 'app.asar'), Buffer.from('not-asar'))
  assert.equal(await readAsarPackageJson(join(resources, 'app.asar')), undefined)
  assert.equal(await readPackagedMetadata(runtime), undefined)

  // 2. Valid binary app.asar yields package.json fields in plain Node (without Electron asar fs hook).
  await writeFile(join(resources, 'app.asar'), buildMockAsar({ name: 'dsh-desktop-next', version: '2.0.24-next' }))
  assert.deepEqual(await readPackagedMetadata(runtime), { name: 'dsh-desktop-next', version: '2.0.24-next' })

  // 3. Missing app.asar falls back to unpacked resources/app/package.json.
  await rm(join(resources, 'app.asar'))
  await mkdir(join(resources, 'app'), { recursive: true })
  await writeFile(join(resources, 'app', 'package.json'), JSON.stringify({ name: 'dsh-desktop-next', version: '2.0.24-next.1' }))
  assert.deepEqual(await readPackagedMetadata(runtime), { name: 'dsh-desktop-next', version: '2.0.24-next.1' })
})

test('Windows ignores unstarted CREATE_SUSPENDED orphan processes when checking running applications', { skip: process.platform !== 'win32' }, async () => {
  const { runPowerShell } = await import('../../src/autostart.js')
  const root = await mkdtemp(join(tmpdir(), 'acp-suspended-'))
  const name = `acp-suspended-${process.pid}.exe`
  const runtime = join(root, name)
  const target = { ...next, launcher: { ...next.launcher, runtime } }
  let suspendedPid: number | undefined
  try {
    await copyFile(join(process.env.SystemRoot!, 'System32', 'cmd.exe'), runtime)
    const startScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SuspendTestHelper {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr h);
  public static int StartSuspended(string exe) {
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si);
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(exe, null, IntPtr.Zero, IntPtr.Zero, false, 0x00000004 | 0x08000000, IntPtr.Zero, null, ref si, out pi))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return pi.dwProcessId;
  }
}
"@
[Console]::Out.WriteLine([SuspendTestHelper]::StartSuspended($env:ACP_TEST_EXE))
`
    const created = await runPowerShell(startScript, { ...process.env, ACP_TEST_EXE: runtime })
    assert.equal(created.code, 0, created.stderr)
    suspendedPid = Number(created.stdout.trim())
    assert.ok(Number.isInteger(suspendedPid) && suspendedPid > 0)
    await new Promise(resolve => setTimeout(resolve, 1_200))
    assert.deepEqual(await runningApplications([target]), [], 'unstarted suspended orphan must not block autostart')
  } finally {
    if (suspendedPid) {
      try { process.kill(suspendedPid, 'SIGKILL') } catch {}
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('bare dev electron binaries without packaged metadata are rejected from registration and pruned', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'acp-bare-electron-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const runtime = join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
  const script = join(root, 'stdio.js')
  const dshHome = join(root, 'dsh')
  const profileDir = join(dshHome, 'profiles', 'desktop')
  await mkdir(join(runtime, '..'), { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await writeFile(runtime, '')
  await writeFile(script, '')

  const bareApp: Application = {
    id: applicationId(runtime, dshHome, profileDir),
    kind: 'other',
    bundleId: '',
    name: 'electron.exe',
    version: '',
    bridgeVersion: '1.0.3',
    dshHome,
    profileDirectory: profileDir,
    profile: 'desktop',
    background: false,
    registeredAt: '2026-12-08T15:06:55.307Z',
    launcher: { runtime, script, electron: true, dshHome },
  }
  assert.equal(isBareElectronApplication(bareApp), true)
  assert.equal(parseApplication(bareApp), undefined)
  assert.equal(await identifyApplication({ runtime, script, electron: true, dshHome }, profileDir, '1.0.3'), undefined)

  // macOS bare Electron.app reports com.github.Electron with Electron's version string.
  const darwinBareApp: Application = {
    ...bareApp,
    bundleId: 'com.github.Electron',
    name: 'Electron',
    version: '44.7.0',
    launcher: { ...bareApp.launcher, runtime: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron' },
  }
  assert.equal(isBareElectronApplication(darwinBareApp), true)
  assert.equal(parseApplication(darwinBareApp), undefined)

  // Stale bare-electron registrations on disk are ignored by applications() and pruned by detectApplications().
  const bridgeHome = join(root, 'bridge-home')
  await mkdir(join(bridgeHome, 'apps'), { recursive: true })
  await writeFile(join(bridgeHome, 'apps', `${bareApp.id}.json`), JSON.stringify(bareApp))
  assert.deepEqual(await applications(bridgeHome), [])
  const detected = await detectApplications(bridgeHome, { runningProcesses: async () => [] })
  assert.equal(detected.detection.pruned, 1)
  assert.deepEqual(detected.applications, [])

  // Packaged app with metadata is accepted even if exe name were electron.exe.
  assert.equal(isBareElectronApplication({ ...bareApp, bundleId: 'dsh-desktop-next', version: '2.0.24-next' }), false)
  assert.ok(parseApplication({ ...bareApp, bundleId: 'dsh-desktop-next', version: '2.0.24-next' }))
})

test('CLI Web UI identification resolves bin entry, requires web bundle, and ignores non-web or bare runners', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'acp-cli-identify-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const nodeBin = join(root, 'node')
  const bridgeScript = join(root, 'stdio.js')
  const dshHome = join(root, 'dsh-home')
  const cliPkgDir = join(root, 'cli-pkg')
  const cliAnchor = join(cliPkgDir, 'package.json')
  const cliEntry = join(cliPkgDir, 'lib', 'bin.js')
  const webProfileDir = join(dshHome, 'profiles', 'web')
  const headlessProfileDir = join(dshHome, 'profiles', 'headless')
  const desktopProfileDir = join(dshHome, 'profiles', 'desktop')
  const outsideProfileDir = join(root, 'outside-web')

  for (const dir of [join(cliEntry, '..'), webProfileDir, headlessProfileDir, desktopProfileDir, outsideProfileDir]) {
    await mkdir(dir, { recursive: true })
  }
  await writeFile(nodeBin, '')
  await writeFile(bridgeScript, '')
  await writeFile(cliEntry, '')
  await writeFile(cliAnchor, JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: '0.2.3-alpha.4',
    bin: { dsh: 'lib/bin.js' },
  }))
  await writeFile(join(webProfileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }))
  await writeFile(join(headlessProfileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
  }))
  await writeFile(join(outsideProfileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }))

  const launcher = { runtime: nodeBin, electron: false, script: bridgeScript, dshHome }

  // 1. Pure Node CLI with installAnchor and startedBundles.
  const viaAnchor = await identifyApplication(launcher, root, '1.0.3', {
    name: 'web',
    dir: webProfileDir,
    home: dshHome,
    installAnchor: cliAnchor,
    startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
  })
  assert.ok(viaAnchor)
  assert.equal(viaAnchor.kind, 'cli')
  assert.equal(viaAnchor.name, 'DSH CLI')
  assert.equal(viaAnchor.version, '0.2.3-alpha.4')
  assert.equal(viaAnchor.bundleId, '@deepseek-ai/dsh')
  assert.equal(viaAnchor.profile, 'web')
  assert.equal(viaAnchor.profileDirectory, webProfileDir)
  assert.equal(viaAnchor.background, true)
  assert.equal(viaAnchor.cliEntry, cliEntry)

  // 2. Fallback via entryScript ancestor scan when installAnchor is omitted.
  const viaEntry = await identifyApplication(launcher, webProfileDir, '1.0.3', {
    name: 'web',
    dir: webProfileDir,
    entryScript: cliEntry,
  })
  assert.equal(viaEntry?.kind, 'cli')
  assert.equal(viaEntry?.cliEntry, cliEntry)

  // 3. Desktop bundled CLI shim (electron: true + entryScript === bundledCli).
  const desktopRuntime = join(root, 'DSH.app', 'Contents', 'MacOS', 'DSH')
  const bundledCliEntry = join(root, 'DSH.app', 'Contents', 'Resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  await mkdir(join(desktopRuntime, '..'), { recursive: true })
  await mkdir(join(bundledCliEntry, '..'), { recursive: true })
  await writeFile(desktopRuntime, '')
  await writeFile(bundledCliEntry, '')
  const viaBundled = await identifyApplication(
    { runtime: desktopRuntime, electron: true, script: bridgeScript, dshHome },
    webProfileDir,
    '1.0.3',
    {
      name: 'web',
      dir: webProfileDir,
      home: dshHome,
      installAnchor: cliAnchor,
      entryScript: bundledCliEntry,
      platform: 'darwin',
    },
  )
  assert.equal(viaBundled?.kind, 'cli')
  assert.equal(viaBundled?.cliEntry, bundledCliEntry)
  assert.equal(viaBundled?.launcher.electron, true)

  // 4. Reject non-web profiles, reserved desktop profile, outside directories, and bare test runners.
  assert.equal(await identifyApplication(launcher, headlessProfileDir, '1.0.3', {
    name: 'headless',
    dir: headlessProfileDir,
    installAnchor: cliAnchor,
    startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
  }), undefined)
  assert.equal(await identifyApplication(launcher, desktopProfileDir, '1.0.3', {
    name: 'desktop',
    dir: desktopProfileDir,
    installAnchor: cliAnchor,
    hasWebApp: true,
  }), undefined)
  assert.equal(await identifyApplication(launcher, outsideProfileDir, '1.0.3', {
    name: 'outside-web',
    dir: outsideProfileDir,
    installAnchor: cliAnchor,
    hasWebApp: true,
  }), undefined)
  const bareRunner = join(root, 'test-runner.js')
  await writeFile(bareRunner, '')
  assert.equal(await identifyApplication(launcher, webProfileDir, '1.0.3', {
    name: 'web',
    dir: webProfileDir,
    entryScript: bareRunner,
    hasWebApp: true,
  }), undefined)
})

test('CLI registrations persist, validate, prune, check siblings, and build headless launch specs', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'acp-cli-store-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const nodeBin = join(root, 'nvm', 'bin', 'node')
  const cliEntry = join(root, 'cli', 'lib', 'bin.js')
  const bridgeScript = join(root, 'bridge', 'stdio.js')
  const dshHome = join(root, 'dsh')
  const webDir = join(dshHome, 'profiles', 'web')
  const workDir = join(dshHome, 'profiles', 'work')
  for (const dir of [join(nodeBin, '..'), join(cliEntry, '..'), join(bridgeScript, '..'), webDir, workDir]) {
    await mkdir(dir, { recursive: true })
  }
  await writeFile(nodeBin, '')
  await writeFile(cliEntry, '')
  await writeFile(bridgeScript, '')

  const bridgeHome = join(root, 'bridge-home')
  const webApp: Application = {
    id: applicationId(nodeBin, dshHome, webDir),
    kind: 'cli',
    bundleId: '@deepseek-ai/dsh',
    name: 'DSH CLI',
    version: '0.2.3-alpha.4',
    bridgeVersion: '1.0.3',
    dshHome,
    profileDirectory: webDir,
    profile: 'web',
    background: false, // Even if false on disk, parseApplication normalizes CLI background to true.
    registeredAt: '2026-12-11T00:00:00Z',
    launcher: { runtime: nodeBin, electron: false, script: bridgeScript, dshHome },
    cliEntry,
  }
  const workApp: Application = {
    ...webApp,
    id: applicationId(nodeBin, dshHome, workDir),
    profileDirectory: workDir,
    profile: 'work',
  }

  assert.equal(parseApplication({ ...webApp, cliEntry: undefined }), undefined)
  assert.equal(parseApplication({ ...webApp, profile: 'desktop' }), undefined)
  assert.equal(parseApplication(webApp)?.background, true)

  await registerApplication(bridgeHome, webApp)
  await registerApplication(bridgeHome, workApp)
  const loaded = await applications(bridgeHome)
  assert.deepEqual(loaded.map(a => a.id).sort(), [webApp.id, workApp.id].sort())

  // Sibling CLI profiles sharing the same node runtime are still sent to runningProcesses.
  const checkedIds: string[] = []
  const detected = await detectApplications(bridgeHome, {
    currentAppId: webApp.id,
    liveRecords: [{
      instance_id: 'cli-web',
      pid: process.pid,
      started_at: '2026-12-11T00:00:00Z',
      v: 1,
      protocol: 'meshcall',
      router_url: 'ws://127.0.0.1:1',
      http_url: 'http://127.0.0.1:2',
      token: 'mk_client_' + '0'.repeat(32),
      services: ['aap.v1.Agents'],
      aap_protocol_version: '0.1',
      bridge_version: '1.0.3',
      profile_directory: webDir,
      application: webApp,
      launcher: webApp.launcher,
    }],
    runningProcesses: async pending => {
      checkedIds.push(...pending.map(a => a.id))
      return []
    },
  })
  assert.deepEqual(checkedIds, [workApp.id])
  assert.equal(detected.detection.results.find(r => r.id === webApp.id)?.ok, true)

  // Missing cliEntry prunes CLI registration.
  await rm(cliEntry)
  assert.deepEqual(await applications(bridgeHome), [])
  const afterMissingCli = await detectApplications(bridgeHome, { runningProcesses: async () => [] })
  assert.equal(afterMissingCli.detection.pruned, 2)

  // applicationLaunch builds pure Node CLI command and preserves Windows Path casing.
  const darwinLaunch = applicationLaunch(webApp, 'darwin', { PATH: '/usr/bin', DSH_AGENT_BRIDGE_PORT: '19000' })!
  assert.equal(darwinLaunch.name, 'DSH CLI (web)')
  assert.equal(darwinLaunch.command, nodeBin)
  assert.deepEqual(darwinLaunch.args, [cliEntry, '--profile', 'web', '--no-open'])
  assert.equal(darwinLaunch.waitForExit, false)
  assert.equal(darwinLaunch.windowsHide, true)
  assert.equal(darwinLaunch.killOnFailure, true)
  assert.equal(darwinLaunch.cwd, webDir)
  assert.equal(darwinLaunch.environment?.DSH_HOME, dshHome)
  assert.equal(darwinLaunch.environment?.DSH_AGENT_BRIDGE_PORT, '19000')
  assert.equal(darwinLaunch.environment?.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(darwinLaunch.environment?.PATH, `${join(nodeBin, '..')}:/usr/bin`)

  const winCli: Application = {
    ...webApp,
    cliEntry: 'C:\\Users\\Alice\\npm\\@deepseek-ai\\dsh\\lib\\bin.js',
    launcher: { ...webApp.launcher, runtime: 'C:\\nvm4w\\nodejs\\node.exe' },
  }
  const winLaunch = applicationLaunch(winCli, 'win32', { Path: 'C:\\Windows\\System32' })!
  assert.equal(winLaunch.environment?.PATH, undefined)
  assert.equal(winLaunch.environment?.Path, 'C:\\nvm4w\\nodejs;C:\\Windows\\System32')

  const bundledLaunch = applicationLaunch({
    ...webApp,
    launcher: { ...webApp.launcher, runtime: '/Applications/DSH.app/Contents/MacOS/DSH', electron: true },
  }, 'darwin', { PATH: '/usr/bin' })!
  assert.deepEqual(bundledLaunch.args, ['--expose-internals', cliEntry, '--profile', 'web', '--no-open'])
  assert.equal(bundledLaunch.environment?.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(bundledLaunch.environment?.PATH, undefined)

  // Custom cliWeb host and fixed/random port append flags while always keeping --no-open.
  const customLaunch = applicationLaunch(webApp, 'darwin', { PATH: '/usr/bin' }, { host: '10.0.0.7', port: 8080 })!
  assert.deepEqual(customLaunch.args, [cliEntry, '--profile', 'web', '--no-open', '--host', '10.0.0.7', '--port', '8080'])
  const portOnlyLaunch = applicationLaunch(webApp, 'darwin', { PATH: '/usr/bin' }, { port: 9090 })!
  assert.deepEqual(portOnlyLaunch.args, [cliEntry, '--profile', 'web', '--no-open', '--port', '9090'])
  const zeroPortLaunch = applicationLaunch(webApp, 'darwin', { PATH: '/usr/bin' }, { port: 0 })!
  assert.deepEqual(zeroPortLaunch.args, [cliEntry, '--profile', 'web', '--no-open', '--port', '0'])
  const invalidIgnored = applicationLaunch(webApp, 'darwin', { PATH: '/usr/bin' }, { host: '0.0.0.0', port: 80 })!
  assert.deepEqual(invalidIgnored.args, [cliEntry, '--profile', 'web', '--no-open'])

  // Custom cliWeb launch command takes highest priority over host, port, and default args.
  const commandOverride = applicationLaunch(
    { ...webApp, launcher: { ...webApp.launcher, electron: true } },
    'darwin',
    { PATH: '/usr/bin', DSH_AGENT_BRIDGE_PORT: '19000' },
    { host: '10.0.0.7', port: 8080, command: '  dsh --profile work --no-open --port 4000  ' },
  )!
  assert.equal(commandOverride.command, 'dsh --profile work --no-open --port 4000')
  assert.deepEqual(commandOverride.args, [])
  assert.equal(commandOverride.shell, true)
  assert.equal(commandOverride.waitForExit, false)
  assert.equal(commandOverride.windowsHide, true)
  assert.equal(commandOverride.killOnFailure, true)
  assert.equal(commandOverride.cwd, webDir)
  assert.equal(commandOverride.environment?.DSH_HOME, dshHome)
  assert.equal(commandOverride.environment?.DSH_AGENT_BRIDGE_PORT, '19000')
  assert.equal(commandOverride.environment?.ELECTRON_RUN_AS_NODE, undefined)

  const winCmdOverride = applicationLaunch(
    winCli,
    'win32',
    { Path: 'C:\\Windows\\System32' },
    { host: '127.0.0.1', port: 3080, command: 'dsh --profile work --no-open' },
  )!
  assert.equal(winCmdOverride.command, 'dsh --profile work --no-open')
  assert.deepEqual(winCmdOverride.args, [])
  assert.equal(winCmdOverride.shell, true)
  assert.equal(winCmdOverride.environment?.Path, 'C:\\nvm4w\\nodejs;C:\\Windows\\System32')

  // Removing or pruning CLI registrations reconciles startup.cliWeb.
  await writeFile(cliEntry, '')
  await registerApplication(bridgeHome, webApp)
  await registerApplication(bridgeHome, workApp)
  await writeStartup(bridgeHome, {
    ...DEFAULT_STARTUP,
    defaultApp: webApp.id,
    cliWeb: {
      [webApp.id]: { host: '127.0.0.1', port: 8080 },
      [workApp.id]: { port: 9090 },
    },
  })
  await removeApplication(bridgeHome, webApp.id)
  assert.deepEqual((await readStartup(bridgeHome)).cliWeb, { [workApp.id]: { port: 9090 } })

  await rm(cliEntry)
  await detectApplications(bridgeHome, { runningProcesses: async () => [] })
  assert.equal((await readStartup(bridgeHome)).cliWeb, undefined)
})

test('CLI process matching recognizes auto-started and manual CLI Web UI while excluding unrelated Node scripts', () => {
  assert.equal(extractDshCliProfile(['--profile', 'web', '--no-open', '--port', '0']), 'web')
  assert.equal(extractDshCliProfile(['web']), 'web')
  assert.equal(extractDshCliProfile(['web', '--port', '8080']), 'web')
  assert.equal(extractDshCliProfile(['--profile=work', '--no-open']), 'work')
  assert.equal(extractDshCliProfile(['--patch', './overlay.yml', '--profile', 'work', '--no-open']), 'work')
  assert.equal(extractDshCliProfile(['plugin', '--profile', 'web', 'add', 'pkg']), undefined)
  assert.equal(extractDshCliProfile(['web', '--help']), undefined)
  assert.equal(extractDshCliProfile(['--profile', 'web', '-h']), undefined)
  assert.equal(extractDshCliProfile(['web', '--dump-config']), undefined)
  assert.equal(extractDshCliProfile(['--dump-config', 'web']), undefined)
  assert.equal(extractDshCliProfile(['-V']), undefined)
  assert.equal(extractDshCliProfile(['--profile', 'desktop']), undefined)

  const unixCli: Application = {
    id: applicationId('/Users/a b/.nvm/node', '/Users/a b/.dsh', '/Users/a b/.dsh/profiles/web'),
    kind: 'cli',
    bundleId: '@deepseek-ai/dsh',
    name: 'DSH CLI',
    version: '0.2.3-alpha.4',
    bridgeVersion: '1.0.3',
    dshHome: '/Users/a b/.dsh',
    profileDirectory: '/Users/a b/.dsh/profiles/web',
    profile: 'web',
    background: true,
    registeredAt: '2026-12-11T00:00:00Z',
    launcher: { runtime: '/Users/a b/.nvm/node', electron: false, script: '/s/stdio.js', dshHome: '/Users/a b/.dsh' },
    cliEntry: '/Users/a b/.nvm/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
  }
  const winCli: Application = {
    ...unixCli,
    launcher: { ...unixCli.launcher, runtime: 'C:\\Program Files\\nodejs\\node.exe' },
    cliEntry: 'C:\\Users\\Alice Smith\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js',
  }

  for (const row of [
    { pid: 101, command: `${unixCli.launcher.runtime} ${unixCli.cliEntry} --profile web --no-open --port 0` },
    { pid: 102, command: `node /Users/xipian/.nvm/bin/dsh web --port 3080` },
    { pid: 103, command: `${unixCli.launcher.runtime} --no-warnings -r tsx/esm "${unixCli.cliEntry}" --profile=web` },
  ]) {
    assert.deepEqual(applicationsInProcesses([unixCli], [row], 999).map(a => a.profile), ['web'], row.command)
  }

  assert.deepEqual(applicationsInProcesses([winCli], [
    { pid: 201, executablePath: 'c:\\program files\\nodejs\\node.exe', command: `"C:\\Program Files\\nodejs\\node.exe" "${winCli.cliEntry}" --profile web --no-open --port 0` },
  ], 999).map(a => a.profile), ['web'])

  for (const row of [
    { pid: 301, command: `${unixCli.launcher.runtime}` },
    { pid: 302, command: `${unixCli.launcher.runtime} -e "setTimeout(() => {}, 9999)" --profile web` },
    { pid: 303, command: `${unixCli.launcher.runtime} /other/stdio.js --home /h` },
    { pid: 304, command: `node /Users/xipian/.nvm/bin/dsh plugin --profile web add foo` },
    { pid: 305, command: `node /Users/xipian/.nvm/bin/dsh web --help` },
    { pid: 306, command: `node /Users/xipian/.nvm/bin/dsh web --dump-config` },
    { pid: 307, command: `${unixCli.launcher.runtime} ${unixCli.cliEntry} --profile other --no-open --port 0` },
    { pid: 308, command: `node /Users/xipian/.nvm/bin/dsh headless "hi"` },
  ]) {
    assert.deepEqual(applicationsInProcesses([unixCli], [row], 999), [], row.command)
  }
})
