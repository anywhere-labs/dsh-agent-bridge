/**
 * Built-in DSH runtime skill for coordinating local Connector agents natively via
 * `list_connector_agents`, `list_connector_sessions`, `read_connector_session`, and `connector_subagent`.
 * Registered whenever the Orches native toolset is mounted on `ctx.skills`.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-skill'
import type { Log } from '../host/log.js'

export const ORCHES_LOCAL_SKILL_NAME = 'orches-local-agents'

export const ORCHES_LOCAL_SKILL_CONTENT = `# Coordinating Local Connector Agents (Native DSH Tools)

Use this workflow when coordinating coding agents installed on this machine (such as \`claude\`, \`codex\`, \`opencode\`, \`pi\`, etc.) through DSH's native Connector bridge tools.

## 1. Discover Before Acting
- Always call \`list_connector_agents\` first to verify which local agents are installed, enabled, and authenticated (never guess agent IDs or model names).
- Call \`list_connector_sessions\` to inspect existing sessions hosted by local agents. You can filter with \`agent\`, \`cwd\`, \`query\`, \`state\`, and \`updated_after\`, and paginate with \`offset\` / \`limit\`.

## 2. Read Bounded Transcripts
- Use \`read_connector_session\` to inspect context from an existing local agent session instead of reading raw agent state files manually.
- Default reads fetch up to 6 recent turns within a 24,000-character budget with \`include_tool_details: false\`.
- If \`has_more\` is true and you need earlier context, pass \`before_turn_seq\` using the returned \`next_before_turn_seq\` cursor. Enable \`include_tool_details: true\` or \`include_thinking: true\` only when deep debugging requires them.
- Always check \`session.read_only\` (\`read_only_reason\`) and \`pending_interactions\`: if a session is locked or read-only, do not attempt to mutate or hijack it—report its state or start a new session instead.

## 3. Delegate Tasks with Native DSH Tracking
- Use \`connector_subagent\` to delegate self-contained tasks to another local agent on this machine (never pass \`agent: "dsh"\` recursively).
- \`connector_subagent\` runs inside a native DSH subagent card with live tool progress, permission approval bubbling, and multi-turn follow-up via \`send_message\`—let the delegated subagent report back rather than polling in a tight loop.
- Prefer passing clear, self-contained instructions, target working directory/files, and expected verification in the initial prompt.
`

export function registerOrchesLocalAgentsSkill(ctx: Context, log?: Log): () => void {
  const skills = ctx.get('skills')
  if (!skills) return () => {}
  try {
    return skills.register({
      name: ORCHES_LOCAL_SKILL_NAME,
      description: 'Workflow guide for discovering local Connector agents/sessions, reading bounded history, and delegating tasks via native DSH tools.',
      whenToUse: 'When orchestrating or inspecting other coding agents on this machine through list_connector_agents, list_connector_sessions, read_connector_session, or connector_subagent.',
      source: 'plugin:@agents-anywhere/dsh-agent-bridge',
      provider: '@agents-anywhere/dsh-agent-bridge',
      invocation: {
        modelInvocable: true,
        userInvocable: true,
      },
      content: ORCHES_LOCAL_SKILL_CONTENT,
    })
  } catch (error) {
    log?.warn('proxy: failed to register built-in orches-local-agents skill', error)
    return () => {}
  }
}
