import assert from 'node:assert/strict'
import test from 'node:test'
import type { Interaction, Selection } from '@anywhere-labs/aap'
import {
  classifyInteractionButton,
  classifySelectionRole,
  findModelSelection,
  findPermissionSelection,
  findPlanToggleSelection,
  findReasoningEffortSelection,
  isFullAccessPermissionPreset,
  matchPermissionOption,
  normalizePermissionTier,
  partitionPermissionButtons,
  permissionToneForId,
  pickAutoApproveButton,
  toAcpPermissionKind,
} from '../../src/shared/aap-semantics.js'

test('classifySelectionRole and find*Selection handle standard roles and heuristic fallbacks', () => {
  const selections: Selection[] = [
    {
      id: 'primary_model',
      kind: 'single',
      role: 'other',
      label: 'Primary',
      options: [{ value: 'm1', label: 'M1' }],
    },
    {
      id: 'model',
      kind: 'single',
      role: 'model',
      label: 'Model',
      options: [{ value: 'm2', label: 'M2' }],
    },
    {
      id: 'think_cfg',
      kind: 'single',
      role: 'other',
      label: '思考深度',
      options: [{ value: 'high', label: 'High' }],
    },
    {
      id: 'mode',
      kind: 'single',
      role: 'mode',
      label: 'Permissions',
      options: [
        { value: 'default', label: 'Ask' },
        { value: 'bypass', label: 'Yolo', tone: 'danger' },
      ],
    },
    {
      id: 'plan_mode',
      kind: 'toggle',
      role: 'mode',
      label: 'Plan mode',
      value: false,
    },
  ]

  // Standard explicit role takes priority over fallback id heuristic
  assert.equal(findModelSelection(selections)?.id, 'model')
  assert.equal(classifySelectionRole({
    id: 'model_id',
    kind: 'single',
    role: 'other',
    label: 'Any',
  }), 'model')
  assert.equal(classifySelectionRole({
    id: 'effort',
    kind: 'single',
    role: 'thought_level',
    label: 'Effort',
  }), 'reasoning_effort')
  assert.equal(findReasoningEffortSelection(selections)?.id, 'think_cfg')
  assert.equal(findPermissionSelection(selections)?.id, 'mode')
  assert.equal(findPlanToggleSelection(selections)?.id, 'plan_mode')
  assert.equal(classifySelectionRole({
    id: 'preset',
    kind: 'single',
    role: 'mode',
    label: 'Mode',
    options: [{ value: 'code', label: 'Code' }],
  }), 'mode')
})

test('permission tiers, tones, and matchPermissionOption resolve across preset styles', () => {
  assert.equal(isFullAccessPermissionPreset('danger-full-access'), true)
  assert.equal(isFullAccessPermissionPreset('yolo'), true)
  assert.equal(isFullAccessPermissionPreset('workspace-write'), false)

  assert.equal(normalizePermissionTier('danger-full-access'), 'full_access')
  assert.equal(normalizePermissionTier('auto'), 'auto')
  assert.equal(normalizePermissionTier('read-only'), 'read_only')
  assert.equal(normalizePermissionTier('workspace-write'), 'default')
  assert.equal(normalizePermissionTier(undefined), undefined)

  assert.equal(permissionToneForId('bypassPermissions'), 'danger')
  assert.equal(permissionToneForId('auto'), 'warning')
  assert.equal(permissionToneForId('workspace-write'), undefined)

  const options = [
    { value: 'default', label: 'Default' },
    { value: 'acceptEdits', label: 'Accept edits' },
    { value: 'request_review', label: 'Read only' },
    { value: 'plan', label: 'Plan mode' },
    { value: 'danger-full-access', label: 'Full access', tone: 'danger' as const },
  ]
  assert.equal(matchPermissionOption(options, 'danger-full-access', true)?.value, 'plan')
  assert.equal(matchPermissionOption(options, 'danger-full-access', false)?.value, 'danger-full-access')
  assert.equal(matchPermissionOption(options, 'auto', false)?.value, 'acceptEdits')
  assert.equal(matchPermissionOption(options, 'read-only', false)?.value, 'request_review')
  assert.equal(matchPermissionOption(options, 'workspace-write', false)?.value, 'default')
})

test('classifyInteractionButton, partitionPermissionButtons, toAcpPermissionKind, and pickAutoApproveButton unify zh/en rules', () => {
  assert.equal(classifyInteractionButton({ id: 'b1', kind: 'button', label: '允许一次' }), 'approve_once')
  assert.equal(classifyInteractionButton({ id: 'persist', kind: 'button', label: '始终允许' }), 'approve_always')
  assert.equal(classifyInteractionButton({ id: 'session', kind: 'button', label: 'Remember for session' }), 'approve_always')
  assert.equal(classifyInteractionButton({ id: 'no', kind: 'button', label: '不同意' }), 'reject')
  assert.equal(classifyInteractionButton({ id: 'disallow', kind: 'button', label: 'Disallow' }), 'reject')
  assert.equal(classifyInteractionButton({ id: 'custom', kind: 'button', label: 'Cancel', tone: 'danger' }), 'reject')
  assert.equal(classifyInteractionButton({ id: 'plain', kind: 'button', label: 'Continue', tone: 'accent' }), 'approve_once')
  assert.equal(classifyInteractionButton({ id: 'other', kind: 'button', label: 'Details' }), 'unknown')

  assert.equal(toAcpPermissionKind({ id: 'a', kind: 'button', label: '允许' }), 'allow_once')
  assert.equal(toAcpPermissionKind({ id: 'b', kind: 'button', label: '总是允许' }), 'allow_always')
  assert.equal(toAcpPermissionKind({ id: 'c', kind: 'button', label: '不同意' }), 'reject_once')

  const partitioned = partitionPermissionButtons([
    { id: 'x', kind: 'button', label: 'Yes', tone: 'accent' },
    { id: 'y', kind: 'button', label: 'Always' },
    { id: 'z', kind: 'button', label: 'No', tone: 'danger' },
  ])
  assert.equal(partitioned.approve?.id, 'x')
  assert.equal(partitioned.always?.id, 'y')
  assert.equal(partitioned.reject?.id, 'z')

  const perm: Interaction = {
    id: 'i1',
    role: 'permission',
    blocking: true,
    title: 'Run',
    created_at: new Date().toISOString(),
    actions: [
      { id: 'yes', kind: 'button', label: 'Allow', tone: 'accent' },
      { id: 'persist', kind: 'button', label: 'Persist' },
      { id: 'no', kind: 'button', label: 'Disallow', tone: 'danger' },
    ],
  }
  assert.equal(pickAutoApproveButton(perm)?.id, 'persist')
  assert.equal(pickAutoApproveButton({ ...perm, role: 'plan_review' }), undefined)
})

test('explicit AAP ext semantics take precedence over role/text heuristics', () => {
  assert.equal(classifySelectionRole({
    id: 'custom_x',
    kind: 'single',
    role: 'custom',
    label: 'Arbitrary',
    value: 'a',
    options: [{ value: 'a', label: 'A' }],
    ext: { 'aap/role': 'reasoning_effort' },
  }), 'reasoning_effort')

  assert.equal(permissionToneForId('never'), 'danger')
  assert.equal(permissionToneForId('yolo'), 'danger')

  const extMatched = matchPermissionOption(
    [
      { value: 'opt1', label: 'Mode 1' },
      { value: 'opt2', label: 'Mode 2' },
    ],
    'never',
    false,
    { 'aap/option_semantics': { opt2: 'full_access' } },
  )
  assert.equal(extMatched?.value, 'opt2')

  const permExt = {
    'aap/action_semantics': {
      btn_a: 'reject',
      btn_b: 'approve_always',
    },
  }
  assert.equal(classifyInteractionButton({ id: 'btn_a', kind: 'button', label: 'Proceed' }, permExt), 'reject')
  assert.equal(toAcpPermissionKind({ id: 'btn_b', kind: 'button', label: 'Proceed' }, permExt), 'allow_always')
  const parts = partitionPermissionButtons([
    { id: 'btn_a', kind: 'button', label: 'Proceed' },
    { id: 'btn_b', kind: 'button', label: 'Proceed 2' },
    { id: 'btn_c', kind: 'button', label: 'Allow' },
  ], permExt)
  assert.equal(parts.reject?.id, 'btn_a')
  assert.equal(parts.always?.id, 'btn_b')
  assert.equal(parts.approve?.id, 'btn_c')
  assert.equal(pickAutoApproveButton({
    ...{
      id: 'i2',
      role: 'permission' as const,
      blocking: true,
      title: 'Confirm',
      created_at: new Date().toISOString(),
      actions: [
        { id: 'btn_a', kind: 'button', label: 'Allow' },
        { id: 'btn_b', kind: 'button', label: 'Okay' },
      ],
      ext: permExt,
    },
  })?.id, 'btn_b')
})
