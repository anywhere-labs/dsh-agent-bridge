import {
  AapError,
  InteractionSchema,
  SlotSnapshotSchema,
  SnapshotSchema,
  TimelineSliceSchema,
  type WatchEvent,
} from '@anywhere-labs/aap'
import { defineTool } from '@deepseek-ai/dsh-tools'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { DshAapHandler } from '../../src/aap/handler.js'
import { DshHost } from '../../src/host/dsh-host.js'
import { InteractionHub } from '../../src/host/interactions.js'
import { silentLog } from '../../src/host/log.js'
import { startHost } from '../fixtures/host.js'

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

test('AAP Slots: Todo checklist slot and Plan document slot with plan_review linking', async () => {
  const fixture = await startHost()
  // Register an exit_plan_mode tool mirroring @deepseek-ai/dsh-plan-mode to exercise document Slot + plan_review.
  fixture.ctx.tools.register(defineTool({
    name: 'exit_plan_mode',
    description: 'Submit markdown plan for user review.',
    parameters: { plan: { type: 'string', required: true, description: 'Markdown plan.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { approved: { type: 'boolean', required: true } } },
      render: (_args, { approved }) => [{
        type: 'text',
        text: approved ? 'Plan approved — plan mode exited.' : 'Keep planning.',
      }],
    },
    async execute(args, exec) {
      const answer = await fixture.ctx.userQuestions.ask({
        agent: exec.agent!,
        questions: [{
          id: 'plan-review',
          question: 'Review this plan',
          detail: args.plan,
          options: [{ label: 'Approve' }, { label: 'Keep planning' }],
          intent: { kind: 'plan-review', approve: 'Approve' },
        }],
      })
      const approved = answer.answers.some(a => a.selected.includes('Approve'))
      return { approved }
    },
  }))

  // Trigger exit_plan_mode when prompt contains 「提交计划」 by wrapping adapter.stream.
  const origStream = fixture.adapter.stream.bind(fixture.adapter)
  fixture.adapter.stream = async function* (options) {
    const msgs = options.messages as readonly { role?: string, content?: readonly { type: string, text?: string }[] }[]
    const last = msgs.at(-1)
    const userText = last?.role === 'user' ? (last.content ?? []).map(b => b.text ?? '').join('') : ''
    if (userText.includes('提交计划')) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: 'call-plan-1' as never,
          name: 'exit_plan_mode',
          arguments: JSON.stringify({ plan: '# 重构方案\n\n1. 抽离接口\n2. 补齐测试\n' }),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield* origStream(options)
  }

  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    await waitFor(() => hub.available.approvals && hub.available.questions)
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // 1. Todo checklist slot ("计划" runs todo_write with 3 items)
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-todo-1', parts: [{ type: 'text', text: '计划' }] }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.slots.some(s => s.id === 'todos')
    })

    const todoSnap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
    SnapshotSchema.parse(todoSnap)
    const todoSummary = todoSnap.slots.find(s => s.id === 'todos')
    assert.ok(todoSummary)
    assert.equal(todoSummary.kind, 'checklist')
    assert.equal(todoSummary.role, 'todo')
    assert.equal(todoSummary.status, 'running')
    assert.equal(todoSummary.summary, '1/3 已完成')

    const todoSlot = await handler.getSlot({ session_id: sid, slot_id: 'todos' }, {})
    SlotSnapshotSchema.parse(todoSlot)
    assert.equal(todoSlot.kind, 'checklist')
    assert.equal(todoSlot.entries.length, 3)
    assert.deepEqual(todoSlot.entries.map(e => e.status), ['completed', 'in_progress', 'pending'])

    // watchSlot first-frame snapshot for checklist
    const watchTodoAc = new AbortController()
    for await (const ev of handler.watchSlot({ session_id: sid, slot_id: 'todos' }, { signal: watchTodoAc.signal })) {
      assert.equal(ev.type, 'slot_snapshot')
      assert.equal(ev.snapshot.kind, 'checklist')
      watchTodoAc.abort()
    }

    // 2. Plan document slot + plan_review interaction linked to slot_id='plan'
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-plan-doc', parts: [{ type: 'text', text: '提交计划' }] }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.interactions.length === 1 && snap.slots.some(s => s.id === 'plan')
    })

    const reviewSnap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
    // Starting turn 2 also cleared DSH's todo list, so 'todos' slot is gone.
    assert.equal(reviewSnap.slots.some(s => s.id === 'todos'), false)

    const planSummary = reviewSnap.slots.find(s => s.id === 'plan')
    assert.ok(planSummary)
    assert.equal(planSummary.kind, 'document')
    assert.equal(planSummary.role, 'plan')
    assert.equal(planSummary.title, '重构方案')
    assert.equal(planSummary.status, 'waiting_interaction')

    const reviewInt = reviewSnap.interactions[0]!
    InteractionSchema.parse(reviewInt)
    assert.equal(reviewInt.role, 'plan_review')
    assert.equal(reviewInt.slot_id, 'plan')

    const planSlot = await handler.getSlot({ session_id: sid, slot_id: 'plan' }, {})
    SlotSnapshotSchema.parse(planSlot)
    assert.equal(planSlot.kind, 'document')
    assert.equal(planSlot.mime_type, 'text/markdown')
    assert.ok(planSlot.content.includes('# 重构方案'))

    // Approve plan -> plan slot status becomes completed and turn finishes
    await handler.interact({ session_id: sid, interaction_id: reviewInt.id, action_id: 'option:0' }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.slots.find(s => s.id === 'plan')?.status === 'completed'
    })
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP Slots: Subagent timeline lazy loading, pagination, direct continuable send, and independent interrupt', { timeout: 30_000 }, async () => {
  const fixture = await startHost({ subagents: true })
  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // 1. Spawn a background subagent ("派助手") held on adapter.child gate
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-sub-1', parts: [{ type: 'text', text: '派助手' }] }, {})
    await waitFor(() => fixture.adapter.child.reached > 0)
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.slots.some(s => s.kind === 'timeline' && s.role === 'subagent')
    })

    const runningSnap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    SnapshotSchema.parse(runningSnap)
    const subSummary = runningSnap.slots.find(s => s.kind === 'timeline' && s.role === 'subagent')
    assert.ok(subSummary)
    const childId = subSummary.id
    assert.equal(subSummary.status, 'running')
    assert.equal(subSummary.capabilities?.interrupt?.available, true)
    assert.equal(subSummary.capabilities?.send?.supported, true)
    assert.ok(subSummary.parent_turn_id, 'direct subagent slot should link to parent_turn_id')
    assert.ok(subSummary.parent_item_id?.startsWith('tool:'), 'direct subagent slot should link to spawning tool item')

    // Lazy hydration: getSlot opens child follow stream on demand and returns timeline turns
    const lazySlot = await handler.getSlot({ session_id: sid, slot_id: childId, max_turns: 10 }, {})
    SlotSnapshotSchema.parse(lazySlot)
    assert.equal(lazySlot.kind, 'timeline')
    assert.ok(lazySlot.turns.length >= 1, 'subagent slot should hydrate its running turn lazily')

    // Release subagent gate -> subagent completes and parent receives completion notice
    fixture.adapter.child.open()
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      const slot = snap.slots.find(s => s.id === childId)
      return snap.session.status === 'idle' && slot?.status === 'completed'
    })

    // 2. Direct send to continuable subagent slot -> runs turn 2 -> test backwards pagination on slot!
    const directSend = await handler.send({
      session_id: sid,
      slot_id: childId,
      client_msg_id: 'cmsg-sub-direct-2',
      parts: [{ type: 'text', text: '子代理第二轮' }],
    }, {})
    assert.equal(directSend.outcome, 'started')

    await waitFor(async () => {
      const slot = await handler.getSlot({ session_id: sid, slot_id: childId, max_turns: 10 }, {})
      return slot.kind === 'timeline' && slot.turns.length >= 2 && slot.turns.at(-1)?.status === 'completed'
    })

    // Tail of 1 turn + backwards getTimeline({ slot_id })
    const tailSlot = await handler.getSlot({ session_id: sid, slot_id: childId, max_turns: 1 }, {})
    assert.equal(tailSlot.kind, 'timeline')
    assert.equal(tailSlot.turns.length, 1)
    assert.equal(tailSlot.has_more, true)

    const olderSlice = await handler.getTimeline({
      session_id: sid,
      slot_id: childId,
      epoch: tailSlot.epoch,
      before_turn_seq: tailSlot.turns[0]!.seq,
      max_turns: 1,
    }, {})
    TimelineSliceSchema.parse(olderSlice)
    assert.equal(olderSlice.turns.length, 1)
    assert.ok(olderSlice.turns[0]!.seq < tailSlot.turns[0]!.seq)

    await assert.rejects(
      () => handler.getTimeline({ session_id: sid, slot_id: childId, epoch: 'bad-epoch', max_turns: 1 }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'epoch_mismatch',
    )

    // 3. Independent interrupt of subagent slot ("等待" holds child until interrupted)
    await handler.send({
      session_id: sid,
      slot_id: childId,
      client_msg_id: 'cmsg-sub-hold',
      parts: [{ type: 'text', text: '等待' }],
    }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.slots.find(s => s.id === childId)?.status === 'running'
    })

    await handler.interrupt({ session_id: sid, slot_id: childId }, {})
    await waitFor(async () => {
      const slot = await handler.getSlot({ session_id: sid, slot_id: childId, max_turns: 10 }, {})
      return slot.kind === 'timeline' && slot.turns.at(-1)?.status === 'interrupted'
    })
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP Invariant #6: subagent tool approval & question bubble to parent Snapshot.interactions and resolve via sessions.interact', { timeout: 30_000 }, async () => {
  const fixture = await startHost({ subagents: true })
  // DSH pins delegated subagents to `approvalPolicy: 'never'` by default; switch to `'ask'`
  // here so the subagent's `danger` tool exercises real DSH approval bubbling.
  fixture.ctx.on('subagent/start', (info) => {
    const child = fixture.ctx.agents.get(info.id)
    if (child) fixture.ctx.approval.setPolicy(child, 'ask')
  }, { global: true })

  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)
  const watchAc = new AbortController()

  try {
    await waitFor(() => hub.available.approvals && hub.available.questions)
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // Watch ONLY the parent session (never open the subagent slot!)
    const parentEvents: WatchEvent[] = []
    let bubbledInteractionId: string | undefined
    let bubbledSlotId: string | undefined
    const watchTask = (async () => {
      for await (const ev of handler.watchSession({ session_id: sid, max_turns: 10 }, { signal: watchAc.signal })) {
        parentEvents.push(ev)
        if (ev.type === 'interactions_upsert' && ev.interactions.length > 0 && ev.interactions[0]!.slot_id) {
          bubbledInteractionId = ev.interactions[0]!.id
          bubbledSlotId = ev.interactions[0]!.slot_id
          watchAc.abort()
        }
      }
    })()

    await waitFor(() => parentEvents.some(e => e.type === 'snapshot'))
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-sub-approve', parts: [{ type: 'text', text: '派审批助手' }] }, {})
    await watchTask

    assert.ok(bubbledInteractionId, 'subagent approval must bubble to parent watch stream')
    assert.ok(bubbledSlotId, 'bubbled interaction must carry subagent slot_id')

    const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    SnapshotSchema.parse(snap)
    assert.equal(snap.session.status, 'waiting_interaction')
    assert.equal(snap.interactions.length, 1)
    assert.equal(snap.interactions[0]!.id, bubbledInteractionId)
    assert.equal(snap.interactions[0]!.slot_id, bubbledSlotId)
    assert.equal(snap.interactions[0]!.role, 'permission')

    const childSlot = snap.slots.find(s => s.id === bubbledSlotId)
    assert.ok(childSlot)
    assert.equal(childSlot.status, 'waiting_interaction', 'SlotSummary.status must reflect waiting_interaction while blocked')

    // Approve via parent session's sessions.interact -> unblocks subagent and finishes both child & parent!
    const res = await handler.interact({
      session_id: sid,
      interaction_id: bubbledInteractionId!,
      action_id: 'allow_once',
    }, {})
    assert.deepEqual(res, { resolved: true })

    await waitFor(async () => {
      const doneSnap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      const doneSlot = doneSnap.slots.find(s => s.id === bubbledSlotId)
      return doneSnap.session.status === 'idle'
        && doneSnap.interactions.length === 0
        && doneSlot?.status === 'completed'
    })

    // Lazily inspect the completed subagent timeline and verify tool was approved and finished
    const subSnap = await handler.getSlot({ session_id: sid, slot_id: bubbledSlotId!, max_turns: 10 }, {})
    SlotSnapshotSchema.parse(subSnap)
    assert.equal(subSnap.kind, 'timeline')
    const dangerTool = subSnap.turns.flatMap(t => t.items).find(it => it.type === 'tool')
    assert.ok(dangerTool && dangerTool.type === 'tool')
    assert.equal(dangerTool.output, '已执行', 'approved subagent danger tool must execute')

    // Trigger a second approval on the continuable subagent: verify a brand-new interaction.id
    // is bubbled with slot_id, reject it, and verify late callers get interaction_closed!
    await handler.send({
      session_id: sid,
      slot_id: bubbledSlotId!,
      client_msg_id: 'cmsg-sub-approve-2',
      parts: [{ type: 'text', text: '调用工具' }],
    }, {})
    await waitFor(async () => {
      const s = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return s.interactions.some(i => i.slot_id === bubbledSlotId && i.id !== bubbledInteractionId)
    })
    const snap2 = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    const int2 = snap2.interactions.find(i => i.slot_id === bubbledSlotId)!
    assert.notEqual(int2.id, bubbledInteractionId, 'each approval gate must allocate a fresh interaction.id')
    assert.equal(snap2.slots.find(x => x.id === bubbledSlotId)?.status, 'waiting_interaction')

    await handler.interact({ session_id: sid, interaction_id: int2.id, action_id: 'reject' }, {})
    await assert.rejects(
      () => handler.interact({ session_id: sid, interaction_id: int2.id, action_id: 'allow_once' }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'interaction_closed',
    )
    await waitFor(async () => {
      const s = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return s.interactions.length === 0 && s.slots.find(x => x.id === bubbledSlotId)?.status === 'completed'
    })
    const subSnap2 = await handler.getSlot({ session_id: sid, slot_id: bubbledSlotId!, max_turns: 10 }, {})
    assert.equal(subSnap2.kind, 'timeline')
    const secondTool = subSnap2.turns.at(-1)?.items.find(it => it.type === 'tool')
    assert.ok(secondTool && secondTool.type === 'tool')
    assert.equal(secondTool.output, '已拒绝')
  } finally {
    watchAc.abort()
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP on-demand getCommands, getSlots, watchSlots, slot_kinds filtering, and deferred token coalescing', async () => {
  const fixture = await startHost()

  // Emit 50 rapid text-delta chunks over ~60ms when prompted with 「高速流式」
  const origStream = fixture.adapter.stream.bind(fixture.adapter)
  fixture.adapter.stream = async function* (options) {
    const msgs = options.messages as readonly { role?: string, content?: readonly { type: string, text?: string }[] }[]
    const last = msgs.at(-1)
    const userText = last?.role === 'user' ? (last.content ?? []).map(b => b.text ?? '').join('') : ''
    if (userText.includes('高速流式')) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      let full = ''
      for (let i = 1; i <= 50; i++) {
        const piece = `tok${i} `
        full += piece
        yield { type: 'text-delta', index: 0, text: piece }
        if (i % 10 === 0) {
          await new Promise(resolve => setTimeout(resolve, 12))
        }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: full } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield* origStream(options)
  }

  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // 1. On-demand getCommands works and matches session commands
    const { commands } = await handler.getCommands({ session_id: sid }, {})
    assert.ok(Array.isArray(commands))

    // 2. watchSlots streams checklist updates live while timeline-only watchSession filters them out
    const slotsAc = new AbortController()
    const slotEvents: string[] = []
    const slotsWatcher = (async () => {
      for await (const ev of handler.watchSlots({ session_id: sid, kinds: ['checklist', 'document'] }, { signal: slotsAc.signal })) {
        slotEvents.push(ev.type === 'slot_summary_upsert' ? `${ev.type}:${ev.slot.id}` : ev.type)
      }
    })()

    const timelineAc = new AbortController()
    const streamItemUpserts: string[] = []
    const timelineSlotKinds: string[] = []
    const timelineWatcher = (async () => {
      for await (const ev of handler.watchSession({ session_id: sid, max_turns: 5, include_commands: false, slot_kinds: ['timeline'] }, { signal: timelineAc.signal })) {
        if (ev.type === 'snapshot') {
          assert.deepEqual(ev.snapshot.session.commands, [], 'include_commands=false omits commands catalog')
          for (const s of ev.snapshot.slots) timelineSlotKinds.push(s.kind)
        } else if (ev.type === 'slot_summary_upsert') {
          timelineSlotKinds.push(ev.slot.kind)
        } else if (ev.type === 'item_upsert' && ev.item.type === 'message') {
          streamItemUpserts.push(ev.item.parts[0]?.type === 'text' ? ev.item.parts[0].text : '')
        }
      }
    })()

    await waitFor(() => slotEvents.includes('slots_snapshot'))

    // Trigger todos checklist slot via "计划"
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-ondemand-todo', parts: [{ type: 'text', text: '计划' }] }, {})
    await waitFor(() => slotEvents.includes('slot_summary_upsert:todos'))
    const { slots } = await handler.getSlots({ session_id: sid, kinds: ['checklist'] }, {})
    assert.deepEqual(slots.map(s => s.id), ['todos'])
    assert.ok(!timelineSlotKinds.includes('checklist'), 'timeline-only watchSession must omit checklist slots')

    // Wait for first turn to settle, then test 50-token high-frequency streaming coalescing
    await waitFor(async () => (await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})).session.status === 'idle')
    streamItemUpserts.length = 0

    await handler.send({ session_id: sid, client_msg_id: 'cmsg-fast-stream', parts: [{ type: 'text', text: '高速流式' }] }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.turns.length >= 2
    })

    // 50 rapid token deltas must coalesce into far fewer than 50 item_upserts and end with full text.
    assert.ok(
      streamItemUpserts.length >= 1 && streamItemUpserts.length <= 15,
      `expected 50 rapid tokens to coalesce into <= 15 upserts, got ${streamItemUpserts.length}`,
    )
    assert.ok(streamItemUpserts.at(-1)?.includes('tok50 '))

    slotsAc.abort()
    timelineAc.abort()
    await Promise.allSettled([slotsWatcher, timelineWatcher])
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('DSH Host locale localizes permission & agent preset options and hot-refreshes on settings/document-updated', { timeout: 20_000 }, async () => {
  const fixture = await startHost()
  let localePref = 'zh'
  fixture.ctx.provide('settings' as never, {
    describe: () => [{ ns: 'locale', value: { preference: localePref } }],
  } as never)
  // Override agentPresets.list() to return shipped preset ids (no custom `name`) plus a user-authored preset.
  const origPresets = fixture.ctx.get('agentPresets')!
  const origList = origPresets.list.bind(origPresets)
  ;(origPresets as { list: () => Promise<unknown[]> }).list = async () => [
    { id: 'standard', broken: false },
    { id: 'chat', broken: false },
    { id: 'custom-team', name: '研发自定义', description: '保留用户命名', broken: false },
  ]
  void origList

  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    const zhCtx = await handler.inspectContext({ cwd: fixture.workspace }, {})
    const zhPerm = zhCtx.selections.find(s => s.id === 'permission')
    const zhPreset = zhCtx.selections.find(s => s.id === 'agent_preset')
    assert.equal(zhPerm?.label, '权限')
    assert.equal(zhPerm?.options?.find(o => o.value === 'workspace-write')?.label, '工作区内修改')
    assert.equal(zhPerm?.options?.find(o => o.value === 'danger-full-access')?.label, '完全权限')
    assert.equal(zhPreset?.label, 'Agent 模式')
    assert.equal(zhPreset?.options?.find(o => o.value === 'standard')?.label, '标准模式')
    assert.equal(zhPreset?.options?.find(o => o.value === 'chat')?.label, '聊天模式')
    assert.equal(zhPreset?.options?.find(o => o.value === 'custom-team')?.label, '研发自定义')

    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    await handler.getSnapshot({ session_id: session.id, max_turns: 5 }, {})

    // Switch DSH locale from zh -> en at runtime and emit settings/document-updated.
    localePref = 'en'
    ;(fixture.ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit('settings/document-updated', 'locale', 2)

    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: session.id, max_turns: 5 }, {})
      return snap.session.selections.find(s => s.id === 'permission')?.label === 'Permission'
    })

    const enCtx = await handler.inspectContext({ cwd: fixture.workspace }, {})
    const enPerm = enCtx.selections.find(s => s.id === 'permission')
    const enPreset = enCtx.selections.find(s => s.id === 'agent_preset')
    assert.equal(enPerm?.label, 'Permission')
    assert.equal(enPerm?.options?.find(o => o.value === 'workspace-write')?.label, 'Workspace Write')
    assert.equal(enPerm?.options?.find(o => o.value === 'danger-full-access')?.label, 'Full access')
    assert.equal(enPreset?.label, 'Agent preset')
    assert.equal(enPreset?.options?.find(o => o.value === 'standard')?.label, 'Standard mode')
    assert.equal(enPreset?.options?.find(o => o.value === 'custom-team')?.label, '研发自定义')
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP Slots: Background jobs (ctx.jobs) project into live streaming log slots with non-consuming readAt and interrupt kill', { timeout: 20_000 }, async () => {
  const fixture = await startHost()

  // Minimal in-memory JobRegistry matching @deepseek-ai/dsh-jobs contract.
  type MockJobRecord = {
    view: {
      id: string
      kind: string
      label: string
      owner?: string
      status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
      progress?: string
      detail?: string
      exitCode?: number
      startedAt: number
      finishedAt?: number
      output: { total: number, earliest: number }
    }
    chunks: { at: number, text: string, channel?: 'stdout' | 'stderr' | 'log' }[]
    killReasons: string[]
  }
  const records = new Map<string, MockJobRecord>()
  const listeners = new Set<(event: unknown) => void>()
  const emitJob = (ev: unknown) => { for (const fn of listeners) fn(ev) }
  let modelCursorTouched = false

  fixture.ctx.provide('jobs' as never, {
    events: {
      subscribe(_filter: unknown, listener: (event: unknown) => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    list(caller?: string) {
      return [...records.values()]
        .filter(r => r.view.owner === undefined || r.view.owner === caller)
        .map(r => structuredClone(r.view))
    },
    get(id: string, caller?: string) {
      const rec = records.get(id)
      if (!rec || (rec.view.owner !== undefined && rec.view.owner !== caller)) throw new Error(`unknown job: ${id}`)
      return structuredClone(rec.view)
    },
    read() {
      modelCursorTouched = true
      throw new Error('observer must never call consuming read()')
    },
    readAt(id: string, from: number, caller?: string) {
      const rec = records.get(id)
      if (!rec || (rec.view.owner !== undefined && rec.view.owner !== caller)) throw new Error(`unknown job: ${id}`)
      const chunks = rec.chunks.filter(c => c.at + Buffer.byteLength(c.text, 'utf8') > from)
      return { chunks: structuredClone(chunks), next: rec.view.output.total, lossy: from < rec.view.output.earliest }
    },
    kill(id: string, caller?: string, reason?: string) {
      const rec = records.get(id)
      if (!rec || (rec.view.owner !== undefined && rec.view.owner !== caller)) throw new Error(`unknown job: ${id}`)
      if (rec.view.status !== 'running' && rec.view.status !== 'stopping') return 'already-finished'
      rec.killReasons.push(reason ?? '')
      rec.view.status = 'killed'
      rec.view.detail = reason ?? 'killed'
      rec.view.finishedAt = Date.now()
      emitJob({ type: 'settled', job: structuredClone(rec.view), cause: 'kill', awaited: false })
      return 'requested'
    },
  } as never)

  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    const slotsAc = new AbortController()
    const slotsEvents: string[] = []
    const slotsTask = (async () => {
      for await (const ev of handler.watchSlots({ session_id: sid, kinds: ['log'] }, { signal: slotsAc.signal })) {
        slotsEvents.push(ev.type === 'slot_summary_upsert'
          ? `upsert:${ev.slot.id}:${ev.slot.status}`
          : ev.type === 'slot_deleted'
            ? `delete:${ev.slot_id}`
            : ev.type)
      }
    })()

    await waitFor(() => slotsEvents.includes('slots_snapshot'))

    // 1. Register a running background bash job
    const job1: MockJobRecord = {
      view: {
        id: 'bash-live1',
        kind: 'bash',
        label: 'yarn test --watch',
        owner: sid,
        status: 'running',
        startedAt: Date.now(),
        output: { total: 0, earliest: 0 },
      },
      chunks: [],
      killReasons: [],
    }
    const appendChunk = (rec: MockJobRecord, text: string, channel: 'stdout' | 'stderr') => {
      const at = rec.view.output.total
      rec.chunks.push({ at, text, channel })
      rec.view.output.total += Buffer.byteLength(text, 'utf8')
      emitJob({ type: 'output', id: rec.view.id, owner: rec.view.owner, total: rec.view.output.total })
    }
    records.set(job1.view.id, job1)
    emitJob({ type: 'registered', job: structuredClone(job1.view) })
    appendChunk(job1, 'line 1\n', 'stdout')

    await waitFor(() => slotsEvents.includes('upsert:job:bash-live1:running'))
    const { slots } = await handler.getSlots({ session_id: sid, kinds: ['log'] }, {})
    assert.equal(slots.length, 1)
    assert.equal(slots[0]!.id, 'job:bash-live1')
    assert.equal(slots[0]!.kind, 'log')
    assert.equal(slots[0]!.role, 'terminal')
    assert.equal(slots[0]!.title, 'yarn test --watch')
    assert.equal(slots[0]!.capabilities?.interrupt?.available, true)

    // 2. Watch slot live: initial snapshot + streamed stdout/stderr appends
    const logAc = new AbortController()
    const logTexts: string[] = []
    const logWatch = (async () => {
      for await (const ev of handler.watchSlot({ session_id: sid, slot_id: 'job:bash-live1' }, { signal: logAc.signal })) {
        if (ev.type === 'slot_snapshot' && ev.snapshot.kind === 'log') {
          SlotSnapshotSchema.parse(ev.snapshot)
          logTexts.push(ev.snapshot.text)
        }
      }
    })()

    await waitFor(() => logTexts.some(t => t.includes('line 1')))
    appendChunk(job1, 'warning: slow', 'stderr')
    await waitFor(() => logTexts.some(t => t.includes('warning: slow')))
    assert.equal(modelCursorTouched, false, 'job observation must be strictly non-consuming')

    // 3. Interrupt log slot -> calls ctx.jobs.kill and transitions slot to cancelled
    await handler.interrupt({ session_id: sid, slot_id: 'job:bash-live1' }, {})
    await waitFor(() => slotsEvents.includes('upsert:job:bash-live1:cancelled'))
    assert.deepEqual(job1.killReasons, ['cancelled by the user'])
    const cancelledSlot = await handler.getSlot({ session_id: sid, slot_id: 'job:bash-live1' }, {})
    assert.equal(cancelledSlot.kind, 'log')
    assert.equal(cancelledSlot.slot.status, 'cancelled')
    assert.equal(cancelledSlot.slot.capabilities?.interrupt?.available, false)

    // 4. Removed event (e.g. foreground job cleanup / teardown) deletes the log slot cleanly
    records.delete(job1.view.id)
    emitJob({ type: 'removed', job: structuredClone(job1.view) })
    await waitFor(() => slotsEvents.includes('delete:job:bash-live1'))

    logAc.abort()
    slotsAc.abort()
    await Promise.allSettled([logWatch, slotsTask])
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP large streaming output throttles down to 0.5Hz (2000ms) at 3k chars when enabled and runs fast when disabled', { timeout: 20_000 }, async () => {
  const fixture = await startHost()

  const origStream = fixture.adapter.stream.bind(fixture.adapter)
  fixture.adapter.stream = async function* (options) {
    const msgs = options.messages as readonly { role?: string, content?: readonly { type: string, text?: string }[] }[]
    const lastUser = msgs.findLast(m => m.role === 'user' && (m.content ?? []).some(b => (b.text ?? '').includes('流式')))
    const userText = (lastUser?.content ?? []).map(b => b.text ?? '').join('')
    if (userText.includes('超大流式')) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      // First chunk exceeds 3,000 chars -> leading edge emits immediately and opens a 2000ms (0.5Hz) cooldown.
      const head = 'L'.repeat(3_200)
      let full = head
      yield { type: 'text-delta', index: 0, text: head }
      // Emit 22 rapid chunks spaced ~105ms apart (~2.3s total): only one mid-stream flush should fire around t≈2000ms.
      for (let i = 1; i <= 22; i++) {
        await new Promise(resolve => setTimeout(resolve, 105))
        const piece = `[chunk-${i}]`
        full += piece
        yield { type: 'text-delta', index: 0, text: piece }
      }
      // End shortly after the 0.5Hz tick to verify terminal flush breaks the cooldown immediately.
      await new Promise(resolve => setTimeout(resolve, 80))
      const tail = '[final-tail]'
      full += tail
      yield { type: 'text-delta', index: 0, text: tail }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: full } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (userText.includes('关闭优化流式')) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      const head = 'U'.repeat(3_200)
      let full = head
      yield { type: 'text-delta', index: 0, text: head }
      // 10 chunks spaced 55ms apart (~550ms total): with optimization disabled (40ms cadence), most chunks flush live.
      for (let i = 1; i <= 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 55))
        const piece = `[fast-${i}]`
        full += piece
        yield { type: 'text-delta', index: 0, text: piece }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: full } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield* origStream(options)
  }

  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    assert.equal(handler.isStreamOptimizationEnabled(), true, 'streaming optimization must be enabled by default')
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    const ac = new AbortController()
    const messageUpserts: { at: number, text: string }[] = []
    let sawSnapshot = false
    const watchTask = (async () => {
      for await (const ev of handler.watchSession({ session_id: sid, max_turns: 5 }, { signal: ac.signal })) {
        if (ev.type === 'snapshot') {
          sawSnapshot = true
        } else if (ev.type === 'item_upsert' && ev.item.type === 'message') {
          const text = ev.item.parts[0]?.type === 'text' ? ev.item.parts[0].text : ''
          messageUpserts.push({ at: performance.now(), text })
        }
      }
    })()

    await waitFor(() => sawSnapshot)
    const sendAt = performance.now()
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-large-stream', parts: [{ type: 'text', text: '超大流式' }] }, {})

    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.turns.length >= 1
    })
    const settledAt = performance.now()

    // Leading edge (t≈0), single 0.5Hz mid-stream tick (t≈2000ms), plus terminal flush / committed message.
    assert.ok(
      messageUpserts.length >= 3 && messageUpserts.length <= 5,
      `expected 3..5 upserts for 2.4s 3.2k-char stream at 0.5Hz, got ${messageUpserts.length}`,
    )
    const first = messageUpserts[0]!
    const second = messageUpserts[1]!
    assert.ok(first.text.length >= 3_200, 'leading edge must deliver the initial 3.2k-char chunk immediately')
    const firstGapMs = second.at - first.at
    assert.ok(
      firstGapMs >= 1_850,
      `expected >= 1850ms (~0.5Hz) between first two large-stream upserts, got ${Math.round(firstGapMs)}ms`,
    )
    const totalMs = settledAt - sendAt
    assert.ok(
      totalMs < 3_600,
      `expected terminal flush to settle immediately without waiting a second 2000ms cooldown, took ${Math.round(totalMs)}ms`,
    )
    assert.ok(messageUpserts.at(-1)!.text.includes('[final-tail]'))

    // Disable optimization live -> 3.2k-char stream should no longer throttle to 0.5Hz.
    handler.setStreamOptimizationEnabled(false)
    messageUpserts.length = 0
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-unopt-stream', parts: [{ type: 'text', text: '关闭优化流式' }] }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.turns.length >= 2
    })
    assert.ok(
      messageUpserts.length >= 6,
      `expected >= 6 live upserts over 550ms with optimization disabled, got ${messageUpserts.length}`,
    )
    assert.ok(messageUpserts.at(-1)!.text.includes('[fast-10]'))

    ac.abort()
    await Promise.allSettled([watchTask])
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})
