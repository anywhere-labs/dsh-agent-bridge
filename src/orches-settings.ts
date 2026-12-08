/** Machine-local Orches multi-agent orchestration preferences (`orches.json`). */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_ORCHES_SETTINGS,
  type OrchesAgentModelPolicy,
  type OrchesSettings,
} from './management-contract.js'
import { writePrivateJson } from './startup-settings.js'

export const DEFAULT_AGENT_MODEL_POLICY: OrchesAgentModelPolicy = {
  allowModelSelection: false,
  allowedModels: [],
}

export function orchesSettingsPath(home: string): string {
  return join(home, 'orches.json')
}

export function parseOrchesAgentModelPolicy(value: unknown): OrchesAgentModelPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Orches agent policy: must be an object')
  }
  const record = value as Record<string, unknown>

  let defaultModel: string | undefined
  if (record.defaultModel !== undefined) {
    if (typeof record.defaultModel !== 'string') {
      throw new Error('Invalid Orches agent policy: defaultModel must be a string')
    }
    const trimmed = record.defaultModel.trim()
    if (trimmed) defaultModel = trimmed
  }

  let defaultReasoningEffort: string | undefined
  if (record.defaultReasoningEffort !== undefined) {
    if (typeof record.defaultReasoningEffort !== 'string') {
      throw new Error('Invalid Orches agent policy: defaultReasoningEffort must be a string')
    }
    const trimmed = record.defaultReasoningEffort.trim()
    if (trimmed) defaultReasoningEffort = trimmed
  }

  let allowModelSelection = false
  if (record.allowModelSelection !== undefined) {
    if (typeof record.allowModelSelection !== 'boolean') {
      throw new Error('Invalid Orches agent policy: allowModelSelection must be a boolean')
    }
    allowModelSelection = record.allowModelSelection
  }

  const allowedModels: string[] = []
  if (record.allowedModels !== undefined) {
    if (!Array.isArray(record.allowedModels)) {
      throw new Error('Invalid Orches agent policy: allowedModels must be an array')
    }
    const seen = new Set<string>()
    for (const item of record.allowedModels) {
      if (typeof item !== 'string') {
        throw new Error('Invalid Orches agent policy: allowedModels entries must be strings')
      }
      const trimmed = item.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        allowedModels.push(trimmed)
      }
    }
  }

  if (allowModelSelection && allowedModels.length === 0) {
    throw new Error('Invalid Orches agent policy: allowedModels must contain at least one model when allowModelSelection is enabled')
  }

  return {
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
    allowModelSelection,
    allowedModels,
  }
}

export function parseOrchesSettings(value: unknown): OrchesSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Orches settings')
  const record = value as Record<string, unknown>
  if (typeof record.enabled !== 'boolean') throw new Error('Invalid Orches settings: enabled must be a boolean')

  let agentPolicies: Record<string, OrchesAgentModelPolicy> | undefined
  if (record.agentPolicies !== undefined) {
    if (!record.agentPolicies || typeof record.agentPolicies !== 'object' || Array.isArray(record.agentPolicies)) {
      throw new Error('Invalid Orches settings: agentPolicies must be an object')
    }
    const parsedPolicies: Record<string, OrchesAgentModelPolicy> = {}
    for (const [rawAgentId, rawPolicy] of Object.entries(record.agentPolicies as Record<string, unknown>)) {
      const agentId = rawAgentId.trim()
      if (!agentId || agentId === 'dsh') {
        throw new Error(`Invalid Orches settings: invalid agent policy key "${rawAgentId}"`)
      }
      parsedPolicies[agentId] = parseOrchesAgentModelPolicy(rawPolicy)
    }
    if (Object.keys(parsedPolicies).length > 0) {
      agentPolicies = parsedPolicies
    }
  }

  return {
    enabled: record.enabled,
    ...(agentPolicies !== undefined ? { agentPolicies } : {}),
  }
}

export async function readOrchesSettings(home: string): Promise<OrchesSettings> {
  try {
    return parseOrchesSettings(JSON.parse(await readFile(orchesSettingsPath(home), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_ORCHES_SETTINGS }
    throw new Error('Cannot read Orches settings; save Orches preferences in the panel to repair orches.json', { cause: error })
  }
}

export async function writeOrchesSettings(home: string, value: unknown): Promise<OrchesSettings> {
  const parsed = parseOrchesSettings(value)
  await writePrivateJson(home, 'orches.json', parsed)
  return parsed
}
