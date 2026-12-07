/**
 * Focus or open an already-running Agents Anywhere Desktop (v3 or v2) instance.
 * Derived from `Agents-Anywhere/dsh-bridge-next/src/host/desktop/launch.ts`.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { appBundle } from '../autostart.js'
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
  await promisify(execFile)(command, args, { timeout: 5_000, windowsHide: true })
}

async function spawnDetached(executablePath: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executablePath, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/**
 * Packaged builds prefer OS URL protocol dispatch (`open` / `xdg-open`), with macOS `.app` bundle
 * activation and direct executable dispatch as fallbacks. Unpackaged development builds pass the URL
 * directly to the recorded Electron executable so its `second-instance` handler focuses the window.
 */
export const launchDesktop: DesktopLauncher = async (target, url) => {
  if (target.packaged) {
    if (process.platform === 'darwin') {
      try {
        await openWithHandler('/usr/bin/open', [url])
        return
      } catch {
        const bundle = appBundle(target.executablePath)
        if (bundle) {
          try {
            await openWithHandler('/usr/bin/open', ['-a', bundle])
            return
          } catch { /* Fall back to spawning the executable directly. */ }
        }
      }
    } else if (process.platform === 'linux') {
      try {
        await openWithHandler('xdg-open', [url])
        return
      } catch { /* Fall back to spawning the executable directly. */ }
    }
  }
  await spawnDetached(target.executablePath, [...target.launchArgs, url])
}
