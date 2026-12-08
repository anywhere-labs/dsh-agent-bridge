/**
 * Read-only detection of Agents Anywhere Desktop (v3 or v2).
 * Yields (`running` or `installed`) whenever Agents Anywhere Desktop is running or installed on
 * this machine; unpackaged dev records alone do not disable the plugin's embedded Connector unless
 * their process is currently running.
 */
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { windowsPowerShell } from '../autostart.js'
import { readMachineState } from './local-runtime.js'
import { findDesktopV3Process, isDesktopRunning, type DesktopProcessTarget } from './process.js'

const runExec = promisify(execFile)
const FALLBACK_MISS_TTL_MS = 15_000
const fallbackCache = new Map<string, { readonly target: DesktopLaunchTarget | null; readonly checkedAt: number }>()

/** Clear cached OS-wide fallback lookups (used by tests). */
export function resetInstalledDesktopCache(): void {
  fallbackCache.clear()
}

export function isIgnoredDesktopBundlePath(bundlePath: string): boolean {
  const normalized = bundlePath.replaceAll('\\', '/')
  if (/^\/private\/var\/folders\//u.test(normalized)) return true
  return /(?:^|\/)(?:\.Trash|Trash|node_modules|release|dist|\.desktop-build|tmp)(?:\/|$)/u.test(normalized)
}

export function parseMacMdfindApps(stdout: string): DesktopLaunchTarget[] {
  const seen = new Set<string>()
  const targets: DesktopLaunchTarget[] = []
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const bundlePath = rawLine.trim()
    if (!bundlePath || !bundlePath.endsWith('.app') || isIgnoredDesktopBundlePath(bundlePath)) continue
    if (seen.has(bundlePath)) continue
    seen.add(bundlePath)
    const executablePath = posix.join(bundlePath, 'Contents', 'MacOS', 'Agents Anywhere')
    targets.push({
      executablePath,
      launchArgs: [],
      packaged: true,
      scheme: inferScheme(executablePath, []),
    })
  }
  return targets
}

export function parseWindowsInstalledPaths(stdout: string): string[] {
  const trimmed = stdout.replace(/^\uFEFF/u, '').trim()
  if (!trimmed) return []
  let rawEntries: string[] = []
  if (trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      rawEntries = Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string')
        : typeof parsed === 'string'
          ? [parsed]
          : []
    } catch {
      rawEntries = trimmed.split(/\r?\n/u)
    }
  } else {
    rawEntries = trimmed.split(/\r?\n/u)
  }

  const seen = new Set<string>()
  const results: string[] = []
  for (const raw of rawEntries) {
    const cleaned = raw.trim().replace(/,\s*-?\d+\s*$/u, '')
    if (!cleaned) continue
    const match = /"?((?:[A-Za-z]:|\\\\)[^"\r\n]*?[\\/]agents anywhere\.exe)"?/iu.exec(cleaned)
    const candidate = match?.[1]?.trim()
    if (!candidate) continue
    const key = candidate.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    results.push(candidate)
  }
  return results
}

export function parseLinuxDesktopExec(content: string): string | null {
  let execLine: string | undefined
  let mentionsAgentsAnywhere = false
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('[')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (!value) continue
    if (key === 'Exec' && execLine === undefined) {
      execLine = value
    }
    if (
      /Agents ?Anywhere|agents-anywhere|dev\.agentsanywhere\.desktop\.v3/iu.test(value)
      && (key === 'Name' || key === 'StartupWMClass' || key === 'MimeType' || key === 'Exec')
    ) {
      mentionsAgentsAnywhere = true
    }
  }
  if (!execLine || !mentionsAgentsAnywhere) return null
  if (execLine.startsWith('"')) {
    const endQuote = execLine.indexOf('"', 1)
    if (endQuote > 1) return execLine.slice(1, endQuote).replace(/\\"/g, '"')
  }
  const strippedFields = execLine.replace(/\s+%[a-zA-Z].*$/u, '').trim()
  if (!strippedFields) return null
  const unescaped = strippedFields.replace(/\\ /g, ' ')
  if (unescaped.startsWith('/') && (awaitlessLooksLikeExecutablePath(unescaped))) {
    return unescaped
  }
  const firstToken = /^(\S+)/u.exec(strippedFields)?.[1]
  return firstToken || null
}

function awaitlessLooksLikeExecutablePath(value: string): boolean {
  return /\.(?:appimage)$/iu.test(value) || /(?:^|\/)(?:agents-anywhere|Agents Anywhere)$/u.test(value)
}

async function isValidExecutable(executablePath: string, platform: NodeJS.Platform): Promise<boolean> {
  const mode = platform === 'win32' ? constants.F_OK : constants.X_OK
  try {
    if (!(await stat(executablePath)).isFile()) return false
    await access(executablePath, mode)
    return true
  } catch {
    return false
  }
}

async function detectMacBundleScheme(executablePath: string): Promise<DesktopScheme> {
  const plistPath = posix.resolve(posix.dirname(executablePath), '..', 'Info.plist')
  try {
    const text = await readFile(plistPath, 'utf8')
    if (/dev\.agentsanywhere\.workbench|agents-anywhere-desktop/u.test(text) && !/dev\.agentsanywhere\.desktop\.v3/u.test(text)) {
      return 'agents-anywhere-desktop'
    }
  } catch { /* Binary Info.plist or unreadable; fall back to path inference. */ }
  return inferScheme(executablePath, [])
}

async function findFallbackInstalledDesktop(
  home: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<DesktopLaunchTarget | null> {
  if (platform === 'darwin') {
    try {
      const { stdout } = await runExec(
        '/usr/bin/mdfind',
        ["kMDItemCFBundleIdentifier == 'dev.agentsanywhere.desktop.v3' || kMDItemCFBundleIdentifier == 'dev.agentsanywhere.workbench'"],
        { timeout: 2_000, maxBuffer: 512 * 1024, env },
      )
      const candidates = parseMacMdfindApps(stdout)
      const resolved: DesktopLaunchTarget[] = []
      for (const candidate of candidates) {
        if (!(await isValidExecutable(candidate.executablePath, 'darwin'))) continue
        const scheme = await detectMacBundleScheme(candidate.executablePath)
        resolved.push({ ...candidate, scheme })
      }
      const v3 = resolved.find(item => item.scheme === 'dev.agentsanywhere.desktop.v3')
      return v3 ?? resolved[0] ?? null
    } catch {
      return null
    }
  }

  if (platform === 'win32') {
    const script = [
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
      "$ErrorActionPreference = 'SilentlyContinue'",
      "$paths = @()",
      "$uninstall = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
      "foreach ($item in (Get-ItemProperty $uninstall | Where-Object { $_.DisplayName -like 'Agents Anywhere*' })) {",
      "  if ($item.InstallLocation) { $paths += (Join-Path $item.InstallLocation 'Agents Anywhere.exe') }",
      "  if ($item.DisplayIcon) { $paths += $item.DisplayIcon }",
      "  if ($item.UninstallString) { $dir = Split-Path ($item.UninstallString -replace '^\"([^\"]+)\".*$','$1'); if ($dir) { $paths += (Join-Path $dir 'Agents Anywhere.exe') } }",
      "}",
      "foreach ($reg in @('HKCU:\\Software\\Classes\\dev.agentsanywhere.desktop.v3\\shell\\open\\command', 'HKLM:\\Software\\Classes\\dev.agentsanywhere.desktop.v3\\shell\\open\\command', 'HKCU:\\Software\\Classes\\agents-anywhere-desktop\\shell\\open\\command')) {",
      "  $cmd = (Get-ItemProperty $reg).'(default)'",
      "  if ($cmd) { $paths += $cmd }",
      "}",
      "@($paths) | ConvertTo-Json -Compress",
    ].join('; ')
    try {
      const encoded = Buffer.from(script, 'utf16le').toString('base64')
      const { stdout } = await runExec(
        windowsPowerShell(env),
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { timeout: 5_000, windowsHide: true, maxBuffer: 512 * 1024, env },
      )
      for (const executablePath of parseWindowsInstalledPaths(stdout)) {
        if (!(await isValidExecutable(executablePath, 'win32'))) continue
        return {
          executablePath,
          launchArgs: [],
          packaged: true,
          scheme: 'dev.agentsanywhere.desktop.v3',
        }
      }
      return null
    } catch {
      return null
    }
  }

  if (platform === 'linux') {
    const dataHome = env['XDG_DATA_HOME']?.trim() || posix.join(home, '.local', 'share')
    const dirs = [
      posix.join(dataHome, 'applications'),
      '/usr/share/applications',
      '/usr/local/share/applications',
    ]
    for (const dir of dirs) {
      let entries: string[]
      try {
        entries = await readdir(dir)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.endsWith('.desktop')) continue
        try {
          const content = await readFile(posix.join(dir, entry), 'utf8')
          const executablePath = parseLinuxDesktopExec(content)
          if (!executablePath || !isAbsolute(executablePath)) continue
          if (!(await isValidExecutable(executablePath, 'linux'))) continue
          const scheme: DesktopScheme = /agents-anywhere-desktop/u.test(content) && !/dev\.agentsanywhere\.desktop\.v3/u.test(content)
            ? 'agents-anywhere-desktop'
            : 'dev.agentsanywhere.desktop.v3'
          return {
            executablePath,
            launchArgs: [],
            packaged: true,
            scheme,
          }
        } catch {
          continue
        }
      }
    }
  }

  return null
}

export type DesktopScheme = 'dev.agentsanywhere.desktop.v3' | 'agents-anywhere-desktop'

export interface DesktopLaunchTarget extends DesktopProcessTarget {
  scheme: DesktopScheme
}

export type DesktopDetection =
  | { status: 'absent'; message: string }
  | ({ status: 'installed'; message: string } & DesktopLaunchTarget)
  | ({ status: 'running'; message: string } & DesktopLaunchTarget)
  | { status: 'error'; message: string }

export interface DetectDesktopDeps {
  findV3?: (home: string, platform: NodeJS.Platform) => Promise<DesktopProcessTarget | null>
  findInstalled?: (home: string, platform: NodeJS.Platform) => Promise<DesktopLaunchTarget | null>
  isRecordedRunning?: (target: DesktopProcessTarget, platform: NodeJS.Platform) => Promise<boolean>
}

const INSTALLED_DESKTOP_MESSAGE = '检测到已安装 Agents Anywhere 桌面端（未启动），已交由桌面端管理；请启动桌面端。'

export function installedDesktopCandidates(
  home = userInfo().homedir,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const pathImpl = platform === 'win32' ? win32 : posix
  let raw: string[] = []
  if (platform === 'darwin') {
    raw = [
      '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
      pathImpl.join(home, 'Applications', 'Agents Anywhere.app', 'Contents', 'MacOS', 'Agents Anywhere'),
    ]
  } else if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA']?.trim() || pathImpl.join(home, 'AppData', 'Local')
    const programFiles = env['ProgramFiles']?.trim()
    const programFilesX86 = env['ProgramFiles(x86)']?.trim()
    raw = [
      localAppData ? pathImpl.join(localAppData, 'Programs', 'Agents Anywhere', 'Agents Anywhere.exe') : '',
      programFiles ? pathImpl.join(programFiles, 'Agents Anywhere', 'Agents Anywhere.exe') : '',
      programFilesX86 ? pathImpl.join(programFilesX86, 'Agents Anywhere', 'Agents Anywhere.exe') : '',
    ]
  } else if (platform === 'linux') {
    raw = [
      '/opt/Agents Anywhere/agents-anywhere',
      '/usr/bin/agents-anywhere',
      '/usr/local/bin/agents-anywhere',
      pathImpl.join(home, '.local', 'bin', 'agents-anywhere'),
    ]
  }

  const seen = new Set<string>()
  const unique: string[] = []
  for (const candidate of raw) {
    if (!candidate) continue
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(candidate)
  }
  return unique
}

/** Locate an installed packaged Agents Anywhere v3 Desktop executable at standard OS locations or OS registry/index. */
export async function findInstalledDesktop(
  home = userInfo().homedir,
  platform: NodeJS.Platform = process.platform,
  env?: NodeJS.ProcessEnv,
): Promise<DesktopLaunchTarget | null> {
  const hasCustomEnv = env !== undefined
  const resolvedEnv = env ?? process.env
  for (const executablePath of installedDesktopCandidates(home, platform, resolvedEnv)) {
    if (!(await isValidExecutable(executablePath, platform))) continue
    return {
      executablePath,
      launchArgs: [],
      packaged: true,
      scheme: 'dev.agentsanywhere.desktop.v3',
    }
  }

  const cacheKey = `${platform}\0${home}`
  if (!hasCustomEnv) {
    const cached = fallbackCache.get(cacheKey)
    if (cached) {
      if (cached.target) {
        if (await isValidExecutable(cached.target.executablePath, platform)) {
          return cached.target
        }
        fallbackCache.delete(cacheKey)
      } else if (Date.now() - cached.checkedAt < FALLBACK_MISS_TTL_MS) {
        return null
      }
    }
  }

  const fallback = await findFallbackInstalledDesktop(home, platform, resolvedEnv)
  if (!hasCustomEnv) {
    fallbackCache.set(cacheKey, { target: fallback, checkedAt: Date.now() })
  }
  return fallback
}

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === code)
}

function inferScheme(executablePath: string, launchArgs: readonly string[]): DesktopScheme {
  const joined = `${executablePath}\n${launchArgs.join('\n')}`.replaceAll('\\', '/')
  if (/desktop-v3|agents[- ]anywhere\.app|agents anywhere\.exe|agentsanywhere-/iu.test(joined)) {
    return 'dev.agentsanywhere.desktop.v3'
  }
  return 'agents-anywhere-desktop'
}

/** Validate `~/.agents-anywhere/connector-runtime.json`'s `desktop` record and verify its main process is alive. */
export async function detectRecordedDesktop(
  home = userInfo().homedir,
  platform: NodeJS.Platform = process.platform,
  running: (target: DesktopProcessTarget, platform: NodeJS.Platform) => Promise<boolean> = isDesktopRunning,
): Promise<DesktopDetection> {
  try {
    const machine = await readMachineState(home)
    const value = machine['desktop']
    if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
      throw new Error('安装记录无效')
    }
    const record = value as Record<string, unknown> | undefined | null
    if (!record) return { status: 'absent', message: '未找到桌面端安装记录，将使用插件内 Connector。' }
    if (
      record['platform'] !== platform
      || typeof record['executablePath'] !== 'string'
      || !isAbsolute(record['executablePath'])
    ) {
      return { status: 'error', message: '桌面端安装记录无效，请打开一次 Agents Anywhere 桌面端后重试。' }
    }
    const executablePath = record['executablePath']
    if (!(await stat(executablePath)).isFile()) throw new Error('启动文件无效')
    await access(executablePath, platform === 'win32' ? constants.F_OK : constants.X_OK)
    if (record['packaged'] === false) {
      if (typeof record['appPath'] !== 'string' || !isAbsolute(record['appPath'])) throw new Error('开发目录无效')
      if (!(await stat(record['appPath'])).isDirectory()) throw new Error('开发目录无效')
    }
    const launchArgs = record['launchArgs']
    if (launchArgs !== undefined && (!Array.isArray(launchArgs) || launchArgs.some(arg => typeof arg !== 'string' || !arg))) {
      return { status: 'error', message: '桌面端启动参数无效，请打开一次 Agents Anywhere 桌面端后重试。' }
    }
    if (record['packaged'] === false && !(launchArgs as string[] | undefined)?.includes(record['appPath'] as string)) {
      return { status: 'error', message: '桌面端启动参数无效，请打开一次 Agents Anywhere 桌面端后重试。' }
    }
    if (record['packaged'] !== undefined && typeof record['packaged'] !== 'boolean') {
      return { status: 'error', message: '桌面端安装记录无效，请打开一次 Agents Anywhere 桌面端后重试。' }
    }
    const args = (launchArgs as string[] | undefined) ?? []
    const target: DesktopProcessTarget = {
      executablePath,
      launchArgs: args,
      packaged: record['packaged'] !== false,
    }
    const scheme = inferScheme(executablePath, args)
    try {
      if (!(await running(target, platform))) {
        if (target.packaged) {
          return {
            status: 'installed',
            ...target,
            scheme,
            message: INSTALLED_DESKTOP_MESSAGE,
          }
        }
        return { status: 'absent', message: 'Agents Anywhere 桌面端未运行，可以在插件中管理本机设备。' }
      }
    } catch {
      return { status: 'error', message: '无法确认 Agents Anywhere 桌面端是否正在运行，请检查进程查询权限后重试。' }
    }
    return {
      status: 'running',
      ...target,
      scheme,
      message: 'Agents Anywhere 桌面端正在运行，已交由桌面端管理本机设备。',
    }
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return { status: 'absent', message: '桌面端已不在原安装位置，将使用插件内 Connector。' }
    }
    return { status: 'error', message: '无法读取或验证桌面端安装记录，请检查文件格式与访问权限。' }
  }
}

/**
 * Detect whether Agents Anywhere Desktop (v3 or v2) is running or installed on this machine.
 * Checks live v3 Desktop processes first, then live recorded Desktop, then packaged standard
 * install locations, before falling back to stopped packaged records or `absent`.
 */
export async function detectDesktop(
  home = userInfo().homedir,
  platform: NodeJS.Platform = process.platform,
  deps: DetectDesktopDeps = {},
): Promise<DesktopDetection> {
  const findV3 = deps.findV3 ?? findDesktopV3Process
  let v3Error: unknown
  try {
    const v3 = await findV3(home, platform)
    if (v3) {
      return {
        status: 'running',
        ...v3,
        scheme: 'dev.agentsanywhere.desktop.v3',
        message: 'Agents Anywhere 桌面端正在运行，已交由桌面端管理本机设备。',
      }
    }
  } catch (error) {
    v3Error = error
  }

  const recorded = await detectRecordedDesktop(home, platform, deps.isRecordedRunning)
  if (recorded.status === 'running') return recorded

  // Never downgrade a failed process check to `installed`: keep fail-safe `error` status.
  if (v3Error) {
    return { status: 'error', message: '无法确认 Agents Anywhere 桌面端是否正在运行，请检查进程查询权限后重试。' }
  }

  const findInstalled = deps.findInstalled ?? findInstalledDesktop
  const installed = await findInstalled(home, platform)
  if (installed) {
    return {
      status: 'installed',
      ...installed,
      message: INSTALLED_DESKTOP_MESSAGE,
    }
  }

  if (recorded.status !== 'absent') return recorded
  return recorded
}
