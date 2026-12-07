import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { detectDesktop, detectRecordedDesktop } from '../../src/desktop/detect.js'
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

  // Recorded v2 stopped -> absent
  const absent = await detectDesktop(home, process.platform, {
    findV3: async () => null,
    isRecordedRunning: async () => false,
  })
  assert.equal(absent.status, 'absent')

  // Live v3 overrides stopped v2 record -> running with v3 scheme
  const v3Running = await detectDesktop(home, process.platform, {
    findV3: async () => ({
      executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
      launchArgs: [],
      packaged: true,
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
})

test('desktopLaunchUrl builds valid URLs for both v3 and v2 protocols', () => {
  assert.equal(desktopLaunchUrl(V3_DESKTOP_PROTOCOL), 'dev.agentsanywhere.desktop.v3://')
  assert.equal(
    desktopLaunchUrl(V2_DESKTOP_PROTOCOL, 'flow_123'),
    'agents-anywhere-desktop://onboarding?source=dsh-plugin&flowId=flow_123',
  )
})
