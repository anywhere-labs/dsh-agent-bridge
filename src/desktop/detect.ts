/**
 * Read-only detection of running Agents Anywhere Desktop (v3 or v2).
 * Only yields (`running`) when a verified Desktop main process is currently alive;
 * stale installation records alone never disable the plugin's embedded Connector.
 */
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute } from 'node:path'
import { readMachineState } from './local-runtime.js'
import { findDesktopV3Process, isDesktopRunning, type DesktopProcessTarget } from './process.js'

export type DesktopScheme = 'dev.agentsanywhere.desktop.v3' | 'agents-anywhere-desktop'

export interface DesktopLaunchTarget extends DesktopProcessTarget {
  scheme: DesktopScheme
}

export type DesktopDetection =
  | { status: 'absent'; message: string }
  | ({ status: 'running'; message: string } & DesktopLaunchTarget)
  | { status: 'error'; message: string }

export interface DetectDesktopDeps {
  findV3?: (home: string, platform: NodeJS.Platform) => Promise<DesktopProcessTarget | null>
  isRecordedRunning?: (target: DesktopProcessTarget, platform: NodeJS.Platform) => Promise<boolean>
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
    try {
      if (!(await running(target, platform))) {
        return { status: 'absent', message: 'Agents Anywhere 桌面端未运行，可以在插件中管理本机设备。' }
      }
    } catch {
      return { status: 'error', message: '无法确认 Agents Anywhere 桌面端是否正在运行，请检查进程查询权限后重试。' }
    }
    return {
      status: 'running',
      ...target,
      scheme: inferScheme(executablePath, args),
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
 * Detect whether Agents Anywhere Desktop (v3 or v2) is currently running on this machine.
 * Checks live v3 Desktop processes first so a stale v2 `connector-runtime.json` never masks v3.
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
  if (recorded.status !== 'absent') return recorded
  if (v3Error) {
    return { status: 'error', message: '无法确认 Agents Anywhere 桌面端是否正在运行，请检查进程查询权限后重试。' }
  }
  return recorded
}
