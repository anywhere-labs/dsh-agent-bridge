/** Runs only inside the bundled AA export. No Electron preload or new Connector process. */
import { MeshSocket } from './mesh-socket.js'
import { CONTROL, PLATFORM } from './paths.js'
import { delegatedUiStyles, syncDelegatedUi } from './delegated-ui.js'
import { createAvailabilityGuard, scheduleReadySignal } from './ready.js'

const controlUrl = decodeURIComponent(document.currentScript?.getAttribute('data-server') ?? '')
const nativeFetch = window.fetch.bind(window)
const isTokensModels = (url: string) => /^https:\/\/tokens-anywhere\.(?:com|cn)\/v1\/models(?:[?#]|$)/u.test(url)
const notify = (event: string) => {
  if (parent !== window) parent.postMessage('agent-bridge:' + event, location.origin)
}

type Theme = 'light' | 'dark'

function readParentTheme(): Theme | null {
  if (parent === window) return null
  try {
    const pdoc = parent.document
    if (pdoc.body?.hasAttribute('data-ds-dark-theme') || pdoc.documentElement.dataset.dsTheme === 'dark') return 'dark'
    if (pdoc.body) return 'light'
  } catch { /* cross-origin fallback */ }
  return null
}

function applyTheme(theme: Theme, dispatchStorage = false) {
  settings = { ...settings, theme }
  try { localStorage.setItem('theme', theme) } catch {}
  const root = document.documentElement
  root.classList.remove('light', 'dark')
  root.classList.add(theme)
  root.style.colorScheme = theme
  if (dispatchStorage) {
    try { window.dispatchEvent(new StorageEvent('storage', { key: 'theme', newValue: theme })) } catch {}
  }
}

function syncParentShell() {
  if (parent === window) return
  try {
    const pdoc = parent.document
    const layout = pdoc.querySelector<HTMLElement>('[data-aa-mode]')
    const mode = layout?.dataset.aaMode
    if (!mode || mode === 'drawer') return
    const root = document.documentElement
    root.dataset.dshShell = mode
    const surface = pdoc.querySelector<HTMLElement>('[data-aa-workbench]')
    const width = mode === 'collapsed' ? '0px' : (surface?.style.getPropertyValue('--aa-width') || '0px')
    root.style.setProperty('--dsh-column', width)
    const top = surface?.style.getPropertyValue('--aa-list-top')
    if (top) root.style.setProperty('--dsh-list-top', top)
    const column = layout.querySelector<HTMLElement>('[data-slot="sidebar"]')?.parentElement
    if (column) {
      const style = parent.getComputedStyle(column)
      for (const [key, token] of Object.entries({
        ink: '--dsw-alias-label-primary',
        hover: '--dsw-alias-interactive-bg-hover', radius: '--dsw-radius-md',
      })) root.style.setProperty('--dsh-' + key, style.getPropertyValue(token))
      root.style.setProperty('--dsh-caption', style.getPropertyValue('--dsw-alias-label-tertiary') || style.getPropertyValue('--dsw-alias-label-caption'))
      const rawLeading = parseFloat(style.getPropertyValue('--dsh-frame-leading-clearance')) || 0
      const surfaceWidth = parseFloat(surface?.style.getPropertyValue('--aa-width') || '0') || 0
      root.style.setProperty('--dsh-leading', Math.max(0, mode === 'collapsed' ? rawLeading - surfaceWidth : rawLeading) + 'px')
    }
    if (!document.querySelector('style[data-aa-dsh-boot]')) {
      const style = document.createElement('style')
      style.dataset.aaDshBoot = ''
      style.textContent = 'html[data-dsh-shell],html[data-dsh-shell] body{background:transparent!important}html[data-dsh-shell] body>[role=status]{margin-left:var(--dsh-column,0px);background:var(--background,transparent)}'
      document.head.append(style)
    }
  } catch {}
}

const isZh = () => settings.locale.startsWith('zh')

async function rpc<T>(action: string, input?: object): Promise<T> {
  const res = await nativeFetch(PLATFORM, {
    method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, action }),
  })
  if (isActive) availability.recordStatus(res.status)
  if (!res.ok) {
    if (res.status === 409) {
      const body = await res.json().catch(() => null) as { code?: string } | null
      if (body?.code === 'delegated') {
        throw new Error(isZh()
          ? '当前正连接到外部 Agents Anywhere 客户端，请在 Agents Anywhere 客户端中执行此操作。'
          : 'Connected to an external Agents Anywhere app. Please perform this action in the Agents Anywhere app.')
      }
      throw new Error(isZh()
        ? '当前无法执行此操作，请重试或检查 Agents Anywhere 插件状态。'
        : 'This action could not be completed. Retry or check the Agents Anywhere plugin.')
    }
    throw new Error('AA Connector unavailable. Check the Agents Anywhere plugin in DSH.')
  }
  return res.json() as Promise<T>
}

// AA control-http, Cordis host.http, telemetry and Tokens Anywhere model listing share this transport.
async function aaFetch(input: string, init: RequestInit = {}) {
  const target = input.startsWith('/api/control/') ? controlUrl + input.slice('/api/control'.length) : input
  const relayControl = !!controlUrl && target.startsWith(controlUrl + '/')
  if (!relayControl && !isTokensModels(target)) return nativeFetch(input, init)
  const original = new Headers(init.headers)
  const headers = new Headers({ 'x-aa-target': new URL(target).href, 'x-aa-method': init.method ?? 'GET' })
  if (original.get('accept') === 'text/event-stream') headers.set('accept', 'text/event-stream')
  const authorization = original.get('authorization')
  if (authorization) headers.set('x-aa-authorization', authorization)
  const contentType = original.get('content-type')
  if (contentType) headers.set('content-type', contentType)
  return nativeFetch(CONTROL, { ...init, method: 'POST', headers, cache: 'no-store' })
}

interface Tunnel { expiresAt: string; deviceId: string }
interface Pairing { pairing_id: string }
interface State {
  ownership?: string
  status: { pid: number; device_id: string | null; user?: { id: string } } | null
  controlUrl: string
  pendingPairings: Pairing[]
  localConnection: Tunnel | null
}

function listeners<T>() {
  const set = new Set<(value: T) => void>()
  return {
    subscribe(callback: (value: T) => void) {
      set.add(callback)
      return () => { set.delete(callback) }
    },
    emit(value: T) { for (const cb of set) cb(value) },
  }
}

const states = listeners<State>()
const connections = listeners<Tunnel | null>()
let current: State | undefined
let opening: Promise<Tunnel> | undefined
let loading: Promise<State> | undefined

function openTunnel() {
  opening ??= rpc<Tunnel>('tunnel').finally(() => { opening = undefined })
  return opening
}

async function refreshLocalConnection() {
  const next = await openTunnel()
  if (current) current = { ...current, localConnection: next }
  connections.emit(next)
  return next
}

async function loadState() {
  const state = await rpc<State>('state')
  setAttachedMode(state.ownership === 'attached')
  if (state.controlUrl !== controlUrl) {
    notify('unavailable')
    throw new Error('AA server changed')
  }
  const previous = current?.localConnection
  state.localConnection = previous && Date.parse(previous.expiresAt) > Date.now() + 60_000
    && previous.deviceId === state.status?.device_id
    && current?.status?.pid === state.status?.pid
    && current?.status?.user?.id === state.status?.user?.id
    ? previous : await openTunnel().catch(() => null)
  current = state
  if (previous !== state.localConnection) connections.emit(state.localConnection)
  states.emit(state)
  return state
}

function getState() {
  loading ??= loadState().finally(() => { loading = undefined })
  return loading
}

let settings = {
  controlUrl, defaultControlUrl: controlUrl, theme: 'system', locale: navigator.language.startsWith('zh') ? 'zh-CN' : 'en',
  openAtLogin: false, silentLaunch: true, sidebarTranslucencySupported: false, serviceProxyMode: 'system',
}
const noSubscription = () => () => {}
const unsupported = async () => { throw new Error('This action requires the standalone Agents Anywhere desktop app.') }
async function openExternal(url: string) {
  if (/^https?:\/\//iu.test(url)) window.open(url, '_blank', 'noopener,noreferrer')
}
const aaDesktop = {
  platform: navigator.platform.includes('Mac') ? 'darwin' : navigator.platform.startsWith('Win') ? 'win32' : 'linux',
  channel: 'release', version: '3.0.1', appName: 'Agents Anywhere',
  connector: {
    getState, refreshLocalConnection, onState: states.subscribe, onLocalConnection: connections.subscribe,
    start: getState, restart: unsupported, resolveConflict: unsupported,
  },
  auth: {
    status: () => rpc('auth'),
    getAccessToken: () => rpc('access'),
    async loginStart(input?: { openBrowser?: boolean }) {
      const result = await rpc<{ verification_uri: string; verification_uri_complete?: string }>('login')
      if (input?.openBrowser !== false) await openExternal(result.verification_uri_complete || result.verification_uri)
      return result
    },
    loginPoll: () => rpc('poll'), loginCancel: () => rpc('cancel'),
    logout: (options?: { unbind: boolean }) => rpc('logout', options),
    enrollOnline: (mode: string) => rpc('online', { mode }), goOnline: () => rpc('online'),
    goOffline: () => rpc('offline'), switchMode: unsupported, setMcp: unsupported,
  },
  pairings: {
    list: async () => (await getState()).pendingPairings,
    resolve: (p: { pairingId: string; decision: string; sasCode?: string }) =>
      rpc('pair', { id: p.pairingId, decision: p.decision, code: p.sasCode }),
    listClients: unsupported, revokeClient: unsupported, onEvent: noSubscription,
  },
  // AA's native-keychain fallback keeps secrets in memory only.
  secureStore: {
    available: async () => false, get: async () => null, set: unsupported, delete: async () => {},
  },
  settings: {
    get: async () => settings,
    update: async (patch: Partial<typeof settings>) => {
      settings = { ...settings, theme: patch.theme ?? settings.theme, locale: patch.locale ?? settings.locale }
      return settings
    },
  },
  updates: { getState: async () => null, syncSession: async () => null, onState: noSubscription },
  openExternal, onDeepLink: noSubscription, consumePendingDeepLinks: async () => [],
}

Object.assign(window, { aaDesktop, aaFetch, aaMeshSocket: MeshSocket })
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : null
  if (raw && ((controlUrl && raw.startsWith(controlUrl + '/')) || isTokensModels(raw))) {
    return aaFetch(raw, init)
  }
  return nativeFetch(input, init)
}
const initialTheme = readParentTheme()
if (initialTheme) applyTheme(initialTheme)
syncParentShell()
let attachedMode = false
let delegatedSyncQueued = false
const flushDelegatedUi = () => {
  delegatedSyncQueued = false
  syncDelegatedUi(document, attachedMode)
}
const scheduleDelegatedSync = () => {
  if (!attachedMode || delegatedSyncQueued) return
  delegatedSyncQueued = true
  queueMicrotask(flushDelegatedUi)
}
const setAttachedMode = (next: boolean) => {
  const changed = attachedMode !== next
  attachedMode = next
  if (changed || next) syncDelegatedUi(document, attachedMode)
}
if (!document.querySelector('style[data-aa-delegated-ui]')) {
  const style = document.createElement('style')
  style.dataset.aaDelegatedUi = ''
  style.textContent = delegatedUiStyles
  document.head.append(style)
}
const observeDelegatedUi = () => {
  if (!document.body) return
  new MutationObserver(scheduleDelegatedSync).observe(document.body, { childList: true, subtree: true })
  if (attachedMode) syncDelegatedUi(document, true)
}
let isActive = true
try {
  if (parent !== window) {
    isActive = !parent.document.querySelector('[data-aa-workbench]')?.hasAttribute('hidden')
  }
} catch {}
const refresh = () => { if (isActive) void getState().catch(() => {}) }
const availability = createAvailabilityGuard({
  threshold: 3,
  retryDelayMs: 1_000,
  isActive: () => isActive,
  onRetry: refresh,
  onUnavailable: reason => notify(reason === 'not-found' || !current ? 'unavailable' : 'reconnecting'),
  onRecovered: () => notify('recovered'),
})
let pollTimer: number | undefined
const syncPolling = (next: boolean) => {
  const resumed = !isActive && next
  isActive = next
  if (isActive) {
    if (pollTimer === undefined) pollTimer = window.setInterval(refresh, 10_000)
    if (resumed) {
      availability.reset()
      refresh()
    }
  } else {
    if (pollTimer !== undefined) {
      window.clearInterval(pollTimer)
      pollTimer = undefined
    }
    availability.cancel()
  }
}
window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== parent) return
  if (event.data?.type === 'agent-bridge:theme' && (event.data.theme === 'light' || event.data.theme === 'dark')) {
    applyTheme(event.data.theme, true)
  }
  if (event.data?.type === 'agent-bridge:active' && typeof event.data.active === 'boolean') {
    syncPolling(event.data.active)
  }
  if (event.data?.type === 'agent-bridge:retry') {
    refresh()
  }
})
window.addEventListener('focus', refresh)
syncPolling(isActive)
const signalReady = () => {
  observeDelegatedUi()
  scheduleReadySignal(() => notify('ready'))
}
if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', signalReady, { once: true })
} else {
  signalReady()
}
