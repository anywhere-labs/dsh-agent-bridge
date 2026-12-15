import type { AapClient, Interaction } from '@anywhere-labs/aap'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AskUserQuestionAnswer, AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import assert from 'node:assert/strict'
import test from 'node:test'
import { silentLog } from '../../src/host/log.js'
import { ApprovalBridge, buildInteractionPlan, pickAutoApproveAction } from '../../src/proxy/approval-bridge.js'

test('buildInteractionPlan creates strict DSH approval intent for 2-action and single-select fallback for 3-action permissions', () => {
  const perm2: Interaction = {
    id: 'int-2',
    role: 'permission',
    blocking: true,
    title: 'Write file',
    summary: 'src/index.ts',
    actions: [
      { id: 'allow_once', kind: 'button', label: 'Allow once', tone: 'accent' },
      { id: 'reject', kind: 'button', label: 'Reject', tone: 'danger' },
    ],
    created_at: new Date().toISOString(),
  }

  const plan2 = buildInteractionPlan('pi', perm2)
  assert.ok(plan2)
  assert.equal(plan2.questions.length, 1)
  const q2 = plan2.questions[0]!
  assert.equal(q2.intent?.kind, 'approval')
  assert.equal(q2.intent.approve, 'Allow once')
  assert.equal(q2.intent.reject, 'Reject')
  assert.equal(q2.options?.length, 2)
  assert.equal(q2.detail, 'src/index.ts')

  assert.deepEqual(plan2.resolveSubmission({ answers: [{ id: 'int-2', selected: ['Allow once'] }] }), { actionId: 'allow_once' })
  assert.deepEqual(plan2.resolveSubmission({ answers: [{ id: 'int-2', selected: ['Reject'] }] }), { actionId: 'reject' })

  const perm3: Interaction = {
    id: 'int-1',
    role: 'permission',
    blocking: true,
    title: 'Run shell command',
    summary: 'rm -rf dist',
    actions: [
      { id: 'allow_once', kind: 'button', label: 'Allow once', tone: 'accent' },
      { id: 'allow_always', kind: 'button', label: 'Always allow' },
      { id: 'reject', kind: 'button', label: 'Reject', tone: 'danger' },
    ],
    created_at: new Date().toISOString(),
  }

  const plan3 = buildInteractionPlan('pi', perm3)
  assert.ok(plan3)
  assert.equal(plan3.questions.length, 1)
  const q3 = plan3.questions[0]!
  assert.equal(q3.intent, undefined)
  assert.equal(q3.options?.length, 3)
  assert.equal(q3.detail, 'rm -rf dist')

  assert.deepEqual(plan3.resolveSubmission({ answers: [{ id: 'int-1', selected: ['Allow once'] }] }), { actionId: 'allow_once' })
  assert.deepEqual(plan3.resolveSubmission({ answers: [{ id: 'int-1', selected: ['Always allow'] }] }), { actionId: 'allow_always' })
  assert.deepEqual(plan3.resolveSubmission({ answers: [{ id: 'int-1', selected: ['Reject'] }] }), { actionId: 'reject' })
})

test('buildInteractionPlan handles form interactions cleanly', () => {
  const formInteraction: Interaction = {
    id: 'int-form',
    role: 'question',
    blocking: true,
    title: 'Configure deploy',
    actions: [{
      id: 'submit',
      kind: 'form',
      label: 'Submit',
      fields: [
        {
          id: 'env',
          label: 'Target env',
          input: {
            type: 'single_select',
            options: [{ value: 'staging', label: 'Staging' }, { value: 'prod', label: 'Production' }],
          },
        },
        {
          id: 'note',
          label: 'Deploy note',
          input: { type: 'text', default_value: 'release' },
        },
      ],
    }],
    created_at: new Date().toISOString(),
  }

  const plan = buildInteractionPlan('codex', formInteraction)
  assert.ok(plan)
  assert.equal(plan.questions.length, 2)
  const submission = plan.resolveSubmission({
    answers: [
      { id: 'env', selected: ['Production'] },
      { id: 'note', selected: [], custom: 'v1.1' },
    ],
  })
  assert.deepEqual(submission, {
    actionId: 'submit',
    input: { env: 'prod', note: 'v1.1' },
  })
})

test('ApprovalBridge bubbles subagent interactions to root agent and aborts local prompt when resolved remotely', async () => {
  const rootAgent = {
    id: 'root-1',
    session: { header: { origin: 'user' } },
  } as unknown as Agent
  const childAgent = {
    id: 'child-1',
    session: { header: { origin: 'subagent' } },
  } as unknown as Agent

  const asked: AskUserQuestionRequest[] = []
  const abortedCalls: string[] = []
  const interactCalls: Array<Record<string, unknown>> = []

  const fakeCtx = {
    get(service: string) {
      if (service === 'agents') {
        return {
          get(id: string) {
            if (id === 'root-1') return rootAgent
            if (id === 'child-1') return childAgent
            return undefined
          },
        }
      }
      if (service === 'subagents') {
        return {
          rootOf(caller: Agent) {
            assert.equal(caller, childAgent)
            return rootAgent
          },
        }
      }
      if (service === 'userQuestions') {
        return {
          ask(req: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
            asked.push(req)
            if (req.questions[0]?.id === 'remote-resolved') {
              return new Promise<AskUserQuestionAnswer>((_resolve, reject) => {
                req.signal?.addEventListener('abort', () => {
                  abortedCalls.push('remote-resolved')
                  reject(new Error('aborted'))
                })
              })
            }
            return Promise.resolve({ answers: [{ id: req.questions[0]!.id, selected: ['Approve'] }] })
          },
        }
      }
      return undefined
    },
  } as unknown as Context

  const fakeAap = {
    async interact(params: Record<string, unknown>) {
      interactCalls.push(params)
      return { ok: true }
    },
  } as unknown as AapClient

  const bridge = new ApprovalBridge(fakeCtx, silentLog)

  // 1. Bubble approval from child to root and forward decision to aap.interact
  bridge.syncInteractions('child-1', 'ext-1', 'pi', fakeAap, [{
    id: 'perm-1',
    role: 'permission',
    blocking: true,
    title: 'Write file',
    actions: [
      { id: 'yes', kind: 'button', label: 'Approve', tone: 'accent' },
      { id: 'no', kind: 'button', label: 'Deny', tone: 'danger' },
    ],
    created_at: new Date().toISOString(),
  }])

  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(asked.length, 1)
  assert.equal(asked[0]?.agent, rootAgent)
  assert.deepEqual(interactCalls, [{
    session_id: 'ext-1',
    interaction_id: 'perm-1',
    action_id: 'yes',
  }])

  // 2. Disappearing interaction cancels local userQuestions prompt cleanly
  bridge.syncInteractions('child-1', 'ext-1', 'pi', fakeAap, [{
    id: 'remote-resolved',
    role: 'permission',
    blocking: true,
    title: 'Another check',
    actions: [
      { id: 'yes', kind: 'button', label: 'Approve', tone: 'accent' },
      { id: 'no', kind: 'button', label: 'Deny', tone: 'danger' },
    ],
    created_at: new Date().toISOString(),
  }])
  await new Promise(resolve => setTimeout(resolve, 10))
  bridge.syncInteractions('child-1', 'ext-1', 'pi', fakeAap, [])
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(abortedCalls, ['remote-resolved'])
})

test('ApprovalBridge auto-approves permissions under full access while still bubbling forms and restricted approvals', async () => {
  let rootPreset = 'danger-full-access'
  const rootAgent = {
    id: 'root-1',
    session: { header: { origin: 'user' } },
  } as unknown as Agent
  const childAgent = {
    id: 'child-1',
    session: { header: { origin: 'subagent' } },
  } as unknown as Agent

  const asked: AskUserQuestionRequest[] = []
  const interactCalls: Array<Record<string, unknown>> = []

  const fakeCtx = {
    get(service: string) {
      if (service === 'agents') {
        return {
          get(id: string) {
            if (id === 'root-1') return rootAgent
            if (id === 'child-1') return childAgent
            return undefined
          },
        }
      }
      if (service === 'subagents') {
        return {
          rootOf: () => rootAgent,
        }
      }
      if (service === 'permissionPresets') {
        return {
          current: () => rootPreset,
        }
      }
      if (service === 'userQuestions') {
        return {
          ask(req: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
            asked.push(req)
            return Promise.resolve({
              answers: [{ id: req.questions[0]!.id, selected: ['Approve'] }],
            })
          },
        }
      }
      return undefined
    },
  } as unknown as Context

  const fakeAap = {
    async interact(params: Record<string, unknown>) {
      interactCalls.push(params)
      return { resolved: true }
    },
  } as unknown as AapClient

  const permInteraction: Interaction = {
    id: 'perm-auto',
    role: 'permission',
    blocking: true,
    title: 'Run shell',
    actions: [
      { id: 'allow_once', kind: 'button', label: 'Allow once', tone: 'accent' },
      { id: 'allow_always', kind: 'button', label: 'Always allow' },
      { id: 'reject', kind: 'button', label: 'Reject', tone: 'danger' },
    ],
    created_at: new Date().toISOString(),
  }
  assert.equal(pickAutoApproveAction(permInteraction)?.id, 'allow_always')

  const formInteraction: Interaction = {
    id: 'q-auto',
    role: 'question',
    blocking: true,
    title: 'Pick target',
    actions: [
      { id: 'approve', kind: 'button', label: 'Approve', tone: 'accent' },
      { id: 'cancel', kind: 'button', label: 'Cancel', tone: 'danger' },
    ],
    created_at: new Date().toISOString(),
  }
  assert.equal(pickAutoApproveAction(formInteraction), undefined)

  const bridge = new ApprovalBridge(fakeCtx, silentLog)

  // 1. Permission prompt under danger-full-access is auto-approved silently without prompting userQuestions
  bridge.syncInteractions('child-1', 'ext-1', 'codex', fakeAap, [permInteraction])
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(asked.length, 0)
  assert.deepEqual(interactCalls, [{
    session_id: 'ext-1',
    interaction_id: 'perm-auto',
    action_id: 'allow_always',
  }])

  // 2. Question interaction STILL bubbles to the user even under danger-full-access
  bridge.syncInteractions('child-1', 'ext-1', 'codex', fakeAap, [formInteraction])
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(asked.length, 1)
  assert.equal(interactCalls.length, 2)

  // 3. Switching root permission to workspace-write stops auto-approval and bubbles permission prompts
  rootPreset = 'workspace-write'
  bridge.syncInteractions('child-1', 'ext-1', 'codex', fakeAap, [{
    ...permInteraction,
    id: 'perm-ask',
    actions: [
      { id: 'yes', kind: 'button', label: 'Approve', tone: 'accent' },
      { id: 'no', kind: 'button', label: 'Deny', tone: 'danger' },
    ],
  }])
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(asked.length, 2)
  assert.equal(interactCalls.length, 3)
})
