/**
 * React context providing the active `ctx.locale`-bound translator (`t`) and resolved `language`
 * across all Agent Bridge panel components, plus the authoritative `LocaleNamespaceMap` augmentation.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { createPanelTranslator, type PanelLocaleKey, type PanelTranslate } from './i18n.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'agent-bridge': PanelLocaleKey }
}

export interface PanelI18nValue {
  readonly t: PanelTranslate
  readonly language: string
}

const PanelI18nContext = createContext<PanelI18nValue>({
  t: createPanelTranslator('en'),
  language: 'en',
})

export function PanelI18nProvider({
  t,
  language,
  children,
}: {
  t: PanelTranslate
  language: string
  children: ReactNode
}) {
  const value = useMemo(() => ({ t, language }), [t, language])
  return (
    <PanelI18nContext.Provider value={value}>
      {children}
    </PanelI18nContext.Provider>
  )
}

export function usePanelI18n(): PanelI18nValue {
  return useContext(PanelI18nContext)
}
