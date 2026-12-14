/**
 * Native AAP v0.1 over the plugin's embedded local MeshCall Router (`aap.v1.Agents`
 * and `aap.v1.Sessions`), tested both via direct AA Connector style (`Mesh` +
 * `Router` + `connectMeshCall` reading `endpoints/<instance_id>.json`) and via
 * `@agents-anywhere/dsh-agent-bridge/client` (`connectDsh` -> `openAapClient()`),
 * including router API-key security boundaries and a cross-process client check.
 */

import {
  AAP_PROTOCOL_VERSION,
  AapError,
  AgentDescriptorSchema,
  SnapshotSchema,
  TimelineSliceSchema,
  applyWatchEvent,
  mergeTimelineSlice,
  type ClientSessionView,
} from '@anywhere-labs/aap'
import {
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
  connectMeshCall,
  createAapMeshServices,
} from '@anywhere-labs/aap/meshcall'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import { Mesh, Router } from 'meshcall'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import test from 'node:test'
import type * as Client from '../../src/client.js'
import { readRecords } from '../../src/endpoint.js'
import { RPC_SERVICE } from '../../src/paths.js'
import { modelValue, OPTION } from '../../src/host/options.js'
import { startHost } from '../fixtures/host.js'

const execFileAsync = promisify(execFile)

async function loadClient(): Promise<typeof Client> {
  const specifier = '@agents-anywhere/dsh-agent-bridge/client'
  return await import(specifier) as typeof Client
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

test('MeshCall Router hosts aap.v1.Agents & aap.v1.Sessions with direct AA Connector access, API-key isolation, and openAapClient()', { timeout: 60_000 }, async () => {
  const rpc = await loadClient()
  const host = await startHost()
  await host.ctx.plugin(SessionTitle, { fallbackMaxWords: 10, fallbackMaxBytes: 100, maxTitleBytes: 200 }).await()

  try {
    const [stored] = await readRecords(host.acpHome)
    assert.ok(stored)
    const { record } = stored
    assert.equal(record.v, 1)
    assert.equal(record.protocol, 'meshcall')
    assert.equal(record.aap_protocol_version, AAP_PROTOCOL_VERSION)
    assert.deepEqual(record.services, [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, RPC_SERVICE])
    assert.match(record.router_url, /^ws:\/\/127\.0\.0\.1:\d+$/u)
    assert.match(record.http_url, /^http:\/\/127\.0\.0\.1:\d+$/u)

    // 1. Security: unauthenticated callers and wrong tokens are rejected, and client key cannot register services
    const anon = await Mesh.connect(new Router(record.router_url), { retry: false })
    try {
      await assert.rejects(
        () => anon.unary(AAP_MESHCALL_AGENTS_SERVICE, 'get_agents', {}, { instance: record.instance_id, timeoutMs: 3_000 }),
        'Unauthenticated MeshCall calls must be rejected',
      )
    } finally {
      await anon.close()
    }

    const badMesh = new Mesh(new Router(record.router_url), {
      token: `mk_client_${randomBytes(32).toString('hex')}`,
      retry: false,
    })
    await assert.rejects(
      () => badMesh.connect(),
      'Wrong Bearer API key must be rejected by meshcall-router',
    )
    await badMesh.close().catch(() => undefined)

    const rogueServerMesh = new Mesh(new Router(record.router_url), { token: record.token, retry: false })
    rogueServerMesh.mount(...createAapMeshServices(undefined as never), { instanceId: randomUUID(), accessLog: false })
    await assert.rejects(
      () => rogueServerMesh.startServing({ accessLog: false }),
      'Client API key must NOT be allowed to register aap.v1.* services',
    )
    await rogueServerMesh.close().catch(() => undefined)

    // 2. Direct AA Connector style: Mesh.connect + connectMeshCall using only discovery record
    const directMesh = await Mesh.connect(new Router(record.router_url), { token: record.token, retry: false })
    const directAap = connectMeshCall(directMesh, { instance: record.instance_id })
    try {
      const { agents } = await directAap.getAgents()
      assert.equal(agents.length, 1)
      AgentDescriptorSchema.parse(agents[0])
      assert.equal(agents[0]!.id, 'dsh')
      assert.equal(agents[0]!.status, 'ready')

      const watchAgentsAc = new AbortController()
      for await (const ev of directAap.watchAgents({ signal: watchAgentsAc.signal })) {
        assert.equal(ev.type, 'agents_snapshot')
        watchAgentsAc.abort()
      }

      const ctxThinking = await directAap.inspectContext({
        cwd: host.workspace,
        draft_selections: { [OPTION.model]: modelValue({ provider: 'test', model: 'thinking' }) },
      })
      assert.equal(ctxThinking.capabilities.input_image.available, false)
      assert.equal(ctxThinking.capabilities.input_image.reason, 'model_no_vision')

      // Idempotent session creation + rename + multi-turn conversation + backwards pagination
      const created1 = await directAap.createSession({ client_request_id: 'mesh-create-1', cwd: host.workspace, title: 'MeshCall 会话' })
      const created2 = await directAap.createSession({ client_request_id: 'mesh-create-1', cwd: host.workspace, title: 'MeshCall 会话' })
      assert.equal(created1.session.id, created2.session.id)
      const sid = created1.session.id

      const renamed = await directAap.renameSession(sid, 'MeshCall 原生 AAP')
      assert.equal(renamed.session.title, 'MeshCall 原生 AAP')

      for (let i = 1; i <= 3; i++) {
        const s1 = await directAap.send({ session_id: sid, client_msg_id: `mesh-msg-${i}`, parts: [{ type: 'text', text: `第 ${i} 轮` }] })
        const s2 = await directAap.send({ session_id: sid, client_msg_id: `mesh-msg-${i}`, parts: [{ type: 'text', text: `第 ${i} 轮` }] })
        assert.deepEqual(s1, s2)
        await waitFor(async () => {
          const snap = await directAap.getSnapshot({ session_id: sid, max_turns: 10 })
          return snap.turns.length >= i && snap.turns.at(-1)?.status === 'completed' && snap.session.status === 'idle'
        })
      }

      const tail = await directAap.getSnapshot({ session_id: sid, max_turns: 2 })
      SnapshotSchema.parse(tail)
      assert.equal(tail.turns.length, 2)
      assert.equal(tail.has_more, true)

      const older = await directAap.getTimeline({
        session_id: sid,
        epoch: tail.epoch,
        before_turn_seq: tail.turns[0]!.seq,
        max_turns: 2,
      })
      TimelineSliceSchema.parse(older)
      assert.equal(older.turns.length, 1)
      assert.equal(older.has_more, false)

      let merged = applyWatchEvent(undefined, { type: 'snapshot', snapshot: tail })!
      merged = mergeTimelineSlice(merged, older)
      assert.equal(merged.turns.length, 3)

      await assert.rejects(
        () => directAap.getTimeline({ session_id: sid, epoch: 'stale-epoch', before_turn_seq: tail.turns[0]!.seq, max_turns: 2 }),
        (err: unknown) => err instanceof AapError && err.code === 'epoch_mismatch',
      )

      // Invariant #7 over MeshCall Router: aborting watchSession stream does NOT interrupt running DSH turn
      const watchAc = new AbortController()
      let view: ClientSessionView | undefined
      const watchDone = (async () => {
        for await (const ev of directAap.watchSession({ session_id: sid, max_turns: 10 }, { signal: watchAc.signal })) {
          view = applyWatchEvent(view, ev)
          if (view?.session.status === 'running' && view.turns.length >= 4) {
            watchAc.abort()
          }
        }
      })()

      const holdRes = await directAap.send({ session_id: sid, client_msg_id: 'mesh-hold', parts: [{ type: 'text', text: '等待' }] })
      assert.equal(holdRes.outcome, 'started')
      await watchDone

      const { session: stillRunning } = await directAap.getSession(sid)
      assert.equal(stillRunning.status, 'running')

      // Verify on-demand get_commands, get_slots, and watch_slots over MeshCall Router
      const meshCmds = await directAap.getCommands(sid)
      assert.ok(Array.isArray(meshCmds.commands))
      const meshSlots = await directAap.getSlots({ session_id: sid, kinds: ['document', 'checklist', 'log'] })
      assert.ok(Array.isArray(meshSlots.slots))
      const meshWatchSlotsAc = new AbortController()
      for await (const ev of directAap.watchSlots({ session_id: sid, kinds: ['document', 'checklist', 'log'] }, { signal: meshWatchSlotsAc.signal })) {
        assert.equal(ev.type, 'slots_snapshot')
        meshWatchSlotsAc.abort()
      }

      await directAap.interrupt(sid)
      await waitFor(async () => {
        const snap = await directAap.getSnapshot({ session_id: sid, max_turns: 10 })
        return snap.session.status === 'idle' && snap.turns.at(-1)?.status === 'interrupted'
      })

      // Invariants #1 & #3 over MeshCall Router: approval interaction + concurrent interaction_closed
      await directAap.send({ session_id: sid, client_msg_id: 'mesh-tool', parts: [{ type: 'text', text: '调用工具' }] })
      await waitFor(async () => (await directAap.getSnapshot({ session_id: sid, max_turns: 10 })).interactions.length === 1)
      const waitSnap = await directAap.getSnapshot({ session_id: sid, max_turns: 10 })
      const intId = waitSnap.interactions[0]!.id
      const [firstAct, secondAct] = await Promise.allSettled([
        directAap.interact({ session_id: sid, interaction_id: intId, action_id: 'allow_once' }),
        directAap.interact({ session_id: sid, interaction_id: intId, action_id: 'reject' }),
      ])
      assert.equal([firstAct, secondAct].filter(r => r.status === 'fulfilled').length, 1)
      const failed = [firstAct, secondAct].find((r): r is PromiseRejectedResult => r.status === 'rejected')
      assert.ok(failed?.reason instanceof AapError && failed.reason.code === 'interaction_closed')
      await waitFor(async () => (await directAap.getSession(sid)).session.status === 'idle')

      await directAap.deleteSession(sid)
    } finally {
      await directAap.close()
      await directMesh.close()
    }

    // 3. Connect via public client -> openAapClient() + cross-process child check
    const dsh = await rpc.connectDsh({ home: host.acpHome })
    assert.deepEqual(dsh.info.aap, {
      protocolVersion: AAP_PROTOCOL_VERSION,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      instanceId: record.instance_id,
      routerUrl: record.router_url,
      httpUrl: record.http_url,
    })

    const aap = dsh.openAapClient()
    try {
      const { session } = await aap.createSession({ cwd: host.workspace, title: 'Cross-process' })
      await aap.send({ session_id: session.id, client_msg_id: 'cp-1', parts: [{ type: 'text', text: '你好' }] })
      await waitFor(async () => (await aap.getSession(session.id)).session.status === 'idle')

      const childScript = `
        import { connectDsh } from '@agents-anywhere/dsh-agent-bridge/client';
        const dsh = await connectDsh({ home: process.env.TEST_ACP_HOME });
        try {
          const aap = dsh.openAapClient();
          const { agents } = await aap.getAgents();
          const { sessions } = await aap.getSessions({ cwd: process.env.TEST_WORKSPACE });
          await aap.close();
          // Closing AapClient must not close shared DshConnection:
          const info = await dsh.fetchInfo();
          console.log(JSON.stringify({ agentId: agents[0]?.id, sessionCount: sessions.length, aapVersion: info.aap?.protocolVersion, instanceId: info.aap?.instanceId }));
        } finally {
          await dsh.close();
        }
      `
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', childScript], {
        env: { ...process.env, TEST_ACP_HOME: host.acpHome, TEST_WORKSPACE: host.workspace },
        timeout: 15_000,
      })
      const parsed = JSON.parse(stdout.trim()) as { agentId?: string, sessionCount?: number, aapVersion?: string, instanceId?: string }
      assert.equal(parsed.agentId, 'dsh')
      assert.ok((parsed.sessionCount ?? 0) >= 1)
      assert.equal(parsed.aapVersion, AAP_PROTOCOL_VERSION)
      assert.equal(parsed.instanceId, record.instance_id)

      await aap.deleteSession(session.id)
    } finally {
      await aap.close()
      await dsh.close()
    }

    // 4. Closing the plugin while watchAgents/watchSessions streams are open must settle immediately (< 5s, no 30s drain stall)
    const watcherMesh = await Mesh.connect(new Router(record.router_url), {
      token: record.token,
      retry: false,
      reconnect: { enabled: false },
    })
    const watcherAap = connectMeshCall(watcherMesh, { instance: record.instance_id })
    const watchCtrl = new AbortController()
    const agentsWatcher = (async () => {
      try {
        for await (const _ of watcherAap.watchAgents({ signal: watchCtrl.signal })) {
          break
        }
        // Open a second long-lived watch stream and keep it open until host.close() tears down the router
        for await (const _ of watcherAap.watchAgents({ signal: watchCtrl.signal })) {
          // hold stream open
        }
      } catch {
        // expected on host shutdown
      }
    })()
    const sessionsWatcher = (async () => {
      try {
        for await (const _ of watcherAap.watchSessions({}, { signal: watchCtrl.signal })) {
          // hold stream open
        }
      } catch {
        // expected on host shutdown
      }
    })()
    await waitFor(async () => (await watcherAap.getAgents()).agents.length === 1)
    await new Promise(resolve => setTimeout(resolve, 50))

    const closeStart = Date.now()
    await host.close()
    const closeMs = Date.now() - closeStart
    assert.ok(closeMs < 5_000, `host.close() with open MeshCall watch streams took ${closeMs}ms (expected < 5000ms)`)
    watchCtrl.abort()
    await Promise.allSettled([agentsWatcher, sessionsWatcher])
    await watcherAap.close().catch(() => undefined)
    await watcherMesh.close().catch(() => undefined)
  } finally {
    await host.close()
  }
})
