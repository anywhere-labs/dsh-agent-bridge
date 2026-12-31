import type { Context } from '@deepseek-ai/cordis'
import type { ReactNode } from 'react'
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { bindTabs, type Tab, type View } from './workbench-view.js'
import { AGENTS_ANYWHERE_WORDMARK } from '../../vendor/workbench/wordmark.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.brand.mark': { kind: 'single'; scope: 'root'; owner: { size?: number } }
    'sidebar.session.action': { kind: 'hoc'; scope: 'root'; owner: { wide: boolean } }
  }
}

export function AaMark({ size = 24 }: { size?: number }) {
  return <svg aria-label="Agents Anywhere" viewBox="0 0 64 64" width={size} height={size} fill="currentColor">
    <path d="M13.5 14 L28.5 28 L13.5 42" fill="none" stroke="currentColor" strokeWidth="9.5" strokeLinecap="round" strokeLinejoin="round" />
    <rect x="24" y="47" width="30" height="7" rx="2.5" />
  </svg>
}

export function AaWordmark() {
  const { advance, top, path } = AGENTS_ANYWHERE_WORDMARK
  return <svg aria-label="Agents Anywhere" viewBox={`0 ${-top} ${advance} ${top}`}
    width="146" height="17" overflow="visible" fill="currentColor"><path d={path} /></svg>
}

/** The original New Session button keeps its sizing, icon, label, hover and keyboard focus. */
function NewSession({ view, children }: { view: View; children: ReactNode }) {
  const { active } = useSyncExternalStore(view.subscribe, view.get, view.get)
  if (!active) return children
  return <span style={{ display: 'contents' }} onClickCapture={event => {
    event.preventDefault()
    event.stopPropagation()
    view.run('new')
  }}>{children}</span>
}

function PanelIcon({ view, tab, size }: { view: View; tab: Tab; size: number }) {
  const ref = useRef<SVGSVGElement>(null)
  const { nav } = useSyncExternalStore(view.subscribe, view.get, view.get)
  const row = nav.find(r => r.id === tab)
  // DSH owns the actual row. Keep navigation inside AA so DSH's active panel and draft survive.
  useLayoutEffect(() => {
    const button = ref.current?.closest('button')
    if (!button) return
    const go = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      view.run(tab)
    }
    button.addEventListener('click', go, true)
    return () => button.removeEventListener('click', go, true)
  }, [view, tab])
  useLayoutEffect(() => {
    const button = ref.current?.closest('button')
    if (!button) return
    if (row?.selected) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
    if (row?.badge) button.dataset.aaBadge = row.badge
    else delete button.dataset.aaBadge
  }, [row])
  return <svg ref={ref} data-aa-tab={tab} width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    {tab === 'orches' && <>
      <path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5M12 8a4 4 0 1 0 4 4" />
      <circle cx="19" cy="5" r="2" fill="currentColor" stroke="none" />
    </>}
    {tab === 'drive' && <path d="M6.5 19A4.5 4.5 0 0 1 6 10a6.5 6.5 0 0 1 12.8.5A4.3 4.3 0 0 1 18 19Z" />}
    {tab === 'mobile' && <><rect x="5.5" y="2" width="13" height="20" rx="2.5" /><path d="M11 18.5h2" /></>}
  </svg>
}

export function registerSidebar(ctx: Context, view: View) {
  ctx.slots.inject('sidebar.brand.mark', () => {
    let remove: (() => void) | undefined
    const sync = () => {
      const { active } = view.get()
      if (active && !remove) {
        remove = ctx.slots.register({ name: 'sidebar.brand.mark', priority: -10 }, AaMark)
      } else if (!active && remove) {
        remove()
        remove = undefined
      }
    }
    sync()
    const off = view.subscribe(sync)
    return () => { off(); remove?.() }
  })
  ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
    name: 'sidebar.session.action', id: 'agent-bridge-new', inject: () => ({ view }),
  }, NewSession))
  ctx.slots.inject('sidebar.panellist', () => bindTabs(view, (tab, label, order) => ctx.slots.register({
    name: 'sidebar.panellist', id: 'agent-bridge-' + tab, order, label: () => label,
    inject: () => ({ view, tab }),
  }, PanelIcon)))
}
