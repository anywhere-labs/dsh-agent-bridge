/**
 * Optional Cordis subpath component (`@agents-anywhere/dsh-agent-bridge/orches-cli`).
 * Disabled by default in `cordis.patch.yml`; when enabled in DSH, writes the bundled
 * `orches` CLI shim under `<bridgeHome>/bin/`, detects any existing system `orches`,
 * and registers the `agents-anywhere-orches-cli` local-orchestration skill on `ctx.skills`.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-skill'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import {
  detectSystemOrchesCli,
  withdrawOrchesCliLauncher,
  writeOrchesCliLauncher,
  type OrchesCliTarget,
} from './orches-cli-launcher.js'
import { defaultConnectorDataDir, defaultHome, orchesCliPath } from './paths.js'

export const name = 'agents-anywhere-orches-cli'
export const ORCHES_CLI_SKILL_NAME = 'agents-anywhere-orches-cli'

export interface Config {
  /** Where the bundled `orches` CLI shim is written; defaults to `~/.agents-anywhere/dsh-agent-bridge`. */
  home?: string
  /** Data directory for the Agents Anywhere Connector; defaults to `~/.agents-anywhere/connector-v3`. */
  connectorDataDir?: string
}

export const Config: z<Config> = z.object({
  home: z.string().description('Orches CLI 入口脚本所在目录，留空使用 ~/.agents-anywhere/dsh-agent-bridge'),
  connectorDataDir: z.string().description('Agents Anywhere Connector 数据目录，留空使用 ~/.agents-anywhere/connector-v3'),
})

export function buildOrchesCliSkillContent(options: {
  readonly shimPath: string
  readonly systemCliPath?: string | undefined
  readonly connectorDataDir: string
}): string {
  const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`
  const cliCmd = options.systemCliPath ? 'orches' : quote(options.shimPath)
  const pathsNote = options.systemCliPath
    ? `- System \`orches\` detected on \`PATH\`: \`${options.systemCliPath}\`\n- Bundled DSH \`orches\` shim: \`${options.shimPath}\``
    : `- Bundled DSH \`orches\` shim: \`${options.shimPath}\` (add its \`bin\` directory to \`PATH\` or call it by full path)`

  return `# Agents Anywhere Orches CLI (Local Agents)

Use the Agents Anywhere \`orches\` CLI from shell commands when coordinating coding agents, workspace files, one-shot shell commands, and persistent interactive terminals on this machine.

## Command Entrypoints
${pathsNote}
- Connector data dir: \`${options.connectorDataDir}\`

## Mode & Prerequisites
- Pass \`--local\` (and \`--json\` for structured machine-readable output) to target this machine directly via the running Connector's local MCP endpoint (\`<dataDir>/local-mcp.json\`).
- Local MCP is enabled automatically when the Connector is offline or signed in under normal mode, and is disabled in encrypted mode.
- Always run \`${cliCmd} status --local --json\` first if unsure whether the local Connector endpoint is reachable.

## Core Local Workflow
1. **Discover before acting**:
   - \`${cliCmd} --local agents --json\` — list available agents on this machine and their status/auth state.
   - \`${cliCmd} --local sessions ls [--agent <id>] [--cwd <dir>] [--query <text>] [--state <state>] [--limit 20] [--offset 0] --json\`
2. **Read bounded session history**:
   - \`${cliCmd} --local sessions read <session_id> [--max-turns 6] [--before-turn-seq <seq>] [--max-chars 24000] --json\`
   - Respect \`session.read_only\` (\`read_only_reason\`) and \`pending_interactions\`: never force writes into a locked session; create a new session or respond to a pending interaction explicitly with \`sessions approve\`.
3. **Create, message & wait cleanly**:
   - \`${cliCmd} --local sessions create <agent_id> <cwd> --prompt "..." --json\`
   - \`${cliCmd} --local sessions send <session_id> --prompt "..." --json\`
   - \`${cliCmd} --local sessions wait <session_id> [--after-turn-seq <seq>] --json\` (prefer waiting over tight polling loops)
4. **Files, Shell & Persistent Terminals**:
   - Files: \`files ls\`, \`files search\`, \`files read\`, \`files write\`
   - One-shot commands: \`exec [--cwd <dir>] -- <command...>\`
   - Interactive PTYs: \`term ls\`, \`term open\`, \`term read\`, \`term write\`, \`term close\`
`
}

function unloadedAlone(ctx: Context, active: Context['fiber']['state']): boolean {
  for (let fiber = ctx.fiber; ;) {
    const parent = fiber.parent.fiber
    if (parent === fiber) return true
    if (parent.uid === null || parent.state !== active) return false
    fiber = parent
  }
}

function rootOf(ctx: Context): Context {
  const root = Reflect.get(ctx, Symbol.for('cordis.root')) as Context | undefined
  return root ?? (ctx as Context & { readonly root: Context }).root
}

export function apply(ctx: Context, config: Config): void {
  const home = config.home || defaultHome()
  const connectorDataDir = config.connectorDataDir || defaultConnectorDataDir()
  const connectorScript = fileURLToPath(new URL('./connector.js', import.meta.url))
  const shimPath = orchesCliPath(home)
  const target: OrchesCliTarget = {
    runtime: process.execPath,
    electron: Boolean(process.versions.electron),
    connectorScript,
    connectorDataDir,
  }
  const active = rootOf(ctx).fiber.state

  const written = writeOrchesCliLauncher(home, target).catch((error) => {
    ctx.logger.warn('orches-cli: could not write CLI shim', error)
    return undefined
  })

  const systemCliPath = detectSystemOrchesCli({ excludePath: shimPath })

  ctx.inject(['skills'], (skillCtx) => {
    const skills = skillCtx.get('skills')
    if (!skills) return
    let dispose = () => {}
    try {
      dispose = skills.register({
        name: ORCHES_CLI_SKILL_NAME,
        description: 'Run Agents Anywhere Orches CLI commands to discover local agents, inspect or drive local sessions, files, and persistent terminals.',
        whenToUse: 'When using the bundled `orches` CLI from shell commands to coordinate other coding agents, files, or interactive PTYs on this machine.',
        source: 'plugin:@agents-anywhere/dsh-agent-bridge/orches-cli',
        provider: '@agents-anywhere/dsh-agent-bridge/orches-cli',
        invocation: {
          modelInvocable: true,
          userInvocable: true,
        },
        content: buildOrchesCliSkillContent({
          shimPath,
          ...(systemCliPath ? { systemCliPath } : {}),
          connectorDataDir,
        }),
      })
    } catch (error) {
      skillCtx.logger.warn('orches-cli: failed to register skill', error)
    }
    skillCtx.effect(() => dispose, 'agents-anywhere-orches-cli-skill')
  })

  ctx.effect(() => {
    return async () => {
      const alone = unloadedAlone(ctx, active)
      await written
      if (alone) {
        await withdrawOrchesCliLauncher(home).catch((error) => {
          ctx.logger.warn('orches-cli: could not withdraw CLI shim', error)
        })
      }
    }
  }, 'agents-anywhere-orches-cli')
}
