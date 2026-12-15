import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_AGENT_MODEL_POLICY,
  orchesSettingsPath,
  parseOrchesAgentModelPolicy,
  parseOrchesSettings,
  readOrchesSettings,
  writeOrchesSettings,
} from '../../src/orches-settings.js'

test('parseOrchesAgentModelPolicy validates fields, deduplicates allowedModels, and enforces non-empty checklist when enabled', () => {
  assert.deepEqual(DEFAULT_AGENT_MODEL_POLICY, {
    allowModelSelection: false,
    allowedModels: [],
  })

  assert.deepEqual(parseOrchesAgentModelPolicy({
    defaultModel: ' gpt-5 ',
    defaultReasoningEffort: ' high ',
    allowModelSelection: true,
    allowedModels: [' gpt-5 ', 'gpt-5-mini', 'gpt-5', ''],
  }), {
    defaultModel: 'gpt-5',
    defaultReasoningEffort: 'high',
    allowModelSelection: true,
    allowedModels: ['gpt-5', 'gpt-5-mini'],
  })

  assert.deepEqual(parseOrchesAgentModelPolicy({
    defaultModel: '',
    allowModelSelection: false,
    allowedModels: [],
  }), {
    allowModelSelection: false,
    allowedModels: [],
  })

  assert.throws(() => parseOrchesAgentModelPolicy({
    allowModelSelection: true,
    allowedModels: [],
  }), /allowedModels/)
})

test('parseOrchesSettings preserves backward compatibility and validates agentPolicies', async () => {
  assert.deepEqual(parseOrchesSettings({ enabled: false }), { enabled: false })

  assert.throws(() => parseOrchesSettings({
    enabled: true,
    agentPolicies: {
      dsh: { allowModelSelection: false, allowedModels: [] },
    },
  }), /dsh/)

  assert.throws(() => parseOrchesSettings({
    enabled: true,
    agentPolicies: {
      codex: { allowModelSelection: true, allowedModels: [] },
    },
  }), /allowedModels/)

  const dir = await mkdtemp(join(tmpdir(), 'orches-settings-test-'))
  try {
    assert.deepEqual(await readOrchesSettings(dir), { enabled: false })

    await writeFile(orchesSettingsPath(dir), JSON.stringify({ enabled: true }), 'utf8')
    assert.deepEqual(await readOrchesSettings(dir), { enabled: true })

    await writeFile(orchesSettingsPath(dir), JSON.stringify({ enabled: false }), 'utf8')
    assert.deepEqual(await readOrchesSettings(dir), { enabled: false })

    const saved = await writeOrchesSettings(dir, {
      enabled: true,
      agentPolicies: {
        pi: {
          defaultModel: 'pi-pro',
          defaultReasoningEffort: 'high',
          allowModelSelection: true,
          allowedModels: ['pi-fast', 'pi-pro'],
        },
      },
    })
    assert.deepEqual(saved, {
      enabled: true,
      agentPolicies: {
        pi: {
          defaultModel: 'pi-pro',
          defaultReasoningEffort: 'high',
          allowModelSelection: true,
          allowedModels: ['pi-fast', 'pi-pro'],
        },
      },
    })
    assert.deepEqual(await readOrchesSettings(dir), saved)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
