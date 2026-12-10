import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { RequestError } from '@agentclientprotocol/sdk'
import { AapError, type Interaction, type Selection, type ToolItem, type Turn } from '@anywhere-labs/aap'
import {
  aapChecklistToAcpPlan, aapCommandsToAcp, aapErrorToRequestError, aapPartsToText,
  aapSelectionsToAcpConfig, aapToolCallUpdate, aapToolFingerprint, acpValueToAapSelectionValue,
  interactionToElicitation, interactionToPermissionParams, materializeAcpPrompt, turnStopResult,
  usageSummaryToAcp,
} from '../../src/aap-acp/convert.js'

test('materializeAcpPrompt converts text, links, snippets, images, and binary blobs cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-aap-acp-conv-'))
  const tempRoot = join(dir, 'attachments')
  try {
    const pngBase64 = Buffer.from('fake-png-bytes').toString('base64')
    const binBase64 = Buffer.from('hello-pdf').toString('base64')
    const parts = await materializeAcpPrompt([
      { type: 'text', text: '请看这些：' },
      { type: 'resource_link', uri: `file://${join(dir, 'foo.ts')}`, name: 'foo.ts', title: 'foo.ts' },
      { type: 'resource_link', uri: 'https://example.com/doc', name: 'doc', title: 'Doc' },
      { type: 'resource', resource: { uri: `file://${join(dir, 'bar.ts')}`, text: 'const x = 1' } },
      { type: 'image', data: pngBase64, mimeType: 'image/png', uri: 'file:///tmp/shot.png' },
      { type: 'resource', resource: { uri: 'file:///tmp/spec.pdf', blob: binBase64, mimeType: 'application/pdf' } },
    ], { ensureTempDir: async () => tempRoot })

    assert.equal(parts[0]?.type, 'text')
    assert.deepEqual(parts[1], { type: 'file_ref', path: join(dir, 'foo.ts'), label: 'foo.ts' })
    assert.deepEqual(parts[2], { type: 'text', text: '[Doc](https://example.com/doc)' })
    assert.deepEqual(parts[3], { type: 'snippet', text: 'const x = 1', source_path: join(dir, 'bar.ts') })

    const imgPart = parts[4]
    assert.equal(imgPart?.type, 'attachment')
    if (imgPart?.type === 'attachment') {
      assert.equal(imgPart.media_type, 'image/png')
      assert.equal(imgPart.name, 'shot.png')
      assert.equal(await readFile(imgPart.path, 'utf8'), 'fake-png-bytes')
      if (process.platform !== 'win32') {
        assert.equal((await stat(imgPart.path)).mode & 0o777, 0o600)
      }
    }

    const pdfPart = parts[5]
    assert.equal(pdfPart?.type, 'attachment')
    if (pdfPart?.type === 'attachment') {
      assert.equal(pdfPart.media_type, 'application/pdf')
      assert.equal(pdfPart.name, 'spec.pdf')
      assert.equal(await readFile(pdfPart.path, 'utf8'), 'hello-pdf')
    }

    await assert.rejects(
      materializeAcpPrompt([{ type: 'audio', data: pngBase64, mimeType: 'audio/mp3' }], { ensureTempDir: async () => tempRoot }),
      (err: unknown) => err instanceof RequestError && /音频/u.test(err.message),
    )
    await assert.rejects(
      materializeAcpPrompt([{ type: 'text', text: '   ' }], { ensureTempDir: async () => tempRoot }),
      (err: unknown) => err instanceof RequestError && /不能为空/u.test(err.message),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('aapPartsToText formats text, file_ref, snippet, and attachment parts', () => {
  const text = aapPartsToText([
    { type: 'text', text: 'Intro' },
    { type: 'file_ref', path: '/repo/a.ts', label: 'a.ts', start_line: 10, end_line: 20 },
    { type: 'snippet', text: 'let a = 1', language: 'ts' },
    { type: 'attachment', path: '/tmp/img.png', name: 'img.png' },
  ])
  assert.match(text, /Intro/u)
  assert.match(text, /\[a\.ts\]\(\/repo\/a\.ts#L10-L20\)/u)
  assert.match(text, /```ts\nlet a = 1\n```/u)
  assert.match(text, /\[附件 img\.png\]/u)
})

test('aapSelectionsToAcpConfig & acpValueToAapSelectionValue handle single, grouped, and toggle selections', () => {
  const selections: Selection[] = [
    {
      id: 'model',
      kind: 'single',
      role: 'model',
      label: 'Model',
      value: 'pi/default',
      options: [
        { value: 'pi/default', label: 'Default', group: 'Pi' },
        { value: 'pi/fast', label: 'Fast', group: 'Pi' },
      ],
    },
    {
      id: 'thinking',
      kind: 'single',
      role: 'reasoning_effort',
      label: 'Effort',
      value: 'medium',
      options: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
      ],
    },
    {
      id: 'plan_mode',
      kind: 'toggle',
      role: 'mode',
      label: 'Plan Mode',
      value: true,
    },
    {
      id: 'tags',
      kind: 'multi',
      role: 'other',
      label: 'Tags',
      values: ['a'],
    },
  ]

  const boolConfig = aapSelectionsToAcpConfig(selections, true)
  assert.equal(boolConfig.length, 3)
  assert.equal(boolConfig[0]?.category, 'model')
  assert.equal(boolConfig[0]?.type, 'select')
  assert.ok(Array.isArray(boolConfig[0]?.options) && 'group' in boolConfig[0]!.options[0]!)
  assert.equal(boolConfig[1]?.category, 'thought_level')
  assert.equal(boolConfig[2]?.type, 'boolean')
  assert.equal(boolConfig[2]?.currentValue, true)

  const selectConfig = aapSelectionsToAcpConfig(selections, false)
  assert.equal(selectConfig[2]?.type, 'select')
  assert.equal(selectConfig[2]?.currentValue, 'on')

  assert.equal(acpValueToAapSelectionValue(selections[2]!, 'off'), false)
  assert.equal(acpValueToAapSelectionValue(selections[2]!, true), true)
  assert.equal(acpValueToAapSelectionValue(selections[0]!, 'pi/fast'), 'pi/fast')
  assert.throws(() => acpValueToAapSelectionValue(selections[3]!, 'a'), /不支持/u)
})

test('aapCommandsToAcp, tool cards, checklist, interactions, errors, and turnStopResult map cleanly', () => {
  assert.deepEqual(aapCommandsToAcp([
    { id: 'c1', name: '/compact', description: 'Compact context', execution: 'action', args: { mode: 'optional', placeholder: 'notes' } },
    { id: 'c2', name: '/hidden', description: 'Disabled', execution: 'action', disabled: true },
  ]), [
    { name: 'compact', description: 'Compact context', input: { hint: 'notes' } },
  ])

  const tool: ToolItem = {
    id: 'call-1',
    seq: 1,
    type: 'tool',
    title: 'Edit foo.ts',
    kind: 'write',
    status: 'completed',
    locations: [{ path: '/repo/foo.ts', start_line: 3 }],
    diffs: [{ path: '/repo/foo.ts', old_text: 'a', new_text: 'b' }],
    output: 'ok',
  }
  const initial = aapToolCallUpdate(tool, true)
  const updated = aapToolCallUpdate(tool, false)
  assert.equal(initial.sessionUpdate, 'tool_call')
  assert.equal(initial.kind, 'edit')
  assert.equal(updated.sessionUpdate, 'tool_call_update')
  assert.equal(aapToolFingerprint(tool), aapToolFingerprint({ ...tool }))
  assert.notEqual(aapToolFingerprint(tool), aapToolFingerprint({ ...tool, status: 'failed' }))

  assert.deepEqual(aapChecklistToAcpPlan([
    { id: '1', text: 'Step 1', status: 'in_progress' },
    { id: '2', text: 'Step 2', status: 'skipped' },
  ]), [
    { content: 'Step 1', priority: 'medium', status: 'in_progress' },
    { content: 'Step 2', priority: 'medium', status: 'completed' },
  ])

  const permInteraction: Interaction = {
    id: 'int-1',
    role: 'permission',
    blocking: true,
    title: 'Run bash?',
    summary: 'ls -la',
    item_id: 'call-2',
    created_at: new Date().toISOString(),
    actions: [
      { id: 'allow', kind: 'button', label: 'Allow once' },
      { id: 'always', kind: 'button', label: 'Always allow' },
      { id: 'reject', kind: 'button', label: 'Deny', tone: 'danger' },
    ],
  }
  const permParams = interactionToPermissionParams('sess-1', permInteraction)
  assert.ok(permParams)
  assert.deepEqual((permParams.options as Array<{ kind: string }>).map(o => o.kind), ['allow_once', 'allow_always', 'reject_once'])

  const formInteraction: Interaction = {
    id: 'int-2',
    role: 'question',
    blocking: true,
    title: 'Pick target',
    created_at: new Date().toISOString(),
    actions: [
      {
        id: 'submit',
        kind: 'form',
        label: 'Submit',
        fields: [
          { id: 'env', label: 'Environment', required: true, input: { type: 'single_select', options: [{ value: 'prod', label: 'Prod' }] } },
          { id: 'note', label: 'Note', input: { type: 'text', default_value: 'hi' } },
        ],
      },
    ],
  }
  const elicit = interactionToElicitation('sess-1', formInteraction)
  assert.ok(elicit)
  assert.equal(elicit.actionId, 'submit')
  assert.deepEqual((elicit.params.requestedSchema as { required: string[] }).required, ['env'])

  const turnBase: Turn = {
    id: 't1',
    seq: 1,
    status: 'completed',
    started_at: new Date().toISOString(),
    items: [],
  }
  const usage = usageSummaryToAcp({ input_tokens: 10, output_tokens: 5 })
  assert.deepEqual(turnStopResult(turnBase, false, usage), {
    response: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
  })
  assert.deepEqual(turnStopResult({ ...turnBase, status: 'interrupted' }, false), {
    response: { stopReason: 'cancelled' },
  })
  const errTurn = turnStopResult({ ...turnBase, status: 'error', error: { code: 'boom', message: 'Boom', retryable: false } }, false)
  assert.ok('error' in errTurn && errTurn.error instanceof RequestError)

  assert.equal(aapErrorToRequestError(new AapError('invalid_argument', 'bad')).code, -32602)
  assert.equal(aapErrorToRequestError(new AapError('not_found', 'missing')).code, -32002)
})
