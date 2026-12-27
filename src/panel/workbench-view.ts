const tabs = ['orches', 'drive', 'mobile'] as const
export type Tab = typeof tabs[number]
type Action = Tab | 'new' | 'search'
type Row = { id: Tab; label: string; selected: boolean; badge?: string }
type State = { nav: Row[]; active: boolean }
export type View = ReturnType<typeof workbenchView>

export function workbenchView(origin: string) {
  let state: State = { active: false, nav: [] }
  const listeners = new Set<() => void>()
  const update = (next: State) => {
    state = next
    for (const listener of listeners) listener()
  }
  let target: Window | null = null
  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(active: boolean) { update({ ...state, active }) },
    bind(frame: Window | null) { target = frame },
    sidebar({ nav }: { nav: unknown }) {
      if (!Array.isArray(nav)) return
      const rows: Row[] = []
      for (const id of tabs) {
        const row = nav.find(item => item?.id === id)
        if (!row || typeof row.label !== 'string') continue
        rows.push({ id, label: row.label, selected: row.selected === true,
          ...(typeof row.badge === 'string' && { badge: row.badge }) })
      }
      update({ active: state.active, nav: rows })
    },
    run(action: Action) {
      if (!state.active) return
      target?.postMessage({ type: 'agent-bridge:action', action }, origin)
      target?.focus()
    },
  }
}

/** Only panel labels and availability require a slot update. The icon observes selection and badges. */
export function bindTabs(view: View, register: (id: Tab, label: string, order: number) => () => void) {
  const registered = new Map<Tab, { label: string; remove: () => void }>()
  function sync() {
    const { active, nav } = view.get()
    for (const [order, id] of tabs.entries()) {
      const row = active ? nav.find(r => r.id === id) : undefined
      const old = registered.get(id)
      if (old?.label === row?.label) continue
      old?.remove()
      registered.delete(id)
      if (row) {
        const remove = register(id, row.label, order)
        registered.set(id, { label: row.label, remove })
      }
    }
  }
  sync()
  const off = view.subscribe(sync)
  return () => {
    off()
    for (const entry of registered.values()) entry.remove()
  }
}
