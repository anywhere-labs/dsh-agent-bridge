/**
 * Process inspection for Agents Anywhere Desktop (both v3 Electron `Agents Anywhere` / `desktop-v3`
 * and v2 `desktop-workbench` recorded in `connector-runtime.json`).
 * Derived from `Agents-Anywhere/dsh-bridge-next/src/host/desktop/process.ts`.
 */
import { execFile } from 'node:child_process'
import { readFile, readdir, readlink } from 'node:fs/promises'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import {
  isChromiumHelperArgs, isCrashpadArgs, parseTasklistCsv, queryWindowsProcesses, runTasklist,
  type RunPowerShell, type RunTasklist,
} from '../windows-process.js'

const run = promisify(execFile)
const BACKEND_ARGUMENT = /[\\/]backend[\\/]index\.js(?=["'\s]|$)/i
const CONNECTOR_ARGUMENT = /(?:(?:^|[\s"'\\/])(?:desktop-entry\.mjs|connector\.js|aa-connector|anywhere-cli)(?:["'\s]|$)|(?:^|\s)--shutdown-on-stdin-close(?:\s|$))/i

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
    isChromiumHelperArgs(candidate.commandLine)
    || isCrashpadArgs(candidate.commandLine)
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

async function macProcesses(): Promise<DesktopProcessCandidate[]> {
  const { stdout } = await run('/bin/ps', ['-axo', 'command=', '-ww'], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 })
  return stdout.split('\n').filter(Boolean).map(commandLine => ({ commandLine }))
}

const MAX_VERIFIED_CACHE = 8
const VERIFIED_PID_TTL_MS = 30_000
const verifiedWindowsDesktopPids = new Map<string, { pid: number; verifiedAt: number }>()

/** Clear cached Windows verified-PID entries (intended for tests). */
export function clearWindowsDesktopCache(): void {
  verifiedWindowsDesktopPids.clear()
}

function windowsTargetCacheKey(target: DesktopProcessTarget): string {
  return JSON.stringify([target.packaged, target.executablePath.toLowerCase(), target.launchArgs.map(a => a.toLowerCase())])
}

function rememberVerifiedPid(key: string, pid: number, verifiedAt: number): void {
  if (verifiedWindowsDesktopPids.has(key)) verifiedWindowsDesktopPids.delete(key)
  else if (verifiedWindowsDesktopPids.size >= MAX_VERIFIED_CACHE) {
    const oldest = verifiedWindowsDesktopPids.keys().next().value
    if (oldest !== undefined) verifiedWindowsDesktopPids.delete(oldest)
  }
  verifiedWindowsDesktopPids.set(key, { pid, verifiedAt })
}

export interface DesktopRunningDeps {
  readonly tasklist?: RunTasklist
  readonly powershell?: RunPowerShell
  readonly now?: () => number
  readonly env?: NodeJS.ProcessEnv
}

async function isWindowsDesktopRunning(target: DesktopProcessTarget, deps: DesktopRunningDeps = {}): Promise<boolean> {
  const imageName = basename(target.executablePath.replaceAll('\\', '/'))
  const lowerImage = imageName.toLowerCase()
  const env = deps.env ?? process.env
  const now = (deps.now ?? Date.now)()
  const key = windowsTargetCacheKey(target)
  let tasklistAttempted = false

  if (/^[\x20-\x7e]+$/u.test(imageName)) {
    tasklistAttempted = true
    const fast = await (deps.tasklist ?? runTasklist)(env)
    if (fast.code === 0) {
      const parsed = parseTasklistCsv(fast.stdout)
      if (parsed.length > 0) {
        if (!parsed.some(row => row.image === lowerImage)) {
          verifiedWindowsDesktopPids.delete(key)
          return false
        }
        const cached = verifiedWindowsDesktopPids.get(key)
        if (cached && now - cached.verifiedAt >= 0 && now - cached.verifiedAt < VERIFIED_PID_TTL_MS
          && parsed.some(row => row.pid === cached.pid && row.image === lowerImage)) {
          return true
        }
      }
    }
  }

  const rows = await queryWindowsProcesses([imageName], {
    env,
    timeoutMs: 15_000,
    skipTasklist: tasklistAttempted,
    ...(deps.powershell ? { powershell: deps.powershell } : {}),
  })
  const matched = rows.find(row => matchesDesktopProcess(target, {
    ...(row.executablePath ? { executablePath: row.executablePath } : {}),
    commandLine: row.command,
  }, 'win32'))
  if (matched) {
    rememberVerifiedPid(key, matched.pid, now)
    return true
  }
  verifiedWindowsDesktopPids.delete(key)
  return false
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

async function readLinuxCandidate(pid: string, target: DesktopProcessTarget): Promise<DesktopProcessCandidate | null> {
  try {
    const args = (await readFile(`/proc/${pid}/cmdline`)).toString('utf8').split('\0').filter(Boolean)
    if (!args.length || args.some(arg => arg.startsWith('--type='))) return null
    const executablePath = await readlink(`/proc/${pid}/exe`)
    const candidate: DesktopProcessCandidate = {
      executablePath,
      commandLine: args.join(' '),
    }
    if (target.packaged && target.executablePath.toLowerCase().endsWith('.appimage') && executablePath !== target.executablePath) {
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

async function linuxProcesses(target: DesktopProcessTarget): Promise<DesktopProcessCandidate[]> {
  const processes: DesktopProcessCandidate[] = []
  const entries = await readdir('/proc')
  for (const pid of entries) {
    if (!/^[1-9]\d*$/.test(pid)) continue
    const candidate = await readLinuxCandidate(pid, target)
    if (candidate) processes.push(candidate)
  }
  return processes
}

/** A failed process query must not turn an installation record into proof of a live app. */
export async function isDesktopRunning(
  target: DesktopProcessTarget,
  platform = process.platform,
  deps?: DesktopRunningDeps,
): Promise<boolean> {
  if (platform === 'win32') return isWindowsDesktopRunning(target, deps)
  const processes = platform === 'darwin'
    ? await macProcesses()
    : platform === 'linux'
      ? await linuxProcesses(target)
      : []
  return processes.some(candidate => {
    if (platform === 'darwin') {
      if (!extractCommandPrefix(candidate.commandLine, target.executablePath)) return false
      return matchesDesktopProcess(target, { ...candidate, executablePath: target.executablePath }, platform)
    }
    return matchesDesktopProcess(target, candidate, platform)
  })
}
