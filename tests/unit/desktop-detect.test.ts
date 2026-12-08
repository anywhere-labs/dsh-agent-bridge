import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  detectDesktop,
  detectRecordedDesktop,
  findInstalledDesktop,
  installedDesktopCandidates,
  isIgnoredDesktopBundlePath,
  parseLinuxDesktopExec,
  parseMacMdfindApps,
  parseWindowsInstalledPaths,
} from '../../src/desktop/detect.js'
import { desktopLaunchUrl, V2_DESKTOP_PROTOCOL, V3_DESKTOP_PROTOCOL } from '../../src/desktop/launch.js'
import { localRuntimePath } from '../../src/desktop/local-runtime.js'
import {
  matchDesktopV3Candidate,
  matchesDesktopProcess,
  parseWindowsProcesses,
} from '../../src/desktop/process.js'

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

  const dev = { executablePath: '/usr/bin/electron', launchArgs: ['/repo/desktop-workbench'], packaged: false }
  assert.equal(matchesDesktopProcess(dev, {
    executablePath: dev.executablePath,
    commandLine: '/usr/bin/electron /repo/desktop-workbench',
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
    commandLine: '/usr/bin/electron /repo/desktop-workbench --type=gpu-process',
  }, 'linux'), false)

  assert.equal(matchesDesktopProcess({
    executablePath: 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe',
    launchArgs: [],
    packaged: true,
  }, {
    executablePath: 'c:\\program files\\agents anywhere\\agents anywhere.exe',
    commandLine: '"C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe"',
  }, 'win32'), true)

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

test('matchDesktopV3Candidate matches packaged and dev v3 Desktop across platforms while excluding connector subprocesses', () => {
  // macOS packaged & dev
  assert.deepEqual(matchDesktopV3Candidate({
    commandLine: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
  }, 'darwin'), {
    executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
    launchArgs: [],
    packaged: true,
  })
  assert.deepEqual(matchDesktopV3Candidate({
    commandLine: '/repo/desktop-v3/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .',
  }, 'darwin'), {
    executablePath: '/repo/desktop-v3/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
    launchArgs: ['/repo/desktop-v3'],
    packaged: false,
  })
  assert.equal(matchDesktopV3Candidate({
    commandLine: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere /Applications/Agents Anywhere.app/Contents/Resources/connector/desktop-entry.mjs serve --rpc --shutdown-on-stdin-close',
  }, 'darwin'), null)
  assert.equal(matchDesktopV3Candidate({
    commandLine: '/repo/desktop-v3/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /repo/connector/connector.js',
  }, 'darwin'), null)
  assert.equal(matchDesktopV3Candidate({
    commandLine: '/Applications/Agents Anywhere.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=renderer',
  }, 'darwin'), null)

  // Windows packaged & dev
  assert.deepEqual(matchDesktopV3Candidate({
    executablePath: 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe',
    commandLine: '"C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe"',
  }, 'win32'), {
    executablePath: 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe',
    launchArgs: [],
    packaged: true,
  })
  assert.deepEqual(matchDesktopV3Candidate({
    executablePath: 'C:\\repo\\desktop-v3\\node_modules\\electron\\dist\\electron.exe',
    commandLine: '"C:\\repo\\desktop-v3\\node_modules\\electron\\dist\\electron.exe" .',
  }, 'win32'), {
    executablePath: 'C:\\repo\\desktop-v3\\node_modules\\electron\\dist\\electron.exe',
    launchArgs: ['C:\\repo\\desktop-v3'],
    packaged: false,
  })
  assert.equal(matchDesktopV3Candidate({
    executablePath: 'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe',
    commandLine: '"C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe" C:\\Program Files\\Agents Anywhere\\resources\\connector\\desktop-entry.mjs serve --rpc',
  }, 'win32'), null)

  // Linux AppImage, binary, dev, and ELECTRON_RUN_AS_NODE exclusion
  assert.deepEqual(matchDesktopV3Candidate({
    executablePath: '/tmp/.mount_AA/AppRun',
    appImagePath: '/home/u/AgentsAnywhere-3.0.0-beta.1-linux-x86_64.AppImage',
    appDir: '/tmp/.mount_AA',
    commandLine: '/tmp/.mount_AA/AppRun',
  }, 'linux'), {
    executablePath: '/home/u/AgentsAnywhere-3.0.0-beta.1-linux-x86_64.AppImage',
    launchArgs: [],
    packaged: true,
  })
  assert.equal(matchDesktopV3Candidate({
    executablePath: '/repo/desktop-v3/node_modules/electron/dist/electron',
    electronRunAsNode: true,
    commandLine: '/repo/desktop-v3/node_modules/electron/dist/electron',
  }, 'linux'), null)
})

test('detectDesktop prefers live v3 process over stopped v2 record and surfaces record/query errors', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-bridge-desktop-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: process.execPath,
    launchArgs: [home],
    packaged: false,
    appPath: home,
  })

  // Unpackaged dev record stopped -> absent (when no standard packaged install exists)
  const absent = await detectDesktop(home, process.platform, {
    findV3: async () => null,
    findInstalled: async () => null,
    isRecordedRunning: async () => false,
  })
  assert.equal(absent.status, 'absent')

  // Stopped packaged install found on disk -> installed
  const installed = await detectDesktop(home, process.platform, {
    findV3: async () => null,
    findInstalled: async () => ({
      executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
      launchArgs: [],
      packaged: true,
      scheme: V3_DESKTOP_PROTOCOL,
    }),
    isRecordedRunning: async () => false,
  })
  assert.equal(installed.status, 'installed')
  if (installed.status === 'installed') {
    assert.equal(installed.scheme, V3_DESKTOP_PROTOCOL)
  }

  // Live v3 overrides both stopped dev record and stopped packaged install -> running with v3 scheme
  const v3Running = await detectDesktop(home, process.platform, {
    findV3: async () => ({
      executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
      launchArgs: [],
      packaged: true,
    }),
    findInstalled: async () => ({
      executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
      launchArgs: [],
      packaged: true,
      scheme: V3_DESKTOP_PROTOCOL,
    }),
    isRecordedRunning: async () => false,
  })
  assert.equal(v3Running.status, 'running')
  if (v3Running.status === 'running') {
    assert.equal(v3Running.scheme, V3_DESKTOP_PROTOCOL)
  }

  // Recorded v2 live -> running with v2 scheme
  const v2Running = await detectDesktop(home, process.platform, {
    findV3: async () => null,
    findInstalled: async () => null,
    isRecordedRunning: async () => true,
  })
  assert.equal(v2Running.status, 'running')
  if (v2Running.status === 'running') {
    assert.equal(v2Running.scheme, V2_DESKTOP_PROTOCOL)
  }

  // Process query failure on recorded install -> error
  const queryError = await detectRecordedDesktop(home, process.platform, async () => {
    throw new Error('ps failed')
  })
  assert.equal(queryError.status, 'error')
  assert.match(queryError.message, /进程查询权限/u)

  // findV3 query failure -> must surface `error` instead of falling back to `installed`
  const findV3Error = await detectDesktop(home, process.platform, {
    findV3: async () => { throw new Error('ps failed') },
    findInstalled: async () => ({
      executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
      launchArgs: [],
      packaged: true,
      scheme: V3_DESKTOP_PROTOCOL,
    }),
    isRecordedRunning: async () => false,
  })
  assert.equal(findV3Error.status, 'error')
  assert.match(findV3Error.message, /进程查询权限/u)

  // Stopped packaged record -> installed
  await writeRuntimeRecord(home, {
    platform: process.platform,
    executablePath: process.execPath,
    launchArgs: [],
    packaged: true,
  })
  const packagedStopped = await detectRecordedDesktop(home, process.platform, async () => false)
  assert.equal(packagedStopped.status, 'installed')
})

test('OS-wide installation parsers extract valid paths and filter build/trash directories', () => {
  assert.equal(isIgnoredDesktopBundlePath('/Users/alice/.Trash/Agents Anywhere.app'), true)
  assert.equal(isIgnoredDesktopBundlePath('/repo/desktop-v3/release/mac-arm64/Agents Anywhere.app'), true)
  assert.equal(isIgnoredDesktopBundlePath('/Users/alice/MyApps/Agents Anywhere.app'), false)

  assert.deepEqual(
    parseMacMdfindApps([
      '/Users/alice/.Trash/Agents Anywhere.app',
      '/repo/desktop-v3/dist/Agents Anywhere.app',
      '/Applications/Agents Anywhere.app',
      '/Users/alice/Apps/Agents Anywhere.app',
      '/Applications/Agents Anywhere.app',
    ].join('\n')),
    [
      {
        executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
        launchArgs: [],
        packaged: true,
        scheme: V3_DESKTOP_PROTOCOL,
      },
      {
        executablePath: '/Users/alice/Apps/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
        launchArgs: [],
        packaged: true,
        scheme: V3_DESKTOP_PROTOCOL,
      },
    ],
  )

  assert.deepEqual(
    parseWindowsInstalledPaths(JSON.stringify([
      '"D:\\Custom\\Agents Anywhere\\Agents Anywhere.exe" "%1"',
      'D:\\Custom\\Agents Anywhere\\Agents Anywhere.exe,0',
      'C:\\Program Files\\OtherApp\\other.exe',
      'd:\\custom\\agents anywhere\\agents anywhere.exe',
      '\\\\SERVER\\Share\\Agents Anywhere\\Agents Anywhere.exe',
    ])),
    [
      'D:\\Custom\\Agents Anywhere\\Agents Anywhere.exe',
      '\\\\SERVER\\Share\\Agents Anywhere\\Agents Anywhere.exe',
    ],
  )

  assert.equal(
    parseLinuxDesktopExec('[Desktop Entry]\nName=Agents Anywhere\nExec="/home/alice/Applications/Agents Anywhere.AppImage" %U\n'),
    '/home/alice/Applications/Agents Anywhere.AppImage',
  )
  assert.equal(
    parseLinuxDesktopExec('[Desktop Entry]\nName=Agents Anywhere\nExec=/opt/Agents Anywhere/agents-anywhere %U\n'),
    '/opt/Agents Anywhere/agents-anywhere',
  )
  assert.equal(
    parseLinuxDesktopExec('[Desktop Entry]\nName=Other App\nExec=/usr/bin/other-app %U\n'),
    null,
  )
})

test('installedDesktopCandidates and findInstalledDesktop locate packaged Desktop across platforms', async (t) => {
  assert.deepEqual(installedDesktopCandidates('/Users/alice', 'darwin', {}), [
    '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
    '/Users/alice/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
  ])
  assert.deepEqual(
    installedDesktopCandidates('C:\\Users\\alice', 'win32', {
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    }),
    [
      'C:\\Users\\alice\\AppData\\Local\\Programs\\Agents Anywhere\\Agents Anywhere.exe',
      'C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe',
      'C:\\Program Files (x86)\\Agents Anywhere\\Agents Anywhere.exe',
    ],
  )
  assert.deepEqual(installedDesktopCandidates('/home/alice', 'linux', {}), [
    '/opt/Agents Anywhere/agents-anywhere',
    '/usr/bin/agents-anywhere',
    '/usr/local/bin/agents-anywhere',
    '/home/alice/.local/bin/agents-anywhere',
  ])

  const home = await mkdtemp(join(tmpdir(), 'dsh-bridge-desktop-inst-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const exe = process.platform === 'darwin'
    ? join(home, 'Applications', 'Agents Anywhere.app', 'Contents', 'MacOS', 'Agents Anywhere')
    : process.platform === 'linux'
      ? join(home, '.local', 'bin', 'agents-anywhere')
      : join(home, 'AppData', 'Local', 'Programs', 'Agents Anywhere', 'Agents Anywhere.exe')
  await mkdir(dirname(exe), { recursive: true })
  await writeFile(exe, '#!/bin/sh\n')
  if (process.platform !== 'win32') await chmod(exe, 0o755)

  const env = process.platform === 'win32'
    ? { LOCALAPPDATA: join(home, 'AppData', 'Local') }
    : {}
  const found = await findInstalledDesktop(home, process.platform, env)
  assert.ok(found)
  if (process.platform !== 'darwin') {
    // On darwin, system /Applications/Agents Anywhere.app may precede user home if installed.
    assert.equal(found.executablePath, exe)
  }
  assert.equal(found.packaged, true)
  assert.equal(found.scheme, V3_DESKTOP_PROTOCOL)
})

test('desktopLaunchUrl builds valid URLs for both v3 and v2 protocols', () => {
  assert.equal(desktopLaunchUrl(V3_DESKTOP_PROTOCOL), 'dev.agentsanywhere.desktop.v3://')
  assert.equal(
    desktopLaunchUrl(V2_DESKTOP_PROTOCOL, 'flow_123'),
    'agents-anywhere-desktop://onboarding?source=dsh-plugin&flowId=flow_123',
  )
})
