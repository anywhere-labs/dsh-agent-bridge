import assert from 'node:assert/strict'
import test from 'node:test'
import { RuntimeLogStore } from '../../src/logs/runtime-logs.js'
import { resolveLogsDirectoryTarget } from '../../src/management.js'
import { canOpenFolders, openFolderCommand } from '../../src/open-folder.js'

test('canOpenFolders checks platform and display environment on Linux', () => {
  assert.equal(canOpenFolders('darwin', {}), true)
  assert.equal(canOpenFolders('win32', {}), true)
  assert.equal(canOpenFolders('linux', {}), false)
  assert.equal(canOpenFolders('linux', { DISPLAY: ':0' }), true)
  assert.equal(canOpenFolders('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true)
})

test('openFolderCommand selects the native file-manager command per platform', () => {
  assert.deepEqual(openFolderCommand('/tmp/logs', 'darwin'), {
    command: '/usr/bin/open',
    args: ['/tmp/logs'],
    detached: false,
  })
  assert.deepEqual(openFolderCommand('C:\\logs', 'win32'), {
    command: 'explorer.exe',
    args: ['C:\\logs'],
    detached: true,
  })
  assert.deepEqual(openFolderCommand('/tmp/logs', 'linux'), {
    command: 'xdg-open',
    args: ['/tmp/logs'],
    detached: false,
  })
})

test('resolveLogsDirectoryTarget resolves only Host-owned directories and rejects invalid targets', () => {
  const withConnector = {
    runtimeLogs: new RuntimeLogStore({ logsDir: '/home/bridge/logs', connectorLogsDir: '/home/connector/logs' }),
    bootstrapLogsDir: '/home/bootstrap/logs',
  }
  assert.equal(resolveLogsDirectoryTarget(undefined, '/home/acp', withConnector), '/home/bridge/logs')
  assert.equal(resolveLogsDirectoryTarget('bridge', '/home/acp', withConnector), '/home/bridge/logs')
  assert.equal(resolveLogsDirectoryTarget('connector', '/home/acp', withConnector), '/home/connector/logs')
  assert.equal(resolveLogsDirectoryTarget('bootstrap', '/home/acp', withConnector), '/home/bootstrap/logs')

  const withoutConnector = {
    runtimeLogs: new RuntimeLogStore({ logsDir: '/home/bridge/logs' }),
    bootstrapLogsDir: '/home/bootstrap/logs',
  }
  assert.throws(() => resolveLogsDirectoryTarget('connector', '/home/acp', withoutConnector), /不可用/u)
  assert.equal(resolveLogsDirectoryTarget('bridge', '/home/acp'), '/home/acp/logs')
  assert.equal(resolveLogsDirectoryTarget('bootstrap', '/home/acp'), '/home/acp/logs')

  for (const invalid of ['/etc/passwd', '../logs', 123, null, '']) {
    assert.throws(() => resolveLogsDirectoryTarget(invalid, '/home/acp', withConnector), /无效/u)
  }
})
