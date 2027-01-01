import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { BrandWordmark } from '@deepseek-ai/dsh-client-ui-primitives'
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { bindLayout, workbenchStyles } from './workbench-layout.js'
import { AaWordmark, registerSidebar } from './workbench-sidebar.js'
import { workbenchView, type View } from './workbench-view.js'
import { WORKBENCH } from '../workbench/paths.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.brand.name': { kind: 'single'; scope: 'root' }
    'shell.overlay': { kind: 'list'; scope: 'root' }
  }
}

type Props = PropsLocale<'agent-bridge'> & { view: View }

// The brand slot is inside an aria-hidden wrapper and sometimes a native button.
// Insert a sibling so the shortcut gets its own focus and no-drag region on every platform.
function mountSwitch(host: HTMLElement, view: View, zh: boolean) {
  const button = document.createElement('button')
  button.type = 'button'
  button.dataset.aaQuickSwitch = ''
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', 'M3 7h18m-4-4 4 4-4 4M21 17H3m4-4-4 4 4 4')
  svg.append(path)
  button.append(svg)
  const wasInert = host.inert
  const sync = () => {
    const { active } = view.get()
    // Non-macOS DSH renders its wordmark as a New Session button.
    host.inert = wasInert || active
    const destination = active ? 'DeepSeek Harness' : 'Agents Anywhere'
    button.title = (zh ? '切换到 ' : 'Switch to ') + destination
    button.setAttribute('aria-label', button.title)
  }
  sync()
  const unsubscribe = view.subscribe(sync)
  button.onclick = () => {
    // Release the native drawer's focus trap before handing control to AA's drawer.
    const drawer = host.closest('[data-sidebar-drawer]:not([data-sidebar-collapsed])')
    drawer?.querySelector<HTMLElement>('[data-sidebar-toggle]')?.click()
    view.set(!view.get().active)
  }
  host.after(button)
  return () => {
    unsubscribe()
    host.inert = wasInert
    button.remove()
  }
}

function Title({ view, t }: Props) {
  const { active } = useSyncExternalStore(view.subscribe, view.get, view.get)
  const marker = useRef<HTMLSpanElement>(null)
  const zh = t('language') === 'zh'
  useLayoutEffect(() => {
    const host = marker.current?.closest('[aria-hidden="true"]')?.parentElement
    if (!host) return
    host.dataset.aaSwitch = ''
    const unmount = mountSwitch(host, view, zh)
    return () => {
      unmount()
      delete host.dataset.aaSwitch
    }
  }, [view, zh])
  return <span ref={marker} style={{ display: 'inline-flex', alignItems: 'center', minWidth: 0 }}>
    {active ? <AaWordmark /> : <BrandWordmark includeMark={false} />}
  </span>
}

function Workbench({ view, t }: Props) {
  const { active } = useSyncExternalStore(view.subscribe, view.get, view.get)
  const activeRef = useRef(active)
  activeRef.current = active
  const surface = useRef<HTMLDivElement>(null)
  const [loaded, setLoaded] = useState(0)
  const frame = useRef<HTMLIFrameElement>(null)
  const [phase, setPhase] = useState<'idle' | 'loading' | 'ready' | 'failed' | 'missing'>('idle')
  const [reconnecting, setReconnecting] = useState(false)
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const zh = t('language') === 'zh'
  useLayoutEffect(() => {
    if (!active || !surface.current) return
    if (phase === 'idle') setPhase('loading')
    view.bind(frame.current?.contentWindow ?? null)
    frame.current?.focus()
    const dispose = bindLayout(surface.current, frame.current, view)
    return () => { view.bind(null); dispose?.() }
  }, [active, phase, loaded, view])
  useLayoutEffect(() => {
    const receive = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== location.origin) return
      if (event.data?.type === 'agent-bridge:sidebar') view.sidebar(event.data)
      if (event.data === 'agent-bridge:back') view.set(false)
      if (event.data === 'agent-bridge:ready') { setPhase('ready'); setReconnecting(false) }
      if (event.data === 'agent-bridge:reconnecting' && activeRef.current && phaseRef.current === 'ready') setReconnecting(true)
      if (event.data === 'agent-bridge:recovered') setReconnecting(false)
      // Missing Host routes, server changes, and initial-boot failures fail fast; post-load 503s use reconnecting.
      if (event.data === 'agent-bridge:unavailable' && activeRef.current) { setReconnecting(false); setPhase('failed') }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [view])
  useLayoutEffect(() => {
    if (!active || phase !== 'ready') setReconnecting(false)
    if (phase === 'failed' || phase === 'missing') view.sidebar({ nav: [] })
  }, [active, phase, view])
  useLayoutEffect(() => {
    if (phase !== 'ready') return
    frame.current?.contentWindow?.postMessage({ type: 'agent-bridge:active', active }, location.origin)
  }, [active, phase, loaded])
  useLayoutEffect(() => {
    if (phase !== 'loading') return
    const timer = setTimeout(() => setPhase('failed'), 15000)
    return () => clearTimeout(timer)
  }, [phase])
  return <div data-aa-workbench="" data-aa-phase={phase} ref={surface} hidden={!active} aria-label="Agents Anywhere">
    {phase === 'loading' || phase === 'ready'
      ? <iframe ref={frame} src={WORKBENCH} title="Agents Anywhere" allow="clipboard-write"
        onLoad={event => {
          // A full navigation to a missing export also fires load, with no AA script to notify the parent.
          setLoaded(count => count + 1)
          const doc = event.currentTarget.contentDocument
          if (doc?.URL !== 'about:blank' && !doc?.querySelector('script[data-server]')) setPhase('missing')
        }}
        sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox" />
      : null}
    {phase === 'ready' && reconnecting && <div data-aa-reconnecting="" role="status" aria-live="polite">
      <span>{zh ? '正在重连 AA Connector…' : 'Reconnecting to AA Connector…'}</span>
      <button type="button" onClick={() => frame.current?.contentWindow?.postMessage({ type: 'agent-bridge:retry' }, location.origin)}>
        {t('common.retry')}
      </button>
      <button type="button" onClick={() => view.set(false)}>{zh ? '返回 DSH' : 'Back to DSH'}</button>
    </div>}
    {phase === 'loading' && <div data-aa-loading="" role="status" aria-live="polite">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
      </svg>
      <span>{zh ? '加载中…' : 'Loading…'}</span>
    </div>}
    {(phase === 'failed' || phase === 'missing') && <div role="alert">
      <p>{phase === 'missing'
        ? (zh ? 'AA 页面加载失败。可以重新打开工作台，或返回 DSH。' : 'The AA page failed to load. Reopen the workbench or return to DSH.')
        : (zh ? '无法连接 AA。请检查插件中的 Connector 是否已启用并就绪。' : 'Check that the plugin’s Connector is enabled and ready.')}</p>
      <div>
        <button type="button" onClick={() => view.set(false)}>{zh ? '返回 DSH' : 'Back to DSH'}</button>
        <button type="button" onClick={() => setPhase('loading')}>{t('common.retry')}</button>
      </div>
    </div>}
  </div>
}

export function registerWorkbench(ctx: Context) {
  const view = workbenchView(location.origin)
  registerSidebar(ctx, view)
  const inject = () => ({ view })
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
    name: 'sidebar.brand.name', priority: -10, locale: 'agent-bridge', inject,
  }, Title))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'agent-bridge-workbench', locale: 'agent-bridge', inject,
  }, Workbench))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = workbenchStyles
    document.head.append(style)
    return () => style.remove()
  }, 'AA workbench')
}
