/**
 * Agent Bridge entries beyond the Plugins detail page: an entry in the left sidebar that opens the page in the main
 * column, and a Conversation View tab that renders the same panel beside any session without leaving it.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ComponentType } from 'react'
import {
  BRIDGE_PANEL_ID, BRIDGE_VIEW_ID, registerBridgeEntrySlots, type BridgeEntryFace,
} from './entry-registry.js'
import type {} from './i18n-context.js'
import { Panel } from './panel.js'
import type { BridgePlacement } from './placement.js'
import { RemoteControlEntry } from './remote-entry.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'main': { kind: 'keyed'; scope: 'root' }
    'sidebar.panellist': { kind: 'list'; scope: 'root'; owner: { size: number; active: boolean } }
    'sidebar.footer.action': { kind: 'list'; scope: 'root'; owner: { wide: boolean } }
    'conversation.view': { kind: 'list'; scope: 'session' }
  }
}

export { BRIDGE_PANEL_ID, BRIDGE_VIEW_ID }

/** Monochrome `currentColor` bridge silhouette matching DSH's left-sidebar regular (1px) stroke weight. */
export function AgentBridgeGlyph({ size }: { size: number; active: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="3.5" width="5" height="9" rx="1.5" stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      <rect x="9.5" y="3.5" width="5" height="9" rx="1.5" stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      <path d="M6.5 6.5H9.5M6.5 9.5H9.5" stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function AgentBridgePage({ t, placement }: PropsLocale<'agent-bridge'> & BridgeEntryFace) {
  return (
    <div className="aaBridgeStandalone">
      <div className="aaBridgeStandaloneScroll">
        <Panel t={t} language={t('language')} frame="page" placement={placement} />
      </div>
    </div>
  )
}

function AgentBridgeView({ t, placement }: PropsLocale<'agent-bridge'> & BridgeEntryFace) {
  return (
    <div className="aaBridgeStandalone">
      <div className="aaBridgeStandaloneScroll">
        <Panel t={t} language={t('language')} frame="view" placement={placement} />
      </div>
    </div>
  )
}

function AgentBridgeSection({ t, placement }: PropsLocale<'agent-bridge'> & BridgeEntryFace) {
  return <Panel t={t} language={t('language')} frame="section" placement={placement} />
}

function AgentBridgeSidebarAction({ t, wide }: PropsLocale<'agent-bridge'> & BridgeEntryFace & { wide: boolean }) {
  return <RemoteControlEntry wide={wide} language={t('language')} />
}

export function registerBridgeEntries(
  ctx: Context,
  { label, placement }: { label: () => string; placement: BridgePlacement },
): void {
  registerBridgeEntrySlots(ctx, {
    label,
    placement,
    components: {
      Glyph: AgentBridgeGlyph,
      Page: AgentBridgePage as ComponentType<never>,
      View: AgentBridgeView as ComponentType<never>,
      Section: AgentBridgeSection as ComponentType<never>,
      SidebarAction: AgentBridgeSidebarAction as ComponentType<never>,
    },
  })
}
