/** Dynamic capability calculation for DSH under AAP v0.1. Pure. */

import { cap, type AgentCapabilities, type Session, type SessionAction, type SessionCapabilities } from '@anywhere-labs/aap'

export const DSH_AGENT_ID = 'dsh'
export const DSH_AGENT_TITLE = 'DeepSeek Harness'

/**
 * Session actions DSH advertises to AAP clients. DSH archives a session by hiding it from its own list and keeps the
 * transcript restorable, so `archive` maps onto `WorkspaceRegistry.archiveSession` and `unarchive` onto
 * `unarchiveSession`. A connector that runs these through `set_session_archived(..., also_agent)` gets one shared
 * archived state instead of an AA-only flag.
 */
export const ARCHIVE_ACTION_ID = 'archive'
export const UNARCHIVE_ACTION_ID = 'unarchive'

export interface SessionCapabilityInput {
  status: Session['status']
  canRename: boolean
  hasAttachments: boolean
  modelAcceptsImage: boolean
  hasFileUpload: boolean
}

export function buildAgentCapabilities(ready: boolean): AgentCapabilities {
  return {
    create_session: cap(true, ready, ready ? undefined : 'host_not_ready'),
    get_sessions: cap(true, true),
    watch_sessions: cap(true, true),
    inspect_context: cap(true, true),
  }
}

export function buildSessionCapabilities(input: SessionCapabilityInput): SessionCapabilities {
  const busy = input.status === 'running' || input.status === 'waiting_interaction'
  const imageReason = !input.hasAttachments
    ? 'attachments_unavailable'
    : !input.modelAcceptsImage
      ? 'model_no_vision'
      : undefined

  return {
    send: busy ? cap(true, false, 'turn_running') : cap(true, true),
    steer: busy ? cap(true, true) : cap(true, false, 'no_active_turn'),
    queue: busy ? cap(true, true) : cap(true, false, 'session_idle'),
    interrupt: busy ? cap(true, true) : cap(true, false, 'no_active_turn'),
    rename: cap(input.canRename, input.canRename, input.canRename ? undefined : 'session_title_unavailable'),
    delete: busy ? cap(true, false, 'turn_running') : cap(true, true),
    fork: busy ? cap(true, false, 'turn_running') : cap(true, true),
    rewind: cap(false),
    set_selections: cap(true, true),
    run_command: cap(true, true),
    input_image: cap(input.hasAttachments, input.hasAttachments && input.modelAcceptsImage, imageReason),
    input_audio: cap(false),
    input_file: cap(input.hasFileUpload, input.hasFileUpload, input.hasFileUpload ? undefined : 'file_upload_unavailable'),
  }
}

/**
 * The archive action a listed session advertises. DSH lists only unarchived sessions, so `unarchive` is accepted by
 * `runSessionAction` without being shown as a button. A running turn disables archiving: DSH refuses to archive a
 * session while an agent is still working in it.
 */
export function buildSessionActions(status: Session['status']): SessionAction[] {
  const busy = status === 'running' || status === 'waiting_interaction'
  return [
    {
      id: ARCHIVE_ACTION_ID,
      label: '归档',
      description: '在 DSH 中归档这个会话，之后可以在 DSH 里恢复',
      kind: 'button',
      tone: 'default',
      ...(busy ? { disabled: true, disabled_reason: 'turn_running' } : {}),
    },
  ]
}
