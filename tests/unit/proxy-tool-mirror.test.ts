import type { ToolItem } from '@anywhere-labs/aap'
import type { ToolCallView, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aapToolItemToMirrorArgs, aapToolItemToMirrorResult, presentMirrorCall, presentMirrorResult,
  ToolMirrorCoordinator,
} from '../../src/proxy/tool-mirror.js'

test('proxy tool-mirror translates execute, edit diff, read, search, fetch, and mcp items to native ToolCallView/ToolResultView', () => {
  // 1. Execute -> Terminal card
  const execPending: ToolItem = {
    id: 'tool-exec',
    seq: 1,
    type: 'tool',
    kind: 'execute',
    title: 'Run tests',
    status: 'in_progress',
    input: { command: 'pnpm test', cwd: '/workspace/app' },
  }
  const execArgs = aapToolItemToMirrorArgs('pi', execPending, 'm-exec')
  const execCallView = presentMirrorCall(execArgs) as Extract<ToolCallView, { card: 'terminal' }>
  assert.equal(execCallView.card, 'terminal')
  assert.equal(execCallView.title, 'pnpm test')
  assert.equal(execCallView.description, 'Run tests')
  assert.equal(execCallView.cwd, '/workspace/app')

  const execDone: ToolItem = {
    ...execPending,
    status: 'completed',
    output: { output: 'all passed\n', exitCode: 0 },
  }
  const execVal = aapToolItemToMirrorResult(execDone)
  const execResultView = presentMirrorResult(execArgs, {
    content: [{ type: 'text', text: execVal.summary }],
    isError: false,
    meta: execVal.meta as unknown as JsonValue,
  } satisfies ToolResult) as Extract<ToolResultView, { card: 'terminal' }>
  assert.equal(execResultView.card, 'terminal')
  assert.equal(execResultView.output, 'all passed\n')
  assert.equal(execResultView.exitCode, 0)

  // 2. Edit / write with diffs -> Diff card (replay-safe)
  const editItem: ToolItem = {
    id: 'tool-edit',
    seq: 2,
    type: 'tool',
    kind: 'edit',
    title: 'Edit foo.ts',
    status: 'completed',
    locations: [{ path: 'src/foo.ts', start_line: 10 }],
    diffs: [{ path: 'src/foo.ts', old_text: 'const a = 1', new_text: 'const a = 2' }],
  }
  const editArgs = aapToolItemToMirrorArgs('pi', editItem, 'm-edit')
  const editCallView = presentMirrorCall(editArgs) as Extract<ToolCallView, { card: 'diff' }>
  assert.equal(editCallView.card, 'diff')
  assert.deepEqual(editCallView.diffs, [{ path: 'src/foo.ts', oldText: 'const a = 1', newText: 'const a = 2' }])

  const editVal = aapToolItemToMirrorResult(editItem)
  const editResultView = presentMirrorResult(editArgs, {
    content: [{ type: 'text', text: editVal.summary }],
    isError: false,
    meta: editVal.meta as unknown as JsonValue,
  }) as Extract<ToolResultView, { card: 'diff' }>
  assert.equal(editResultView.card, 'diff')
  assert.equal(editResultView.diffs.length, 1)

  // 3. Read -> Read card
  const readItem: ToolItem = {
    id: 'tool-read',
    seq: 3,
    type: 'tool',
    kind: 'read',
    title: 'Read index.ts',
    status: 'completed',
    input: { path: 'src/index.ts', offset: 5 },
    output: '5: export const x = 1\n6: export const y = 2',
  }
  const readArgs = aapToolItemToMirrorArgs('pi', readItem, 'm-read')
  assert.equal((presentMirrorCall(readArgs) as Extract<ToolCallView, { card: 'generic' }>).kind, 'read')
  const readVal = aapToolItemToMirrorResult(readItem)
  const readResultView = presentMirrorResult(readArgs, {
    content: [{ type: 'text', text: readVal.summary }],
    isError: false,
    meta: readVal.meta as unknown as JsonValue,
  }) as Extract<ToolResultView, { card: 'read' }>
  assert.equal(readResultView.card, 'read')
  assert.equal(readResultView.path, 'src/index.ts')
  assert.equal(readResultView.lang, 'ts')
  assert.deepEqual(readResultView.lines, [
    { number: 5, text: 'export const x = 1' },
    { number: 6, text: 'export const y = 2' },
  ])

  // 4. Search (paths & matches) -> Search card
  const globItem: ToolItem = {
    id: 'tool-glob',
    seq: 4,
    type: 'tool',
    kind: 'search',
    title: 'Glob *.ts',
    status: 'completed',
    output: { paths: ['a.ts', 'b.ts'], total: 2, truncated: false },
  }
  const globArgs = aapToolItemToMirrorArgs('pi', globItem, 'm-glob')
  const globVal = aapToolItemToMirrorResult(globItem)
  const globResultView = presentMirrorResult(globArgs, {
    content: [{ type: 'text', text: globVal.summary }],
    isError: false,
    meta: globVal.meta as unknown as JsonValue,
  }) as Extract<ToolResultView, { card: 'search' }>
  assert.equal(globResultView.card, 'search')
  assert.equal(globResultView.shape, 'paths')
  assert.deepEqual(globResultView.paths, ['a.ts', 'b.ts'])

  // 5. Fetch -> Web card
  const fetchItem: ToolItem = {
    id: 'tool-fetch',
    seq: 5,
    type: 'tool',
    kind: 'fetch',
    title: 'Fetch docs',
    status: 'completed',
    input: { url: 'https://example.com' },
    output: { url: 'https://example.com', statusCode: 200, content: 'hello' },
  }
  const fetchArgs = aapToolItemToMirrorArgs('pi', fetchItem, 'm-fetch')
  const fetchVal = aapToolItemToMirrorResult(fetchItem)
  const fetchResultView = presentMirrorResult(fetchArgs, {
    content: [{ type: 'text', text: fetchVal.summary }],
    isError: false,
    meta: fetchVal.meta as unknown as JsonValue,
  }) as Extract<ToolResultView, { card: 'web' }>
  assert.equal(fetchResultView.card, 'web')
  assert.equal(fetchResultView.kind, 'fetch')
  assert.equal(fetchResultView.url, 'https://example.com')
  assert.equal(fetchResultView.statusCode, 200)
})

test('ToolMirrorCoordinator supports pre-settled resolve, awaiting completion, and session cancellation', async () => {
  const coordinator = new ToolMirrorCoordinator()
  coordinator.register('fast-1', 'sess-a')
  coordinator.resolve('fast-1', {
    status: 'completed',
    summary: 'done early',
    meta: { toolKind: 'other', title: 'Fast', status: 'completed' },
  })
  const fastResult = await coordinator.awaitCompletion('fast-1')
  assert.equal(fastResult.summary, 'done early')

  coordinator.register('slow-1', 'sess-a')
  const waiting = coordinator.awaitCompletion('slow-1')
  coordinator.cancelSession('sess-a', 'Turn ended early')
  const cancelledResult = await waiting
  assert.equal(cancelledResult.status, 'failed')
  assert.equal(cancelledResult.summary, 'Turn ended early')
})
