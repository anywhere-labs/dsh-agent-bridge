/**
 * Slot registration helper for Agent Bridge's main-column page, Plugins detail section, and conversation view tab.
 * Kept JSX-free so both browser bundles and Node unit tests import it cleanly.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ComponentType } from 'react'
import type { BridgePlacement } from './placement.js'

export const BRIDGE_PANEL_ID = 'agent-bridge'
export const BRIDGE_VIEW_ID = 'agent-bridge'
export const BRIDGE_SIDEBAR_ACTION_ID = 'agents-anywhere-remote'
export const BRIDGE_PACKAGE_NAME = '@agents-anywhere/dsh-agent-bridge'

export interface BridgeEntryFace {
  placement: BridgePlacement
}

export interface BridgeEntryComponents {
  Glyph?: ComponentType<{ size: number; active: boolean }>
  Page: ComponentType<never>
  View: ComponentType<never>
  Section?: ComponentType<never>
  SidebarAction?: ComponentType<never>
}

interface DynamicSlotRegistry {
  register(options: Record<string, unknown>, component: ComponentType<never>): () => void
  inject(slot: string, fn: () => () => void): () => void
}

/**
 * Keep Agent Bridge's main-column page and Plugins detail section registered and toggle
 * its conversation-view tab according to placement preferences (left-sidebar entry is intentionally omitted).
 */
export function registerBridgeEntrySlots(
  ctx: Context,
  { label, placement, components }: { label: () => string; placement: BridgePlacement; components: BridgeEntryComponents },
): void {
  const slots = (ctx as unknown as { slots: DynamicSlotRegistry }).slots
  const face: BridgeEntryFace = { placement }
  slots.inject('main', () => slots.register({
    name: 'main',
    key: BRIDGE_PANEL_ID,
    locale: 'agent-bridge',
    inject: () => face,
  }, components.Page))

  if (components.SidebarAction !== undefined) {
    const SidebarAction = components.SidebarAction
    slots.inject('sidebar.footer.action', () => slots.register({
      name: 'sidebar.footer.action',
      id: BRIDGE_SIDEBAR_ACTION_ID,
      order: 26,
      locale: 'agent-bridge',
      label,
      inject: () => face,
    }, SidebarAction))
  }

  let configSection: (() => void) | undefined
  let view: (() => void) | undefined
  const disposeDynamic = (): void => {
    configSection?.()
    view?.()
    configSection = undefined
    view = undefined
  }
  const sync = (): void => {
    const current = placement.getSnapshot()
    if (current === undefined) {
      disposeDynamic()
      return
    }
    if (components.Section !== undefined && configSection === undefined) {
      const Section = components.Section
      configSection = slots.inject('plugins.bundle.config', () => slots.register({
        name: 'plugins.bundle.config',
        key: BRIDGE_PACKAGE_NAME,
        locale: 'agent-bridge',
        inject: () => face,
      }, Section))
    }
    if (current.conversation && view === undefined) {
      view = slots.inject('conversation.view', () => slots.register({
        name: 'conversation.view',
        id: BRIDGE_VIEW_ID,
        order: 55,
        locale: 'agent-bridge',
        label,
        inject: () => face,
      }, components.View))
    } else if (!current.conversation && view !== undefined) {
      view()
      view = undefined
    }
  }

  ctx.effect(() => {
    const unsubscribe = placement.subscribe(sync)
    sync()
    return () => {
      unsubscribe()
      disposeDynamic()
    }
  }, 'agent bridge entries')
}
