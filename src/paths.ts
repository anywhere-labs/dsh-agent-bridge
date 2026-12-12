/** Per-user locations shared by the DSH plugin and its RPC clients. Node built-ins only. */

import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'

export { RPC_SERVICE } from './contract.js'

/**
 * `~/.agents-anywhere/dsh-agent-bridge` under the operating-system user's home. It does
 * not follow DSH_HOME, so the launcher and AA Connector find every DSH process of this user.
 */
export function defaultHome(): string {
  return join(userInfo().homedir, '.agents-anywhere', 'dsh-agent-bridge')
}

export function defaultConnectorDataDir(): string {
  const configured = process.env.AA_CONNECTOR_DATA_DIR?.trim()
  return configured || join(homedir(), '.agents-anywhere', 'connector-v3')
}

export function endpointsDirectory(home: string): string {
  return join(home, 'endpoints')
}

export function routerAuthDirectory(home: string): string {
  return join(home, 'router-auth')
}

export function routerAuthPath(home: string, instanceId: string): string {
  return join(routerAuthDirectory(home), `${instanceId}.json`)
}

export function launcherPath(home: string, platform: NodeJS.Platform = process.platform): string {
  return join(home, 'bin', platform === 'win32' ? 'dsh-agent-bridge.cmd' : 'dsh-agent-bridge')
}

export function orchesCliPath(home: string, platform: NodeJS.Platform = process.platform): string {
  return join(home, 'bin', platform === 'win32' ? 'orches.cmd' : 'orches')
}

/** What the launcher runs, as JSON, for programs that start the bridge without a shell. */
export function launchInfoPath(home: string): string {
  return join(home, 'bin', 'dsh-agent-bridge.json')
}

export function logsDirectory(home: string): string {
  return join(home, 'logs')
}
