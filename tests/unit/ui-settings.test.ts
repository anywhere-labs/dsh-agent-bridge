import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_STARTUP, DEFAULT_UI_SETTINGS } from '../../src/management-contract.js'
import {
  hasCustomAutoStartOverrides, resolveActiveTab, visibleTabsForMode,
} from '../../src/panel/panel-mode.js'
import { parseUiSettings, readUiSettings, writeUiSettings } from '../../src/ui-settings.js'

test('ui-settings defaults missing file to simple mode, validates modes, migrates legacy developer, and persists safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-ui-settings-'))
  try {
    assert.deepEqual(await readUiSettings(dir), { ...DEFAULT_UI_SETTINGS })
    assert.equal(DEFAULT_UI_SETTINGS.mode, 'simple')

    assert.deepEqual(parseUiSettings({}, { mode: 'detailed' }), { mode: 'detailed' })
    assert.deepEqual(parseUiSettings({ mode: 'simple' }, { mode: 'detailed' }), { mode: 'simple' })
    assert.deepEqual(parseUiSettings({ mode: 'developer' }), { mode: 'detailed' })
    assert.throws(() => parseUiSettings({ mode: 'advanced' }), /mode must be simple or detailed/u)
    assert.throws(() => parseUiSettings(['bad']), /Invalid UI settings/u)

    const updated = await writeUiSettings(dir, { mode: 'detailed' })
    assert.deepEqual(updated, { mode: 'detailed' })
    assert.deepEqual(await readUiSettings(dir), { mode: 'detailed' })
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'ui-settings.json'), 'utf8')), { mode: 'detailed' })

    await writeFile(join(dir, 'ui-settings.json'), JSON.stringify({ mode: 'developer' }))
    assert.deepEqual(await readUiSettings(dir), { mode: 'detailed' })

    const backToSimple = await writeUiSettings(dir, { mode: 'simple' })
    assert.deepEqual(backToSimple, { mode: 'simple' })

    await writeFile(join(dir, 'ui-settings.json'), '{not-json')
    await assert.rejects(readUiSettings(dir), /Cannot read UI mode settings/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('panel-mode resolves visible tabs with orches flag, fallback active tab across mode switches, and custom autostart overrides', () => {
  assert.deepEqual(visibleTabsForMode('simple'), ['overview', 'settings'])
  assert.deepEqual(visibleTabsForMode('simple', false), ['overview', 'settings'])
  assert.deepEqual(visibleTabsForMode('simple', true), ['overview', 'settings', 'orches'])
  assert.deepEqual(visibleTabsForMode('detailed'), ['connections', 'autostart', 'settings', 'logs'])
  assert.deepEqual(visibleTabsForMode('detailed', false), ['connections', 'autostart', 'settings', 'logs'])
  assert.deepEqual(visibleTabsForMode('detailed', true), ['connections', 'autostart', 'settings', 'orches', 'logs'])

  assert.equal(resolveActiveTab('simple', 'overview'), 'overview')
  assert.equal(resolveActiveTab('simple', 'settings'), 'settings')
  assert.equal(resolveActiveTab('simple', 'orches', false), 'overview')
  assert.equal(resolveActiveTab('simple', 'orches', true), 'orches')
  assert.equal(resolveActiveTab('simple', 'logs'), 'overview')
  assert.equal(resolveActiveTab('detailed', 'overview'), 'connections')
  assert.equal(resolveActiveTab('detailed', 'settings'), 'settings')
  assert.equal(resolveActiveTab('detailed', 'orches', false), 'connections')
  assert.equal(resolveActiveTab('detailed', 'orches', true), 'orches')

  const appId = 'a'.repeat(24)
  assert.equal(hasCustomAutoStartOverrides(DEFAULT_STARTUP, appId), false)
  assert.equal(hasCustomAutoStartOverrides({ ...DEFAULT_STARTUP, timeoutSeconds: 45 }, appId), true)
  assert.equal(hasCustomAutoStartOverrides({
    ...DEFAULT_STARTUP,
    cliWeb: { [appId]: { command: 'dsh --profile work --no-open' } },
  }, appId), true)
  assert.equal(hasCustomAutoStartOverrides({
    ...DEFAULT_STARTUP,
    applications: { [appId]: { mode: 'cli', profile: 'web', dshHome: '/tmp/dsh' } },
  }, appId), true)
  assert.equal(hasCustomAutoStartOverrides({
    ...DEFAULT_STARTUP,
    cliWeb: { ['b'.repeat(24)]: { port: 8080 } },
  }, appId), false)
})
