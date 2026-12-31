import assert from 'node:assert/strict'
import test from 'node:test'
import { readHostTheme, workbenchStyles } from '../../src/panel/workbench-layout.js'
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

test('readHostTheme resolves DSH body[data-ds-dark-theme] and html[data-ds-theme] cleanly', () => {
  const makeDoc = (bodyDark: boolean, dsTheme?: string) => ({
    body: { hasAttribute: (name: string) => name === 'data-ds-dark-theme' && bodyDark } as unknown as HTMLElement,
    documentElement: { dataset: dsTheme ? { dsTheme } : {} } as unknown as HTMLElement,
  })
  assert.equal(readHostTheme(makeDoc(false)), 'light')
  assert.equal(readHostTheme(makeDoc(true)), 'dark')
  assert.equal(readHostTheme(makeDoc(false, 'dark')), 'dark')
  assert.equal(readHostTheme(makeDoc(false, 'light')), 'light')
})

test('clearing sidebar nav on workbench failure unregisters all AA panel slots', () => {
  const view = workbenchView('dsh-app://app')
  const active = new Set<string>()
  const dispose = bindTabs(view, id => {
    active.add(id)
    return () => { active.delete(id) }
  })
  view.set(true)
  view.sidebar({ nav: [{ id: 'orches', label: 'Orches' }, { id: 'mobile', label: '手机连接' }] })
  assert.deepEqual([...active], ['orches', 'mobile'])
  view.sidebar({ nav: [] })
  assert.deepEqual([...active], [])
  dispose()
})

test('workbenchStyles isolates collapsed rail, hides collapsed footer action, and styles loading phase', () => {
  assert.match(workbenchStyles, /\[data-aa-mode=collapsed\] \[data-aa-workbench\]\s*\{\s*left:var\(--aa-width\)\s*\}/u)
  assert.match(workbenchStyles, /html body \[data-aa-mode\] \[data-slot="sidebar"\] \[data-slot="sidebar\.footer\.action"\]/u)
  assert.match(workbenchStyles, /\[data-aa-workbench\]\[data-aa-phase=loading\] iframe\s*\{\s*opacity:0/u)
})
