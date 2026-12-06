/**
 * The local RPC contract, version 1. These values are what every client of
 * this version relies on: changing one is a breaking change, which takes the
 * next contract version (see src/contract.ts), not an edit here.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { CONTRACT_VERSION, parseAapInfo, parseInfo, PROTOCOL, RPC_SERVICE } from '../../src/contract.js'
import { parseRecord } from '../../src/endpoint.js'

test('contract version 1 identifiers stay fixed', () => {
  assert.deepEqual(
    { CONTRACT_VERSION, PROTOCOL, RPC_SERVICE },
    { CONTRACT_VERSION: 1, PROTOCOL: 'agents-anywhere-dsh-agent-bridge', RPC_SERVICE: 'aa.dsh.bridge.v1.Acp' },
  )
})

test('version 1 discovery records and info accept later additions and refuse other versions or malformed entries', () => {
  const record = {
    v: 1,
    protocol: 'meshcall',
    instance_id: 'abc-123',
    pid: 42,
    started_at: '2026-12-06T00:00:00.000Z',
    router_url: 'ws://127.0.0.1:43210',
    http_url: 'http://127.0.0.1:43210',
    token: `mk_client_${'a'.repeat(64)}`,
    services: ['aap.v1.Agents', 'aap.v1.Sessions', RPC_SERVICE],
    aap_protocol_version: '0.1',
    bridge_version: '1.0.0',
  }

  assert.equal(parseRecord(JSON.stringify({ ...record, added_later: { any: 'value' } }))?.instance_id, 'abc-123', 'unknown record fields are ignored')
  assert.deepEqual(parseRecord(JSON.stringify(record)), record)

  assert.equal(parseRecord(JSON.stringify({ ...record, v: 2 })), undefined, 'a record of the next version is skipped')
  assert.equal(parseRecord(JSON.stringify({ ...record, protocol: 'other' })), undefined)
  assert.equal(parseRecord(JSON.stringify({ ...record, router_url: 'http://127.0.0.1:43210' })), undefined, 'router_url must be ws:// or wss://')
  assert.equal(parseRecord(JSON.stringify({ ...record, http_url: 'ws://127.0.0.1:43210' })), undefined, 'http_url must be http:// or https://')
  assert.equal(parseRecord(JSON.stringify({ ...record, token: 'short' })), undefined, 'token must be at least 32 chars')
  assert.equal(parseRecord(JSON.stringify({ ...record, services: [] })), undefined)
  assert.equal(parseRecord(JSON.stringify({ ...record, pid: 0 })), undefined)

  const aap = {
    protocolVersion: '0.1',
    services: ['aap.v1.Agents', 'aap.v1.Sessions'],
    instanceId: 'abc-123',
    routerUrl: 'ws://127.0.0.1:43210',
    httpUrl: 'http://127.0.0.1:43210',
  }
  assert.deepEqual(parseAapInfo(aap), aap)
  assert.equal(parseAapInfo({ ...aap, routerUrl: 'not-a-url' }), undefined)
  assert.equal(parseAapInfo({ ...aap, instanceId: '' }), undefined)

  const info = {
    protocol: PROTOCOL,
    version: 1,
    acpProtocolVersion: 1,
    bridgeVersion: '1.0.0',
    runtimeVersion: '0.2.3-alpha.4',
    pid: 42,
    connections: 0,
    followed: 0,
    interactions: { approvals: true, questions: false },
    aap,
  }
  assert.deepEqual(parseInfo(info), info)
  assert.equal((parseInfo({ ...info, addedLater: 1 }) as Record<string, unknown> | undefined)?.addedLater, 1, 'fields added later pass through')
  const { runtimeVersion: _runtimeVersion, aap: _aap, ...minimalInfo } = info
  assert.deepEqual(parseInfo(minimalInfo), minimalInfo, 'runtimeVersion and aap are optional in parseInfo')
  assert.equal(parseInfo({ ...info, aap: { protocolVersion: 123 } }), undefined)
  assert.equal(parseInfo({ ...info, version: 2 }), undefined)
  assert.equal(parseInfo({ ...info, protocol: 'other' }), undefined)
  assert.equal(parseInfo({ ...info, connections: -1 }), undefined)
  assert.equal(parseInfo({ ...info, interactions: {} }), undefined)
  assert.equal(parseInfo(null), undefined)
})
