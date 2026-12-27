import assert from 'node:assert/strict'
import test from 'node:test'
import { bindTabs, workbenchView } from '../../src/panel/workbench-view.js'

test('AA sidebar registers available panels only while active and releases them on disposal', () => {
  const view = workbenchView('dsh-app://app')
  const changes: string[] = []
  const dispose = bindTabs(view, (id, label, order) => {
    changes.push(`+${order} ${id} ${label}`)
    return () => { changes.push('-' + id) }
  })
  const mobile = { id: 'mobile', label: '手机连接' }
  const drive = { id: 'drive', label: '云盘' }
  view.sidebar({ nav: [mobile, null, drive, drive, { id: 'other', label: 'other' }] })
  assert.equal(changes.length, 0)
  view.set(true)
  assert.deepEqual(changes.splice(0), ['+1 drive 云盘', '+2 mobile 手机连接'])
  view.sidebar({ nav: [mobile, { ...drive, selected: true, badge: '2' }] })
  assert.equal(changes.length, 0)
  assert.deepEqual(view.get().nav[0], { ...drive, selected: true, badge: '2' })
  view.sidebar({ nav: [{ ...drive, label: 'Drive' }] })
  assert.deepEqual(changes.splice(0), ['-drive', '+1 drive Drive', '-mobile'])
  view.set(false)
  assert.deepEqual(changes.splice(0), ['-drive'])
  view.set(true)
  dispose()
  view.set(false)
  view.set(true)
  assert.deepEqual(changes, ['+1 drive Drive', '-drive'])
})

test('only the active, attached AA frame receives sidebar actions at the DSH origin', () => {
  const calls: unknown[] = []
  const view = workbenchView('dsh-app://app')
  view.bind({
    postMessage(message: unknown, origin: string) { calls.push([message, origin]) },
    focus() { calls.push('focus') },
  } as Window)
  view.run('search')
  view.set(true)
  view.run('new')
  view.set(false)
  view.run('mobile')
  view.bind(null)
  view.set(true)
  view.run('new')
  assert.deepEqual(calls, [[{ type: 'agent-bridge:action', action: 'new' }, 'dsh-app://app'], 'focus'])
})
