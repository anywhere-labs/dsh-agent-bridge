/** Runs only inside the bundled AA export. No Electron preload or new Connector process. */
import { MeshSocket } from './mesh-socket.js'
import { CONTROL, PLATFORM } from './paths.js'

const controlUrl = decodeURIComponent(document.currentScript?.getAttribute('data-server') ?? '')
const notify = (event: string) => {
  if (parent !== window) parent.postMessage('agent-bridge:' + event, location.origin)
}

async function rpc<T>(action: string, input?: object): Promise<T> {
  const res = await fetch(PLATFORM, {
    method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, action }),
  })
  if (res.status === 503 || res.status === 404) notify('unavailable')
  if (!res.ok) throw new Error('AA Connector unavailable. Check the Agents Anywhere plugin in DSH.')
  return res.json() as Promise<T>
}

// AA control-http and Cordis host.http share this transport. Other browser requests stay native.
async function aaFetch(input: string, init: RequestInit = {}) {
  const target = input.startsWith('/api/control/') ? controlUrl + input.slice('/api/control'.length) : input
  if (!target.startsWith(controlUrl + '/')) return fetch(input, init)
  const original = new Headers(init.headers)
  const headers = new Headers({ 'x-aa-target': new URL(target).href, 'x-aa-method': init.method ?? 'GET' })
  if (original.get('accept') === 'text/event-stream') headers.set('accept', 'text/event-stream')
  const authorization = original.get('authorization')
  if (authorization) headers.set('x-aa-authorization', authorization)
  const contentType = original.get('content-type')
  if (contentType) headers.set('content-type', contentType)
  return fetch(CONTROL, { ...init, method: 'POST', headers, cache: 'no-store' })
}

interface Tunnel { expiresAt: string; deviceId: string }
interface Pairing { pairing_id: string }
interface State {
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
  if (state.controlUrl !== controlUrl) {
    notify('unavailable')
    throw new Error('AA server changed')
  }
  const previous = current?.localConnection
  state.localConnection = previous && Date.parse(previous.expiresAt) > Date.now() + 60_000
    && previous.deviceId === state.status?.device_id && current?.status?.pid === state.status?.pid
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
const refresh = () => { void getState().catch(() => {}) }
window.addEventListener('focus', refresh)
window.setInterval(refresh, 10_000)
window.addEventListener('DOMContentLoaded', () => notify('ready'), { once: true })
