/**
 * Focus or open an already-running Agents Anywhere Desktop (v3 or v2) instance.
 * Derived from `Agents-Anywhere/dsh-bridge-next/src/host/desktop/launch.ts`.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { appBundle, launchEnvironment } from '../autostart.js'
import type { DesktopLaunchTarget, DesktopScheme } from './detect.js'

export const V3_DESKTOP_PROTOCOL = 'dev.agentsanywhere.desktop.v3'
export const V2_DESKTOP_PROTOCOL = 'agents-anywhere-desktop'

export type DesktopLauncher = (target: DesktopLaunchTarget, url: string) => Promise<void>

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

async function openWithHandler(command: string, args: string[]): Promise<void> {
  await promisify(execFile)(command, args, {
    timeout: 5_000,
    windowsHide: true,
    env: launchEnvironment(process.env),
  })
}

async function spawnDetached(executablePath: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executablePath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: launchEnvironment(process.env),
    })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/**
 * Launch or focus Agents Anywhere Desktop (v3 or v2).
 * Packaged v3 builds prefer native app activation (`open -a` on macOS, direct executable spawn on
 * Windows/Linux so Electron's `activate` / `second-instance` handler focuses or cold-starts reliably),
 * with URL protocol dispatch (`open` / `xdg-open`) as fallback; v2 preserves URL onboarding params.
 */
export const launchDesktop: DesktopLauncher = async (target, url) => {
  if (target.packaged) {
    if (process.platform === 'darwin') {
      const bundle = appBundle(target.executablePath)
      if (target.scheme === V3_DESKTOP_PROTOCOL) {
        if (bundle) {
          try {
            await openWithHandler('/usr/bin/open', ['-a', bundle])
            return
          } catch { /* Fall back to URL protocol or direct executable launch. */ }
        }
        try {
          await openWithHandler('/usr/bin/open', [url])
          return
        } catch { /* Fall back to spawning the executable directly. */ }
      } else {
        try {
          await openWithHandler('/usr/bin/open', [url])
          return
        } catch {
          if (bundle) {
            try {
              await openWithHandler('/usr/bin/open', ['-a', bundle])
              return
            } catch { /* Fall back to spawning the executable directly. */ }
          }
        }
      }
    } else if (process.platform === 'win32') {
      if (target.scheme === V3_DESKTOP_PROTOCOL) {
        await spawnDetached(target.executablePath, [...target.launchArgs])
        return
      }
    } else if (process.platform === 'linux') {
      if (target.scheme === V3_DESKTOP_PROTOCOL) {
        try {
          await spawnDetached(target.executablePath, [...target.launchArgs])
          return
        } catch {
          try {
            await openWithHandler('xdg-open', [url])
            return
          } catch { /* Fall through to spawn with URL below. */ }
        }
      } else {
        try {
          await openWithHandler('xdg-open', [url])
          return
        } catch { /* Fall back to spawning the executable directly. */ }
      }
    }
  }
  await spawnDetached(target.executablePath, [...target.launchArgs, url])
}
