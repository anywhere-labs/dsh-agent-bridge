/**
 * Process inspection for Agents Anywhere Desktop (both v3 Electron `Agents Anywhere` / `desktop-v3`
 * and v2 `desktop-workbench` recorded in `connector-runtime.json`).
 * Derived from `Agents-Anywhere/dsh-bridge-next/src/host/desktop/process.ts`.
 */
import { execFile } from 'node:child_process'
import { readFile, readdir, readlink } from 'node:fs/promises'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { runTasklist, windowsPowerShell } from '../autostart.js'

const run = promisify(execFile)
const HELPER_ARGUMENT = /(?:^|\s)--type(?:=|\s)/
const BACKEND_ARGUMENT = /[\\/]backend[\\/]index\.js(?=["'\s]|$)/i
const CONNECTOR_ARGUMENT = /(?:(?:^|[\s"'\\/])(?:desktop-entry\.mjs|connector\.js|aa-connector)(?:["'\s]|$)|(?:^|\s)--shutdown-on-stdin-close(?:\s|$))/i
const CRASHPAD_ARGUMENT = /(?:^|\s)--(?:initial-client-data|crashpad-handler)(?:=|\s|$)|(?:^|\s)--monitor-self(?:[=\s-]|$)/i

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
  const crashpadDatabase = /(?:^|\s)--database=\S/i.test(candidate.commandLine)
    && /(?:^|\s)--(?:no-rate-limit|metrics-dir=|annotation=|url=)/i.test(candidate.commandLine)
  return Boolean(
    HELPER_ARGUMENT.test(candidate.commandLine)
    || BACKEND_ARGUMENT.test(candidate.commandLine)
    || CONNECTOR_ARGUMENT.test(candidate.commandLine)
    || CRASHPAD_ARGUMENT.test(candidate.commandLine)
    || crashpadDatabase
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

async function windowsProcesses(target: DesktopProcessTarget): Promise<DesktopProcessCandidate[]> {
  const imageName = basename(target.executablePath.replaceAll('\\', '/'))
  if (/^[\x20-\x7e]+$/u.test(imageName)) {
    const fast = await runTasklist(process.env)
    if (fast.code === 0) {
      const runningImages = new Set<string>()
      for (const line of fast.stdout.split(/\r?\n/u)) {
        const match = /^"([^"]+)","(\d+)"/u.exec(line.trim())
        if (match?.[1]) runningImages.add(match[1].toLowerCase())
      }
      if (runningImages.size > 0 && !runningImages.has(imageName.toLowerCase())) {
        return []
      }
    }
  }
  const escaped = imageName.replaceAll("'", "''")
  const script = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'Stop'; @(Get-CimInstance Win32_Process -Filter "Name = '${escaped}'" | Select-Object ExecutablePath,CommandLine) | ConvertTo-Json -Compress`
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
export async function isDesktopRunning(target: DesktopProcessTarget, platform = process.platform): Promise<boolean> {
  const processes = platform === 'darwin'
    ? await macProcesses()
    : platform === 'win32'
      ? await windowsProcesses(target)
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
