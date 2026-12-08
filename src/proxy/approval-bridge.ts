/**
 * Bridges blocking AAP `Interaction`s emitted by external Connector-hosted agents
 * (permission prompts, forms, text inputs) into DSH's native `ctx.userQuestions`
 * cards on the live root session — so even subagents running in child sessions
 * bubble approvals cleanly into the user's main conversation.
 */

import { AapClient, AapError, type Interaction, type InteractionAction } from '@anywhere-labs/aap'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionOption,
} from '@deepseek-ai/dsh-user-questions'
import type { Log } from '../host/log.js'
import { isFullAccessPermission } from './selections.js'

const IGNORED_QUESTION_ERROR_CODES = new Set(['ASK_ABORTED', 'NO_PROVIDER', 'CALLER_NOT_LIVE'])

function isIgnoredUserQuestionError(error: unknown): { ignored: boolean; code?: string } {
  if (!(error instanceof Error)) return { ignored: false }
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && IGNORED_QUESTION_ERROR_CODES.has(code)) {
    return { ignored: true, code }
  }
  return { ignored: false }
}

type ButtonAction = Extract<InteractionAction, { kind: 'button' }>
type FormAction = Extract<InteractionAction, { kind: 'form' }>
type TextInputAction = Extract<InteractionAction, { kind: 'text_input' }>

interface InteractionPlan {
  questions: AskUserQuestionItem[]
  resolveSubmission(answer: AskUserQuestionAnswer): { actionId: string; input?: unknown } | undefined
}

function buttonDetail(interaction: Interaction): string {
  const parts: string[] = []
  if (interaction.summary) parts.push(interaction.summary)
  if (interaction.metrics && interaction.metrics.length > 0) {
    parts.push(interaction.metrics.map(m => `${m.label}: ${m.value}`).join('\n'))
  }
  const combined = parts.join('\n\n').trim()
  return combined || interaction.title || 'Permission requested by external agent'
}

function matchesReject(action: ButtonAction): boolean {
  if (action.tone === 'danger') return true
  const hay = `${action.id} ${action.label}`.toLowerCase()
  return /\b(reject|deny|decline|refuse|abort|cancel|disallow)\b/u.test(hay) || /拒绝|取消|不允许/u.test(hay)
}

function matchesAlways(action: ButtonAction): boolean {
  const hay = `${action.id} ${action.label}`.toLowerCase()
  return /\b(always|forever|persist|remember|allow_always)\b/u.test(hay) || /始终|总是|永久/u.test(hay)
}

function matchesApprove(action: ButtonAction): boolean {
  if (action.tone === 'accent' || action.tone === 'success') return true
  const hay = `${action.id} ${action.label}`.toLowerCase()
  return /\b(allow|approve|accept|confirm|grant|allow_once|yes|ok)\b/u.test(hay) || /允许|批准|同意|确认/u.test(hay)
}

/**
 * Pick a safe approving button action for automated approval when DSH's active root
 * session runs with full access (`danger-full-access` / `bypass`). Returns `undefined`
 * for non-permission interactions (`question`, `plan_review`) or unrecognized buttons.
 */
export function pickAutoApproveAction(interaction: Interaction): ButtonAction | undefined {
  if (interaction.role !== 'permission') return undefined
  const buttons = interaction.actions.filter(
    (a): a is ButtonAction => a.kind === 'button' && !matchesReject(a),
  )
  if (buttons.length === 0) return undefined
  return buttons.find(matchesAlways) ?? buttons.find(matchesApprove)
}

function buildPermissionPlan(agentId: string, interaction: Interaction): InteractionPlan | undefined {
  const buttons = interaction.actions.filter((a): a is ButtonAction => a.kind === 'button')
  if (buttons.length === 0) return undefined

  const detail = buttonDetail(interaction)
  const title = `[${agentId}] ${interaction.title || 'Permission request'}`

  if (buttons.length >= 2 && buttons.length <= 3) {
    let rejectBtn = buttons.find(matchesReject)
    let alwaysBtn = buttons.find(b => b !== rejectBtn && matchesAlways(b))
    let approveBtn = buttons.find(b => b !== rejectBtn && b !== alwaysBtn && matchesApprove(b))
    if (!approveBtn) {
      approveBtn = buttons.find(b => b !== rejectBtn && b !== alwaysBtn)
    }
    if (!rejectBtn && buttons.length === 2) {
      rejectBtn = buttons.find(b => b !== approveBtn)
    }
    if (buttons.length === 3 && !alwaysBtn) {
      alwaysBtn = buttons.find(b => b !== approveBtn && b !== rejectBtn)
    }

    const mapped = [approveBtn, rejectBtn, ...(alwaysBtn ? [alwaysBtn] : [])].filter(
      (b): b is ButtonAction => b !== undefined,
    )
    const uniqueActionIds = new Set(mapped.map(b => b.id))
    const uniqueLabels = new Set(mapped.map(b => b.label))

    if (
      approveBtn
      && rejectBtn
      && mapped.length === buttons.length
      && uniqueActionIds.size === buttons.length
      && uniqueLabels.size === buttons.length
    ) {
      const labelToAction = new Map<string, ButtonAction>()
      const options: AskUserQuestionOption[] = mapped.map((action) => {
        labelToAction.set(action.label, action)
        return {
          label: action.label,
          ...(action.confirm ? { description: action.confirm } : {}),
        }
      })

      return {
        questions: [{
          id: interaction.id,
          header: agentId,
          question: title,
          detail,
          options,
          intent: {
            kind: 'approval',
            approve: approveBtn.label,
            reject: rejectBtn.label,
            ...(alwaysBtn ? { always: alwaysBtn.label } : {}),
            subject: { name: `[${agentId}] ${interaction.title || 'External Agent'}` },
          },
        }],
        resolveSubmission(answer) {
          const item = answer.answers.find(a => a.id === interaction.id) ?? answer.answers[0]
          const chosenLabel = item?.selected[0] ?? item?.custom?.trim()
          if (!chosenLabel) return undefined
          const matched = labelToAction.get(chosenLabel)
          if (!matched) return undefined
          return { actionId: matched.id }
        },
      }
    }
  }

  // Generic single-select fallback for >3 button options or non-standard permission sets.
  const labelToAction = new Map<string, ButtonAction>()
  const usedLabels = new Set<string>()
  const options: AskUserQuestionOption[] = buttons.map((action) => {
    let label = action.label
    if (usedLabels.has(label)) label = `${action.label} (${action.id})`
    usedLabels.add(label)
    labelToAction.set(label, action)
    return { label, ...(action.confirm ? { description: action.confirm } : {}) }
  })

  return {
    questions: [{
      id: interaction.id,
      header: agentId,
      question: title,
      detail,
      options,
    }],
    resolveSubmission(answer) {
      const item = answer.answers.find(a => a.id === interaction.id) ?? answer.answers[0]
      const chosenLabel = item?.selected[0] ?? item?.custom?.trim()
      if (!chosenLabel) return undefined
      const matched = labelToAction.get(chosenLabel)
      return matched ? { actionId: matched.id } : undefined
    },
  }
}

function buildFormPlan(agentId: string, interaction: Interaction): InteractionPlan | undefined {
  const formAction = interaction.actions.find((a): a is FormAction => a.kind === 'form')
  if (formAction && formAction.fields.length > 0) {
    const labelMaps = new Map<string, Map<string, string>>()
    const questions: AskUserQuestionItem[] = formAction.fields.map((field) => {
      const detailParts = [interaction.title, interaction.summary, field.description].filter(Boolean)
      const detail = detailParts.join('\n\n').trim() || undefined
      if (field.input.type === 'single_select' || field.input.type === 'multi_select') {
        const map = new Map<string, string>()
        const used = new Set<string>()
        const options: AskUserQuestionOption[] = field.input.options.map((opt) => {
          let label = opt.label
          if (used.has(label)) label = `${opt.label} (${opt.value})`
          used.add(label)
          map.set(label, opt.value)
          return {
            label,
            ...(opt.description ? { description: opt.description } : {}),
          }
        })
        labelMaps.set(field.id, map)
        return {
          id: field.id,
          header: `[${agentId}] ${interaction.title || formAction.label}`,
          question: field.label,
          ...(detail ? { detail } : {}),
          ...(options.length > 0 ? { options } : {}),
          ...(field.input.type === 'multi_select' ? { multiSelect: true } : {}),
        }
      }

      const hintParts = [detail, field.input.placeholder, field.input.default_value ? `Default: ${field.input.default_value}` : undefined]
        .filter(Boolean)
        .join('\n')
      return {
        id: field.id,
        header: `[${agentId}] ${interaction.title || formAction.label}`,
        question: field.label,
        ...(hintParts ? { detail: hintParts } : {}),
      }
    })

    return {
      questions,
      resolveSubmission(answer) {
        const payload: Record<string, unknown> = {}
        for (const field of formAction.fields) {
          const item = answer.answers.find(a => a.id === field.id)
          if (!item) continue
          const valueMap = labelMaps.get(field.id)
          if (field.input.type === 'multi_select') {
            const values = item.selected.map(label => valueMap?.get(label) ?? label)
            if (item.custom !== undefined && item.custom.trim()) values.push(item.custom.trim())
            payload[field.id] = values
          } else if (field.input.type === 'single_select') {
            const selected = item.selected[0]
            if (selected !== undefined) payload[field.id] = valueMap?.get(selected) ?? selected
            else if (item.custom !== undefined) payload[field.id] = item.custom
          } else {
            payload[field.id] = item.custom ?? item.selected[0] ?? field.input.default_value ?? ''
          }
        }
        return { actionId: formAction.id, input: payload }
      },
    }
  }

  const textAction = interaction.actions.find((a): a is TextInputAction => a.kind === 'text_input')
  if (textAction) {
    const detail = [interaction.summary, textAction.placeholder].filter(Boolean).join('\n\n').trim() || undefined
    return {
      questions: [{
        id: interaction.id,
        header: agentId,
        question: `[${agentId}] ${interaction.title || textAction.label}`,
        ...(detail ? { detail } : {}),
      }],
      resolveSubmission(answer) {
        const item = answer.answers.find(a => a.id === interaction.id) ?? answer.answers[0]
        const text = item?.custom ?? item?.selected[0] ?? textAction.initial_value ?? ''
        return { actionId: textAction.id, input: text }
      },
    }
  }

  return undefined
}

export function buildInteractionPlan(agentId: string, interaction: Interaction): InteractionPlan | undefined {
  if (interaction.role === 'permission') {
    return buildPermissionPlan(agentId, interaction)
      ?? buildFormPlan(agentId, interaction)
  }
  return buildFormPlan(agentId, interaction)
    ?? buildPermissionPlan(agentId, interaction)
}

interface ActiveSessionInteractions {
  readonly controllers: Map<string, AbortController>
}

export class ApprovalBridge {
  private readonly sessions = new Map<string, ActiveSessionInteractions>()

  constructor(
    private readonly ctx: Context,
    private readonly log: Log,
  ) {}

  /** Resolve the live root `Agent` where `ctx.userQuestions.ask()` can surface prompts. */
  resolveTargetRootAgent(dshSessionId: string): Agent | undefined {
    const agents = this.ctx.get('agents')
    if (!agents) return undefined
    const agent = agents.get(dshSessionId as Agent['id'])
    if (!agent) return undefined
    if (agent.session.header.origin !== 'subagent') {
      return agent
    }
    const subagents = this.ctx.get('subagents')
    if (!subagents) return undefined
    try {
      const root = subagents.rootOf(agent)
      if (agents.get(root.id) !== root || root.session.header.origin === 'subagent') {
        return undefined
      }
      return root
    } catch {
      return undefined
    }
  }

  /** Synchronize the active blocking interactions for a Connector session watch snapshot. */
  syncInteractions(
    dshSessionId: string,
    connectorSessionId: string,
    agentId: string,
    aap: AapClient,
    interactions: readonly Interaction[],
  ): void {
    let bucket = this.sessions.get(dshSessionId)
    if (!bucket) {
      bucket = { controllers: new Map() }
      this.sessions.set(dshSessionId, bucket)
    }

    const blockingIds = new Set<string>()
    for (const interaction of interactions) {
      if (!interaction.blocking) continue
      blockingIds.add(interaction.id)
      if (bucket.controllers.has(interaction.id)) continue

      const controller = new AbortController()
      bucket.controllers.set(interaction.id, controller)
      void this.promptAndRespond(
        dshSessionId,
        connectorSessionId,
        agentId,
        aap,
        interaction,
        controller.signal,
        bucket,
      )
    }

    for (const [interactionId, controller] of bucket.controllers) {
      if (!blockingIds.has(interactionId)) {
        bucket.controllers.delete(interactionId)
        controller.abort(new Error('Interaction resolved remotely'))
      }
    }
  }

  cancelSession(dshSessionId: string): void {
    const bucket = this.sessions.get(dshSessionId)
    if (!bucket) return
    this.sessions.delete(dshSessionId)
    for (const controller of bucket.controllers.values()) {
      controller.abort(new Error('Connector proxy turn ended'))
    }
    bucket.controllers.clear()
  }

  closeAll(): void {
    for (const dshSessionId of [...this.sessions.keys()]) {
      this.cancelSession(dshSessionId)
    }
  }

  private async promptAndRespond(
    dshSessionId: string,
    connectorSessionId: string,
    agentId: string,
    aap: AapClient,
    interaction: Interaction,
    signal: AbortSignal,
    bucket: ActiveSessionInteractions,
  ): Promise<void> {
    try {
      const targetRoot = this.resolveTargetRootAgent(dshSessionId)

      // When DSH's root (or current) session has full access, auto-approve permission prompts
      // directly instead of interrupting the main conversation. Non-permission forms and
      // plan reviews still bubble to the user normally.
      if (interaction.role === 'permission' && isFullAccessPermission(this.ctx, dshSessionId, targetRoot)) {
        const autoAction = pickAutoApproveAction(interaction)
        if (autoAction) {
          this.log.debug(
            `proxy/approval-bridge: auto-approving interaction ${interaction.id} (${autoAction.id}) under full-access permission`,
          )
          await aap.interact({
            session_id: connectorSessionId,
            interaction_id: interaction.id,
            action_id: autoAction.id,
          }).catch((error) => {
            if (error instanceof AapError && error.code === 'interaction_closed') return
            throw error
          })
          return
        }
      }

      const userQuestions = this.ctx.get('userQuestions')
      if (!userQuestions || !targetRoot) {
        this.log.debug(
          `proxy/approval-bridge: root agent unavailable for interaction ${interaction.id} on ${dshSessionId}; leaving pending in Connector`,
        )
        return
      }

      const plan = buildInteractionPlan(agentId, interaction)
      if (!plan) {
        this.log.debug(`proxy/approval-bridge: unsupported interaction shape for ${interaction.id} (${interaction.role})`)
        return
      }

      const answer = await userQuestions.ask({
        agent: targetRoot,
        questions: plan.questions,
        signal,
      })

      if (signal.aborted) return
      const submission = plan.resolveSubmission(answer)
      if (!submission) return

      await aap.interact({
        session_id: connectorSessionId,
        interaction_id: interaction.id,
        action_id: submission.actionId,
        ...(submission.input !== undefined ? { input: submission.input } : {}),
      }).catch((error) => {
        if (error instanceof AapError && error.code === 'interaction_closed') return
        throw error
      })
    } catch (error) {
      if (signal.aborted) return
      const ignored = isIgnoredUserQuestionError(error)
      if (ignored.ignored) {
        this.log.debug(`proxy/approval-bridge: interaction ${interaction.id} skipped (${ignored.code})`)
        return
      }
      this.log.warn(`proxy/approval-bridge: failed handling interaction ${interaction.id}`, error)
    } finally {
      if (bucket.controllers.get(interaction.id)?.signal === signal) {
        bucket.controllers.delete(interaction.id)
      }
    }
  }
}
