import assert from 'node:assert/strict'
import test from 'node:test'
import { enrichOrchesBindings } from '../../src/management.js'
import type { OrchesSessionBindingSummary } from '../../src/management-contract.js'

type EnrichContext = Parameters<typeof enrichOrchesBindings>[1]

test('enrichOrchesBindings resolves titles, names, parent metadata, deduplicates matching titles, and sorts newest first', async () => {
  const bindings: OrchesSessionBindingSummary[] = [
    {
      dshSessionId: 'child-1',
      agentId: 'pi',
      connectorSessionId: 'pi:ext-1',
      cwd: '/Users/dev/project-a',
      updatedAt: '2026-12-08T01:00:00.000Z',
    },
    {
      dshSessionId: 'child-2',
      agentId: 'antigravity',
      connectorSessionId: 'antigravity:ext-2',
      cwd: '/Users/dev/project-b',
      updatedAt: '2026-12-09T03:00:00.000Z',
      title: 'Fallback persisted title',
      name: 'persisted-name',
    },
    {
      dshSessionId: 'child-3',
      agentId: 'pi',
      connectorSessionId: 'pi:ext-3',
      cwd: '/Users/dev/project-c',
      updatedAt: '2026-12-08T12:00:00.000Z',
      title: 'Duplicate title',
    },
    {
      dshSessionId: 'child-4',
      agentId: 'codex',
      connectorSessionId: 'codex:ext-4',
      cwd: '/Users/dev/project-d',
      updatedAt: '2026-12-07T10:00:00.000Z',
      title: 'Persisted only title',
      name: 'persisted-codex',
    },
  ]

  const mockCtx = {
    get(name: string) {
      if (name !== 'sessionController') return undefined
      return {
        async list() {
          return {
            items: [
              {
                sessionId: 'parent-1',
                updatedAt: 1,
                running: false,
                blank: false,
                agentAvailable: false,
                projections: {
                  kind: 'sequenced',
                  asOfSeq: 10,
                  values: {
                    title: '重构任务梳理',
                    subagentCatalog: [
                      {
                        id: 'child-1',
                        createdAt: 1,
                        mode: 'continuable',
                        label: '检查接口兼容性',
                        name: 'api-checker',
                      },
                    ],
                  },
                },
              },
              {
                sessionId: 'parent-2',
                updatedAt: 2,
                running: false,
                blank: false,
                agentAvailable: false,
                projections: {
                  kind: 'sequenced',
                  asOfSeq: 5,
                  values: {
                    title: 'Duplicate title',
                  },
                },
              },
              {
                sessionId: 'child-2',
                parentSessionId: 'parent-1',
                updatedAt: 3,
                running: false,
                blank: false,
                agentAvailable: false,
                projections: {
                  kind: 'sequenced',
                  asOfSeq: 4,
                  values: {
                    subagent: { mode: 'continuable', label: '分析日志模块', seq: 2 },
                    title: 'Raw child title',
                  },
                },
              },
              {
                sessionId: 'child-3',
                parentSessionId: 'parent-2',
                updatedAt: 4,
                running: false,
                blank: false,
                agentAvailable: false,
                projections: {
                  kind: 'sequenced',
                  asOfSeq: 2,
                  values: {
                    title: 'Duplicate title',
                  },
                },
              },
            ],
          }
        },
      }
    },
  } as unknown as EnrichContext

  const result = await enrichOrchesBindings(bindings, mockCtx)
  assert.deepEqual(
    result.map(b => b.dshSessionId),
    ['child-2', 'child-3', 'child-1', 'child-4'],
  )

  // child-2: subagent.label wins over session title and persisted title; parentTitle resolved from parentSessionId
  assert.equal(result[0]?.title, '分析日志模块')
  assert.equal(result[0]?.name, 'persisted-name')
  assert.equal(result[0]?.parentSessionId, 'parent-1')
  assert.equal(result[0]?.parentTitle, '重构任务梳理')

  // child-3: parentTitle matches title -> deduplicated away
  assert.equal(result[1]?.title, 'Duplicate title')
  assert.equal(result[1]?.parentSessionId, 'parent-2')
  assert.equal(result[1]?.parentTitle, undefined)

  // child-1: subagentCatalog entry populates label, name, parentSessionId, parentTitle
  assert.equal(result[2]?.title, '检查接口兼容性')
  assert.equal(result[2]?.name, 'api-checker')
  assert.equal(result[2]?.parentSessionId, 'parent-1')
  assert.equal(result[2]?.parentTitle, '重构任务梳理')

  // child-4: absent from sessionController -> falls back cleanly to persisted title/name
  assert.equal(result[3]?.title, 'Persisted only title')
  assert.equal(result[3]?.name, 'persisted-codex')
  assert.equal(result[3]?.parentTitle, undefined)
})

test('enrichOrchesBindings returns sorted bindings safely when sessionController is absent or throws', async () => {
  const bindings: OrchesSessionBindingSummary[] = [
    {
      dshSessionId: 'older',
      agentId: 'pi',
      connectorSessionId: 'pi:1',
      cwd: '/a',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    {
      dshSessionId: 'newer',
      agentId: 'pi',
      connectorSessionId: 'pi:2',
      cwd: '/b',
      updatedAt: '2026-12-09T00:00:00.000Z',
      title: '   ',
    },
  ]

  assert.deepEqual(await enrichOrchesBindings([]), [])

  const noController = { get: () => undefined } as unknown as EnrichContext
  const resNoController = await enrichOrchesBindings(bindings, noController)
  assert.deepEqual(resNoController.map(b => b.dshSessionId), ['newer', 'older'])

  const throwingController = {
    get: (name: string) => (name === 'sessionController'
      ? { list: async () => { throw new Error('boom') } }
      : undefined),
  } as unknown as EnrichContext
  const resThrowing = await enrichOrchesBindings(bindings, throwingController)
  assert.deepEqual(resThrowing.map(b => b.dshSessionId), ['newer', 'older'])
  assert.equal(resThrowing[0]?.title, '   ')
})
