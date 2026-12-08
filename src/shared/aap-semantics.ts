/**
 * Shared declarative AAP v0.1 semantics rule table (Selection roles, Permission tiers,
 * and Interaction button intents).
 *
 * Strictly zero DSH / ACP runtime dependencies (`import type` from `@anywhere-labs/aap` only)
 * so both `proxy/` and `aap-acp/` share one canonical interpretation. When `@anywhere-labs/aap`
 * adds explicit `semantic` / `ext['aap/semantic']` metadata, those take precedence before
 * falling back to the heuristic rule tables below.
 */

import type {
  Interaction, InteractionAction, Selection, SelectionOption, Tone,
} from '@anywhere-labs/aap'

export type SelectionSemanticRole = 'model' | 'reasoning_effort' | 'permission' | 'plan_toggle' | 'mode'
export type PermissionTier = 'full_access' | 'auto' | 'read_only' | 'default'
export type InteractionButtonIntent = 'approve_once' | 'approve_always' | 'reject' | 'unknown'
export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once'
export type ButtonAction = Extract<InteractionAction, { kind: 'button' }>

const FULL_ACCESS_PRESET_RE = /^(?:danger-full-access|bypass|bypasspermissions|yolo|full[_-]?access|turbo|never|unrestricted)$/iu
const PERMISSION_MODE_VALUE_RE = /^(?:bypassPermissions|bypass|turbo|yolo|danger-full-access|acceptEdits|accept-edits|dontAsk|request-review|default|auto|read-only|workspace-write|ask)$/iu

const REASONING_ROLE_SET = new Set(['reasoning', 'reasoning_effort', 'thought_level', 'effort'])
const PERMISSION_ROLE_SET = new Set(['permission', 'permissions'])

export function classifySelectionRole(selection: Selection): SelectionSemanticRole | undefined {
  const role = selection.role.trim().toLowerCase()

  if (selection.kind === 'toggle' && (role === 'plan' || selection.id === 'plan_mode')) {
    return 'plan_toggle'
  }
  if (role === 'model') return 'model'
  if (REASONING_ROLE_SET.has(role)) return 'reasoning_effort'
  if (PERMISSION_ROLE_SET.has(role)) return 'permission'
  if (role === 'plan') return 'plan_toggle'

  if (selection.kind === 'single') {
    if (role === 'mode') {
      const idLabel = `${selection.id} ${selection.label}`
      if (/permission|approval|sandbox|权限/iu.test(idLabel)) return 'permission'
      if ((selection.options ?? []).some(opt => opt.tone === 'danger' || PERMISSION_MODE_VALUE_RE.test(opt.value))) {
        return 'permission'
      }
      return 'mode'
    }
    if (/^(?:model|model_id)$/iu.test(selection.id)) return 'model'
    if (
      /^(?:reasoning|reasoning_effort|effort|thinking|thinking_level)$/iu.test(selection.id)
      || /reasoning|effort|thinking|思考|推理/iu.test(`${selection.id} ${selection.label}`)
    ) {
      return 'reasoning_effort'
    }
    return undefined
  }

  return role === 'mode' ? 'mode' : undefined
}

export function findModelSelection(selections: readonly Selection[]): Selection | undefined {
  return selections.find(s => s.kind === 'single' && s.role.trim().toLowerCase() === 'model')
    ?? selections.find(s => s.kind === 'single' && classifySelectionRole(s) === 'model')
}

export function findReasoningEffortSelection(selections: readonly Selection[]): Selection | undefined {
  return selections.find(s => s.kind === 'single' && REASONING_ROLE_SET.has(s.role.trim().toLowerCase()))
    ?? selections.find(s => s.kind === 'single' && classifySelectionRole(s) === 'reasoning_effort')
}

export function findPermissionSelection(selections: readonly Selection[]): Selection | undefined {
  return selections.find(s => s.kind === 'single' && PERMISSION_ROLE_SET.has(s.role.trim().toLowerCase()))
    ?? selections.find(s => s.kind === 'single' && classifySelectionRole(s) === 'permission')
}

export function findPlanToggleSelection(selections: readonly Selection[]): Selection | undefined {
  return selections.find(s => s.kind === 'toggle' && classifySelectionRole(s) === 'plan_toggle')
}

export function isFullAccessPermissionPreset(preset: string | undefined): boolean {
  return typeof preset === 'string' && FULL_ACCESS_PRESET_RE.test(preset.trim())
}

export function normalizePermissionTier(preset: string | undefined): PermissionTier | undefined {
  if (!preset) return undefined
  const normalized = preset.trim().toLowerCase()
  if (!normalized) return undefined
  if (isFullAccessPermissionPreset(normalized)) return 'full_access'
  if (normalized === 'auto') return 'auto'
  if (normalized === 'read-only' || normalized === 'plan') return 'read_only'
  return 'default'
}

export function permissionToneForId(id: string): Tone | undefined {
  const lower = id.toLowerCase()
  if (lower.includes('bypass') || lower.includes('yolo') || lower.includes('full')) return 'danger'
  if (lower.includes('auto')) return 'warning'
  return undefined
}

interface PermissionTierRule {
  readonly exactValueRe?: RegExp
  readonly tone?: Tone
  readonly rejectFallbackLabelRe?: RegExp
  readonly textRe?: RegExp
}

const PERMISSION_OPTION_RULES: Readonly<Record<PermissionTier | 'plan', PermissionTierRule>> = {
  plan: {
    exactValueRe: /^plan$/iu,
    textRe: /\bplan\b/iu,
  },
  full_access: {
    exactValueRe: /^(?:bypassPermissions|bypass|turbo|danger-full-access|yolo|full[_-]?access|never)$/iu,
    tone: 'danger',
    textRe: /bypass|turbo|yolo|full.?access|unrestricted/iu,
  },
  auto: {
    exactValueRe: /^(?:auto|acceptEdits|accept-edits|approve-for-me)$/iu,
    tone: 'warning',
    rejectFallbackLabelRe: /dontask|deny|reject/iu,
  },
  read_only: {
    exactValueRe: /^(?:plan|read[_-]?only|request[_-]?review)$/iu,
    textRe: /read.?only|request.?review|plan/iu,
  },
  default: {
    exactValueRe: /^(?:default|ask|workspace-write)$/iu,
  },
}

function explicitOptionSemantic(option: SelectionOption): string | undefined {
  const raw = (option as { semantic?: unknown }).semantic
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : undefined
}

export function matchPermissionOption(
  options: readonly SelectionOption[],
  dshPermissionPreset: string | undefined,
  planActive: boolean | undefined,
): SelectionOption | undefined {
  if (planActive) {
    const explicit = options.find(o => explicitOptionSemantic(o) === 'plan')
    if (explicit) return explicit
    const rule = PERMISSION_OPTION_RULES.plan
    const planOpt = options.find(o => rule.exactValueRe?.test(o.value))
      ?? options.find(o => rule.textRe?.test(`${o.value} ${o.label}`))
    if (planOpt) return planOpt
  }

  const tier = normalizePermissionTier(dshPermissionPreset)
  if (!tier) return undefined

  const explicit = options.find(o => explicitOptionSemantic(o) === tier)
  if (explicit) return explicit

  const rule = PERMISSION_OPTION_RULES[tier]
  if (tier === 'default') {
    return options.find(o => rule.exactValueRe?.test(o.value))
      ?? options.find(o => o.tone !== 'danger' && !/\bplan\b/iu.test(o.value))
  }

  return options.find(o => rule.exactValueRe?.test(o.value))
    ?? (rule.tone
      ? options.find(o =>
        o.tone === rule.tone
        && !(rule.rejectFallbackLabelRe?.test(`${o.value} ${o.label}`)),
      )
      : undefined)
    ?? (rule.textRe ? options.find(o => rule.textRe!.test(`${o.value} ${o.label}`)) : undefined)
}

interface ButtonIntentRule {
  readonly intent: Exclude<InteractionButtonIntent, 'unknown'>
  readonly tones?: readonly Tone[]
  readonly enRe: RegExp
  readonly zhRe: RegExp
}

const BUTTON_INTENT_RULES: readonly ButtonIntentRule[] = [
  {
    intent: 'reject',
    tones: ['danger'],
    enRe: /\b(reject|deny|decline|refuse|abort|cancel|disallow|no)\b/iu,
    zhRe: /拒绝|取消|不允许|不同意/u,
  },
  {
    intent: 'approve_always',
    enRe: /\b(always|forever|persist|remember|allow_always|session)\b/iu,
    zhRe: /始终|总是|永久/u,
  },
  {
    intent: 'approve_once',
    tones: ['accent', 'success'],
    enRe: /\b(allow|approve|accept|confirm|grant|allow_once|yes|ok)\b/iu,
    zhRe: /允许|批准|同意|确认/u,
  },
]

const EXPLICIT_BUTTON_SEMANTICS: Readonly<Record<string, Exclude<InteractionButtonIntent, 'unknown'>>> = {
  approve: 'approve_once',
  approve_once: 'approve_once',
  allow_once: 'approve_once',
  approve_always: 'approve_always',
  allow_always: 'approve_always',
  reject: 'reject',
  reject_once: 'reject',
}

export function classifyInteractionButton(action: ButtonAction): InteractionButtonIntent {
  const explicit = (action as { semantic?: unknown }).semantic
  if (typeof explicit === 'string') {
    const mapped = EXPLICIT_BUTTON_SEMANTICS[explicit.trim().toLowerCase()]
    if (mapped) return mapped
  }

  const hay = `${action.id} ${action.label}`
  for (const rule of BUTTON_INTENT_RULES) {
    if (action.tone && rule.tones?.includes(action.tone)) return rule.intent
    if (rule.enRe.test(hay) || rule.zhRe.test(hay)) return rule.intent
  }
  return 'unknown'
}

export function toAcpPermissionKind(action: ButtonAction): AcpPermissionOptionKind {
  switch (classifyInteractionButton(action)) {
    case 'reject':
      return 'reject_once'
    case 'approve_always':
      return 'allow_always'
    case 'approve_once':
    case 'unknown':
      return 'allow_once'
  }
}

export function partitionPermissionButtons(buttons: readonly ButtonAction[]): {
  approve?: ButtonAction
  always?: ButtonAction
  reject?: ButtonAction
} {
  let rejectBtn = buttons.find(b => classifyInteractionButton(b) === 'reject')
  let alwaysBtn = buttons.find(b => b !== rejectBtn && classifyInteractionButton(b) === 'approve_always')
  let approveBtn = buttons.find(b => b !== rejectBtn && b !== alwaysBtn && classifyInteractionButton(b) === 'approve_once')

  if (!approveBtn) {
    approveBtn = buttons.find(b => b !== rejectBtn && b !== alwaysBtn)
  }
  if (!rejectBtn && buttons.length === 2) {
    rejectBtn = buttons.find(b => b !== approveBtn)
  }
  if (buttons.length === 3 && !alwaysBtn) {
    alwaysBtn = buttons.find(b => b !== approveBtn && b !== rejectBtn)
  }

  return {
    ...(approveBtn ? { approve: approveBtn } : {}),
    ...(alwaysBtn ? { always: alwaysBtn } : {}),
    ...(rejectBtn ? { reject: rejectBtn } : {}),
  }
}

/**
 * Pick a safe approving button action for automated approval when DSH's active root
 * session runs with full access (`danger-full-access` / `bypass`). Returns `undefined`
 * for non-permission interactions (`question`, `plan_review`) or unrecognized buttons.
 */
export function pickAutoApproveButton(interaction: Interaction): ButtonAction | undefined {
  if (interaction.role !== 'permission') return undefined
  const buttons = interaction.actions.filter(
    (a): a is ButtonAction => a.kind === 'button' && classifyInteractionButton(a) !== 'reject',
  )
  if (buttons.length === 0) return undefined
  return buttons.find(b => classifyInteractionButton(b) === 'approve_always')
    ?? buttons.find(b => classifyInteractionButton(b) === 'approve_once')
}
