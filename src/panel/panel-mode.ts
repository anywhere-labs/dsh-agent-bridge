/** Pure browser-safe tab visibility and mode resolution helpers for Simple and Detailed panel views. */
import { DEFAULT_STARTUP, type StartupSettings, type UiMode } from '../management-contract.js'

export type BridgeTab = 'overview' | 'connections' | 'autostart' | 'settings' | 'orches' | 'logs'

const SIMPLE_TABS: readonly BridgeTab[] = ['overview', 'settings']
const SIMPLE_ORCHES_TABS: readonly BridgeTab[] = ['overview', 'settings', 'orches']
const DETAILED_TABS: readonly BridgeTab[] = ['connections', 'autostart', 'settings', 'logs']
const DETAILED_ORCHES_TABS: readonly BridgeTab[] = ['connections', 'autostart', 'settings', 'orches', 'logs']

export function visibleTabsForMode(mode: UiMode, orchesEnabled = false): readonly BridgeTab[] {
  if (mode === 'detailed') {
    return orchesEnabled ? DETAILED_ORCHES_TABS : DETAILED_TABS
  }
  return orchesEnabled ? SIMPLE_ORCHES_TABS : SIMPLE_TABS
}

export function resolveActiveTab(mode: UiMode, selectedTab: BridgeTab | undefined, orchesEnabled = false): BridgeTab {
  const allowed = visibleTabsForMode(mode, orchesEnabled)
  if (selectedTab && allowed.includes(selectedTab)) return selectedTab
  return allowed[0]!
}

export function hasCustomAutoStartOverrides(settings: StartupSettings, selectedAppId?: string): boolean {
  if (settings.timeoutSeconds !== DEFAULT_STARTUP.timeoutSeconds) return true
  if (!selectedAppId) return false
  return Boolean(settings.cliWeb?.[selectedAppId] || settings.applications?.[selectedAppId])
}
