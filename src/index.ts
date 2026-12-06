/**
 * DSH plugin entry: starts a local MeshCall Router on 127.0.0.1 and serves
 * native AAP v0.1 (`aap.v1.Agents`, `aap.v1.Sessions`) and ACP (`aa.dsh.bridge.v1.Acp`)
 * for this DeepSeek Harness. Clients reach it directly via MeshCall Router,
 * `@agents-anywhere/dsh-agent-bridge/client`, or the bundled stdio launcher.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { AcpBridge } from './bridge.js'
import { defaultConnectorDataDir } from './connector-settings.js'
import { ConnectorSupervisor } from './connector-supervisor.js'
import { fromCordis } from './host/log.js'
import { installManagement } from './management.js'
import { defaultHome } from './paths.js'

export const name = 'agents-anywhere-agent-bridge'
/** Sessions are created, prompted and followed through DSH's own Session Controller. */
export const inject = ['sessionController', 'workspaceRegistry']

export interface Config {
  /** Where endpoint records, router auth files and the launcher are written; defaults to `~/.agents-anywhere/dsh-agent-bridge`. */
  home?: string
  /** Loopback port for the local MeshCall Router on 127.0.0.1 (`0` = automatic ephemeral port). */
  routerPort?: number
  /** Data directory for the embedded `connector-v3` runtime; defaults to `~/.agents-anywhere/connector-v3`. */
  connectorDataDir?: string
  /** Whether to automatically start or attach to `connector-v3` on plugin activation (defaults to `true`). */
  connectorAutoStart?: boolean
}

export const Config: z<Config> = z.object({
  home: z.string().description('ACP/AAP 端点记录、Router 凭据与启动脚本所在目录，留空使用 ~/.agents-anywhere/dsh-agent-bridge'),
  routerPort: z.number().min(0).max(65535).step(1).default(0).description('本机 MeshCall Router 监听端口（仅绑定 127.0.0.1，0 为随机端口）'),
  connectorDataDir: z.string().description('Agents Anywhere Connector 数据目录，留空使用 ~/.agents-anywhere/connector-v3'),
  connectorAutoStart: z.boolean().default(true).description('启用插件时自动启动或复用本机 Agents Anywhere Connector（桌面端运行时自动让渡）'),
})

function envRouterPort(): number | undefined {
  const raw = process.env.DSH_AGENT_BRIDGE_PORT?.trim()
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : undefined
}

/**
 * Whether the plugin unloads on its own while DSH runs on: disabled, removed, uninstalled or reloaded.
 * When DSH stops, a scope around the plugin unloads first: an enclosing fiber has lost its id, or (the root,
 * which restarts rather than going away) has left the state it is in while plugins run.
 * @param active - the root fiber's state while the plugin started; Cordis keeps its values in a const enum.
 */
function unloadedAlone(ctx: Context, active: Context['fiber']['state']): boolean {
  for (let fiber = ctx.fiber; ;) {
    const parent = fiber.parent.fiber
    if (parent === fiber) return true
    if (parent.uid === null || parent.state !== active) return false
    fiber = parent
  }
}

/**
 * The root Context. Cordis in dsh 0.2.3 keys it by the global `cordis.root` symbol; the 0.2.2 releases expose `ctx.root`.
 * @param ctx - the plugin's Context.
 * @returns the root Context of the running DSH.
 */
function rootOf(ctx: Context): Context {
  const root = Reflect.get(ctx, Symbol.for('cordis.root')) as Context | undefined
  return root ?? (ctx as Context & { readonly root: Context }).root
}

export function apply(ctx: Context, config: Config): void {
  const log = fromCordis(ctx.logger)
  const home = config.home || defaultHome()
  const routerPort = envRouterPort() ?? (config.routerPort && config.routerPort > 0 ? config.routerPort : undefined)
  const bridge = new AcpBridge(ctx, { home, ...(routerPort !== undefined ? { routerPort } : {}) }, log)
  const connector = new ConnectorSupervisor({
    dataDir: config.connectorDataDir || defaultConnectorDataDir(),
    bridgeHome: home,
    entryPath: fileURLToPath(new URL('./connector.js', import.meta.url)),
    autoRecover: config.connectorAutoStart !== false,
    log,
  })
  const active = rootOf(ctx).fiber.state
  const bridgeStarted = bridge.start().catch(error => log.error('agent-bridge: bridge endpoint failed to start', error))
  const started = bridgeStarted.then(async () => {
    if (config.connectorAutoStart !== false) {
      await connector.start().catch(error => log.warn('agent-bridge: connector startup failed', error))
    }
  })
  installManagement(ctx, bridge, home, bridgeStarted, connector)
  ctx.effect(() => {
    return async () => {
      // Read before anything is awaited: the enclosing scopes are what tells the two apart.
      const alone = unloadedAlone(ctx, active)
      await started
      await Promise.allSettled([connector.close(), bridge.close()])
      // A DSH that stops keeps the launcher, to be started again by the next editor.
      if (alone) await bridge.withdrawLauncher().catch(error => log.warn('agent-bridge: could not withdraw the launcher', error))
    }
  }, 'agents-anywhere-agent-bridge')
}
