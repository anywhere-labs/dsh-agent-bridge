import assert from 'node:assert/strict'
import test from 'node:test'
import type { Selection } from '@anywhere-labs/aap'
import {
  buildAapPermissionPatch,
  buildAapSelectionPatch,
  extractOrchesAgentCatalog,
  findModelSelection,
  findPermissionSelection,
  findReasoningEffortSelection,
  isFullAccessPermissionPreset,
} from '../../src/proxy/selections.js'

test('buildAapPermissionPatch translates DSH permission presets and plan mode across agent schemas', () => {
  const claudeSelections: Selection[] = [
    {
      id: 'model',
      kind: 'single',
      role: 'model',
      label: 'Model',
      value: 'sonnet',
      options: [
        { value: 'sonnet', label: 'Claude Sonnet' },
        { value: 'opus', label: 'Claude Opus' },
      ],
    },
    {
      id: 'mode',
      kind: 'single',
      role: 'mode',
      label: 'Permissions',
      value: 'default',
      options: [
        { value: 'default', label: 'Ask' },
        { value: 'acceptEdits', label: 'Accept edits' },
        { value: 'plan', label: 'Plan' },
        { value: 'bypassPermissions', label: 'Bypass permissions', tone: 'danger' },
      ],
    },
  ]

  assert.equal(findPermissionSelection(claudeSelections)?.id, 'mode')
  assert.equal(isFullAccessPermissionPreset('danger-full-access'), true)
  assert.equal(isFullAccessPermissionPreset('workspace-write'), false)

  assert.deepEqual(buildAapPermissionPatch(claudeSelections, {
    dshPermissionPreset: 'danger-full-access',
    planActive: false,
  }), {
    mode: 'bypassPermissions',
  })

  // Unchanged values produce an empty patch
  assert.deepEqual(buildAapPermissionPatch(claudeSelections, {
    dshPermissionPreset: 'workspace-write',
    planActive: false,
  }), {})

  // Plan mode overrides permission mode cleanly
  assert.deepEqual(buildAapPermissionPatch(claudeSelections, {
    dshPermissionPreset: 'danger-full-access',
    planActive: true,
  }), {
    mode: 'plan',
  })

  // Auto maps to acceptEdits / auto
  assert.deepEqual(buildAapPermissionPatch(claudeSelections, {
    dshPermissionPreset: 'auto',
  }), {
    mode: 'acceptEdits',
  })

  // Codex-style bypass
  const codexSelections: Selection[] = [{
    id: 'mode',
    kind: 'single',
    role: 'mode',
    label: 'Permissions',
    value: 'default',
    options: [
      { value: 'default', label: 'Ask for approval' },
      { value: 'auto', label: 'Approve for me' },
      { value: 'bypass', label: 'Full access', tone: 'danger' },
    ],
  }]
  assert.deepEqual(buildAapPermissionPatch(codexSelections, {
    dshPermissionPreset: 'danger-full-access',
  }), {
    mode: 'bypass',
  })
})

test('extractOrchesAgentCatalog and buildAapSelectionPatch handle models, reasoning efforts, and unchanged values', () => {
  const selections: Selection[] = [
    {
      id: 'model',
      kind: 'single',
      role: 'model',
      label: 'Model',
      value: 'claude-sonnet-4',
      options: [
        { value: 'claude-sonnet-4', label: 'Claude Sonnet 4', description: 'Balanced' },
        { value: 'claude-opus-4', label: 'Claude Opus 4', description: 'Reasoning' },
      ],
    },
    {
      id: 'effort',
      kind: 'single',
      role: 'effort',
      label: 'Reasoning effort',
      value: 'medium',
      options: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
    },
    {
      id: 'mode',
      kind: 'single',
      role: 'mode',
      label: 'Permissions',
      value: 'default',
      options: [
        { value: 'default', label: 'Ask' },
        { value: 'bypass', label: 'Full access', tone: 'danger' },
      ],
    },
  ]

  assert.equal(findModelSelection(selections)?.id, 'model')
  assert.equal(findReasoningEffortSelection(selections)?.id, 'effort')

  const catalog = extractOrchesAgentCatalog('claude', { selections }, { fetchedAt: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(catalog, {
    agentId: 'claude',
    fetchedAt: '2026-01-01T00:00:00.000Z',
    models: [
      { id: 'claude-sonnet-4', label: 'Claude Sonnet 4', description: 'Balanced' },
      { id: 'claude-opus-4', label: 'Claude Opus 4', description: 'Reasoning' },
    ],
    efforts: [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ],
    currentModel: 'claude-sonnet-4',
    currentEffort: 'medium',
  })

  // Changes model (matching label or id), reasoning effort, and permission preset together
  assert.deepEqual(buildAapSelectionPatch(selections, {
    modelId: 'Claude Opus 4',
    reasoningEffort: 'HIGH',
    dshPermissionPreset: 'danger-full-access',
    planActive: false,
  }), {
    mode: 'bypass',
    model: 'claude-opus-4',
    effort: 'high',
  })

  // Unchanged values produce empty patch
  assert.deepEqual(buildAapSelectionPatch(selections, {
    modelId: 'claude-sonnet-4',
    reasoningEffort: 'medium',
    dshPermissionPreset: 'workspace-write',
  }), {})
})
