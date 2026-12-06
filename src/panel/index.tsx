/** Plugin client surface: Plugins detail page plus configurable left-sidebar and conversation view entries. */
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { registerBridgeEntries } from './entries.js'
import { Panel } from './panel.js'
import { createBridgePlacement, type BridgePlacement } from './placement.js'
import { installBridgePanelStyles } from './styles.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'agent-bridge': 'title' | 'language' }
}

const PLACEMENT_RETRY_MS = [300, 600, 1200, 2000] as const

export const inject = ['slots', 'locale']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('agent-bridge', {
    zh: { title: 'Agent Bridge', language: 'zh' },
    en: { title: 'Agent Bridge', language: 'en' },
  }), 'agent bridge labels')
  ctx.effect(installBridgePanelStyles, 'agent bridge panel styles')

  const t = ctx.locale.bind('agent-bridge')
  const placement = createBridgePlacement()

  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: '@agents-anywhere/dsh-agent-bridge',
    locale: 'agent-bridge',
    inject: () => ({ placement }),
  }, Section))
  function Section({ t: sectionT, placement: slotPlacement }: PropsLocale<'agent-bridge'> & { placement: BridgePlacement }) {
    return <Panel language={sectionT('language')} frame="section" placement={slotPlacement} />
  }

  registerBridgeEntries(ctx, { label: () => t('title'), placement })

  ctx.effect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    const refresh = (): void => {
      clearTimeout(timer)
      timer = undefined
      void placement.load().then(
        () => { attempt = 0 },
        () => {
          if (stopped) return
          const delay = PLACEMENT_RETRY_MS[Math.min(attempt, PLACEMENT_RETRY_MS.length - 1)]!
          attempt += 1
          timer = setTimeout(refresh, delay)
        },
      )
    }
    refresh()
    const offReset = ctx.on('connection/reset', () => {
      attempt = 0
      refresh()
    })
    return () => {
      stopped = true
      clearTimeout(timer)
      offReset()
    }
  }, 'agent bridge load placement')
}
