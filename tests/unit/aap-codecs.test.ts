import assert from 'node:assert/strict'
import test from 'node:test'
import { dshBlocksToAapParts, formatSearchResultView, localizedText, mapDshToolKindToAap } from '../../src/host/dsh-codecs.js'
import {
  aapDiffsToStandard,
  aapLocationsToStandard,
  aapUsageToTokenCounts,
  clipText,
  displayFileUri,
  formatAapFileRef,
  formatAapSnippet,
  inferMediaType,
  isBase64,
  normalizeAapToolKind,
  renderAapPartsToText,
  safeCodeFence,
  uriLeafName,
} from '../../src/shared/aap-codecs.js'

test('clipText and safeCodeFence format localized truncation and nested backticks cleanly', () => {
  assert.equal(clipText('hello', 10, 'zh'), 'hello')
  assert.equal(clipText('abcdef', 3, 'zh'), 'abc\n…（已截断 3 个字符）')
  assert.equal(clipText('abcdef', 3, 'en'), 'abc\n… (truncated 3 chars)')

  assert.equal(safeCodeFence('const x = 1', 'ts'), '```ts\nconst x = 1\n```')
  assert.equal(safeCodeFence('inline ``` fence', 'md'), '````md\ninline ``` fence\n````')
})

test('renderAapPartsToText supports ACP-style and turn-driver-style formatting options', () => {
  const parts = [
    { type: 'text' as const, text: 'Look at:' },
    { type: 'file_ref' as const, path: '/repo/a.ts', label: 'a.ts', start_line: 10, end_line: 15 },
    { type: 'snippet' as const, text: 'return 1', language: 'ts', source_path: '/repo/a.ts' },
    { type: 'attachment' as const, path: '/tmp/shot.png', name: 'shot.png' },
  ]

  const acpText = renderAapPartsToText(parts)
  assert.match(acpText, /\[a\.ts\]\(\/repo\/a\.ts#L10-L15\)/u)
  assert.match(acpText, /```ts\nreturn 1\n```/u)
  assert.match(acpText, /\[附件 shot\.png\]/u)

  assert.equal(
    formatAapFileRef({ type: 'file_ref', path: '/repo/b.ts', start_line: 7 }, { lineRangeStyle: 'colon', fallbackLabelToBasename: false }),
    '[/repo/b.ts:7](/repo/b.ts)',
  )
  assert.equal(
    formatAapSnippet({ type: 'snippet', text: 'x', language: 'py', source_path: '/repo/x.py' }, { snippetStyle: 'triple-backtick', includeSnippetSourcePath: true }),
    '<!-- /repo/x.py -->\n```py\nx\n```',
  )

  const turnText = renderAapPartsToText(parts, {
    joiner: '',
    lineRangeStyle: 'none',
    fallbackLabelToBasename: false,
    snippetStyle: 'padded-triple-backtick',
    attachmentLabel: part => `[Attachment: ${part.name || part.path}]`,
  })
  assert.equal(
    turnText,
    'Look at:[a.ts](/repo/a.ts)\n```ts\nreturn 1\n```\n[Attachment: shot.png]',
  )
})

test('normalizeAapToolKind, locations, diffs, usage, MIME, base64, and URI helpers behave consistently', () => {
  assert.equal(normalizeAapToolKind('write'), 'edit')
  assert.equal(normalizeAapToolKind('mcp'), 'other')
  assert.equal(normalizeAapToolKind('execute'), 'execute')

  assert.equal(aapLocationsToStandard(undefined), undefined)
  assert.deepEqual(aapLocationsToStandard([{ path: '/a.ts', start_line: 12 }, { path: '/b.ts' }]), [
    { path: '/a.ts', line: 12 },
    { path: '/b.ts' },
  ])

  assert.equal(aapDiffsToStandard([]), undefined)
  assert.deepEqual(aapDiffsToStandard([{ path: '/a.ts', new_text: 'after' }]), [
    { path: '/a.ts', oldText: null, newText: 'after' },
  ])

  assert.equal(aapUsageToTokenCounts(undefined), undefined)
  assert.equal(aapUsageToTokenCounts({ context_used_tokens: 500 }), undefined)
  assert.deepEqual(aapUsageToTokenCounts({ context_used_tokens: 500 }, { fallbackToContextUsed: true }), {
    inputTokens: 500,
    outputTokens: 0,
    totalTokens: 500,
  })
  assert.deepEqual(aapUsageToTokenCounts({ input_tokens: 10, output_tokens: 4 }), {
    inputTokens: 10,
    outputTokens: 4,
    totalTokens: 14,
  })

  assert.equal(inferMediaType('/tmp/pic.JPG'), 'image/jpeg')
  assert.equal(inferMediaType('/tmp/pic.unknown', 'image/webp'), 'image/webp')
  assert.equal(isBase64('SGVsbG8='), true)
  assert.equal(isBase64('not!base64'), false)
  assert.equal(displayFileUri('https://example.com/a'), 'https://example.com/a')
  assert.equal(uriLeafName('file:///tmp/my%20file.txt?raw=1'), 'my file.txt')
})

test('dshBlocksToAapParts and mapDshToolKindToAap support both timeline and proxy conventions', () => {
  const blocks = [
    { type: 'text', text: 'A' },
    { type: 'text', text: 'B' },
    { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'img.png', bytes: 10 } },
  ]

  assert.deepEqual(dshBlocksToAapParts(blocks, {
    coalesceText: true,
    fallbackAttachmentPath: (_kind, att) => `dsh://attachments/s1/${att.attachmentId}`,
  }), [
    { type: 'text', text: 'AB' },
    { type: 'attachment', path: 'dsh://attachments/s1/att-1', media_type: 'image/png', name: 'img.png', size_bytes: 10 },
  ])

  assert.deepEqual(dshBlocksToAapParts(blocks, {
    coalesceText: false,
    onMissingPath: (kind, att) => ({ type: 'text', text: `[${kind}: ${att.name}]` }),
  }), [
    { type: 'text', text: 'A' },
    { type: 'text', text: 'B' },
    { type: 'text', text: '[image: img.png]' },
  ])

  assert.equal(mapDshToolKindToAap('mcp__git__status', undefined), 'mcp')
  assert.equal(mapDshToolKindToAap('bash', { card: 'terminal', title: 'bash' }), 'execute')
  assert.equal(mapDshToolKindToAap('write_file', undefined), 'write')
})

test('formatSearchResultView and localizedText format DSH search cards and localized strings consistently', () => {
  assert.equal(formatSearchResultView({
    card: 'search',
    shape: 'paths',
    paths: ['src/a.ts', 'src/b.ts'],
    total: 5,
    truncated: true,
    query: 'foo',
  } as never), 'src/a.ts\nsrc/b.ts\n…（共 5 项，只列出一部分）')

  assert.equal(formatSearchResultView({
    card: 'search',
    shape: 'paths',
    paths: [],
    total: 0,
    truncated: false,
    query: 'foo',
  } as never), '')

  assert.equal(localizedText({ 'zh-CN': '允许？', en: 'Allow?' }), '允许？')
  assert.equal(localizedText({ en: 'Allow?' }), 'Allow?')
  assert.equal(localizedText(null), undefined)
})
