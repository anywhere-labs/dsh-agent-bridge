import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { detectDesktop } from '../../src/desktop/detect.js'
import { desktopLaunchUrl, V2_DESKTOP_PROTOCOL, V3_DESKTOP_PROTOCOL } from '../../src/desktop/launch.js'
import { localRuntimePath } from '../../src/desktop/local-runtime.js'
import { clearWindowsDesktopCache, isDesktopRunning, matchesDesktopProcess, parseWindowsProcesses } from '../../src/desktop/process.js'

async function writeRuntimeRecord(home: string, desktop: Record<string, unknown>): Promise<void> {
  const file = localRuntimePath(home)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ version: 2, connectorIds: [], legacyMachineMigrated: true, desktop }))
}

test('matchesDesktopProcess enforces main process vs helper, backend, and connector children', () => {
  const packaged = { executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere', launchArgs: [], packaged: true }
  assert.equal(matchesDesktopProcess(packaged, {
    executablePath: packaged.executablePath,
    commandLine: `${packaged.executablePath} --some-flag`,
  }, 'darwin'), true)
  assert.equal(matchesDesktopProcess(packaged, {
    executablePath: packaged.executablePath,
    commandLine: `${packaged.executablePath} --type=renderer`,
  }, 'darwin'), false)
  assert.equal(matchesDesktopProcess(packaged, {
    executablePath: `${packaged.executablePath}-helper`,
    commandLine: `${packaged.executablePath}-helper`,
  }, 'darwin'), false)
  assert.equal(matchesDesktopProcess(packaged, {
    executablePath: packaged.executablePath,
    commandLine: `${packaged.executablePath} /Applications/Agents Anywhere.app/Contents/Resources/app/backend/index.js payload`,
  }, 'darwin'), false)
  assert.equal(matchesDesktopProcess(packaged, {
    executablePath: packaged.executablePath,
    commandLine: `${packaged.executablePath} /Applications/Agents Anywhere.app/Contents/Resources/connector/desktop-entry.mjs serve --rpc --shutdown-on-stdin-close`,
  }, 'darwin'), false)

  const dev = { executablePath: '/usr/bin/electron', launchArgs: ['/repo/desktop-v3'], packaged: false }
  assert.equal(matchesDesktopProcess(dev, {
    executablePath: dev.executablePath,
    commandLine: '/usr/bin/electron /repo/desktop-v3',
  }, 'linux'), true)
  assert.equal(matchesDesktopProcess(dev, {
    executablePath: dev.executablePath,
    commandLine: '/usr/bin/electron .',
  }, 'linux'), false)
  assert.equal(matchesDesktopProcess(dev, {
    executablePath: dev.executablePath,
    commandLine: '/usr/bin/electron /repo/other-app',
  }, 'linux'), false)
  assert.equal(matchesDesktopProcess(dev, {
    executablePath: dev.executablePath,
    commandLine: '/usr/bin/electron /repo/desktop-v3 --type=gpu-process',
  }, 'linux'), false)

  const localDev = {
    executablePath: '/repo/desktop-v3/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
    launchArgs: ['/repo/desktop-v3'],
    packaged: false,
  }
  assert.equal(matchesDesktopProcess(localDev, {
    executablePath: localDev.executablePath,
    commandLine: `${localDev.executablePath} .`,
  }, 'darwin'), true)
  assert.equal(matchesDesktopProcess(localDev, {
    executablePath: localDev.executablePath,
    commandLine: `${localDev.executablePath} . --type=renderer`,
  }, 'darwin'), false)
  assert.equal(matchesDesktopProcess(localDev, {
    executablePath: localDev.executablePath,
    commandLine: `${localDev.executablePath} /repo/connector/connector.js`,
  }, 'darwin'), false)

  assert.equal(matchesDesktopProcess({
    executablePath: 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe',
    launchArgs: [],
    packaged: true,
  }, {
    executablePath: 'c:\\program files\\agents anywhere\\agents anywhere.exe',
    commandLine: '"C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe"',
  }, 'win32'), true)

  assert.equal(matchesDesktopProcess({
    executablePath: 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe',
    launchArgs: [],
    packaged: true,
  }, {
    executablePath: 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe',
    commandLine: '"C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe" --no-rate-limit --database=C:\\Crashpad --initial-client-data=0x1,0x2',
  }, 'win32'), false)

  assert.equal(matchesDesktopProcess({
    executablePath: '/home/user/Agents Anywhere.AppImage',
    launchArgs: [],
    packaged: true,
  }, {
    executablePath: '/tmp/.mount_agents/AppRun',
    appImagePath: '/home/user/Agents Anywhere.AppImage',
    appDir: '/tmp/.mount_agents',
    commandLine: '/tmp/.mount_agents/AppRun',
  }, 'linux'), true)
  assert.equal(matchesDesktopProcess({
    executablePath: '/home/user/Agents Anywhere.AppImage',
    launchArgs: [],
    packaged: true,
  }, {
    executablePath: '/tmp/.mount_agents/AppRun',
    appImagePath: '/home/user/Agents Anywhere.AppImage',
    appDir: '/tmp/.mount_agents',
    electronRunAsNode: true,
    commandLine: '/tmp/.mount_agents/AppRun /app/backend/index.js',
  }, 'linux'), false)
})

test('parseWindowsProcesses handles empty output and valid CIM JSON', () => {
  const exe = 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe'
  assert.deepEqual(parseWindowsProcesses(''), [])
  assert.deepEqual(parseWindowsProcesses('\uFEFF\r\n'), [])
  assert.deepEqual(parseWindowsProcesses(`\uFEFF${JSON.stringify({ ExecutablePath: exe, CommandLine: `"${exe}"` })}\r\n`), [
    { executablePath: exe, commandLine: `"${exe}"` },
  ])
  assert.throws(() => parseWindowsProcesses('Get-CimInstance : Access denied'), SyntaxError)
})

test('detectDesktop validates connector-runtime.json records, yields only when running, and infers v3/v2 schemes', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-bridge-desktop-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  // Missing connector-runtime.json -> absent
  const missingRecord = await detectDesktop(home, process.platform, async () => false)
  assert.equal(missingRecord.status, 'absent')

  // Missing executable on disk -> absent (ENOENT)
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: join(home, 'non-existent-desktop'),
    launchArgs: [],
    packaged: true,
  })
  const missingExe = await detectDesktop(home, process.platform, async () => true)
  assert.equal(missingExe.status, 'absent')

  // Stopped dev record -> absent
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: process.execPath,
    launchArgs: [home],
    packaged: false,
    appPath: home,
  })
  const devStopped = await detectDesktop(home, process.platform, async () => false)
  assert.equal(devStopped.status, 'absent')
  assert.match(devStopped.message, /未运行/u)

  // Stopped packaged record -> absent (installation alone must NOT hand off plugin)
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: process.execPath,
    launchArgs: [],
    packaged: true,
  })
  const packagedStopped = await detectDesktop(home, process.platform, async () => false)
  assert.equal(packagedStopped.status, 'absent')
  assert.match(packagedStopped.message, /未运行/u)

  // Running v3 dev (`desktop-v3`) -> running with V3_DESKTOP_PROTOCOL
  const v3DevDir = join(home, 'desktop-v3')
  await mkdir(v3DevDir, { recursive: true })
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: process.execPath,
    launchArgs: [v3DevDir],
    packaged: false,
    appPath: v3DevDir,
  })
  const v3DevRunning = await detectDesktop(home, process.platform, async () => true)
  assert.equal(v3DevRunning.status, 'running')
  if (v3DevRunning.status === 'running') {
    assert.equal(v3DevRunning.scheme, V3_DESKTOP_PROTOCOL)
  }

  // Running v3 packaged (`Agents Anywhere.app` / `agents-anywhere`) -> running with V3_DESKTOP_PROTOCOL
  const v3PackagedExe = process.platform === 'darwin'
    ? join(home, 'Applications', 'Agents Anywhere.app', 'Contents', 'MacOS', 'Agents Anywhere')
    : join(home, 'bin', 'agents-anywhere')
  await mkdir(dirname(v3PackagedExe), { recursive: true })
  await writeFile(v3PackagedExe, '#!/bin/sh\n')
  if (process.platform !== 'win32') await chmod(v3PackagedExe, 0o755)
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: v3PackagedExe,
    launchArgs: [],
    packaged: true,
  })
  const v3PackagedRunning = await detectDesktop(home, process.platform, async () => true)
  assert.equal(v3PackagedRunning.status, 'running')
  if (v3PackagedRunning.status === 'running') {
    assert.equal(v3PackagedRunning.scheme, V3_DESKTOP_PROTOCOL)
  }

  // Linux packaged `agents-anywhere` must still match V3_DESKTOP_PROTOCOL even with trailing newline or extra launchArgs.
  if (process.platform !== 'win32') {
    const linuxBin = join(home, 'linux-bin', 'agents-anywhere')
    await mkdir(dirname(linuxBin), { recursive: true })
    await writeFile(linuxBin, '#!/bin/sh\n')
    await chmod(linuxBin, 0o755)
    for (const args of [[], ['--profile', 'default']]) {
      await writeRuntimeRecord(home, {
        platform: 'linux',
        executablePath: linuxBin,
        launchArgs: args,
        packaged: true,
      })
      const linuxRunning = await detectDesktop(home, 'linux', async () => true)
      assert.equal(linuxRunning.status, 'running')
      if (linuxRunning.status === 'running') {
        assert.equal(linuxRunning.scheme, V3_DESKTOP_PROTOCOL)
      }
    }
  }

  // Running v2 (`desktop-workbench`) -> running with V2_DESKTOP_PROTOCOL
  const v2DevDir = join(home, 'desktop-workbench')
  await mkdir(v2DevDir, { recursive: true })
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: process.execPath,
    launchArgs: [v2DevDir],
    packaged: false,
    appPath: v2DevDir,
  })
  const v2Running = await detectDesktop(home, process.platform, async () => true)
  assert.equal(v2Running.status, 'running')
  if (v2Running.status === 'running') {
    assert.equal(v2Running.scheme, V2_DESKTOP_PROTOCOL)
  }

  // Process query failure -> error
  const queryError = await detectDesktop(home, process.platform, async () => {
    throw new Error('ps failed')
  })
  assert.equal(queryError.status, 'error')
  assert.match(queryError.message, /进程查询权限/u)

  // Invalid record fields -> error
  await writeRuntimeRecord(home, { platform: 'other-os', executablePath: process.execPath })
  assert.equal((await detectDesktop(home, process.platform)).status, 'error')
  await writeRuntimeRecord(home, { platform: process.platform, executablePath: 'relative/path' })
  assert.equal((await detectDesktop(home, process.platform)).status, 'error')
  await writeRuntimeRecord(home, { platform: process.platform, executablePath: process.execPath, launchArgs: [''] })
  assert.equal((await detectDesktop(home, process.platform)).status, 'error')
  await writeRuntimeRecord(home, { platform: process.platform, executablePath: process.execPath, packaged: 'yes' })
  assert.equal((await detectDesktop(home, process.platform)).status, 'error')
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: process.execPath,
    packaged: false,
    appPath: home,
    launchArgs: ['/wrong/path'],
  })
  assert.equal((await detectDesktop(home, process.platform)).status, 'error')
})

test('stopped packaged Desktop record returns absent with real OS process inspection', { timeout: 12_000 }, async (t) => {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    t.skip('process inspection is not supported on this platform')
    return
  }
  const home = await mkdtemp(join(tmpdir(), 'dsh-bridge-desktop-stopped-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const executablePath = join(home, `aa-desktop-stopped-${process.pid}-${Date.now()}${process.platform === 'win32' ? '.exe' : ''}`)
  await writeFile(executablePath, '', { mode: 0o755 })
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath,
    packaged: true,
  })
  const detected = await detectDesktop(home)
  assert.equal(detected.status, 'absent', detected.message)
})

test('recorded Desktop transitions absent -> running -> absent with real OS process lifecycle', { timeout: 12_000 }, async (t) => {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    t.skip('process inspection is not supported on this platform')
    return
  }
  const home = await mkdtemp(join(tmpdir(), 'dsh-bridge-desktop-live-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const appDir = join(home, 'desktop-v3')
  await mkdir(appDir, { recursive: true })
  const marker = `aa-desktop-test-${process.pid}-${Date.now()}`
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: process.execPath,
    appPath: appDir,
    packaged: false,
    launchArgs: [appDir, marker],
  })
  assert.equal((await detectDesktop(home)).status, 'absent')

  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', appDir, marker], { stdio: 'ignore' })
  const ended = once(child, 'exit')
  try {
    await once(child, 'spawn')
    const running = await detectDesktop(home)
    assert.equal(running.status, 'running')
    if (running.status === 'running') {
      assert.equal(running.scheme, V3_DESKTOP_PROTOCOL)
    }
  } finally {
    child.kill()
    await ended
  }
  assert.equal((await detectDesktop(home)).status, 'absent')
})

test('desktopLaunchUrl builds valid URLs for both v3 and v2 protocols', () => {
  assert.equal(desktopLaunchUrl(V3_DESKTOP_PROTOCOL), 'dev.agentsanywhere.desktop.v3://')
  assert.equal(
    desktopLaunchUrl(V2_DESKTOP_PROTOCOL, 'flow_123'),
    'agents-anywhere-desktop://onboarding?source=dsh-plugin&flowId=flow_123',
  )
})

test('isDesktopRunning on win32 uses bounded verified-PID tasklist fast-path and re-verifies on TTL expiry or PID change', async (t) => {
  clearWindowsDesktopCache()
  t.after(() => clearWindowsDesktopCache())

  const exe = 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe'
  const target = { executablePath: exe, launchArgs: [], packaged: true }
  const encodeRows = (value: unknown) => `${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}\r\n`

  let nowMs = 1_000_000
  let tasklistCsv = '"System","4"\r\n"Agents Anywhere.exe","500"\r\n'
  let psResponse = encodeRows([{ ProcessId: 500, ExecutablePath: exe, CommandLine: `"${exe}"` }])
  let psCalls = 0
  const deps = {
    env: {},
    now: () => nowMs,
    tasklist: async () => ({ code: 0, stdout: tasklistCsv, stderr: '' }),
    powershell: async () => {
      psCalls++
      return { code: 0, stdout: psResponse, stderr: '' }
    },
  }

  // 1. First poll invokes PowerShell once and caches verified PID 500.
  assert.equal(await isDesktopRunning(target, 'win32', deps), true)
  assert.equal(psCalls, 1)

  // 2. Subsequent polls within 30s reuse tasklist verification without spawning PowerShell.
  nowMs += 10_000
  assert.equal(await isDesktopRunning(target, 'win32', deps), true)
  assert.equal(psCalls, 1)

  // 3. After 30s TTL expiry, PowerShell re-verifies once.
  nowMs += 25_000
  assert.equal(await isDesktopRunning(target, 'win32', deps), true)
  assert.equal(psCalls, 2)

  // 4. Different PID matching image name (e.g. Crashpad orphan) bypasses cache -> PowerShell filters it out.
  tasklistCsv = '"Agents Anywhere.exe","600"\r\n'
  psResponse = encodeRows([{ ProcessId: 600, ExecutablePath: exe, CommandLine: `"${exe}" --no-rate-limit --database=C:\\Crashpad --initial-client-data=1` }])
  assert.equal(await isDesktopRunning(target, 'win32', deps), false)
  assert.equal(psCalls, 3)

  // 5. Disappeared image returns false via tasklist without touching PowerShell.
  tasklistCsv = '"System","4"\r\n'
  assert.equal(await isDesktopRunning(target, 'win32', deps), false)
  assert.equal(psCalls, 3)
})
