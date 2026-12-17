/**
 * Focus, cold-start, or silently background-launch Agents Anywhere Desktop (v3 or v2).
 * Derived from `Agents-Anywhere/dsh-bridge-next/src/host/desktop/launch.ts`.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { appBundle, launchEnvironment } from '../autostart.js'
import type { DesktopLaunchTarget, DesktopScheme } from './detect.js'

export const V3_DESKTOP_PROTOCOL = 'dev.agentsanywhere.desktop.v3'
export const V2_DESKTOP_PROTOCOL = 'agents-anywhere-desktop'

export interface DesktopLaunchOptions {
  /** Launch silently to system tray using `target.silentLaunchArgs` (e.g. `["--hidden"]`). */
  readonly silent?: boolean
}

export type DesktopLauncher = (target: DesktopLaunchTarget, url: string, options?: DesktopLaunchOptions) => Promise<void>

export interface ResolvedDesktopCommand {
  readonly kind: 'open' | 'spawn'
  readonly command: string
  readonly args: readonly string[]
  /** Never set `windowsHide: true` on GUI Desktop spawns so Windows does not swallow the first tray click window. */
  readonly windowsHide: boolean
}

/** 24 base64url characters, matching Desktop onboarding flow validation. */
export function newDesktopFlowId(): string {
  return randomBytes(18).toString('base64url')
}

export function desktopLaunchUrl(scheme: DesktopScheme, flowId = newDesktopFlowId()): string {
  if (scheme === V3_DESKTOP_PROTOCOL) {
    return `${V3_DESKTOP_PROTOCOL}://`
  }
  const params = new URLSearchParams({ source: 'dsh-plugin', flowId })
  return `${V2_DESKTOP_PROTOCOL}://onboarding?${params.toString()}`
}

/**
 * Pure platform command builder for launching Agents Anywhere Desktop silently (`--hidden`)
 * or interactively in the foreground.
 */
export function buildDesktopLaunchCommands(
  target: DesktopLaunchTarget,
  url: string,
  platform: NodeJS.Platform = process.platform,
  options: DesktopLaunchOptions = {},
): ResolvedDesktopCommand[] {
  if (options.silent) {
    const silentArgs = target.silentLaunchArgs?.filter(arg => arg.trim().length > 0) ?? []
    if (silentArgs.length === 0) {
      throw new Error('Installed Agents Anywhere Desktop does not declare silent launch arguments.')
    }
    if (target.packaged && platform === 'darwin') {
      const bundle = target.appPath?.endsWith('.app') ? target.appPath : appBundle(target.executablePath)
      const commands: ResolvedDesktopCommand[] = []
      if (bundle) {
        commands.push({
          kind: 'open',
          command: '/usr/bin/open',
          args: ['-g', '-a', bundle, '--args', ...target.launchArgs, ...silentArgs],
          windowsHide: true,
        })
      }
      commands.push({
        kind: 'spawn',
        command: target.executablePath,
        args: [...target.launchArgs, ...silentArgs],
        windowsHide: false,
      })
      return commands
    }
    return [{
      kind: 'spawn',
      command: target.executablePath,
      args: [...target.launchArgs, ...silentArgs],
      windowsHide: false,
    }]
  }

  if (target.packaged) {
    if (platform === 'darwin') {
      const bundle = target.appPath?.endsWith('.app') ? target.appPath : appBundle(target.executablePath)
      if (target.scheme === V3_DESKTOP_PROTOCOL) {
        return [
          ...(bundle ? [{ kind: 'open' as const, command: '/usr/bin/open', args: ['-a', bundle], windowsHide: true }] : []),
          { kind: 'open', command: '/usr/bin/open', args: [url], windowsHide: true },
          { kind: 'spawn', command: target.executablePath, args: [...target.launchArgs, url], windowsHide: false },
        ]
      }
      return [
        { kind: 'open', command: '/usr/bin/open', args: [url], windowsHide: true },
        ...(bundle ? [{ kind: 'open' as const, command: '/usr/bin/open', args: ['-a', bundle], windowsHide: true }] : []),
        { kind: 'spawn', command: target.executablePath, args: [...target.launchArgs, url], windowsHide: false },
      ]
    }
    if (platform === 'win32') {
      if (target.scheme === V3_DESKTOP_PROTOCOL) {
        return [{ kind: 'spawn', command: target.executablePath, args: [...target.launchArgs], windowsHide: false }]
      }
      return [{ kind: 'spawn', command: target.executablePath, args: [...target.launchArgs, url], windowsHide: false }]
    }
    if (platform === 'linux') {
      if (target.scheme === V3_DESKTOP_PROTOCOL) {
        return [
          { kind: 'spawn', command: target.executablePath, args: [...target.launchArgs], windowsHide: false },
          { kind: 'open', command: 'xdg-open', args: [url], windowsHide: true },
          { kind: 'spawn', command: target.executablePath, args: [...target.launchArgs, url], windowsHide: false },
        ]
      }
      return [
        { kind: 'open', command: 'xdg-open', args: [url], windowsHide: true },
        { kind: 'spawn', command: target.executablePath, args: [...target.launchArgs, url], windowsHide: false },
      ]
    }
  }
  return [{ kind: 'spawn', command: target.executablePath, args: [...target.launchArgs, url], windowsHide: false }]
}

async function openWithHandler(command: string, args: readonly string[]): Promise<void> {
  await promisify(execFile)(command, [...args], {
    timeout: 5_000,
    windowsHide: true,
    env: launchEnvironment(process.env),
  })
}

async function spawnDetached(executablePath: string, args: readonly string[], windowsHide: boolean): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executablePath, [...args], {
      detached: true,
      stdio: 'ignore',
      windowsHide,
      cwd: dirname(executablePath),
      env: launchEnvironment(process.env),
    })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/**
 * Launch, silently background-start, or focus Agents Anywhere Desktop (v3 or v2).
 */
export const launchDesktop: DesktopLauncher = async (target, url, options = {}) => {
  const commands = buildDesktopLaunchCommands(target, url, process.platform, options)
  let lastError: unknown
  for (const step of commands) {
    try {
      if (step.kind === 'open') {
        await openWithHandler(step.command, step.args)
      } else {
        await spawnDetached(step.command, step.args, step.windowsHide)
      }
      return
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Failed to launch Agents Anywhere Desktop'))
}
