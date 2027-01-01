import type { View } from './workbench-view.js'

export type HostTheme = 'light' | 'dark'

/** DSH toggles `body[data-ds-dark-theme]` for resolved theme; also fall back to `html[data-ds-theme]`. */
export function readHostTheme(doc: Pick<Document, 'body' | 'documentElement'> = document): HostTheme {
  return doc.body?.hasAttribute('data-ds-dark-theme') || doc.documentElement?.dataset.dsTheme === 'dark'
    ? 'dark'
    : 'light'
}

/** A single AA tree owns lists, menus, dialogs and the conversation. Its two visible areas
 * follow DSH's live workspace slot and content column, including while dragging the divider. */
export function bindLayout(surface: HTMLElement, frame: HTMLIFrameElement | null, view: View) {
  const layout = surface.closest('[data-shell-overlay]')?.parentElement
  const column = layout?.querySelector<HTMLElement>('[data-slot="sidebar"]')?.parentElement
  if (!layout || !column) return
  const doc = frame?.contentDocument
  const frameWindow = doc?.defaultView
  const root = doc?.documentElement
  let syncedTheme: HostTheme | undefined
  let rafId = 0
  const update = () => {
    const narrow = layout.hasAttribute('data-sidebar-drawer') || window.innerWidth < 768
    const collapsed = layout.hasAttribute('data-sidebar-collapsed')
    const width = narrow ? 0 : column.getBoundingClientRect().right
    const rect = column.querySelector('[data-slot="sidebar.workspaces"]')?.parentElement?.getBoundingClientRect()
    const height = collapsed || narrow ? window.innerHeight : (rect?.top ?? column.querySelector('nav')?.getBoundingClientRect().bottom ?? 0)
    const top = Math.max(0, height - surface.getBoundingClientRect().top)
    layout.dataset.aaMode = narrow ? 'drawer' : collapsed ? 'collapsed' : 'expanded'
    surface.style.setProperty('--aa-width', width + 'px')
    surface.style.setProperty('--aa-list-top', top + 'px')
    const theme = readHostTheme()
    if (root) {
      root.classList.remove('light', 'dark')
      root.classList.add(theme)
      root.style.colorScheme = theme
    }
    if (frame?.contentWindow && theme !== syncedTheme) {
      syncedTheme = theme
      frame.contentWindow.postMessage({ type: 'agent-bridge:theme', theme }, location.origin)
    }
    if (!root) return
    if (narrow) { delete root.dataset.dshShell; return }
    root.dataset.dshShell = layout.dataset.aaMode
    root.style.setProperty('--dsh-column', collapsed ? '0px' : width + 'px')
    root.style.setProperty('--dsh-list-top', top + 'px')
    const style = getComputedStyle(column)
    for (const [key, token] of Object.entries({
      ink: '--dsw-alias-label-primary',
      hover: '--dsw-alias-interactive-bg-hover', radius: '--dsw-radius-md',
    })) root.style.setProperty('--dsh-' + key, style.getPropertyValue(token))
    // Use DSH tertiary label for AA muted-foreground (project names, section headers, email) so light mode stays legible.
    root.style.setProperty('--dsh-caption', style.getPropertyValue('--dsw-alias-label-tertiary') || style.getPropertyValue('--dsw-alias-label-caption'))
    const rawLeading = parseFloat(style.getPropertyValue('--dsh-frame-leading-clearance')) || 0
    root.style.setProperty('--dsh-leading', Math.max(0, collapsed ? rawLeading - width : rawLeading) + 'px')
  }
  const resize = new ResizeObserver(update)
  resize.observe(column)
  resize.observe(layout)
  let observedNav: Element | null = null
  const navChanges = new MutationObserver(update)
  const watchNav = () => {
    const nav = column.querySelector('nav')
    if (nav !== observedNav) {
      if (observedNav) resize.unobserve(observedNav)
      navChanges.disconnect()
      observedNav = nav
      if (nav) {
        resize.observe(nav)
        navChanges.observe(nav, { childList: true, subtree: true })
      }
    }
    update()
  }
  const changes = new MutationObserver(watchNav)
  changes.observe(layout, { attributes: true, attributeFilter: ['data-sidebar-drawer', 'data-sidebar-collapsed'] })
  changes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-fullscreen', 'data-ds-theme', 'data-ds-theme-source'] })
  if (document.body) changes.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  changes.observe(column.querySelector('[data-slot="sidebar"]') ?? column, { childList: true, subtree: false })
  const unsubView = view.subscribe(() => {
    watchNav()
    if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; watchNav() })
  })
  const overlay = () => {
    surface.toggleAttribute('data-aa-modal', !!doc?.querySelector('[aria-modal="true"],[data-slot="dialog-overlay"],[role="alertdialog"]'))
  }
  const modals = new MutationObserver(overlay)
  if (doc?.body) modals.observe(doc.body, { childList: true })
  overlay()
  watchNav()
  // DSH's collapsed macOS controls move out of SidebarRoot into shell.leading.
  const leading = (event: Event) => {
    const button = (event.target as Element).closest('[data-shell-leading] button:not([data-sidebar-opener])')
    if (!button || !button.parentElement?.querySelector(':scope > [data-sidebar-opener]')) return
    event.preventDefault()
    event.stopPropagation()
    view.run('new')
  }
  const shortcuts = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.isComposing
      || surface.hasAttribute('data-aa-modal') || layout.dataset.aaMode === 'drawer') return
    const key = event.key.toLowerCase()
    if (!['b', 'n', 'k'].includes(key)) return
    event.preventDefault()
    event.stopPropagation()
    if (key === 'b') layout.querySelector<HTMLElement>('[data-sidebar-opener], [data-sidebar-toggle]')?.click()
    else view.run(key === 'n' ? 'new' : 'search')
  }
  layout.addEventListener('click', leading, true)
  window.addEventListener('keydown', shortcuts, true)
  frameWindow?.addEventListener('keydown', shortcuts, true)
  return () => {
    if (rafId) cancelAnimationFrame(rafId)
    unsubView()
    resize.disconnect()
    navChanges.disconnect()
    changes.disconnect()
    modals.disconnect()
    delete layout.dataset.aaMode
    surface.removeAttribute('data-aa-modal')
    layout.removeEventListener('click', leading, true)
    window.removeEventListener('keydown', shortcuts, true)
    frameWindow?.removeEventListener('keydown', shortcuts, true)
  }
}

export const workbenchStyles = `
[data-aa-switch] { flex:0 1 auto!important }
[data-aa-quick-switch] {
  -webkit-app-region:no-drag!important; cursor:pointer!important;
  display:grid; place-items:center; flex:none; width:28px; height:28px; padding:0; margin-inline-end:auto;
  border:0; border-radius:8px; background:transparent; color:var(--dsw-alias-label-caption)
}
[data-aa-quick-switch] svg {
  width:17px; height:17px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round
}
[data-aa-quick-switch]:hover, [data-aa-quick-switch]:focus-visible {
  color:var(--dsw-alias-label-primary); background:var(--dsw-alias-interactive-bg-hover)
}
[data-aa-quick-switch]:focus-visible { outline:2px solid currentColor; border-radius:6px }
[data-aa-mode] [data-aa-switch] > [aria-hidden] > :has([data-slot="sidebar.brand.mark"]),
[data-aa-mode] [data-slot="sidebar"] nav > :not(:has([data-aa-tab])),
[data-aa-mode] [data-slot="sidebar"] nav > :has([data-aa-tab]) > button:not(:has([data-aa-tab])),
[data-aa-mode] [data-slot="sidebar.workspaces"],
html body [data-aa-mode] [data-slot="sidebar"] [data-slot="sidebar.settings"],
html body [data-aa-mode] [data-slot="sidebar"] [data-slot="sidebar.footer.action"],
[data-aa-mode] [data-sidebar-scrollport] + span,
[data-aa-mode] > [data-side="right"] { display:none!important }
[data-aa-mode] [data-sidebar-scrollport] { overflow:hidden }
[data-aa-mode] [data-slot="sidebar"] nav > :has([data-aa-tab]):has([aria-current=page]) {
  background-color:var(--dsw-alias-interactive-bg-hover)
}
[data-aa-mode=expanded] button[data-aa-badge]::after {
  content:attr(data-aa-badge); position:absolute; right:11px; font-size:12px; color:var(--dsw-alias-label-caption)
}
[data-aa-mode=expanded] > [data-side=sidebar],
[data-aa-mode=collapsed]:not(:has([data-aa-modal])) > :has(> [data-slot=sidebar]),
[data-aa-mode=collapsed] > [data-shell-leading] { position:relative; z-index:23 }
[data-aa-mode=collapsed] [data-aa-workbench] { left:var(--aa-width) }
[data-aa-mode=collapsed] [data-aa-workbench]::after,
[data-aa-mode=collapsed] [data-aa-workbench] [role=alert],
[data-aa-mode=collapsed] [data-aa-workbench] [data-aa-loading] { left:0 }
[data-aa-mode=collapsed] [data-aa-workbench] [data-aa-reconnecting] { left:50% }
/* On native-titlebar layouts (Linux/Windows without data-windows-titlebar), DSH floats
   [data-desktop-topbar-restart] inside the top-right content area where it collides with AA's
   toolbar; DSH's own main header is hidden in AA mode, so its right padding never affects AA.
   On Windows custom titlebar, the restart button lives above the workbench so keep it steady during modals. */
[data-aa-mode=drawer] > [data-shell-leading],
html:not([data-platform="darwin"]):not([data-windows-titlebar]) [data-aa-mode] [data-desktop-topbar-restart],
[data-aa-mode=drawer] [data-desktop-topbar-restart],
html:not([data-windows-titlebar]) [data-aa-mode]:has([data-aa-modal]) [data-desktop-topbar-restart] { display:none!important }
[data-aa-mode=drawer] > :is([data-sidebar-mask],:has(> [data-slot=sidebar])) { visibility:hidden!important }
/* Keep native controls above AA's transparent region in expanded mode. Clipping the iframe breaks
   Chromium's compositing of masked backdrop filters on the conversation header. */
[data-aa-mode=expanded]:not(:has([data-aa-modal])) [data-slot=sidebar] > div {
  position:relative; z-index:22; background:transparent; pointer-events:none
}
[data-aa-mode=expanded] [data-slot=sidebar] > div > :is([data-window-drag],:has(> [data-slot="sidebar.session.action"])),
[data-aa-mode=expanded] [data-slot=sidebar] nav { pointer-events:auto }
[data-aa-mode] [data-slot=main], [data-aa-mode] [data-rightbar-col], [data-aa-mode] [data-shell-bottom] { visibility:hidden }
[data-aa-mode] [data-slot=main] [data-window-drag], [data-aa-mode] [data-rightbar-col] [data-window-drag],
[data-aa-mode]:has([data-aa-modal]) [data-window-drag],
[data-aa-mode=drawer] [data-window-drag] {
  -webkit-app-region:initial!important
}
[data-aa-workbench] { position:absolute; inset:var(--dsh-frame-chrome-top,0px) 0 0; pointer-events:none;
  --aa-width:0px; color:var(--dsw-alias-label-primary,CanvasText) }
[data-aa-workbench] iframe { display:block; width:100%; height:100%; border:0; background:transparent; pointer-events:auto;
  transition:opacity 140ms ease-out }
[data-aa-workbench][data-aa-phase=loading] iframe { opacity:0; pointer-events:none }
[data-aa-workbench][data-aa-modal] iframe { -webkit-app-region:no-drag }
[data-aa-mode]:has([data-aa-modal]) > :is([data-side=sidebar],[data-shell-leading]),
[data-aa-mode]:has([data-aa-modal]) [data-sidebar-toggle] { pointer-events:none; z-index:10 }
[data-aa-workbench]::after { content:""; position:absolute; inset:0 0 auto var(--aa-width); height:8px;
  pointer-events:none; -webkit-app-region:drag }
[data-aa-workbench] [data-aa-loading] { position:absolute; inset:0 0 0 var(--aa-width); display:flex; flex-direction:column;
  align-items:center; justify-content:center; gap:12px; font-size:14px; color:var(--dsw-alias-label-caption,CanvasText);
  background:var(--dsw-alias-bg-base,Canvas); pointer-events:auto }
[data-aa-workbench] [data-aa-loading] svg { width:20px; height:20px; animation:aa-spin 1s linear infinite }
@keyframes aa-spin { to { transform:rotate(360deg) } }
@media (prefers-reduced-motion:reduce) {
  [data-aa-workbench] iframe { transition:none }
  [data-aa-workbench] [data-aa-loading] svg { animation:none }
}
[data-aa-workbench] [role=alert] { position:absolute; inset:0 0 0 var(--aa-width); display:flex; flex-direction:column;
  align-items:center; justify-content:center; gap:12px; text-align:center; font-size:14px; padding:24px;
  background:var(--dsw-alias-bg-base,Canvas); pointer-events:auto }
[data-aa-workbench] [role=alert] p { margin:0; max-width:420px; color:var(--dsw-alias-label-primary,CanvasText) }
[data-aa-workbench] [role=alert] div { display:flex; gap:8px }
[data-aa-workbench] [role=alert] button { margin:0; padding:7px 14px; border:1px solid var(--dsw-alias-border-l2,transparent);
  border-radius:8px; cursor:pointer; font:inherit; color:inherit; background:var(--dsw-alias-interactive-bg-hover) }
[data-aa-workbench] [role=alert] button:hover { filter:brightness(0.96) }
[data-aa-workbench] [data-aa-reconnecting] {
  position:absolute; top:10px; left:calc(var(--aa-width) + (100% - var(--aa-width)) / 2); transform:translateX(-50%);
  z-index:30; display:inline-flex; align-items:center; gap:8px; padding:6px 10px 6px 12px; border-radius:999px;
  font-size:12px; line-height:1.2; white-space:nowrap; pointer-events:auto;
  color:var(--dsw-alias-label-primary,CanvasText); background:var(--dsw-alias-bg-base,Canvas);
  border:1px solid var(--dsw-alias-border-l2,currentColor); box-shadow:0 4px 16px rgba(0,0,0,0.14)
}
[data-aa-workbench] [data-aa-reconnecting] button {
  margin:0; padding:3px 9px; border:1px solid var(--dsw-alias-border-l2,transparent); border-radius:999px;
  cursor:pointer; font:inherit; color:inherit; background:var(--dsw-alias-interactive-bg-hover)
}
[data-aa-workbench] [data-aa-reconnecting] button:hover { filter:brightness(0.96) }
`
