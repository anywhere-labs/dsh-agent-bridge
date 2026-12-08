/** Plugin client surface: Plugins detail page plus configurable left-sidebar and conversation view entries. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { registerBridgeEntries } from './entries.js'
import { BRIDGE_PACKAGE_NAME } from './entry-registry.js'
import { createBridgePlacement } from './placement.js'
import { installBridgePanelStyles } from './styles.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'agent-bridge': 'title' | 'language' }
}

const PLACEMENT_RETRY_MS = [300, 600, 1200, 2000, 5000] as const

export const inject = ['slots', 'locale']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('agent-bridge', {
    zh: { title: 'Agent Bridge', language: 'zh' },
    en: { title: 'Agent Bridge', language: 'en' },
  }), 'agent bridge labels')
  ctx.effect(installBridgePanelStyles, 'agent bridge panel styles')

  const t = ctx.locale.bind('agent-bridge')
  const placement = createBridgePlacement()

  registerBridgeEntries(ctx, { label: () => t('title'), placement })

  ctx.effect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    const isHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
    const scheduleRetry = (): void => {
      if (stopped || timer !== undefined || isHidden() || placement.getSnapshot() !== undefined) return
      const delay = PLACEMENT_RETRY_MS[Math.min(attempt, PLACEMENT_RETRY_MS.length - 1)]!
      attempt += 1
      timer = setTimeout(refresh, delay)
    }
    const refresh = (): void => {
      clearTimeout(timer)
      timer = undefined
      void placement.load().then(
        () => { attempt = 0 },
        () => { scheduleRetry() },
      )
    }
    const offPlacement = placement.subscribe(() => {
      if (!stopped && placement.getSnapshot() === undefined) scheduleRetry()
    })
    refresh()
    const onVisibilityChange = (): void => {
      if (stopped) return
      if (isHidden()) {
        clearTimeout(timer)
        timer = undefined
        return
      }
      if (placement.getSnapshot() === undefined) {
        attempt = 0
        refresh()
      }
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange)
    const offReset = ctx.on('connection/reset', () => {
      attempt = 0
      refresh()
    })
    const pluginChangesFork = ctx.inject(['pluginChanges'], (scope) => {
      const bundleChanges = scope.pluginChanges.bundle(BRIDGE_PACKAGE_NAME)
      let wasChanging = bundleChanges.getSnapshot()
      scope.effect(() => bundleChanges.subscribe(() => {
        const changing = bundleChanges.getSnapshot()
        const settled = wasChanging && !changing
        wasChanging = changing
        if (!settled || stopped) return
        attempt = 0
        refresh()
      }), 'agent bridge plugin changes')
    })
    return () => {
      stopped = true
      clearTimeout(timer)
      offPlacement()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
      offReset()
      pluginChangesFork.dispose()
    }
  }, 'agent bridge load placement')
}
