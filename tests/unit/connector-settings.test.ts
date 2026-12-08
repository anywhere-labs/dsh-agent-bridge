import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  connectorSettingsPath, DEFAULT_CONNECTOR_SERVER_URL, normalizeServerUrl, parseConnectorSettings, readConnectorSettings,
  writeConnectorSettings,
} from '../../src/connector-settings.js'
import { DEFAULT_CONNECTOR_SETTINGS } from '../../src/management-contract.js'

test('connector-settings defaults when missing and persists normalized values with 0600 mode', async () => {
  assert.equal(DEFAULT_CONNECTOR_SERVER_URL, 'https://v3.agents-anywhere.com/api/control')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-conn-settings-'))
  try {
    assert.deepEqual(await readConnectorSettings(dir), DEFAULT_CONNECTOR_SETTINGS)

    const saved = await writeConnectorSettings(dir, {
      enabled: false,
      serverUrl: ' https://aa.example.com/ ',
      autoUpdate: false,
    })
    assert.deepEqual(saved, { enabled: false, serverUrl: 'https://aa.example.com', autoUpdate: false })
    assert.deepEqual(await readConnectorSettings(dir), saved)

    if (process.platform !== 'win32') {
      assert.equal((await stat(connectorSettingsPath(dir))).mode & 0o777, 0o600)
    }

    assert.equal(normalizeServerUrl(''), '')
    assert.equal(normalizeServerUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('connector-settings rejects malformed payloads and invalid server URLs', async () => {
  assert.throws(() => parseConnectorSettings(null), /Invalid connector settings/u)
  assert.throws(() => parseConnectorSettings({ enabled: 'yes', serverUrl: '' }), /enabled must be a boolean/u)
  assert.throws(() => parseConnectorSettings({ enabled: true, serverUrl: '', autoUpdate: 'no' }), /autoUpdate must be a boolean/u)
  assert.throws(() => parseConnectorSettings({ enabled: true, serverUrl: 'ftp://example.com' }), /http:\/\/ or https:\/\//u)
  assert.throws(() => parseConnectorSettings({ enabled: true, serverUrl: 'not a url' }), /valid http:\/\/ or https:\/\//u)

  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-conn-corrupt-'))
  try {
    await writeFile(connectorSettingsPath(dir), '{bad json')
    await assert.rejects(() => readConnectorSettings(dir), /Cannot read connector settings/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
