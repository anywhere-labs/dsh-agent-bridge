import assert from 'node:assert/strict'
import test from 'node:test'
import { bindLayout, readHostTheme, workbenchStyles } from '../../src/panel/workbench-layout.js'
import { bindTabs, workbenchView } from '../../src/panel/workbench-view.js'
import {
  DELEGATED_HIDDEN_ATTR, delegatedUiStyles, isDelegatedHiddenSectionText,
  isDelegatedSignInOptionLabel, syncDelegatedUi,
} from '../../src/workbench/delegated-ui.js'
import { createAvailabilityGuard, scheduleReadySignal } from '../../src/workbench/ready.js'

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
  assert.match(workbenchStyles, /html:not\(\[data-windows-titlebar\]\) \[data-aa-mode\]:has\(\[data-aa-modal\]\) \[data-desktop-topbar-restart\]/u)
  assert.match(workbenchStyles, /\[data-aa-mode\]:has\(\[data-aa-modal\]\) \[data-sidebar-toggle\]/u)
  assert.match(workbenchStyles, /\[data-aa-workbench\] \[data-aa-reconnecting\]/u)
})

test('bindLayout unobserves replaced nav nodes on ResizeObserver and cleans up on dispose', () => {
  const observed = new Set<unknown>()
  const unobserved: unknown[] = []
  const mutationCallbacks: Array<() => void> = []
  const g = globalThis as Record<string, unknown>
  const saved = {
    window: g.window,
    document: g.document,
    location: g.location,
    ResizeObserver: g.ResizeObserver,
    MutationObserver: g.MutationObserver,
    getComputedStyle: g.getComputedStyle,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  }
  const nav1 = { id: 'nav1', getBoundingClientRect: () => ({ bottom: 180 }) }
  const nav2 = { id: 'nav2', getBoundingClientRect: () => ({ bottom: 200 }) }
  let currentNav: unknown = nav1
  const rect = () => ({ top: 0, right: 260, bottom: 800, left: 0 })
  const sidebar = {}
  const column = {
    getBoundingClientRect: rect,
    querySelector: (sel: string) => (sel === 'nav' ? currentNav : sel === '[data-slot="sidebar"]' ? sidebar : null),
  }
  const layout = {
    dataset: {} as Record<string, string>,
    hasAttribute: () => false,
    querySelector: (sel: string) => (sel === '[data-slot="sidebar"]' ? { parentElement: column } : null),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const surface = {
    style: { setProperty: () => {} },
    closest: () => ({ parentElement: layout }),
    getBoundingClientRect: rect,
    toggleAttribute: () => {},
    removeAttribute: () => {},
    hasAttribute: () => false,
  }
  try {
    g.window = { innerWidth: 1280, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} }
    g.document = { body: { hasAttribute: () => false }, documentElement: { dataset: {} } }
    g.location = { origin: 'dsh-app://app' }
    g.getComputedStyle = () => ({ getPropertyValue: () => '' })
    g.requestAnimationFrame = () => 1
    g.cancelAnimationFrame = () => {}
    g.ResizeObserver = class {
      observe(target: unknown) { observed.add(target) }
      unobserve(target: unknown) { observed.delete(target); unobserved.push(target) }
      disconnect() { observed.clear() }
    }
    g.MutationObserver = class {
      constructor(cb: () => void) { mutationCallbacks.push(cb) }
      observe() {}
      disconnect() {}
    }
    const view = workbenchView('dsh-app://app')
    const dispose = bindLayout(surface as unknown as HTMLElement, null, view)
    assert.equal(observed.has(nav1), true)
    currentNav = nav2
    for (const cb of mutationCallbacks) cb()
    assert.equal(observed.has(nav1), false)
    assert.equal(observed.has(nav2), true)
    assert.deepEqual(unobserved, [nav1])
    dispose?.()
    assert.equal(observed.size, 0)
  } finally {
    Object.assign(g, saved)
  }
})

test('bindLayout removes iframe keydown listener even if contentDocument detaches after navigation', () => {
  const g = globalThis as Record<string, unknown>
  const saved = {
    window: g.window,
    document: g.document,
    location: g.location,
    ResizeObserver: g.ResizeObserver,
    MutationObserver: g.MutationObserver,
    getComputedStyle: g.getComputedStyle,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  }
  const frameListeners = new Set<unknown>()
  const frameWin = {
    addEventListener: (_type: string, fn: unknown) => frameListeners.add(fn),
    removeEventListener: (_type: string, fn: unknown) => frameListeners.delete(fn),
    postMessage: () => {},
  }
  const frameDoc: { defaultView: typeof frameWin | null; documentElement: unknown; querySelector: () => null } = {
    defaultView: frameWin,
    documentElement: { classList: { remove: () => {}, add: () => {} }, style: { colorScheme: '', setProperty: () => {} }, dataset: {} },
    querySelector: () => null,
  }
  const rect = () => ({ top: 0, right: 260, bottom: 800, left: 0 })
  const column = { getBoundingClientRect: rect, querySelector: () => null }
  const layout = {
    dataset: {} as Record<string, string>,
    hasAttribute: () => false,
    querySelector: (sel: string) => (sel === '[data-slot="sidebar"]' ? { parentElement: column } : null),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const surface = {
    style: { setProperty: () => {} },
    closest: () => ({ parentElement: layout }),
    getBoundingClientRect: rect,
    toggleAttribute: () => {},
    removeAttribute: () => {},
    hasAttribute: () => false,
  }
  try {
    g.window = { innerWidth: 1280, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} }
    g.document = { body: { hasAttribute: () => false }, documentElement: { dataset: {} } }
    g.location = { origin: 'dsh-app://app' }
    g.getComputedStyle = () => ({ getPropertyValue: () => '' })
    g.requestAnimationFrame = () => 1
    g.cancelAnimationFrame = () => {}
    g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
    g.MutationObserver = class { observe() {} disconnect() {} }
    const view = workbenchView('dsh-app://app')
    const dispose = bindLayout(
      surface as unknown as HTMLElement,
      { contentDocument: frameDoc, contentWindow: frameWin } as unknown as HTMLIFrameElement,
      view,
    )
    assert.equal(frameListeners.size, 1)
    // Simulate iframe navigating from about:blank to AA export: old Document's defaultView becomes null.
    frameDoc.defaultView = null
    dispose?.()
    assert.equal(frameListeners.size, 0)
  } finally {
    Object.assign(g, saved)
  }
})

test('scheduleReadySignal notifies once across visible rAF, stalled rAF, and hidden windows', async () => {
  // 1. Visible + rAF fires first -> emits once, clears fallback timer, late fallback is a no-op.
  let visibleCount = 0
  let cleared = false
  let rafCb: (() => void) | undefined
  scheduleReadySignal(() => { visibleCount++ }, {
    visibilityState: 'visible',
    requestAnimationFrame: cb => { rafCb = cb; return 1 },
    setTimeout: () => 42,
    clearTimeout: () => { cleared = true },
  }, 120)
  assert.ok(rafCb)
  rafCb()
  rafCb()
  assert.equal(visibleCount, 1)
  assert.equal(cleared, true)

  // 2. Visible + rAF stalled (minimized/throttled) -> fallback timer fires once, late rAF ignored.
  let stalledCount = 0
  let stalledRaf: (() => void) | undefined
  await new Promise<void>(resolve => {
    scheduleReadySignal(() => { stalledCount++; resolve() }, {
      visibilityState: 'visible',
      requestAnimationFrame: cb => { stalledRaf = cb; return 1 },
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: timer => clearTimeout(timer),
    }, 15)
  })
  stalledRaf?.()
  assert.equal(stalledCount, 1)

  // 3. Hidden window -> bypasses rAF entirely and notifies via immediate timeout.
  let hiddenCount = 0
  let hiddenRafCalls = 0
  await new Promise<void>(resolve => {
    scheduleReadySignal(() => { hiddenCount++; resolve() }, {
      visibilityState: 'hidden',
      requestAnimationFrame: () => { hiddenRafCalls++; return 1 },
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: timer => clearTimeout(timer),
    }, 120)
  })
  assert.equal(hiddenCount, 1)
  assert.equal(hiddenRafCalls, 0)
})

test('createAvailabilityGuard tolerates transient 503s, fails after threshold or 404, and pauses when inactive', () => {
  const scheduled: Array<() => void> = []
  let retries = 0
  let unavailable = 0
  let active = true
  const guard = createAvailabilityGuard({
    threshold: 3,
    retryDelayMs: 50,
    isActive: () => active,
    onRetry: () => { retries++ },
    onUnavailable: () => { unavailable++ },
    setTimeout: cb => { scheduled.push(cb); return scheduled.length },
    clearTimeout: () => {},
  })

  // 2 transient 503s followed by 200 recovery -> never notifies unavailable.
  guard.recordStatus(503)
  assert.equal(unavailable, 0)
  assert.equal(scheduled.length, 1)
  scheduled.shift()!()
  assert.equal(retries, 1)
  guard.recordStatus(503)
  assert.equal(unavailable, 0)
  guard.recordStatus(200)

  // 3 consecutive 503s -> notifies unavailable on the 3rd.
  guard.recordStatus(503)
  guard.recordStatus(503)
  assert.equal(unavailable, 0)
  guard.recordStatus(503)
  assert.equal(unavailable, 1)

  // 404 fails immediately without waiting for retries.
  guard.reset()
  guard.recordStatus(404)
  assert.equal(unavailable, 2)

  // Inactive frame does not schedule retries.
  guard.reset()
  active = false
  scheduled.length = 0
  guard.recordStatus(503)
  assert.equal(scheduled.length, 0)
})

test('createAvailabilityGuard stops fast retries once unavailable and notifies recovery on 200', () => {
  const scheduled: Array<() => void> = []
  const reasons: string[] = []
  let retries = 0
  let recovered = 0
  const guard = createAvailabilityGuard({
    threshold: 3,
    retryDelayMs: 50,
    onRetry: () => { retries++ },
    onUnavailable: reason => { reasons.push(reason) },
    onRecovered: () => { recovered++ },
    setTimeout: cb => { scheduled.push(cb); return scheduled.length },
    clearTimeout: () => {},
  })

  // Normal 200 before any outage does not fire onRecovered.
  guard.recordStatus(200)
  assert.equal(recovered, 0)

  // First two 503s schedule fast retries; 3rd enters unavailable once without a tight 1s loop.
  guard.recordStatus(503)
  assert.equal(scheduled.length, 1)
  scheduled.shift()!()
  assert.equal(retries, 1)
  guard.recordStatus(503)
  assert.equal(scheduled.length, 1)
  scheduled.shift()!()
  assert.equal(retries, 2)
  guard.recordStatus(503)
  assert.deepEqual(reasons, ['timeout'])
  assert.equal(scheduled.length, 0)

  // Further 503s during outage do not re-emit timeout or schedule fast loops.
  guard.recordStatus(503)
  assert.deepEqual(reasons, ['timeout'])
  assert.equal(scheduled.length, 0)

  // 200 recovery emits onRecovered once; subsequent 200s are silent.
  guard.recordStatus(200)
  guard.recordStatus(200)
  assert.equal(recovered, 1)

  // 404 still fails immediately even after a sustained 503 outage.
  guard.recordStatus(503)
  guard.recordStatus(503)
  guard.recordStatus(503)
  assert.deepEqual(reasons, ['timeout', 'timeout'])
  guard.recordStatus(404)
  assert.deepEqual(reasons, ['timeout', 'timeout', 'not-found'])
})

test('delegatedUi rules hide local-Connector auth controls in attached mode without matching remote devices', () => {
  assert.match(delegatedUiStyles, /html\[data-aa-ownership="attached"\] \[data-sidebar-signin\]/u)
  assert.match(delegatedUiStyles, /html\[data-aa-ownership="attached"\] \[data-sidebar-continue-mobile\]/u)
  assert.match(delegatedUiStyles, /html\[data-aa-ownership="attached"\] \[data-sidebar-device-settings\] ~ \*/u)
  assert.match(delegatedUiStyles, /html\[data-aa-ownership="attached"\] \[data-aa-delegated-hidden\]/u)

  // Local account sign-out, local unbind, and local remote-control toggle match in zh & en.
  assert.equal(isDelegatedHiddenSectionText('退出账号 退出此电脑上的云端账号，本地 Agent 与文件仍可离线使用。'), true)
  assert.equal(isDelegatedHiddenSectionText('Sign out Signs out of your cloud account on this computer. Local agents stay offline.'), true)
  assert.equal(isDelegatedHiddenSectionText('在此设备上登出 将退出这台电脑上的云端账号并回到离线模式。你的本地项目不会受影响。'), true)
  assert.equal(isDelegatedHiddenSectionText('Sign out on this device Signs out of your cloud account on this computer and switches back to offline mode.'), true)
  assert.equal(isDelegatedHiddenSectionText('远程访问 允许远程控制这台电脑'), true)
  assert.equal(isDelegatedHiddenSectionText('Remote Access Allow remote control of this computer'), true)

  // Remote device sign-out/delete uses different copy and must NOT be hidden.
  assert.equal(isDelegatedHiddenSectionText('在此设备上登出 将在此设备上登出账号、清除本地云端凭据，设备将回到离线模式。'), false)
  assert.equal(isDelegatedHiddenSectionText('Sign out on this device Signs out on this device, clears its local cloud credentials, and returns it to offline mode.'), false)

  // Offline command-palette sign-in label matches exact zh/en titles only.
  assert.equal(isDelegatedSignInOptionLabel('登录'), true)
  assert.equal(isDelegatedSignInOptionLabel(' Sign in '), true)
  assert.equal(isDelegatedSignInOptionLabel('扫码登录手机'), false)

  // syncDelegatedUi toggles data-aa-ownership and section/option markers cleanly between attached and managed.
  const makeEl = (text: string, hasButton = true) => {
    const attrs = new Set<string>()
    return {
      textContent: text,
      attrs,
      querySelector: (sel: string) => (sel.includes('button') && hasButton ? {} : sel === 'span' ? { textContent: text } : null),
      setAttribute: (name: string) => attrs.add(name),
      removeAttribute: (name: string) => attrs.delete(name),
      hasAttribute: (name: string) => attrs.has(name),
    }
  }
  const signOutSec = makeEl('退出账号 退出此电脑上的云端账号，本地 Agent 与文件仍可离线使用。', true)
  const remoteSec = makeEl('在此设备上登出 将在此设备上登出账号、清除本地云端凭据，设备将回到离线模式。', true)
  const textOnlySec = makeEl('退出此电脑上的云端账号', false)
  const signInOpt = makeEl('登录', false)
  const otherOpt = makeEl('新建对话', false)
  const all = [signOutSec, remoteSec, textOnlySec, signInOpt, otherOpt]
  const doc = {
    documentElement: { dataset: {} as Record<string, string> },
    querySelectorAll: (sel: string) => {
      if (sel === 'section') return [signOutSec, remoteSec, textOnlySec]
      if (sel === '#command-palette-listbox [role="option"]') return [signInOpt, otherOpt]
      if (sel === `[${DELEGATED_HIDDEN_ATTR}]`) return all.filter(el => el.hasAttribute(DELEGATED_HIDDEN_ATTR))
      return []
    },
  } as unknown as Document

  syncDelegatedUi(doc, true)
  assert.equal(doc.documentElement.dataset.aaOwnership, 'attached')
  assert.equal(signOutSec.hasAttribute(DELEGATED_HIDDEN_ATTR), true)
  assert.equal(remoteSec.hasAttribute(DELEGATED_HIDDEN_ATTR), false)
  assert.equal(textOnlySec.hasAttribute(DELEGATED_HIDDEN_ATTR), false)
  assert.equal(signInOpt.hasAttribute(DELEGATED_HIDDEN_ATTR), true)
  assert.equal(otherOpt.hasAttribute(DELEGATED_HIDDEN_ATTR), false)

  syncDelegatedUi(doc, false)
  assert.equal(doc.documentElement.dataset.aaOwnership, undefined)
  assert.equal(signOutSec.hasAttribute(DELEGATED_HIDDEN_ATTR), false)
  assert.equal(signInOpt.hasAttribute(DELEGATED_HIDDEN_ATTR), false)
})
