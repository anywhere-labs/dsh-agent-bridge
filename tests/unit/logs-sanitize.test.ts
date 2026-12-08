import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyStartupFailure, errorDetails, redactFields, sanitizeLogLine, startupFailureDiagnostic,
} from '../../src/logs/sanitize.js'

test('sanitizeLogLine strips VT controls, explicit secrets, tokens, URL creds, and auth headers without mangling prose', () => {
  const input = [
    '\x1b[31merror:\x1b[0m',
    'secret=my-super-secret',
    'Authorization: Bearer tok_bearer_123',
    'https://alice:hunter2@example.test/?access_token=qtok_999&ok=1',
    'mt_abcDEF.123_456',
    'mtun_xyz789',
    '--token cli_secret_val',
    'device token refreshed cleanly',
  ].join(' | ')
  const clean = sanitizeLogLine(input, ['my-super-secret'])
  assert.doesNotMatch(clean, /\x1b/u)
  assert.doesNotMatch(clean, /my-super-secret|tok_bearer_123|alice:hunter2|qtok_999|mt_abcDEF|mtun_xyz789|cli_secret_val/u)
  assert.match(clean, /\[REDACTED\]/u)
  assert.match(clean, /device token refreshed cleanly/u)
  assert.match(clean, /ok=1/u)
})

test('redactFields masks sensitive keys, circular refs, and string secret values', () => {
  const cyclic: Record<string, unknown> = { ok: 'hello', apiKey: 'raw-key', nested: { bearerToken: 'secret-1' } }
  cyclic.self = cyclic
  const redacted = redactFields(cyclic, ['secret-1']) as Record<string, unknown>
  assert.equal(redacted.ok, 'hello')
  assert.equal(redacted.apiKey, '[REDACTED]')
  assert.equal((redacted.nested as Record<string, unknown>).bearerToken, '[REDACTED]')
  assert.equal(redacted.self, '[Circular]')
})

test('errorDetails and startupFailureDiagnostic never leak raw exception messages', () => {
  const inner = Object.assign(new Error('PRIVATE_INNER_TOKEN_abc'), { code: 'EACCES' })
  const outer = new Error('PRIVATE_OUTER_PROMPT_xyz', { cause: inner })
  const details = errorDetails(outer)
  assert.equal(details.errorType, 'Error')
  assert.ok(Array.isArray(details.stack))
  assert.equal((details.cause as Record<string, unknown>).errorCode, 'EACCES')
  assert.doesNotMatch(JSON.stringify(details), /PRIVATE_/)

  const diag = startupFailureDiagnostic(outer, 'bridge', 'bridge.start_failed')
  assert.equal(diag.source, 'bridge')
  assert.equal(diag.event, 'bridge.start_failed')
  assert.doesNotMatch(JSON.stringify(diag), /PRIVATE_/)
  assert.deepEqual(classifyStartupFailure(Object.assign(new Error('busy'), { code: 'EADDRINUSE' }), 'bridge'), {
    code: 'BRIDGE_IN_USE',
    message: '本机连接被占用，无法启动。',
  })
})
