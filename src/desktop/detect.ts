/**
 * Read-only detection of Agents Anywhere Desktop (v3 or v2).
 *
 * Resolution order:
 * 1. `~/.agents-anywhere/desktop-v3.json` (`contracts/aa-v3/desktop-install.md`, v3-exclusive):
 *    validates installation & silent-launch args (`silentLaunchArgs`); reports `running` when alive,
 *    `installed` when packaged & stopped, and `absent` when unpackaged dev & stopped (or missing on disk).
 * 2. Fallback to `~/.agents-anywhere/connector-runtime.json`'s `desktop` record (with legacy
 *    `.agentsanywhere` fallback via `readMachineState`): reports `running` whenever alive, and
 *    `installed` for packaged v3 records even before `desktop-v3.json` was written.
 */
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, posix } from 'node:path'
import { readDesktopV3Install, readMachineState } from './local-runtime.js'
import { isDesktopRunning, type DesktopProcessTarget } from './process.js'

export type DesktopScheme = 'dev.agentsanywhere.desktop.v3' | 'agents-anywhere-desktop'

export interface DesktopLaunchTarget extends DesktopProcessTarget {
  scheme: DesktopScheme
  appPath?: string
  version?: string
  silentLaunchArgs?: string[]
}

export type DesktopDetection =
  | { status: 'absent'; message: string }
  | ({ status: 'installed'; message: string } & DesktopLaunchTarget)
  | ({ status: 'running'; message: string } & DesktopLaunchTarget)
  | { status: 'error'; message: string }

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === code)
}

function explicitScheme(record: Record<string, unknown>): DesktopScheme | undefined {
  const candidates = [record['scheme'], record['appId']]
  for (const raw of candidates) {
    if (raw === 'dev.agentsanywhere.desktop.v3' || raw === 'agents-anywhere-desktop') {
      return raw
    }
  }
  return undefined
}

function inferScheme(executablePath: string, launchArgs: readonly string[]): DesktopScheme {
  const joined = `${executablePath}\n${launchArgs.join('\n')}`.replaceAll('\\', '/')
  if (/desktop-workbench/iu.test(joined)) {
    return 'agents-anywhere-desktop'
  }
  if (/desktop-v3|agents[- ]anywhere\.app|agents anywhere\.exe|agentsanywhere|(?:^|\/)agents-anywhere$/imu.test(joined)) {
    return 'dev.agentsanywhere.desktop.v3'
  }
  return 'agents-anywhere-desktop'
}

async function detectMacBundleScheme(executablePath: string, launchArgs: readonly string[]): Promise<DesktopScheme> {
  const plistPath = posix.resolve(posix.dirname(executablePath), '..', 'Info.plist')
  try {
    const text = await readFile(plistPath, 'utf8')
    if (/dev\.agentsanywhere\.workbench|agents-anywhere-desktop/u.test(text) && !/dev\.agentsanywhere\.desktop\.v3/u.test(text)) {
      return 'agents-anywhere-desktop'
    }
  } catch { /* Binary Info.plist or unreadable; fall back to path inference. */ }
  return inferScheme(executablePath, launchArgs)
}

type ValidatedRecord =
  | { ok: true; target: DesktopLaunchTarget }
  | { ok: false; kind: 'missing'; message: string }
  | { ok: false; kind: 'error'; message: string }

async function validateDesktopRecord(
  record: Record<string, unknown>,
  platform: NodeJS.Platform,
  defaultV3: boolean,
): Promise<ValidatedRecord> {
  if (
    record['platform'] !== platform
    || typeof record['executablePath'] !== 'string'
    || !isAbsolute(record['executablePath'])
  ) {
    return { ok: false, kind: 'error', message: '桌面端安装记录无效，请打开一次 Agents Anywhere 桌面端后重试。' }
  }
  const executablePath = record['executablePath']
  try {
    if (!(await stat(executablePath)).isFile()) {
      return { ok: false, kind: 'error', message: '无法读取或验证桌面端安装记录，请检查文件格式与访问权限。' }
    }
    await access(executablePath, platform === 'win32' ? constants.F_OK : constants.X_OK)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return { ok: false, kind: 'missing', message: '桌面端已不在原安装位置，将使用插件内 Connector。' }
    }
    return { ok: false, kind: 'error', message: '无法读取或验证桌面端安装记录，请检查文件格式与访问权限。' }
  }

  if (record['packaged'] !== undefined && typeof record['packaged'] !== 'boolean') {
    return { ok: false, kind: 'error', message: '桌面端安装记录无效，请打开一次 Agents Anywhere 桌面端后重试。' }
  }
  const packaged = record['packaged'] !== false

  const rawAppPath = record['appPath']
  let appPath: string | undefined
  if (packaged === false) {
    if (typeof rawAppPath !== 'string' || !isAbsolute(rawAppPath)) {
      return { ok: false, kind: 'error', message: '无法读取或验证桌面端安装记录，请检查文件格式与访问权限。' }
    }
    try {
      if (!(await stat(rawAppPath)).isDirectory()) {
        return { ok: false, kind: 'error', message: '无法读取或验证桌面端安装记录，请检查文件格式与访问权限。' }
      }
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        return { ok: false, kind: 'missing', message: '桌面端已不在原安装位置，将使用插件内 Connector。' }
      }
      return { ok: false, kind: 'error', message: '无法读取或验证桌面端安装记录，请检查文件格式与访问权限。' }
    }
    appPath = rawAppPath
  } else if (typeof rawAppPath === 'string' && isAbsolute(rawAppPath)) {
    appPath = rawAppPath
  }

  const launchArgs = record['launchArgs']
  if (launchArgs !== undefined && (!Array.isArray(launchArgs) || launchArgs.some(arg => typeof arg !== 'string' || !arg))) {
    return { ok: false, kind: 'error', message: '桌面端启动参数无效，请打开一次 Agents Anywhere 桌面端后重试。' }
  }
  if (!packaged && !(launchArgs as string[] | undefined)?.includes(appPath!)) {
    return { ok: false, kind: 'error', message: '桌面端启动参数无效，请打开一次 Agents Anywhere 桌面端后重试。' }
  }

  const rawSilentArgs = record['silentLaunchArgs']
  let silentLaunchArgs: string[] | undefined
  if (rawSilentArgs !== undefined) {
    if (!Array.isArray(rawSilentArgs) || rawSilentArgs.some(arg => typeof arg !== 'string' || !arg.trim())) {
      return { ok: false, kind: 'error', message: '桌面端静默启动参数无效，请打开一次 Agents Anywhere 桌面端后重试。' }
    }
    if (rawSilentArgs.length > 0) {
      silentLaunchArgs = rawSilentArgs as string[]
    }
  }

  const version = typeof record['version'] === 'string' && record['version'].trim() ? record['version'].trim() : undefined
  const args = (launchArgs as string[] | undefined) ?? []
  const declared = explicitScheme(record)
  const scheme: DesktopScheme = declared
    ?? (defaultV3
      ? 'dev.agentsanywhere.desktop.v3'
      : platform === 'darwin' && packaged
        ? await detectMacBundleScheme(executablePath, args)
        : inferScheme(executablePath, args))

  return {
    ok: true,
    target: {
      executablePath,
      launchArgs: args,
      packaged,
      scheme,
      ...(appPath !== undefined ? { appPath } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(silentLaunchArgs !== undefined ? { silentLaunchArgs } : {}),
    },
  }
}

async function resolveDetectionForTarget(
  target: DesktopLaunchTarget,
  platform: NodeJS.Platform,
  running: (target: DesktopProcessTarget, platform: NodeJS.Platform) => Promise<boolean>,
): Promise<DesktopDetection> {
  let alive: boolean
  try {
    alive = await running(target, platform)
  } catch {
    return { status: 'error', message: '无法确认 Agents Anywhere 桌面端是否正在运行，请检查进程查询权限后重试。' }
  }
  if (alive) {
    return {
      status: 'running',
      ...target,
      message: 'Agents Anywhere 桌面端正在运行，已交由桌面端管理本机设备。',
    }
  }
  if (target.packaged && target.scheme === 'dev.agentsanywhere.desktop.v3') {
    return {
      status: 'installed',
      ...target,
      message: '已检测到 Agents Anywhere 桌面端，已交由桌面端管理本机设备。',
    }
  }
  return { status: 'absent', message: 'Agents Anywhere 桌面端未运行，可以在插件中管理本机设备。' }
}

/**
 * Validate Desktop v3 (`desktop-v3.json`) or fallback (`connector-runtime.json`) installation records
 * and check whether the Desktop main process is currently alive.
 *
 * Packaged v3 installations return `installed` while stopped (so the plugin yields and may silently
 * launch Desktop with `silentLaunchArgs`), while unpackaged dev builds only yield while `running`.
 */
export async function detectDesktop(
  home = userInfo().homedir,
  platform: NodeJS.Platform = process.platform,
  running: (target: DesktopProcessTarget, platform: NodeJS.Platform) => Promise<boolean> = isDesktopRunning,
): Promise<DesktopDetection> {
  // 1. Prefer v3-exclusive `~/.agents-anywhere/desktop-v3.json`.
  let v3MissingMessage: string | undefined
  try {
    const v3Record = await readDesktopV3Install(home)
    if (v3Record) {
      const validated = await validateDesktopRecord(v3Record, platform, true)
      if (validated.ok) {
        return await resolveDetectionForTarget(validated.target, platform, running)
      }
      if (validated.kind === 'error') {
        return { status: 'error', message: validated.message }
      }
      v3MissingMessage = validated.message
    }
  } catch {
    return { status: 'error', message: '无法读取或验证桌面端安装记录，请检查文件格式与访问权限。' }
  }

  // 2. Fallback to `~/.agents-anywhere/connector-runtime.json` (`desktop` field).
  try {
    const machine = await readMachineState(home)
    const value = machine['desktop']
    if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
      throw new Error('安装记录无效')
    }
    const record = value as Record<string, unknown> | undefined | null
    if (!record) {
      return {
        status: 'absent',
        message: v3MissingMessage ?? '未找到桌面端安装记录，将使用插件内 Connector。',
      }
    }
    const validated = await validateDesktopRecord(record, platform, false)
    if (!validated.ok) {
      return validated.kind === 'missing'
        ? { status: 'absent', message: validated.message }
        : { status: 'error', message: validated.message }
    }
    return await resolveDetectionForTarget(validated.target, platform, running)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return { status: 'absent', message: '桌面端已不在原安装位置，将使用插件内 Connector。' }
    }
    return { status: 'error', message: '无法读取或验证桌面端安装记录，请检查文件格式与访问权限。' }
  }
}
