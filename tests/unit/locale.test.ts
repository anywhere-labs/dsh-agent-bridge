import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { buildSelections } from '../../src/aap/selections.js'
import { DshTimelineProjector } from '../../src/aap/timeline.js'
import { configOptions } from '../../src/acp/options.js'
import {
  DSH_LOCALES,
  localizeAgentPreset,
  localizePermissionPreset,
  normalizeDshLocale,
  resolveHostLocale,
  selectionLabels,
} from '../../src/host/locale.js'

test('normalizeDshLocale normalizes BCP-47 and POSIX language tags across all 8 DSH locales', () => {
  assert.equal(normalizeDshLocale('zh-CN'), 'zh')
  assert.equal(normalizeDshLocale('zh_Hans_CN'), 'zh')
  assert.equal(normalizeDshLocale('en-US'), 'en')
  assert.equal(normalizeDshLocale('JA-jp'), 'ja')
  assert.equal(normalizeDshLocale('pt-BR'), 'pt')
  assert.equal(normalizeDshLocale('ko-KR'), undefined)
  assert.equal(normalizeDshLocale(''), undefined)
  assert.equal(normalizeDshLocale(undefined), undefined)
})

test('resolveHostLocale prefers DSH settings locale.preference and falls back to OS locale', () => {
  const makeCtx = (preference?: string) => ({
    get(name: string) {
      if (name !== 'settings') return undefined
      return {
        describe: () => preference === undefined
          ? [{ ns: 'locale', value: {} }]
          : [{ ns: 'locale', value: { preference } }],
      }
    },
  }) as unknown as Context

  assert.equal(resolveHostLocale(makeCtx('zh'), 'en-US'), 'zh')
  assert.equal(resolveHostLocale(makeCtx('ja-JP'), 'zh-CN'), 'ja')
  assert.equal(resolveHostLocale(makeCtx(undefined), 'fr-FR'), 'fr')
  assert.equal(resolveHostLocale(makeCtx('ko'), 'zh-CN'), 'zh')
  assert.equal(resolveHostLocale({ get: () => undefined } as unknown as Context, 'de-DE'), 'de')
  assert.equal(resolveHostLocale({ get: () => undefined } as unknown as Context, 'xx-YY'), 'en')
})

test('localizePermissionPreset localizes built-in ids across DSH locales while preserving custom copy', () => {
  assert.equal(localizePermissionPreset('read-only', 'read-only', undefined, 'zh').name, '仅可查看')
  assert.equal(localizePermissionPreset('workspace-write', 'workspace-write', undefined, 'zh').name, '工作区内修改')
  assert.equal(localizePermissionPreset('danger-full-access', 'danger-full-access', undefined, 'zh').name, '完全权限')
  assert.equal(localizePermissionPreset('auto', 'auto', undefined, 'zh').name, '自动审查')
  assert.match(localizePermissionPreset('auto', 'auto', undefined, 'zh').description ?? '', /无沙箱/u)

  assert.equal(localizePermissionPreset('workspace-write', 'workspace-write', undefined, 'en').name, 'Workspace Write')
  assert.equal(localizePermissionPreset('danger-full-access', 'danger-full-access', undefined, 'en').name, 'Full access')
  assert.equal(localizePermissionPreset('auto', 'auto', undefined, 'ja').name, '自動認可レビュー')

  // Host default English description gets localized in zh, but custom description stays untouched.
  const localizedDefault = localizePermissionPreset(
    'workspace-write',
    'workspace-write',
    'Write inside the workspace and permitted temporary directories; wider retries require approval.',
    'zh',
  )
  assert.match(localizedDefault.description ?? '', /工作区/u)

  const customNameAndDesc = localizePermissionPreset(
    'workspace-write',
    '企业受控写入',
    '仅允许写入公司审计目录',
    'zh',
  )
  assert.equal(customNameAndDesc.name, '企业受控写入')
  assert.equal(customNameAndDesc.description, '仅允许写入公司审计目录')

  // Unknown kebab-case preset is title-cased like DSH's displayPresetName.
  assert.equal(localizePermissionPreset('team-sandbox', 'team-sandbox', undefined, 'zh').name, 'Team Sandbox')
})

test('localizeAgentPreset localizes shipped presets without overriding user-authored names', () => {
  for (const locale of DSH_LOCALES) {
    for (const id of ['standard', 'chat', 'ptc', 'minimal', 'cordis']) {
      const choice = localizeAgentPreset({ id }, locale)
      assert.ok(choice.name && choice.name !== id, `${locale}/${id} should have localized name`)
      assert.ok(choice.description && choice.description.length > 0, `${locale}/${id} should have localized description`)
    }
  }
  assert.equal(localizeAgentPreset({ id: 'standard' }, 'zh').name, '标准模式')
  assert.equal(localizeAgentPreset({ id: 'cordis' }, 'zh').name, '创造模式')
  assert.equal(localizeAgentPreset({ id: 'standard' }, 'en').name, 'Standard mode')
  assert.equal(localizeAgentPreset({ id: 'cordis' }, 'en').name, 'Creator mode')

  // User-authored or explicit custom names are never overwritten.
  const userAuthored = localizeAgentPreset({ id: 'standard', name: '我的研发模式', description: '自定义说明' }, 'en')
  assert.equal(userAuthored.name, '我的研发模式')
  assert.equal(userAuthored.description, '自定义说明')

  const customId = localizeAgentPreset({ id: 'my-custom', name: 'My Custom', description: 'Desc' }, 'zh')
  assert.equal(customId.name, 'My Custom')
  assert.equal(customId.description, 'Desc')
})

test('buildSelections and configOptions localize category labels according to locale', () => {
  const enSelections = buildSelections({
    locale: 'en',
    permission: { choices: [{ id: 'workspace-write', name: 'Workspace Write' }], current: 'workspace-write' },
    preset: { choices: [{ id: 'standard', name: 'Standard mode' }], current: 'standard', locked: true },
    plan: { active: false },
    team: { active: true },
  })
  assert.equal(enSelections.find(s => s.id === 'permission')?.label, selectionLabels('en').permission)
  assert.equal(enSelections.find(s => s.id === 'agent_preset')?.label, selectionLabels('en').preset)
  assert.equal(enSelections.find(s => s.id === 'agent_preset')?.disabled_reason, selectionLabels('en').presetLockedReason)
  assert.equal(enSelections.find(s => s.id === 'plan_mode')?.label, selectionLabels('en').plan)
  assert.equal(enSelections.find(s => s.id === 'agent_team')?.label, selectionLabels('en').team)

  const enAcp = configOptions({
    locale: 'en',
    permission: { choices: [{ id: 'workspace-write', name: 'Workspace Write' }], current: 'workspace-write' },
    preset: { choices: [{ id: 'standard', name: 'Standard mode' }], current: 'standard' },
    plan: { active: true, booleanOptions: false },
    team: { active: false, booleanOptions: false },
  })
  assert.equal(enAcp.find(o => o.id === 'permission')?.name, 'Permission')
  assert.equal(enAcp.find(o => o.id === 'agent_preset')?.name, 'Agent preset')
  const planOpt = enAcp.find(o => o.id === 'plan_mode')
  assert.equal(planOpt?.type, 'select')
  assert.deepEqual(
    planOpt.type === 'select' ? planOpt.options.map(o => ('name' in o ? o.name : '')) : [],
    ['Off', 'On'],
  )
})

test('DshTimelineProjector links subagent tool calls and filters historical background jobs cleanly', () => {
  const projector = new DshTimelineProjector('sess-1')
  const now = Date.now()
  const ev = (seq: number, type: string, time: number, data: Record<string, unknown>) => ({
    type: 'event' as const,
    event: { seq, type, time, data } as never,
  })
  projector.applyRecords([
    ev(1, 'turn/start', now, { turn: 1 }),
    ev(2, 'tool/call', now + 1, {
      turn: 1,
      callId: 'call-sub-1',
      name: 'subagent',
      arguments: JSON.stringify({ description: '分析依赖图', prompt: '请分析依赖' }),
    }),
    ev(3, 'tool/result', now + 2, {
      turn: 1,
      message: { toolCallId: 'call-sub-1', content: [{ type: 'text', text: 'started subagent researcher' }], isError: false },
      meta: { kind: 'activation', name: 'researcher' },
    }),
    // Foreground bash job: job/registered + job/settled WITHOUT tool/result meta.jobId -> must NOT appear as historical background job
    ev(4, 'job/registered', now + 3, {
      jobId: 'bash-fg', owner: 'sess-1', kind: 'bash', label: 'ls -la', startedAt: now + 3, toolCall: { callId: 'call-fg', rootCallId: 'call-fg' },
    }),
    ev(5, 'job/settled', now + 4, {
      jobId: 'bash-fg', owner: 'sess-1', kind: 'bash', label: 'ls -la', startedAt: now + 3, finishedAt: now + 4, status: 'completed', cause: 'producer', producerReported: true, detail: 'exit code: 0',
    }),
    // Background bash job: tool/call + job/registered + tool/result(meta.jobId) + job/settled -> MUST appear
    ev(6, 'tool/call', now + 5, {
      turn: 1, callId: 'call-bg', name: 'bash', arguments: JSON.stringify({ command: 'npm run build', description: '构建产物', run_in_background: true }),
    }),
    ev(7, 'job/registered', now + 6, {
      jobId: 'bash-bg1', owner: 'sess-1', kind: 'bash', label: 'npm run build', startedAt: now + 6, toolCall: { callId: 'call-bg', rootCallId: 'call-bg' },
    }),
    ev(8, 'tool/result', now + 7, {
      turn: 1,
      message: { toolCallId: 'call-bg', content: [{ type: 'text', text: 'started background job bash-bg1' }], isError: false },
      meta: { kind: 'background', jobId: 'bash-bg1' },
    }),
    ev(9, 'job/settled', now + 8, {
      jobId: 'bash-bg1', owner: 'sess-1', kind: 'bash', label: 'npm run build', startedAt: now + 6, finishedAt: now + 8, status: 'completed', cause: 'producer', producerReported: true, detail: 'exit code: 0',
    }),
    ev(10, 'turn/end', now + 9, { turn: 1, reason: { kind: 'completed' } }),
  ])

  const linked = projector.resolveSubagentToolLink({ id: 'child-uuid-1', name: 'researcher', label: '分析依赖图' })
  assert.deepEqual(linked, { turnId: 'turn:1', itemId: 'tool:call-sub-1' })

  const historical = projector.getHistoricalBackgroundJobs()
  assert.equal(historical.length, 1)
  assert.equal(historical[0]!.jobId, 'bash-bg1')
  assert.equal(historical[0]!.exitCode, 0)
  assert.equal(historical[0]!.itemId, 'tool:call-bg')
  assert.equal(historical[0]!.turnId, 'turn:1')
})
