/**
 * Slot registration helper for Agent Bridge's left-sidebar entry, main-column page, and conversation view tab.
 * Kept JSX-free so both browser bundles and Node unit tests import it cleanly.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ComponentType } from 'react'
import type { BridgePlacement } from './placement.js'

export const BRIDGE_PANEL_ID = 'agent-bridge'
export const BRIDGE_VIEW_ID = 'agent-bridge'
export const BRIDGE_PACKAGE_NAME = '@agents-anywhere/dsh-agent-bridge'

export interface BridgeEntryFace {
  placement: BridgePlacement
}

export interface BridgeEntryComponents {
  Glyph: ComponentType<{ size: number; active: boolean }>
  Page: ComponentType<never>
  View: ComponentType<never>
  Section?: ComponentType<never>
}

interface DynamicSlotRegistry {
  register(options: Record<string, unknown>, component: ComponentType<never>): () => void
  inject(slot: string, fn: () => () => void): () => void
}

/**
 * Keep Agent Bridge's main-column page registered (so a page being read survives hiding its sidebar icon) and toggle
 * its left-sidebar and conversation-view entries according to placement preferences.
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

  let configSection: (() => void) | undefined
  let sidebar: (() => void) | undefined
  let view: (() => void) | undefined
  const disposeDynamic = (): void => {
    configSection?.()
    sidebar?.()
    view?.()
    configSection = undefined
    sidebar = undefined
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
    if (current.sidebar && sidebar === undefined) {
      sidebar = slots.inject('sidebar.panellist', () => slots.register({
        name: 'sidebar.panellist',
        id: BRIDGE_PANEL_ID,
        order: 25,
        locale: 'agent-bridge',
        label,
      }, components.Glyph as ComponentType<never>))
    } else if (!current.sidebar && sidebar !== undefined) {
      sidebar()
      sidebar = undefined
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
