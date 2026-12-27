import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { BrandWordmark, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { WORKBENCH } from '../workbench/paths.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.brand.name': { kind: 'single'; scope: 'root' }
    'shell.overlay': { kind: 'list'; scope: 'root' }
  }
}

function visibility() {
  let active = false
  const listeners = new Set<() => void>()
  return {
    get: () => active,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(value: boolean) {
      active = value
      for (const listener of listeners) listener()
    },
  }
}

type Props = PropsLocale<'agent-bridge'> & { view: ReturnType<typeof visibility> }

function Title({ view, t }: Props) {
  const [open, setOpen] = useState(false)
  const marker = useRef<HTMLSpanElement>(null)
  const trigger = useRef<HTMLElement>(null)
  const label = t('language') === 'zh' ? '切换工作台' : 'Switch workspace'
  // SidebarRoot wraps mark and name together in a button (a draggable span on macOS).
  // Retain that single trigger and restore its native action on disposal.
  useLayoutEffect(() => {
    const host = marker.current?.closest('[aria-hidden="true"]')?.parentElement
    if (!host) return
    trigger.current = host
    const attrs = ['role', 'aria-label', 'aria-haspopup', 'aria-keyshortcuts', 'aria-expanded', 'tabindex']
    const original = new Map(attrs.map(name => [name, host.getAttribute(name)]))
    host.dataset.aaSwitch = ''
    host.setAttribute('role', 'button')
    host.setAttribute('aria-label', label)
    host.setAttribute('aria-haspopup', 'menu')
    host.removeAttribute('aria-keyshortcuts')
    host.tabIndex = 0
    const toggle = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      setOpen(current => !current)
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') toggle(event)
    }
    host.addEventListener('click', toggle, true)
    host.addEventListener('keydown', keydown)
    return () => {
      host.removeEventListener('click', toggle, true)
      host.removeEventListener('keydown', keydown)
      delete host.dataset.aaSwitch
      for (const [name, value] of original) {
        if (value === null) host.removeAttribute(name)
        else host.setAttribute(name, value)
      }
      trigger.current = null
    }
  }, [label])
  useLayoutEffect(() => trigger.current?.setAttribute('aria-expanded', String(open)), [open, label])
  return <Menu open={open} onClose={() => setOpen(false)} selectedId="dsh" portal align="start"
    returnFocus={() => trigger.current} isExternalTrigger={node => !!trigger.current?.contains(node)}
    items={[{ id: 'dsh', label: 'DeepSeek Harness' }, { id: 'aa', label: 'Agents Anywhere' }]}
    onSelect={id => { setOpen(false); if (id === 'aa') view.set(true) }}
    anchor={<span ref={marker} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
      <BrandWordmark includeMark={false} />
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </span>} />
}

function Workbench({ view, t }: Props) {
  const active = useSyncExternalStore(view.subscribe, view.get, view.get)
  const dialog = useRef<HTMLDialogElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [phase, setPhase] = useState<'idle' | 'loading' | 'ready' | 'failed' | 'missing'>('idle')
  const zh = t('language') === 'zh'
  useLayoutEffect(() => {
    if (active) {
      if (phase === 'idle') setPhase('loading')
      dialog.current?.showModal()
      frame.current?.focus()
    } else dialog.current?.close()
  }, [active, phase])
  useLayoutEffect(() => {
    const receive = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== location.origin) return
      if (event.data === 'agent-bridge:back') view.set(false)
      if (event.data === 'agent-bridge:ready') setPhase('ready')
      if (event.data === 'agent-bridge:unavailable') setPhase('failed')
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [view])
  useLayoutEffect(() => {
    if (phase !== 'loading') return
    const timer = setTimeout(() => setPhase('failed'), 15000)
    return () => clearTimeout(timer)
  }, [phase])
  return <dialog data-aa-workbench="" ref={dialog} aria-label="Agents Anywhere"
    onCancel={event => { event.preventDefault(); view.set(false) }}>
    {phase === 'loading' || phase === 'ready'
      ? <iframe ref={frame} src={WORKBENCH} title="Agents Anywhere" allow="clipboard-write"
        onLoad={event => {
          // A full navigation to a missing export also fires load, with no AA script to notify the parent.
          const doc = event.currentTarget.contentDocument
          if (doc?.URL !== 'about:blank' && !doc?.querySelector('script[data-server]')) setPhase('missing')
        }}
        sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox" />
      : null}
    {(phase === 'failed' || phase === 'missing') && <div role="alert">
      <p>{phase === 'missing'
        ? (zh ? 'AA 页面加载失败。可以重新打开工作台，或返回 DSH。' : 'The AA page failed to load. Reopen the workbench or return to DSH.')
        : (zh ? '无法连接 AA。请检查插件中的 Connector 是否已启用并就绪。' : 'Check that the plugin’s Connector is enabled and ready.')}</p>
      <button onClick={() => view.set(false)}>{zh ? '返回 DSH' : 'Back to DSH'}</button>
      <button onClick={() => setPhase('loading')}>{t('common.retry')}</button>
    </div>}
  </dialog>
}

export function registerWorkbench(ctx: Context) {
  const view = visibility()
  const inject = () => ({ view })
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
    name: 'sidebar.brand.name', priority: -10, locale: 'agent-bridge', inject,
  }, Title))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'agent-bridge-workbench', locale: 'agent-bridge', inject,
  }, Workbench))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = `
      [data-aa-switch] { app-region:no-drag!important; cursor:pointer!important }
      [data-aa-switch]:focus-visible { outline:2px solid currentColor; border-radius:6px }
      dialog[data-aa-workbench] { position:fixed; inset:var(--dsh-frame-chrome-top,0px) 0 0; padding:0; margin:0;
        border:0; width:100%; height:calc(100% - var(--dsh-frame-chrome-top,0px)); max-width:none; max-height:none;
        background:var(--dsw-alias-bg-base,Canvas); color:var(--dsw-alias-label-primary,CanvasText) }
      /* Electron hit-tests the top document even through a modal iframe.
         Only the empty top edge can drag while AA owns the window. */
      html:has(dialog[data-aa-workbench][open]) [data-window-drag] { -webkit-app-region:initial!important }
      [data-aa-workbench] iframe { display:block; width:100%; height:100%; border:0; -webkit-app-region:no-drag }
      dialog[data-aa-workbench][open]::after { content:""; position:absolute; inset:0 0 auto; height:8px;
        pointer-events:none; -webkit-app-region:drag }
      [data-aa-workbench] [role=alert] { position:absolute; inset:40% 0 auto; text-align:center; font-size:14px }
      [data-aa-workbench] button { margin:12px 4px; padding:7px 14px; border-radius:7px; cursor:pointer; background:var(--dsw-alias-interactive-bg-hover) }
    `
    document.head.append(style)
    return () => style.remove()
  }, 'AA workbench')
}
