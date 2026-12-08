/** Cross-platform Host helper to open a Host-owned folder in the local file manager. */
import { execFile, spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { promisify } from 'node:util'
import { launchEnvironment } from './autostart.js'

export function canOpenFolders(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return platform === 'darwin' || platform === 'win32' || Boolean(env['DISPLAY'] || env['WAYLAND_DISPLAY'])
}

export function openFolderCommand(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; detached: boolean } {
  if (platform === 'darwin') return { command: '/usr/bin/open', args: [targetPath], detached: false }
  if (platform === 'win32') return { command: 'explorer.exe', args: [targetPath], detached: true }
  return { command: 'xdg-open', args: [targetPath], detached: false }
}

/** Ensures `targetPath` exists and opens it in the OS file manager; called only for Host-owned paths. */
export async function openFolder(targetPath: string): Promise<void> {
  if (!canOpenFolders()) throw new Error('当前环境不支持打开本机目录。')
  await mkdir(targetPath, { recursive: true, mode: 0o700 })
  const env = launchEnvironment(process.env)
  const spec = openFolderCommand(targetPath)
  try {
    if (spec.detached) {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(spec.command, spec.args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env,
        })
        child.once('error', reject)
        child.once('spawn', () => {
          child.unref()
          resolve()
        })
      })
    } else {
      await promisify(execFile)(spec.command, spec.args, {
        timeout: 5_000,
        windowsHide: true,
        env,
      })
    }
  } catch {
    throw new Error('无法打开日志目录，请检查本机文件管理器是否可用。')
  }
}
