import {
  AapError,
  AapSessionEngine,
  AgentDescriptorSchema,
  SelectionSchema,
  SessionCapabilitiesSchema,
  TurnSchema,
  applyWatchEvent,
  mergeTimelineSlice,
  type ClientSessionView,
  type WatchEvent,
} from '@anywhere-labs/aap'
import type { SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildAgentCapabilities, buildSessionCapabilities } from '../../src/aap/capabilities.js'
import { completeLeadingTurnWindow, startsWithTurnBoundary } from '../../src/aap/history-window.js'
import { buildCommands, buildSelections, resolveDraftState } from '../../src/aap/selections.js'
import { DshSessionTrack } from '../../src/aap/session-track.js'
import {
  DshTimelineProjector, dshBlocksToAapParts, dshInboxToQueued, dshTodosToChecklist,
  mergeUsageSummary, parseContextPressureProjection, promptTokensFromUsage,
} from '../../src/aap/timeline.js'
import type { DshHost } from '../../src/host/dsh-host.js'
import { silentLog } from '../../src/host/log.js'
import { modelValue, OPTION } from '../../src/host/options.js'

const CATALOG: ModelCatalog = {
  default: { provider: 'demo', model: 'text' },
  routableProviders: ['demo'],
  failures: [],
  groups: [{
    id: 'demo',
    name: 'Demo',
    models: [
      { id: 'text', name: 'Text' },
      {
        id: 'thinking',
        name: 'Thinking',
        reasoning: {
          defaultEffort: 'low',
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        },
      },
    ],
  }],
}

test('AAP capabilities reflect session status, vision support and unsupported rewind', () => {
  const agentCaps = buildAgentCapabilities(true)
  assert.equal(agentCaps.inspect_context.available, true)

  const idleCaps = buildSessionCapabilities({
    status: 'idle',
    canRename: true,
    hasAttachments: true,
    modelAcceptsImage: false,
    hasFileUpload: true,
  })
  SessionCapabilitiesSchema.parse(idleCaps)
  assert.equal(idleCaps.send.available, true)
  assert.equal(idleCaps.steer.available, false)
  assert.equal(idleCaps.rewind.supported, false)
  assert.equal(idleCaps.input_image.supported, true)
  assert.equal(idleCaps.input_image.available, false)
  assert.equal(idleCaps.input_image.reason, 'model_no_vision')

  const runningCaps = buildSessionCapabilities({
    status: 'running',
    canRename: true,
    hasAttachments: true,
    modelAcceptsImage: true,
    hasFileUpload: true,
  })
  assert.equal(runningCaps.send.available, false)
  assert.equal(runningCaps.steer.available, true)
  assert.equal(runningCaps.queue.available, true)
  assert.equal(runningCaps.interrupt.available, true)
  assert.equal(runningCaps.delete.available, false)
})

test('AAP selections cascade model -> effort and lock agent preset after first turn', () => {
  const base = {
    catalog: CATALOG,
    model: CATALOG.default,
    permission: { choices: [{ id: 'workspace-write', name: 'Workspace' }, { id: 'full-auto', name: 'Full Auto' }], current: 'workspace-write' },
    preset: { choices: [{ id: 'standard', name: '标准' }, { id: 'minimal', name: '极简' }], current: 'standard', locked: false },
    plan: { active: false },
    team: { active: true },
  }

  const initial = buildSelections(base)
  for (const s of initial) SelectionSchema.parse(s)
  assert.equal(initial.find(s => s.id === OPTION.effort), undefined)
  const unlockedPreset = initial.find(s => s.id === OPTION.preset)
  assert.deepEqual(unlockedPreset?.options?.map(o => o.value), ['standard', 'minimal'])

  const drafted = resolveDraftState(base, { [OPTION.model]: modelValue({ provider: 'demo', model: 'thinking' }) })
  const cascaded = buildSelections(drafted)
  const effort = cascaded.find(s => s.id === OPTION.effort)
  assert.ok(effort)
  assert.equal(effort.value, 'low')
  assert.deepEqual(effort.options?.map(o => o.value), ['low', 'high'])

  const locked = buildSelections({ ...base, preset: { ...base.preset, locked: true } })
  const presetSel = locked.find(s => s.id === OPTION.preset)
  assert.ok(presetSel)
  SelectionSchema.parse(presetSel)
  assert.equal(presetSel.disabled, true)
  assert.equal(presetSel.value, 'standard')
  assert.deepEqual(presetSel.options, [{ value: 'standard', label: '标准', short_label: '标准' }])

  const lockedCustom = buildSelections({ ...base, preset: { ...base.preset, current: 'custom-legacy', locked: true } })
  const customPresetSel = lockedCustom.find(s => s.id === OPTION.preset)
  assert.equal(customPresetSel?.disabled, true)
  assert.equal(customPresetSel?.value, 'custom-legacy')
  assert.deepEqual(customPresetSel?.options, [{ value: 'custom-legacy', label: 'custom-legacy', short_label: 'custom-legacy' }])

  const commands = buildCommands([
    { name: 'compact', description: 'Compact context', source: 'command', inputHint: '<note>' },
    { name: 'review', description: 'Review PR', source: 'skill' },
  ])
  assert.equal(commands[0]?.execution, 'action')
  assert.equal(commands[1]?.execution, 'turn')
})

test('DshTimelineProjector keeps stable item.id across assistant streaming and commit, plus tool calls and turn status', () => {
  const projector = new DshTimelineProjector('sess-1')
  const ev = (seq: number, type: string, data: Record<string, unknown>, time = 1_700_000_000_000 + seq * 100): SessionWireEvent => ({
    seq, type, time, data,
  } as unknown as SessionWireEvent)

  projector.applyEvent(ev(1, 'turn/start', { turn: 1 }))
  projector.applyEvent(ev(2, 'user/message', {
    id: 'u-native-1',
    turn: 1,
    source: { kind: 'user', rpcId: 'cmsg-1' },
    content: [{ type: 'text', text: '检查 auth.ts' }],
  }))

  // Stream a reasoning block and text block before assistant/message commits
  projector.applyAssistantStream({ type: 'start', attemptId: 'att-1' as never, revision: 1, startedAfterSeq: 2 as never, turn: 1, step: 1 })
  projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-1' as never, revision: 1, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } })
  projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-1' as never, revision: 1, index: 1, time: 2, chunk: { type: 'reasoning-delta', index: 0, text: '先读文件' } })
  projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-1' as never, revision: 1, index: 2, time: 3, chunk: { type: 'block-start', index: 1, blockType: 'text' } })
  const streamMut = projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-1' as never, revision: 1, index: 3, time: 4, chunk: { type: 'text-delta', index: 1, text: '正在检查' } })
  assert.equal(streamMut.itemsUpserted.length, 1)
  const draftId = streamMut.itemsUpserted[0]!.item.id

  // Commit assistant/message: must replace the same item.id in-place and backfill stable_id
  projector.applyAssistantStream({ type: 'end', attemptId: 'att-1' as never, revision: 1, index: 4, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 3 } })
  projector.applyEvent(ev(3, 'assistant/message', {
    turn: 1,
    step: 1,
    usage: { inputTokens: 120, outputTokens: 45 },
    message: {
      id: 'asst-uuid-1',
      content: [
        { type: 'reasoning', text: '先读文件' },
        { type: 'text', text: '正在检查 auth.ts' },
      ],
    },
  }))

  projector.applyEvent(ev(4, 'tool/call', { turn: 1, callId: 'call-1', name: 'read_file', arguments: '{"path":"/tmp/auth.ts"}' }))
  projector.applyEvent(ev(5, 'tool/result', { turn: 1, message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'export const ok = true' }] } }))
  projector.applyEvent(ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))

  const turns = projector.getTurnsSorted()
  assert.equal(turns.length, 1)
  TurnSchema.parse(turns[0])
  assert.equal(turns[0]!.id, 'turn:1')
  assert.equal(turns[0]!.status, 'completed')
  assert.equal(projector.getTurnEndSeq('turn:1'), 6)

  const items = turns[0]!.items
  assert.equal(items.length, 4)
  assert.equal(items[0]!.type, 'user')
  assert.equal(items[0]!.type === 'user' && items[0]!.client_msg_id, 'cmsg-1')
  assert.equal(items[1]!.type, 'thinking')
  assert.equal(items[2]!.type, 'message')
  assert.equal(items[2]!.id, draftId, 'committed message must keep draft item.id')
  assert.equal(items[2]!.stable_id, 'asst-uuid-1')
  assert.equal(items[3]!.type, 'tool')
  assert.equal(items[3]!.type === 'tool' && items[3]!.status, 'completed')
  assert.equal(items[3]!.type === 'tool' && items[3]!.kind, 'read')
  assert.deepEqual(projector.getUsageTotals(), { input_tokens: 120, output_tokens: 45 })
})

test('DshTimelineProjector maps attachments as path references without base64 and parses inbox/todos', () => {
  const parts = dshBlocksToAapParts('sess-1', [
    { type: 'text', text: '看截图' },
    { type: 'image', attachment: { attachmentId: 'att-42', mediaType: 'image/png', name: 'shot.png', size: 1024 } },
  ], (_kind, att) => `/var/dsh/attachments/${String(att.attachmentId)}.png`)

  assert.deepEqual(parts, [
    { type: 'text', text: '看截图' },
    { type: 'attachment', path: '/var/dsh/attachments/att-42.png', media_type: 'image/png', name: 'shot.png', size_bytes: 1024 },
  ])

  const queued = dshInboxToQueued('sess-1', {
    'next-step': [
      { id: 'ctx-approval', source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'The user changed the approval policy from "never ask the user for approval" to "ask the user for approval".' }], time: 1_700_000_000_000 },
      { id: 'ctx-instr', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'instructions updated' }], time: 1_700_000_000_001 },
      { id: 'steer-1', source: { kind: 'user', rpcId: 'cmsg-steer' }, content: [{ type: 'text', text: '半途插入' }], time: 1_700_000_000_002 },
    ],
    'next-turn': [
      { id: 'ctx-rolled-back', source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'The user changed the approval policy' }], time: 1_700_000_000_003 },
      { id: 'q-1', source: { kind: 'user', rpcId: 'cmsg-q1' }, content: [{ type: 'text', text: '排队消息' }], time: 1_700_000_000_004 },
    ],
  })
  assert.equal(queued.length, 1)
  assert.equal(queued[0]!.id, 'q-1')
  assert.equal(queued[0]!.client_msg_id, 'cmsg-q1')

  const checklist = dshTodosToChecklist([
    { content: '第一步', status: 'completed' },
    { content: '第二步', status: 'in_progress' },
    { content: '第三步', status: 'pending' },
  ])
  assert.deepEqual(checklist.map(c => c.status), ['completed', 'in_progress', 'pending'])

  // Validate AgentDescriptorSchema sanity
  AgentDescriptorSchema.parse({
    id: 'dsh',
    title: 'DeepSeek Harness',
    protocol_version: '0.1',
    status: 'ready',
    auth: { status: 'authenticated', methods: [] },
    capabilities: buildAgentCapabilities(true),
  })
})

test('AAP invariants #2 & #4: pagination boundaries, epoch_mismatch, idempotent upsert reduction and slice merge', () => {
  const projector = new DshTimelineProjector('sess-page')
  const ev = (seq: number, type: string, data: Record<string, unknown>): SessionWireEvent => ({
    seq, type, time: 1_700_000_000_000 + seq * 100, data,
  } as unknown as SessionWireEvent)

  for (let t = 1; t <= 5; t++) {
    const base = (t - 1) * 4 + 1
    projector.applyEvent(ev(base, 'turn/start', { turn: t }))
    projector.applyEvent(ev(base + 1, 'user/message', { id: `u-${t}`, turn: t, source: { kind: 'user', rpcId: `cmsg-${t}` }, content: [{ type: 'text', text: `Q${t}` }] }))
    projector.applyEvent(ev(base + 2, 'assistant/message', { turn: t, step: 1, message: { id: `a-${t}`, content: [{ type: 'text', text: `A${t}` }] } }))
    projector.applyEvent(ev(base + 3, 'turn/end', { turn: t, reason: { kind: 'completed' } }))
  }

  const engine = new AapSessionEngine()
  const now = new Date().toISOString()
  engine.registerSession({
    id: 'sess-page',
    agent: { id: 'dsh' },
    title: 'Page Test',
    status: 'idle',
    created_at: now,
    updated_at: now,
    capabilities: buildSessionCapabilities({ status: 'idle', canRename: true, hasAttachments: true, modelAcceptsImage: true, hasFileUpload: true }),
    selections: [],
    commands: [],
    actions: [],
  }, { epoch: 'epoch_1', load: { state: 'ready' } })

  for (const turn of projector.getTurnsSorted()) {
    engine.upsertTurn('sess-page', turn, { silent: true })
  }

  // Bounded tail snapshot: strictly <= max_turns
  const tail = engine.getSnapshot('sess-page', 2)
  assert.deepEqual(tail.turns.map(t => t.seq), [4, 5])
  assert.equal(tail.has_more, true)

  // First backwards page
  const page1 = engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_1', before_turn_seq: 4, max_turns: 2 })
  assert.deepEqual(page1.turns.map(t => t.seq), [2, 3])
  assert.equal(page1.has_more, true)

  // Second backwards page reaches beginning
  const page2 = engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_1', before_turn_seq: 2, max_turns: 2 })
  assert.deepEqual(page2.turns.map(t => t.seq), [1])
  assert.equal(page2.has_more, false)

  // Boundary before oldest turn yields empty slice
  const empty = engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_1', before_turn_seq: 1, max_turns: 2 })
  assert.deepEqual(empty.turns, [])
  assert.equal(empty.has_more, false)

  // epoch_mismatch & invalid max_turns errors
  assert.throws(
    () => engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_stale', before_turn_seq: 4, max_turns: 2 }),
    (err: unknown) => err instanceof AapError && err.code === 'epoch_mismatch',
  )
  assert.throws(
    () => engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_1', max_turns: 0 }),
    (err: unknown) => err instanceof AapError && err.code === 'invalid_argument',
  )

  // Invariant #2: idempotent duplicate watch event reduction & mergeTimelineSlice equivalence
  let view: ClientSessionView | undefined = applyWatchEvent(undefined, { type: 'snapshot', snapshot: tail })
  assert.ok(view)
  const dupEvent: WatchEvent = { type: 'item_upsert', epoch: tail.epoch, turn_id: tail.turns[1]!.id, item: tail.turns[1]!.items[1]! }
  const once = applyWatchEvent(view, dupEvent)
  const twice = applyWatchEvent(once, dupEvent)
  assert.deepEqual(once, twice, 're-applying the same item_upsert must be idempotent')

  view = mergeTimelineSlice(view, page1)
  view = mergeTimelineSlice(view, page2)
  assert.deepEqual(view.turns.map(t => t.seq), [1, 2, 3, 4, 5])
  assert.equal(view.has_more, false)
})

test('DshSessionTrack preserves session.updated_at during initial hydration and backwards pagination', async () => {
  const persistedUpdatedAt = '2025-01-15T12:00:00.000Z'
  const turn1Time = Date.parse('2024-12-31T22:00:00.000Z')
  const turn2Time = Date.parse('2024-12-31T23:00:00.000Z')
  const makeRecord = (seq: number, type: string, data: Record<string, unknown>, time: number) => ({
    type: 'event' as const,
    event: { seq, type, time, data } as unknown as SessionWireEvent,
  })

  const engine = new AapSessionEngine()
  engine.registerSession({
    id: 'sess-preserve',
    agent: { id: 'dsh' },
    title: 'Historical Session',
    status: 'idle',
    created_at: '2024-12-31T21:00:00.000Z',
    updated_at: persistedUpdatedAt,
    capabilities: buildSessionCapabilities({ status: 'idle', canRename: true, hasAttachments: true, modelAcceptsImage: true, hasFileUpload: true }),
    selections: [],
    commands: [],
    actions: [],
  }, { epoch: 'epoch_1', load: { state: 'loading' } })

  let eventsCalls = 0
  const fakeHost = {
    controller: {
      async *follow(_req: unknown, signal: AbortSignal) {
        yield {
          type: 'snapshot',
          hasMore: true,
          header: { origin: 'user', createdAt: turn1Time, cwd: '/tmp/ws' },
          records: [
            makeRecord(5, 'turn/start', { turn: 2 }, turn2Time),
            makeRecord(6, 'user/message', { id: 'u-2', turn: 2, source: { kind: 'user', rpcId: 'c-2' }, content: [{ type: 'text', text: 'Q2' }] }, turn2Time + 10),
            makeRecord(7, 'assistant/message', { turn: 2, step: 1, message: { id: 'a-2', content: [{ type: 'text', text: 'A2' }] } }, turn2Time + 20),
            makeRecord(8, 'turn/end', { turn: 2, reason: { kind: 'completed' } }, turn2Time + 30),
          ],
          projections: { values: {} },
        }
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      async events() {
        eventsCalls += 1
        return {
          hasMore: false,
          records: [
            makeRecord(1, 'turn/start', { turn: 1 }, turn1Time),
            makeRecord(2, 'user/message', { id: 'u-1', turn: 1, source: { kind: 'user', rpcId: 'c-1' }, content: [{ type: 'text', text: 'Q1' }] }, turn1Time + 10),
            makeRecord(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a-1', content: [{ type: 'text', text: 'A1' }] } }, turn1Time + 20),
            makeRecord(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }, turn1Time + 30),
          ],
        }
      },
    },
    live: () => undefined,
    presentCall: () => undefined,
    presentResult: () => undefined,
    resolveAttachmentPath: () => undefined,
    workspaces: { archivedSessionIds: [] },
  } as unknown as DshHost

  const track = new DshSessionTrack('sess-preserve', fakeHost, engine, silentLog, {
    refreshSessionMeta: async () => undefined,
  })

  try {
    await track.ensureReady(1)
    assert.equal(
      engine.getSession('sess-preserve').updated_at,
      persistedUpdatedAt,
      'initial hydration must not overwrite persisted updated_at with turn time or wall clock',
    )
    assert.equal(track.hasMoreHistory, true)

    await track.ensureHistoryBefore(2, 1)
    assert.equal(eventsCalls, 1)
    assert.equal(track.hasMoreHistory, false)
    assert.equal(
      engine.getSession('sess-preserve').updated_at,
      persistedUpdatedAt,
      'backwards pagination must not overwrite persisted updated_at',
    )
    assert.deepEqual(engine.getSnapshot('sess-preserve', 10).turns.map(t => t.seq), [1, 2])
  } finally {
    track.close()
  }
})

test('DshTimelineProjector formats SearchResultView/GenericResultView/ReadResultView, replaces tool title, and keeps DiffCallView diffs', () => {
  const projector = new DshTimelineProjector('sess-views', {
    presentCall: (name) => {
      if (name === 'grep') return { card: 'generic', title: 'Searching files', kind: 'search' }
      if (name === 'edit') {
        return {
          card: 'diff',
          title: 'Editing app.ts',
          diffs: [{ path: '/tmp/app.ts', oldText: 'old()', newText: 'new()' }],
        }
      }
      if (name === 'read') return { card: 'generic', title: 'Reading README', kind: 'read' }
      return undefined
    },
    presentResult: (name) => {
      if (name === 'grep') {
        return {
          card: 'search',
          shape: 'matches',
          title: 'Found 2 matches',
          files: [{ path: 'src/a.ts', matches: [{ lineNumber: 12, line: 'const x = 1' }] }],
          truncated: true,
          total: 2,
        }
      }
      if (name === 'edit') {
        return { card: 'generic', title: 'Edited app.ts', content: [{ type: 'text', text: 'Updated 1 file' }] }
      }
      if (name === 'read') {
        return {
          card: 'read',
          path: '/tmp/README.md',
          offset: 1,
          lines: [],
          totalLines: 1,
          content: [{ type: 'text', text: '# Hello' }],
        }
      }
      return undefined
    },
  })

  const ev = (seq: number, type: string, data: SessionWireEvent['data']): SessionWireEvent => ({
    seq, type, time: 1_700_000_000_000 + seq * 100, data,
  })

  projector.applyEvent(ev(1, 'turn/start', { turn: 1 }))
  projector.applyEvent(ev(2, 'tool/call', { turn: 1, callId: 'c-edit', name: 'edit', arguments: '{}' }))
  const pendingEdit = projector.getTurnsSorted()[0]!.items.find(i => i.id === 'tool:c-edit')
  assert.ok(pendingEdit?.type === 'tool')
  assert.deepEqual(pendingEdit.diffs, [{ path: '/tmp/app.ts', old_text: 'old()', new_text: 'new()' }])

  projector.applyEvent(ev(3, 'tool/result', { turn: 1, message: { toolCallId: 'c-edit', isError: false, content: [{ type: 'text', text: 'raw' }] } }))
  projector.applyEvent(ev(4, 'tool/call', { turn: 1, callId: 'c-grep', name: 'grep', arguments: '{}' }))
  projector.applyEvent(ev(5, 'tool/result', { turn: 1, message: { toolCallId: 'c-grep', isError: false, content: [{ type: 'text', text: 'raw grep' }] } }))
  projector.applyEvent(ev(6, 'tool/call', { turn: 1, callId: 'c-read', name: 'read', arguments: '{}' }))
  projector.applyEvent(ev(7, 'tool/result', { turn: 1, message: { toolCallId: 'c-read', isError: false, content: [{ type: 'text', text: 'raw read' }] } }))
  projector.applyEvent(ev(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))

  const items = projector.getTurnsSorted()[0]!.items
  const editItem = items.find(i => i.id === 'tool:c-edit')
  const grepItem = items.find(i => i.id === 'tool:c-grep')
  const readItem = items.find(i => i.id === 'tool:c-read')
  assert.ok(editItem?.type === 'tool' && grepItem?.type === 'tool' && readItem?.type === 'tool')

  assert.equal(editItem.title, 'Edited app.ts')
  assert.equal(editItem.output, 'Updated 1 file')
  assert.deepEqual(editItem.diffs, [{ path: '/tmp/app.ts', old_text: 'old()', new_text: 'new()' }])

  assert.equal(grepItem.title, 'Found 2 matches')
  assert.equal(grepItem.output, 'src/a.ts:12: const x = 1\n…（共 2 项，只列出一部分）')

  assert.equal(readItem.title, 'Reading README')
  assert.equal(readItem.output, '# Hello')
})

test('DshTimelineProjector assigns dense 0-based per-turn item.seq even at high DSH event.seq and keeps global turn*10000+item monotonic', () => {
  const projector = new DshTimelineProjector('sess-dense-seq')
  const ev = (seq: number, type: string, data: SessionWireEvent['data']): SessionWireEvent => ({
    seq, type, time: 1_700_000_000_000 + seq * 100, data,
  })

  // Turn 1 with high DSH journal event.seq values (e.g. 50..150 after many internal/tool events)
  projector.applyEvent(ev(50, 'turn/start', { turn: 1 }))
  projector.applyEvent(ev(51, 'user/message', {
    id: 'u-1', turn: 1, source: { kind: 'user', rpcId: 'cmsg-1' }, content: [{ type: 'text', text: '第一轮问题' }],
  }))
  projector.applyEvent(ev(90, 'tool/call', { turn: 1, callId: 'call-a', name: 'bash', arguments: '{"command":"ls"}' }))
  projector.applyEvent(ev(95, 'tool/result', { turn: 1, message: { toolCallId: 'call-a', isError: false, content: [{ type: 'text', text: 'ok' }] } }))
  projector.applyEvent(ev(120, 'tool/call', { turn: 1, callId: 'call-b', name: 'read', arguments: '{}' }))
  projector.applyEvent(ev(125, 'tool/result', { turn: 1, message: { toolCallId: 'call-b', isError: false, content: [{ type: 'text', text: 'file' }] } }))
  projector.applyEvent(ev(150, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: 'a-1',
      content: [
        { type: 'reasoning', text: '思考内容' },
        { type: 'text', text: '第一轮回复' },
      ],
    },
  }))
  projector.applyEvent(ev(151, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))

  // Turn 2: optimistic user send -> echo -> streaming -> mid-turn steer -> commit
  const opt2 = projector.registerOptimisticUserItem(2, 'cmsg-2', [{ type: 'text', text: '第二轮问题' }], undefined, new Date().toISOString(), false)
  assert.equal(opt2.mutation.itemsUpserted[0]?.item.seq, 0)
  projector.applyEvent(ev(160, 'turn/start', { turn: 2 }))
  projector.applyEvent(ev(161, 'user/message', {
    id: 'u-2', turn: 2, source: { kind: 'user', rpcId: 'cmsg-2' }, content: [{ type: 'text', text: '第二轮问题' }],
  }))

  projector.applyAssistantStream({ type: 'start', attemptId: 'att-2' as never, revision: 1, startedAfterSeq: 161 as never, turn: 2, step: 1 })
  const tChunk = projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-2' as never, revision: 1, index: 0, time: Date.now(), chunk: { type: 'block-start', index: 0, blockType: 'text' } })
  assert.equal(tChunk.itemsUpserted.length, 0)
  const dChunk = projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-2' as never, revision: 1, index: 1, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: '第二轮' } })
  const streamedSeq = dChunk.itemsUpserted[0]?.item.seq
  assert.equal(streamedSeq, 1)

  const steer2 = projector.registerOptimisticUserItem(2, 'cmsg-steer', [{ type: 'text', text: '中途补充' }], undefined, new Date().toISOString(), true)
  assert.equal(steer2.mutation.itemsUpserted[0]?.item.seq, 2)
  projector.applyEvent(ev(170, 'user/message', {
    id: 'u-steer', turn: 2, source: { kind: 'user', rpcId: 'cmsg-steer' }, content: [{ type: 'text', text: '中途补充' }],
  }))
  projector.applyAssistantStream({ type: 'end', attemptId: 'att-2' as never, revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 180 } })
  const committed = projector.applyEvent(ev(180, 'assistant/message', {
    turn: 2, step: 1, message: { id: 'a-2', content: [{ type: 'text', text: '第二轮完整回复' }] },
  }))
  assert.equal(committed.itemsUpserted[0]?.item.seq, streamedSeq)
  projector.applyEvent(ev(181, 'turn/end', { turn: 2, reason: { kind: 'completed' } }))

  const turns = projector.getTurnsSorted()
  assert.equal(turns.length, 2)
  assert.deepEqual(turns[0]!.items.map(i => i.seq), [0, 1, 2, 3, 4])
  assert.deepEqual(turns[1]!.items.map(i => i.seq), [0, 1, 2])
  assert.ok(turns.every(t => t.items.every(i => i.seq < 10_000)))

  const globalSeqs = turns.flatMap(t => t.items.map(i => t.seq * 10_000 + i.seq))
  for (let i = 1; i < globalSeqs.length; i++) {
    assert.ok(globalSeqs[i]! > globalSeqs[i - 1]!, `globalSeq[${i}] (${globalSeqs[i]}) must exceed globalSeq[${i - 1}] (${globalSeqs[i - 1]})`)
  }
})

test('DshSessionTrack aligns mid-turn truncated snapshots back to turn/start so partial single-turn items stay in order', async () => {
  const engine = new AapSessionEngine()
  engine.upsertAgent({
    id: 'dsh',
    title: 'DSH',
    protocol_version: '0.1',
    status: 'ready',
    auth: { status: 'authenticated', methods: [] },
    capabilities: buildAgentCapabilities(true),
  })
  engine.registerSession({
    id: 'sess-split',
    agent: { id: 'dsh', title: 'DSH' },
    title: '超长单轮截断会话',
    cwd: '/tmp/ws',
    status: 'idle',
    turn_count: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    capabilities: buildSessionCapabilities({ status: 'idle', canRename: false, hasAttachments: false, modelAcceptsImage: false, hasFileUpload: false }),
    selections: [],
    commands: [],
    actions: [],
  }, { epoch: 'epoch_1', load: { state: 'loading' } })

  const makeRecord = (seq: number, type: string, data: Record<string, unknown>) => ({
    type: 'event' as const,
    event: { seq, type, time: 1_700_000_000_000 + seq * 100, data: data as never },
  })

  // Head half of turn 1 + tail half of turn 1 split across two pages
  const headHalf = [
    makeRecord(1, 'turn/start', { turn: 1 }),
    makeRecord(2, 'user/message', { id: 'u-1', turn: 1, source: { kind: 'user', rpcId: 'c-1' }, content: [{ type: 'text', text: '长任务开始' }] }),
    makeRecord(3, 'tool/call', { turn: 1, callId: 'call-early', name: 'bash', arguments: '{"command":"step1"}' }),
    makeRecord(4, 'tool/result', { turn: 1, message: { toolCallId: 'call-early', isError: false, content: [{ type: 'text', text: 'step1 ok' }] } }),
  ]
  const tailHalf = [
    makeRecord(5, 'tool/call', { turn: 1, callId: 'call-late', name: 'read', arguments: '{}' }),
    makeRecord(6, 'tool/result', { turn: 1, message: { toolCallId: 'call-late', isError: false, content: [{ type: 'text', text: 'late ok' }] } }),
    makeRecord(7, 'assistant/message', { turn: 1, step: 2, message: { id: 'a-1', content: [{ type: 'text', text: '长任务完成' }] } }),
    makeRecord(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]

  let eventsCalls = 0
  const fakeHost = {
    controller: {
      async *follow(_req: unknown, signal: AbortSignal) {
        yield {
          type: 'snapshot',
          header: { id: 'sess-split', createdAt: 1_700_000_000_000, cwd: '/tmp/ws' },
          hasMore: true,
          records: tailHalf,
          projections: { values: {} },
        }
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      async events(req: { beforeSeq?: number }) {
        eventsCalls += 1
        assert.equal(req.beforeSeq, 5)
        return { hasMore: false, records: headHalf }
      },
    },
    live: () => undefined,
    presentCall: () => undefined,
    presentResult: () => undefined,
    resolveAttachmentPath: () => undefined,
    workspaces: { archivedSessionIds: [] },
  } as unknown as DshHost

  const track = new DshSessionTrack('sess-split', fakeHost, engine, silentLog, {
    refreshSessionMeta: async () => undefined,
  })

  try {
    await track.ensureReady(1)
    assert.equal(eventsCalls, 1)
    assert.equal(track.hasMoreHistory, false)
    const snap = engine.getSnapshot('sess-split', 10)
    assert.equal(snap.turns.length, 1)
    assert.deepEqual(
      snap.turns[0]!.items.map(i => [i.seq, i.id]),
      [
        [0, 'user:cmsg:c-1'],
        [1, 'tool:call-early'],
        [2, 'tool:call-late'],
        [3, 'asst:1:2:message'],
      ],
    )
  } finally {
    track.close()
  }
})

test('completeLeadingTurnWindow skips extra RPCs when aligned and enforces maxAlignPages cap', async () => {
  const makeRecord = (seq: number, type: string, data: Record<string, unknown>) => ({
    type: 'event' as const,
    event: { seq, type, time: 1_700_000_000_000 + seq * 100, data: data as never },
  })

  const alignedRecords = [
    makeRecord(10, 'session/title', { title: 'Aligned' }),
    makeRecord(11, 'turn/start', { turn: 2 }),
    makeRecord(12, 'user/message', { id: 'u-2', turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
  ]
  assert.equal(startsWithTurnBoundary(alignedRecords), true)
  let alignedCalls = 0
  const fastResult = await completeLeadingTurnWindow({
    initialRecords: alignedRecords,
    hasMore: true,
    oldestSeq: 10,
    signal: new AbortController().signal,
    fetchPage: async () => {
      alignedCalls += 1
      return { records: [], hasMore: false }
    },
  })
  assert.equal(alignedCalls, 0)
  assert.equal(fastResult.chunks.length, 1)
  assert.equal(fastResult.oldestSeq, 10)

  const midTurnRecords = [makeRecord(100, 'tool/call', { turn: 3, callId: 'c-100', name: 'bash', arguments: '{}' })]
  assert.equal(startsWithTurnBoundary(midTurnRecords), false)
  let capCalls = 0
  const capped = await completeLeadingTurnWindow({
    initialRecords: midTurnRecords,
    hasMore: true,
    oldestSeq: 100,
    signal: new AbortController().signal,
    maxAlignPages: 2,
    fetchPage: async (beforeSeq) => {
      capCalls += 1
      return {
        hasMore: true,
        records: [makeRecord(beforeSeq - 10, 'tool/call', { turn: 3, callId: `c-${beforeSeq - 10}`, name: 'bash', arguments: '{}' })],
      }
    },
  })
  assert.equal(capCalls, 2)
  assert.equal(capped.chunks.length, 3)
  assert.equal(capped.oldestSeq, 80)
})

test('DshTimelineProjector.applyRecords returns only touched turns for incremental pagination upserts', () => {
  const projector = new DshTimelineProjector('sess-touched')
  const makeRecord = (seq: number, type: string, data: Record<string, unknown>) => ({
    type: 'event' as const,
    event: { seq, type, time: 1_700_000_000_000 + seq * 100, data: data as never },
  })

  const t2 = projector.applyRecords([
    makeRecord(10, 'turn/start', { turn: 2 }),
    makeRecord(11, 'user/message', { id: 'u2', turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: 'Q2' }] }),
    makeRecord(12, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ])
  assert.deepEqual([...t2], [2])

  const t1 = projector.applyRecords([
    makeRecord(1, 'turn/start', { turn: 1 }),
    makeRecord(2, 'user/message', { id: 'u1', turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Q1' }] }),
    makeRecord(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ])
  assert.deepEqual([...t1], [1])
  assert.deepEqual(projector.getTurnsByNumbers(t1).map(t => t.seq), [1])
})

test('DshTimelineProjector projects manual/auto compaction lifecycle and end-seed cleanup into NoticeItem', () => {
  const projector = new DshTimelineProjector('sess-compaction')
  const ev = (seq: number, type: string, data: Record<string, unknown>): SessionWireEvent => ({
    seq,
    type: type as never,
    time: 1_700_000_000_000 + seq * 100,
    data: data as never,
  })

  // Turn 1 completed
  projector.applyEvent(ev(1, 'turn/start', { turn: 1 }))
  projector.applyEvent(ev(2, 'user/message', { id: 'u1', turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }))
  projector.applyEvent(ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))

  // Manual compaction (turn: null) attaches to Turn 1 without reopening it
  const startMut = projector.applyEvent(ev(4, 'compaction/start', { compactionId: 'cmp-manual', turn: null }))
  assert.equal(startMut.turnsUpserted.length, 0)
  assert.equal(startMut.itemsUpserted.length, 1)
  assert.equal(startMut.itemsUpserted[0]!.turnId, 'turn:1')
  const startItem = startMut.itemsUpserted[0]!.item
  assert.equal(startItem.type, 'notice')
  assert.equal(startItem.kind, 'compaction')
  assert.equal(startItem.ext?.['aap/status'], 'running')
  assert.equal(startItem.ext?.['dsh/compaction_trigger'], 'manual')
  assert.equal(projector.getTurnsByNumbers([1])[0]?.status, 'completed')

  const sumMut = projector.applyEvent(ev(5, 'compaction/summary', {
    compactionId: 'cmp-manual',
    turn: null,
    summary: [{ type: 'text', text: '## 摘要\n保留关键上下文' }],
    shadowedSeqs: [1, 2, 3],
    shadowedTokenCount: 1200,
  }))
  assert.equal(sumMut.itemsUpserted.length, 1)
  const sumItem = sumMut.itemsUpserted[0]!.item
  assert.equal(sumItem.id, startItem.id)
  assert.equal(sumItem.seq, startItem.seq)
  assert.equal(sumItem.type, 'notice')
  assert.equal(sumItem.title, '已压缩 3 条历史记录（约 1200 tokens）')
  assert.equal(sumItem.detail, '## 摘要\n保留关键上下文')
  assert.equal(sumItem.ext?.['aap/status'], 'completed')

  const endMut = projector.applyEvent(ev(6, 'compaction/end', { compactionId: 'cmp-manual', turn: null }))
  assert.equal(endMut.compactionEnded, true)
  assert.equal(projector.getTurnsSorted().length, 1)

  // In-turn auto-compaction failure + stale unmatched compaction closed on session/end-seed
  projector.applyEvent(ev(7, 'turn/start', { turn: 2 }))
  const autoStart = projector.applyEvent(ev(8, 'compaction/start', { compactionId: 'cmp-auto-fail', turn: 2 }))
  assert.equal(autoStart.itemsUpserted[0]!.turnId, 'turn:2')
  assert.equal(autoStart.itemsUpserted[0]!.item.ext?.['dsh/compaction_trigger'], 'auto')

  const autoFail = projector.applyEvent(ev(9, 'compaction/end', { compactionId: 'cmp-auto-fail', turn: 2, error: 'summary too large' }))
  assert.equal(autoFail.compactionEnded, true)
  const failItem = autoFail.itemsUpserted[0]!.item
  assert.equal(failItem.type, 'notice')
  assert.equal(failItem.ext?.['aap/status'], 'failed')
  assert.equal(failItem.detail, 'summary too large')
  assert.equal(projector.getTurnsByNumbers([2])[0]?.status, 'running')

  // Orphaned running compaction gets marked failed on session/end-seed
  projector.applyEvent(ev(10, 'compaction/start', { compactionId: 'cmp-orphan', turn: 2 }))
  const seedMut = projector.applyEvent(ev(11, 'session/end-seed', {}))
  const orphanItem = seedMut.itemsUpserted.find(entry => entry.item.id === 'compaction:cmp-orphan')?.item
  assert.ok(orphanItem && orphanItem.type === 'notice')
  assert.equal(orphanItem.ext?.['aap/status'], 'failed')
})

test('parseContextPressureProjection, promptTokensFromUsage, mergeUsageSummary and request/context tracking', () => {
  assert.deepEqual(
    parseContextPressureProjection({ pressureTokens: 1200, projectedTokens: 1450.4, contextWindow: 128_000 }),
    { used: 1450, size: 128_000 },
  )
  assert.deepEqual(
    parseContextPressureProjection({ pressureTokens: 900, contextWindow: 64_000 }),
    { used: 900, size: 64_000 },
  )
  assert.equal(parseContextPressureProjection({ projectedTokens: -1, contextWindow: 0 }), undefined)

  assert.equal(promptTokensFromUsage({ inputTokens: 100, outputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 50 }), 350)
  assert.equal(promptTokensFromUsage({ outputTokens: 20 }), undefined)

  assert.deepEqual(
    mergeUsageSummary({ input_tokens: 10, output_tokens: 5 }, { totals: { input_tokens: 100, output_tokens: 20 }, used: 350, size: 128_000 }),
    { input_tokens: 100, output_tokens: 20, context_used_tokens: 350, context_limit_tokens: 128_000 },
  )
  assert.equal(mergeUsageSummary(undefined, {}), undefined)

  const projector = new DshTimelineProjector('sess-ctx')
  const ev = (seq: number, type: string, data: Record<string, unknown>): SessionWireEvent => ({
    seq,
    type: type as never,
    time: 1_700_000_000_000 + seq * 100,
    data: data as never,
  })
  const ctxMut = projector.applyEvent(ev(1, 'request/context', { provider: 'deepseek', model: 'v3', contextWindow: 128_000 }))
  assert.equal(ctxMut.contextChanged, true)
  projector.applyEvent(ev(2, 'turn/start', { turn: 1 }))
  projector.applyEvent(ev(3, 'assistant/message', {
    turn: 1,
    step: 1,
    usage: { inputTokens: 80, outputTokens: 40, cacheReadTokens: 120, cacheWriteTokens: 20 },
    message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] },
  }))
  assert.deepEqual(projector.getContextUsage(), { used: 220, size: 128_000 })
})
