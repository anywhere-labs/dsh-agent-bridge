import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, Snapshot, TimelineSlice, Turn } from '@anywhere-labs/aap'
import { ORCHES_LOCAL_SKILL_NAME, registerOrchesLocalAgentsSkill } from '../../src/proxy/skill.js'
import { createConnectorTools } from '../../src/proxy/tools.js'

function cap(supported: boolean, available = supported, reason?: string) {
  return { supported, available, ...(reason ? { reason } : {}) }
}

function makeCapabilities(sendAvailable = true, sendReason?: string): Session['capabilities'] {
  return {
    send: cap(true, sendAvailable, sendReason),
    steer: cap(false),
    queue: cap(false),
    interrupt: cap(true),
    rename: cap(true),
    delete: cap(true),
    fork: cap(false),
    rewind: cap(false),
    set_selections: cap(true),
    run_command: cap(false),
    input_image: cap(false),
    input_audio: cap(false),
    input_file: cap(false),
  }
}

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  const { id, ...rest } = overrides
  return {
    id,
    agent: { id: 'pi', title: 'Pi' },
    title: `Session ${id}`,
    status: 'idle',
    turn_count: 2,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-09T10:00:00.000Z',
    capabilities: makeCapabilities(true),
    selections: [],
    commands: [],
    actions: [],
    ...rest,
  }
}

function makeTurn(seq: number, opts?: { userText?: string; assistantText?: string; includeTool?: boolean; includeThinking?: boolean }): Turn {
  const items: Turn['items'] = []
  items.push({
    id: `u-${seq}`,
    seq: 0,
    type: 'user',
    parts: [{ type: 'text', text: opts?.userText ?? `User prompt ${seq}` }],
  })
  if (opts?.includeThinking) {
    items.push({
      id: `th-${seq}`,
      seq: 1,
      type: 'thinking',
      text: `Internal reasoning ${seq}`,
    })
  }
  if (opts?.includeTool) {
    items.push({
      id: `tl-${seq}`,
      seq: 2,
      type: 'tool',
      title: 'read_file',
      kind: 'read',
      status: 'completed',
      locations: [{ path: '/repo/src/app.ts' }],
      input: { path: '/repo/src/app.ts' },
      output: { bytes: 512, secret_marker: 'TOOL_DETAIL_OK' },
      diffs: [{ path: '/repo/src/app.ts', new_text: 'x' }],
    })
  }
  items.push({
    id: `m-${seq}`,
    seq: 3,
    type: 'message',
    parts: [{ type: 'text', text: opts?.assistantText ?? `Assistant answer ${seq}` }],
  })
  return {
    id: `turn-${seq}`,
    seq,
    status: 'completed',
    started_at: '2026-12-09T10:00:00.000Z',
    items,
  }
}

function createHarness(mockAap: Record<string, unknown>) {
  const tools = createConnectorTools({
    ctx: {} as Context,
    clientProvider: {
      async getConnection() {
        return {
          openAapClient: () => ({
            ...mockAap,
            close: async () => {},
          }),
        } as never
      },
    },
    listAgents: async () => [],
  })
  const byName = new Map(tools.map(t => [t.name, t]))
  return {
    listSessions: byName.get('list_connector_sessions')!,
    readSession: byName.get('read_connector_session')!,
  }
}

const dummyExec = { signal: new AbortController().signal } as never

test('list_connector_sessions supports multi-page scanning, filters, pagination, and read_only surfacing', async () => {
  const pageCalls: Array<string | undefined> = []
  const page1: Session[] = [
    makeSession({ id: 'dsh:self', agent: { id: 'dsh' }, title: 'Self DSH' }),
    makeSession({
      id: 'pi:1',
      agent: { id: 'pi' },
      title: 'Fix auth bug',
      summary: 'Investigate JWT refresh',
      cwd: '/repo/app',
      branch: 'fix/auth',
      status: 'waiting_interaction',
      pending_interaction_count: 1,
      updated_at: '2026-12-09T12:00:00.000Z',
      capabilities: makeCapabilities(false, 'locked_by_other_writer'),
    }),
    makeSession({
      id: 'claude:2',
      agent: { id: 'claude' },
      title: 'Old refactor',
      updated_at: '2026-12-01T00:00:00.000Z',
    }),
  ]
  const page2: Session[] = [
    makeSession({
      id: 'codex:3',
      agent: { id: 'codex' },
      title: 'Auth follow-up tests',
      cwd: '/repo/app',
      status: 'running',
      updated_at: '2026-12-09T13:00:00.000Z',
    }),
    makeSession({
      id: 'pi:4',
      agent: { id: 'pi' },
      title: 'Auth cleanup',
      cwd: '/repo/app',
      status: 'idle',
      updated_at: '2026-12-09T14:00:00.000Z',
    }),
  ]

  const { listSessions } = createHarness({
    async getSessions(params?: { cursor?: string }) {
      pageCalls.push(params?.cursor)
      if (!params?.cursor) return { sessions: page1, next_cursor: 'page-2' }
      return { sessions: page2 }
    },
  })

  await assert.rejects(
    () => listSessions.execute({ agent: 'dsh' }, dummyExec),
    /Cannot inspect DSH recursively/u,
  )
  await assert.rejects(
    () => listSessions.execute({ state: 'bogus' }, dummyExec),
    /`state` must be one of/u,
  )
  await assert.rejects(
    () => listSessions.execute({ updated_after: 'not-a-date' }, dummyExec),
    /ISO-8601/u,
  )

  const filtered = await listSessions.execute({
    query: 'auth',
    updated_after: '2026-12-09T00:00:00.000Z',
    offset: 1,
    limit: 1,
  }, dummyExec) as Record<string, unknown>

  assert.deepEqual(pageCalls, [undefined, 'page-2'])
  assert.equal(filtered.total, 3)
  assert.equal(filtered.offset, 1)
  assert.equal(filtered.limit, 1)
  assert.equal(filtered.has_more, true)
  assert.equal(filtered.next_offset, 2)
  assert.equal((filtered.sessions as Array<Record<string, unknown>>).length, 1)
  assert.equal((filtered.sessions as Array<Record<string, unknown>>)[0]?.id, 'codex:3')

  const lockedOnly = await listSessions.execute({
    state: 'waiting_interaction',
  }, dummyExec) as { sessions: Array<Record<string, unknown>> }
  assert.equal(lockedOnly.sessions.length, 1)
  assert.equal(lockedOnly.sessions[0]?.read_only, true)
  assert.equal(lockedOnly.sessions[0]?.read_only_reason, 'locked_by_other_writer')
  assert.equal(lockedOnly.sessions[0]?.pendingInteractionCount, 1)
  assert.equal(lockedOnly.sessions[0]?.branch, 'fix/auth')
})

test('read_connector_session paginates backward, enforces max_chars budget, filters roles, and surfaces metadata', async () => {
  const snapshotCalls: Array<Record<string, unknown>> = []
  const timelineCalls: Array<Record<string, unknown>> = []
  const session = makeSession({
    id: 'pi:abc',
    agent: { id: 'pi' },
    title: 'Debug pipeline',
    branch: 'feat/pipeline',
    status: 'waiting_interaction',
    turn_count: 12,
    capabilities: makeCapabilities(false, 'locked_by_other_writer'),
  })

  const makeSnap = (turns: Turn[], hasMore: boolean): Snapshot => ({
    load: { state: 'ready' },
    epoch: 'epoch-1',
    session,
    turns,
    has_more: hasMore,
    queued: [],
    interactions: [{
      id: 'int-1',
      role: 'permission',
      blocking: true,
      title: 'Allow bash command?',
      actions: [
        { id: 'allow', kind: 'button', label: 'Allow' },
        { id: 'deny', kind: 'button', label: 'Deny' },
      ],
      created_at: '2026-12-09T10:00:00.000Z',
    }],
    slots: [],
  })

  const { readSession } = createHarness({
    async getSnapshot(params: Record<string, unknown>) {
      snapshotCalls.push(params)
      if (params.max_turns === 1) {
        return makeSnap([makeTurn(12)], true)
      }
      const bigBody = 'A'.repeat(1_300)
      return makeSnap([
        makeTurn(9, { userText: 'older prompt', assistantText: bigBody }),
        makeTurn(10, { userText: 'newest prompt', assistantText: bigBody, includeTool: true, includeThinking: true }),
      ], true)
    },
    async getTimeline(params: Record<string, unknown>): Promise<TimelineSlice> {
      timelineCalls.push(params)
      return {
        epoch: 'epoch-1',
        turns: [
          makeTurn(5, { includeTool: true, includeThinking: true }),
          makeTurn(6, { includeTool: true, includeThinking: true }),
        ],
        has_more: false,
      }
    },
  })

  // Budget tight enough to keep Turn 10 and drop Turn 9
  const resDefault = await readSession.execute({
    session_id: 'pi:abc',
    max_chars: 2_000,
  }, dummyExec) as Record<string, unknown>

  assert.equal(snapshotCalls[0]?.max_turns, 6)
  assert.equal(resDefault.turns_returned, 1)
  assert.equal(resDefault.earliest_turn_seq, 10)
  assert.equal(resDefault.latest_turn_seq, 10)
  assert.equal(resDefault.has_more, true)
  assert.equal(resDefault.next_before_turn_seq, 10)
  assert.equal(resDefault.truncated, true)
  assert.equal((resDefault.session as Record<string, unknown>).read_only, true)
  assert.equal((resDefault.session as Record<string, unknown>).read_only_reason, 'locked_by_other_writer')
  assert.equal((resDefault.pending_interactions as Array<unknown>).length, 1)
  assert.match(String(resDefault.hint), /before_turn_seq=10/u)
  assert.doesNotMatch(String(resDefault.transcript), /Internal reasoning/u)
  assert.doesNotMatch(String(resDefault.transcript), /TOOL_DETAIL_OK/u)

  // Paginate earlier with role filter, thinking, and tool details
  const resOlder = await readSession.execute({
    session_id: 'pi:abc',
    before_turn_seq: 10,
    max_turns: 4,
    role: 'assistant',
    include_thinking: true,
    include_tool_details: true,
  }, dummyExec) as Record<string, unknown>

  assert.equal(snapshotCalls[1]?.max_turns, 1)
  assert.deepEqual(timelineCalls[0], {
    session_id: 'pi:abc',
    epoch: 'epoch-1',
    before_turn_seq: 10,
    max_turns: 4,
  })
  assert.equal(resOlder.turns_returned, 2)
  assert.equal(resOlder.earliest_turn_seq, 5)
  assert.equal(resOlder.latest_turn_seq, 6)
  assert.equal(resOlder.has_more, false)
  assert.equal(resOlder.next_before_turn_seq, undefined)
  assert.doesNotMatch(String(resOlder.transcript), /^User:/mu)
  assert.match(String(resOlder.transcript), /Thinking: Internal reasoning 5/u)
  assert.match(String(resOlder.transcript), /TOOL_DETAIL_OK/u)
  assert.match(String(resOlder.transcript), /Diffs: \/repo\/src\/app\.ts/u)
})

test('read_connector_session distinguishes non-blocking questions from blocking interactions', async () => {
  const session = makeSession({
    id: 'codex:q1',
    agent: { id: 'codex', title: 'Codex' },
    title: 'Async question flow',
    status: 'idle',
    turn_count: 1,
  })
  let currentInteractions: Snapshot['interactions'] = [{
    id: 'q-async',
    role: 'question',
    blocking: false,
    title: 'Preferred output format?',
    actions: [{ id: 'submit', kind: 'button', label: 'Submit' }],
    created_at: '2026-12-09T10:00:00.000Z',
  }]

  const { readSession } = createHarness({
    async getSnapshot(): Promise<Snapshot> {
      return {
        load: { state: 'ready' },
        epoch: 'epoch-q1',
        session,
        turns: [makeTurn(1)],
        has_more: false,
        queued: [],
        interactions: currentInteractions,
        slots: [],
      }
    },
  })

  const nonBlockingOnly = await readSession.execute({ session_id: 'codex:q1' }, dummyExec) as Record<string, unknown>
  assert.match(String(nonBlockingOnly.transcript), /Non-blocking questions \(1, can respond later\): q-async:Preferred output format\?/u)
  assert.match(String(nonBlockingOnly.hint), /non-blocking question\(s\) pending \(can respond later; does not block follow-up messages\)/u)
  assert.doesNotMatch(String(nonBlockingOnly.hint), /blocking interaction\(s\) require/u)

  currentInteractions = [
    ...currentInteractions,
    {
      id: 'perm-1',
      role: 'permission',
      blocking: true,
      title: 'Approve file write',
      actions: [{ id: 'allow', kind: 'button', label: 'Allow' }],
      created_at: '2026-12-09T10:01:00.000Z',
    },
  ]

  const mixed = await readSession.execute({ session_id: 'codex:q1' }, dummyExec) as Record<string, unknown>
  assert.match(String(mixed.transcript), /Pending interactions \(2\): q-async:Preferred output format\? \(can respond later\); perm-1:Approve file write/u)
  assert.match(String(mixed.hint), /1 blocking interaction\(s\) require user response/u)
  assert.match(String(mixed.hint), /1 non-blocking question\(s\) pending \(can respond later/u)
})

test('registerOrchesLocalAgentsSkill registers and disposes safely with or without skills service', () => {
  const registered: Array<Record<string, unknown>> = []
  let disposed = 0
  const ctxWithSkills = {
    get(service: string) {
      if (service !== 'skills') return undefined
      return {
        register(skill: Record<string, unknown>) {
          registered.push(skill)
          return () => { disposed += 1 }
        },
      }
    },
  } as unknown as Context

  const dispose = registerOrchesLocalAgentsSkill(ctxWithSkills)
  assert.equal(registered.length, 1)
  assert.equal(registered[0]?.name, ORCHES_LOCAL_SKILL_NAME)
  assert.equal(registered[0]?.source, 'plugin:@agents-anywhere/dsh-agent-bridge')
  dispose()
  assert.equal(disposed, 1)

  const ctxWithoutSkills = {
    get: () => undefined,
  } as unknown as Context
  const noopDispose = registerOrchesLocalAgentsSkill(ctxWithoutSkills)
  assert.doesNotThrow(() => noopDispose())
})
