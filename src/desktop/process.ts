/**
 * Process inspection for Agents Anywhere Desktop (both v3 Electron `Agents Anywhere` / `desktop-v3`
 * and v2 `desktop-workbench` recorded in `connector-runtime.json`).
 * Derived from `Agents-Anywhere/dsh-bridge-next/src/host/desktop/process.ts`.
 */
import { execFile } from 'node:child_process'
import { readFile, readdir, readlink } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { runTasklist, windowsPowerShell } from '../autostart.js'
import { processAlive } from '../endpoint.js'

const run = promisify(execFile)
const HELPER_ARGUMENT = /(?:^|\s)--type(?:=|\s)/
const BACKEND_ARGUMENT = /[\\/]backend[\\/]index\.js(?=["'\s]|$)/i
const CONNECTOR_ARGUMENT = /(?:(?:^|[\s"'\\/])(?:desktop-entry\.mjs|connector\.js|aa-connector)(?:["'\s]|$)|(?:^|\s)--shutdown-on-stdin-close(?:\s|$))/i

export interface DesktopProcessTarget {
  executablePath: string
  launchArgs: string[]
  packaged: boolean
}

export interface DesktopProcessCandidate {
  executablePath?: string
  commandLine: string
  appImagePath?: string
  appDir?: string
  electronRunAsNode?: boolean
}

function samePath(left: string, right: string, platform: string): boolean {
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function isHelperOrSubprocess(candidate: DesktopProcessCandidate): boolean {
  return Boolean(
    HELPER_ARGUMENT.test(candidate.commandLine)
    || BACKEND_ARGUMENT.test(candidate.commandLine)
    || CONNECTOR_ARGUMENT.test(candidate.commandLine)
    || candidate.electronRunAsNode,
  )
}

function hasArgument(commandLine: string, argument: string, platform: string): boolean {
  const line = platform === 'win32' ? commandLine.toLowerCase() : commandLine
  const value = platform === 'win32' ? argument.toLowerCase() : argument
  return [value, `"${value}"`, `'${value}'`].some(token => {
    let offset = line.indexOf(token)
    while (offset !== -1) {
      if (
        (offset === 0 || /\s/.test(line[offset - 1]!))
        && (offset + token.length === line.length || /\s/.test(line[offset + token.length]!))
      ) {
        return true
      }
      offset = line.indexOf(token, offset + 1)
    }
    return false
  })
}

function isBundledDevExecutable(executablePath: string, appPath: string, platform: string): boolean {
  const exe = (platform === 'win32' ? executablePath.toLowerCase() : executablePath).replaceAll('\\', '/')
  const root = (platform === 'win32' ? appPath.toLowerCase() : appPath).replaceAll('\\', '/').replace(/\/+$/u, '')
  return Boolean(root) && exe.startsWith(`${root}/node_modules/`)
}

function matchesLaunchArgument(
  target: DesktopProcessTarget,
  commandLine: string,
  argument: string,
  platform: string,
): boolean {
  if (hasArgument(commandLine, argument, platform)) return true
  return isBundledDevExecutable(target.executablePath, argument, platform) && hasArgument(commandLine, '.', platform)
}

/** Never confuse Electron renderer/GPU helpers, Connector children, or another Electron app with Main. */
export function matchesDesktopProcess(
  target: DesktopProcessTarget,
  candidate: DesktopProcessCandidate,
  platform: string,
): boolean {
  const executableMatches = candidate.executablePath !== undefined && samePath(candidate.executablePath, target.executablePath, platform)
  const appImageMatches = platform === 'linux'
    && target.packaged
    && candidate.appImagePath !== undefined
    && samePath(candidate.appImagePath, target.executablePath, platform)
    && candidate.appDir !== undefined
    && Boolean(candidate.executablePath?.startsWith(`${candidate.appDir}/`))
  if (!executableMatches && !appImageMatches) return false
  if (isHelperOrSubprocess(candidate)) return false
  return target.packaged || target.launchArgs.every(argument => matchesLaunchArgument(target, candidate.commandLine, argument, platform))
}

function extractCommandPrefix(commandLine: string, executablePath: string): boolean {
  return commandLine.startsWith(executablePath)
    && /^\s|$/.test(commandLine.slice(executablePath.length))
}

function matchMacV3(candidate: DesktopProcessCandidate): DesktopProcessTarget | null {
  const packagedRegex = /^((?:.+?\/)?Agents Anywhere\.app\/Contents\/MacOS\/Agents Anywhere)(?:\s|$)/u
  if (candidate.executablePath) {
    if (/(?:^|\/)Agents Anywhere\.app\/Contents\/MacOS\/Agents Anywhere$/u.test(candidate.executablePath)) {
      return { executablePath: candidate.executablePath, launchArgs: [], packaged: true }
    }
  } else {
    const packagedMatch = packagedRegex.exec(candidate.commandLine)
    if (packagedMatch?.[1]) {
      return { executablePath: packagedMatch[1], launchArgs: [], packaged: true }
    }
  }

  const devRegex = /^((.+?\/desktop-v3)\/node_modules\/electron\/dist\/Electron\.app\/Contents\/MacOS\/Electron)(?:\s|$)/u
  const devSource = candidate.executablePath ?? candidate.commandLine
  const devMatch = devRegex.exec(devSource)
  if (devMatch?.[1] && devMatch[2]) {
    if (candidate.executablePath || extractCommandPrefix(candidate.commandLine, devMatch[1])) {
      return { executablePath: devMatch[1], launchArgs: [devMatch[2]], packaged: false }
    }
  }

  const explicitDevRegex = /^(.+?\/Electron\.app\/Contents\/MacOS\/Electron)\s+(?:"([^"]*\/desktop-v3)"|'([^']*\/desktop-v3)'|(\S+\/desktop-v3))(?:\s|$)/u
  const explicitMatch = explicitDevRegex.exec(candidate.commandLine)
  if (explicitMatch?.[1]) {
    const appPath = explicitMatch[2] ?? explicitMatch[3] ?? explicitMatch[4]
    if (appPath) return { executablePath: explicitMatch[1], launchArgs: [appPath], packaged: false }
  }
  return null
}

function matchWindowsV3(candidate: DesktopProcessCandidate): DesktopProcessTarget | null {
  if (!candidate.executablePath) return null
  const normalizedExe = candidate.executablePath.replaceAll('\\', '/')
  const name = basename(normalizedExe).toLowerCase()
  if (name === 'agents anywhere.exe') {
    return { executablePath: candidate.executablePath, launchArgs: [], packaged: true }
  }
  if (name === 'electron.exe') {
    const bundled = /^(.+?\/desktop-v3)\/node_modules\/electron\//iu.exec(normalizedExe)
    if (bundled?.[1]) {
      const appPath = candidate.executablePath.slice(0, bundled[1].length)
      return { executablePath: candidate.executablePath, launchArgs: [appPath], packaged: false }
    }
    const argMatch = /(?:"([^"]*[\\/]desktop-v3)"|'([^']*[\\/]desktop-v3)'|(\S+[\\/]desktop-v3))(?=["'\s]|$)/iu.exec(candidate.commandLine)
    const appPath = argMatch?.[1] ?? argMatch?.[2] ?? argMatch?.[3]
    if (appPath) {
      return { executablePath: candidate.executablePath, launchArgs: [appPath], packaged: false }
    }
  }
  return null
}

function matchLinuxV3(candidate: DesktopProcessCandidate): DesktopProcessTarget | null {
  if (candidate.appImagePath && candidate.appDir && candidate.executablePath?.startsWith(`${candidate.appDir}/`)) {
    const appImageName = basename(candidate.appImagePath)
    if (/^Agents ?Anywhere/iu.test(appImageName) && /\.appimage$/iu.test(appImageName)) {
      return { executablePath: candidate.appImagePath, launchArgs: [], packaged: true }
    }
  }
  if (!candidate.executablePath) return null
  const exeName = basename(candidate.executablePath)
  if (exeName === 'agents-anywhere' || exeName === 'Agents Anywhere') {
    return { executablePath: candidate.executablePath, launchArgs: [], packaged: true }
  }
  if (exeName === 'electron') {
    const bundled = /^(.+?\/desktop-v3)\/node_modules\/electron\//u.exec(candidate.executablePath)
    if (bundled?.[1]) {
      return { executablePath: candidate.executablePath, launchArgs: [bundled[1]], packaged: false }
    }
    const argMatch = /(?:"([^"]*\/desktop-v3)"|'([^']*\/desktop-v3)'|(\S+\/desktop-v3))(?=["'\s]|$)/u.exec(candidate.commandLine)
    const appPath = argMatch?.[1] ?? argMatch?.[2] ?? argMatch?.[3]
    if (appPath) {
      return { executablePath: candidate.executablePath, launchArgs: [appPath], packaged: false }
    }
  }
  return null
}

/** Pure matcher for Agents Anywhere v3 Desktop main process candidates. */
export function matchDesktopV3Candidate(
  candidate: DesktopProcessCandidate,
  platform: string,
): DesktopProcessTarget | null {
  if (isHelperOrSubprocess(candidate)) return null
  if (platform === 'darwin') return matchMacV3(candidate)
  if (platform === 'win32') return matchWindowsV3(candidate)
  if (platform === 'linux') return matchLinuxV3(candidate)
  return null
}

async function macProcesses(): Promise<DesktopProcessCandidate[]> {
  const { stdout } = await run('/bin/ps', ['-axo', 'command=', '-ww'], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 })
  return stdout.split('\n').filter(Boolean).map(commandLine => ({ commandLine }))
}

async function windowsProcessesByNames(names: readonly string[]): Promise<DesktopProcessCandidate[]> {
  if (names.every(name => /^[\x20-\x7e]+$/u.test(name))) {
    const fast = await runTasklist(process.env)
    if (fast.code === 0) {
      const runningImages = new Set<string>()
      for (const line of fast.stdout.split(/\r?\n/u)) {
        const match = /^"([^"]+)","(\d+)"/u.exec(line.trim())
        if (match?.[1]) runningImages.add(match[1].toLowerCase())
      }
      if (runningImages.size > 0 && !names.some(name => runningImages.has(name.toLowerCase()))) {
        return []
      }
    }
  }
  const filter = names
    .map(name => `Name = '${name.replaceAll("'", "''")}'`)
    .join(' OR ')
  const script = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'Stop'; @(Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ExecutablePath,CommandLine) | ConvertTo-Json -Compress`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const { stdout } = await run(windowsPowerShell(process.env), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    timeout: 5_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  })
  return parseWindowsProcesses(stdout)
}

/** ConvertTo-Json receives no input when no process matches and prints nothing, not `[]`. */
export function parseWindowsProcesses(stdout: string): DesktopProcessCandidate[] {
  const output = stdout.replace(/^\uFEFF/u, '').trim()
  if (!output) return []
  const result: unknown = JSON.parse(output)
  const entries = Array.isArray(result) ? result : result ? [result] : []
  return entries.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return []
    const value = entry as Record<string, unknown>
    return typeof value.ExecutablePath === 'string' && typeof value.CommandLine === 'string'
      ? [{ executablePath: value.ExecutablePath, commandLine: value.CommandLine }]
      : []
  })
}

async function readLinuxCandidate(pid: string, readAppImageEnv: boolean): Promise<DesktopProcessCandidate | null> {
  try {
    const args = (await readFile(`/proc/${pid}/cmdline`)).toString('utf8').split('\0').filter(Boolean)
    if (!args.length || args.some(arg => arg.startsWith('--type='))) return null
    const executablePath = await readlink(`/proc/${pid}/exe`)
    const candidate: DesktopProcessCandidate = {
      executablePath,
      commandLine: args.join(' '),
    }
    if (readAppImageEnv) {
      const environment = (await readFile(`/proc/${pid}/environ`)).toString('utf8').split('\0')
      const appImagePath = environment.find(value => value.startsWith('APPIMAGE='))?.slice('APPIMAGE='.length)
      const appDir = environment.find(value => value.startsWith('APPDIR='))?.slice('APPDIR='.length)
      const electronRunAsNode = environment.some(value => value === 'ELECTRON_RUN_AS_NODE=1')
      if (appImagePath) candidate.appImagePath = appImagePath
      if (appDir) candidate.appDir = appDir
      if (electronRunAsNode) candidate.electronRunAsNode = true
    }
    return candidate
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || !['ENOENT', 'EACCES', 'EPERM'].includes(String(error.code))) {
      throw error
    }
    return null
  }
}

async function linuxProcesses(appImageCheck: boolean): Promise<DesktopProcessCandidate[]> {
  const processes: DesktopProcessCandidate[] = []
  const entries = await readdir('/proc')
  for (const pid of entries) {
    if (!/^[1-9]\d*$/.test(pid)) continue
    const candidate = await readLinuxCandidate(pid, appImageCheck)
    if (candidate) processes.push(candidate)
  }
  return processes
}

/** A failed process query must not turn an installation record into proof of a live app. */
export async function isDesktopRunning(target: DesktopProcessTarget, platform = process.platform): Promise<boolean> {
  const processes = platform === 'darwin'
    ? await macProcesses()
    : platform === 'win32'
      ? await windowsProcessesByNames([basename(target.executablePath.replaceAll('\\', '/'))])
      : platform === 'linux'
        ? await linuxProcesses(target.packaged && target.executablePath.toLowerCase().endsWith('.appimage'))
        : []
  return processes.some(candidate => {
    if (platform === 'darwin') {
      if (!extractCommandPrefix(candidate.commandLine, target.executablePath)) return false
      return matchesDesktopProcess(target, { ...candidate, executablePath: target.executablePath }, platform)
    }
    return matchesDesktopProcess(target, candidate, platform)
  })
}

export function desktopV3SingletonLockPath(home = userInfo().homedir, platform = process.platform): string | null {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Agents Anywhere', 'SingletonLock')
  }
  if (platform === 'linux') {
    const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
    return join(configHome, 'Agents Anywhere', 'SingletonLock')
  }
  return null
}

async function inspectPidForV3(pid: number, platform: NodeJS.Platform): Promise<DesktopProcessTarget | null> {
  if (!processAlive(pid)) return null
  try {
    if (platform === 'darwin') {
      const { stdout } = await run('/bin/ps', ['-p', String(pid), '-o', 'command=', '-ww'], { timeout: 3_000 })
      const commandLine = stdout.trim()
      if (!commandLine) return null
      return matchDesktopV3Candidate({ commandLine }, 'darwin')
    }
    if (platform === 'linux') {
      const candidate = await readLinuxCandidate(String(pid), true)
      if (!candidate) return null
      return matchDesktopV3Candidate(candidate, 'linux')
    }
  } catch {
    return null
  }
  return null
}

/**
 * Locate a live Agents Anywhere v3 Desktop process (`Agents Anywhere` packaged app or `desktop-v3` dev).
 * Uses Electron's `SingletonLock` PID first on macOS/Linux for fast O(1) detection, then falls back
 * to inspecting process lists (required on Windows and custom userData directories).
 */
export async function findDesktopV3Process(
  home = userInfo().homedir,
  platform: NodeJS.Platform = process.platform,
): Promise<DesktopProcessTarget | null> {
  const lockPath = desktopV3SingletonLockPath(home, platform)
  if (lockPath) {
    try {
      const target = await readlink(lockPath)
      const pidMatch = /-(\d+)$/u.exec(target)
      if (pidMatch) {
        const pid = Number(pidMatch[1])
        if (Number.isInteger(pid) && pid > 0) {
          const fastMatch = await inspectPidForV3(pid, platform)
          if (fastMatch) return fastMatch
        }
      }
    } catch { /* SingletonLock missing or unreadable; fall back to process scan. */ }
  }

  const processes = platform === 'darwin'
    ? await macProcesses()
    : platform === 'win32'
      ? await windowsProcessesByNames(['Agents Anywhere.exe', 'electron.exe'])
      : platform === 'linux'
        ? await linuxProcesses(true)
        : []
  for (const candidate of processes) {
    const match = matchDesktopV3Candidate(candidate, platform)
    if (match) return match
  }
  return null
}
