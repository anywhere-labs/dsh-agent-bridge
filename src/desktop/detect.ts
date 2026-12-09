/**
 * Read-only detection of Agents Anywhere Desktop (v3 or v2).
 * Reads `desktop` from `~/.agents-anywhere/connector-runtime.json` (with legacy `.agentsanywhere`
 * fallback via `readMachineState`), validates the installation record, and yields (`running`)
 * only while the recorded Desktop main process is currently alive.
 */
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, posix } from 'node:path'
import { readMachineState } from './local-runtime.js'
import { isDesktopRunning, type DesktopProcessTarget } from './process.js'

export type DesktopScheme = 'dev.agentsanywhere.desktop.v3' | 'agents-anywhere-desktop'

export interface DesktopLaunchTarget extends DesktopProcessTarget {
  scheme: DesktopScheme
}

export type DesktopDetection =
  | { status: 'absent'; message: string }
  | ({ status: 'running'; message: string } & DesktopLaunchTarget)
  | { status: 'error'; message: string }

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === code)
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

/**
 * Validate `~/.agents-anywhere/connector-runtime.json`'s `desktop` record and verify its main process is alive.
 * Installation alone does not hand off the plugin (`absent` while Desktop is not running).
 */
export async function detectDesktop(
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
    const scheme = platform === 'darwin' && target.packaged
      ? await detectMacBundleScheme(executablePath, args)
      : inferScheme(executablePath, args)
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
