/** JSON-only contract shared by the panel and Host. No endpoint tokens or credentials. */
export const MANAGEMENT_PATH = '/api/agents-anywhere/agent-bridge'
export const CONNECTIONS_PATH = `${MANAGEMENT_PATH}/connections`
export const PLACEMENT_PATH = `${MANAGEMENT_PATH}/placement`
export const RUNTIME_LOGS_PATH = `${MANAGEMENT_PATH}/logs`
export const OPEN_LOGS_DIR_PATH = `${MANAGEMENT_PATH}/logs/open`
export const CONNECTOR_LOGS_PATH = `${MANAGEMENT_PATH}/connector-logs`
export const STARTUP_DIAGNOSTICS_PATH = `${MANAGEMENT_PATH}/startup-diagnostics`
export const MOBILE_LOGIN_PATH = `${MANAGEMENT_PATH}/mobile-login`

export type LogDirectoryTarget = 'bridge' | 'connector' | 'bootstrap'

export interface OpenLogsDirResult {
  opened: true
  path: string
}

export type RuntimeLogSource = 'plugin' | 'bridge' | 'connector'
export type RuntimeLogLevel = 'debug' | 'info' | 'warn' | 'error'
export type RuntimeLogOutcome = 'success' | 'failure' | 'pending' | 'info'

export interface RuntimeLogEntry {
  seq: number
  time: string
  source: RuntimeLogSource
  level: RuntimeLogLevel
  name: string
  message: string
  details?: string | null
  exception?: string | null
  method?: string
  outcome?: RuntimeLogOutcome
}

export interface RuntimeLogQuery {
  source?: RuntimeLogSource | null
  minLevel?: RuntimeLogLevel | null
  beforeSeq?: number | null
  afterSeq?: number | null
  limit?: number
}

export interface RuntimeLogPage {
  available: boolean
  items: RuntimeLogEntry[]
  firstSeq: number | null
  lastSeq: number | null
  total: number
  hasMoreBefore: boolean
  hasMoreAfter: boolean
  logsPath: string | null
  updatedAt: string
}

export interface ConnectorLogEntry {
  id: number
  time: string
  text: string
}

export interface ConnectorLogQuery {
  before?: number
  after?: number
}

export interface ConnectorLogPage {
  entries: ConnectorLogEntry[]
  hasMore: boolean
  oldestId: number | null
  newestId: number | null
}

export interface StartupFailureDiagnostic {
  time: string
  source: 'plugin' | 'bridge'
  event: string
  message: string
  details: string
}
export interface PlacementSettings {
  sidebar: boolean
  conversation: boolean
}
export const DEFAULT_PLACEMENT_SETTINGS: PlacementSettings = {
  sidebar: false,
  conversation: true,
}
export interface ConnectionDetails {
  id: string
  connectedAt: string
  initialized: boolean
  client?: { name: string; title?: string; version: string }
  sessions: { id: string; cwd: string; title?: string }[]
}
export interface AapConnectionSummary {
  activeWatchers: number
  trackedSessions: number
}
export type MobileLoginQrStatus =
  | 'pending_scan'
  | 'pending_web_confirm'
  | 'approved'
  | 'consumed'
  | 'rejected'
  | 'expired'
export interface ConnectorMobileLoginSnapshot {
  loginToken: string
  serverUrl: string
  userId: string
  userLabel: string
  status: MobileLoginQrStatus
  deviceName?: string | null
  clientPlatform?: string | null
  expiresAt: string
}
export interface ConnectorLiveSummary {
  ownership: ConnectorOwnership
  delegatedKind?: ConnectorDelegatedKind
  desktopStatus?: ConnectorDesktopState['status']
  connectorVersion?: string
  loggedIn: boolean
  online: boolean
  connection?: ConnectorStatusSummary['connection']
  mode?: ConnectorStatusSummary['mode']
  needsEnrollmentChoice?: boolean
  userName?: string
  deviceName?: string | null
  pairings: ConnectorPairingSummary[]
}
export interface ConnectionState {
  instanceId: string
  revision: number
  ready: boolean
  connections: number
  sessions: number
  clients: ConnectionDetails[]
  aap?: AapConnectionSummary
  connector?: ConnectorLiveSummary
}
export interface AapManagementInfo {
  protocolVersion: string
  services: readonly string[]
  instanceId: string
  routerUrl: string
  httpUrl: string
  stdioCommand: string
  requestedPort?: number
  portFallbackReason?: string
}
export interface RouterSettings {
  port: number
}
export const DEFAULT_ROUTER_SETTINGS: RouterSettings = { port: 0 }
export interface StreamSettings {
  optimizeLargeOutput: boolean
}
export const DEFAULT_STREAM_SETTINGS: StreamSettings = { optimizeLargeOutput: true }
export interface ConnectorSettings {
  enabled: boolean
  serverUrl: string
  autoUpdate?: boolean
}
export interface ConnectorUpdateState {
  readonly autoUpdate: boolean
  readonly source: 'bundled' | 'cached'
  readonly version: string
  readonly commit: string
  readonly bundledVersion: string
  readonly bundledCommit: string
  readonly checking: boolean
  readonly lastCheckedAt?: string
  readonly lastResult?: 'up-to-date' | 'updated' | 'incompatible' | 'error'
  readonly lastMessage?: string
}
export const DEFAULT_CONNECTOR_SETTINGS: ConnectorSettings = { enabled: true, serverUrl: '' }
export type ConnectorOwnership = 'disabled' | 'starting' | 'managed' | 'delegated' | 'conflict' | 'error'
export type ConnectorDelegatedKind = 'desktop' | 'cli' | 'external'
export interface ConnectorDesktopState {
  status: 'absent' | 'installed' | 'running' | 'error'
  canOpen: boolean
  message?: string
}
export interface ConnectorStatusSummary {
  pid: number
  hostMode: 'cli' | 'rpc'
  connectorVersion: string
  dataDir: string
  startedAt?: string
  loggedIn: boolean
  online: boolean
  mode: 'encrypted' | 'normal' | null
  needsEnrollmentChoice: boolean
  serverUrl: string | null
  user: { id: string; email?: string; name?: string; avatar?: string } | null
  deviceId: string | null
  deviceName: string | null
  connection: 'offline' | 'connecting' | 'online' | 'error'
  lastError: string | null
}
export interface ConnectorPendingLogin {
  serverUrl: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string | null
  accessLevel: 'device' | 'full'
  expiresAt: string
}
export interface ConnectorPairingSummary {
  pairingId: string
  status: 'awaiting_allow' | 'pending_reveal' | 'awaiting_approval' | 'approved' | 'rejected' | 'expired' | 'invalidated'
  clientLabel: string
  platform: string | null
  sasCode: string | null
  expiresAt: string
}
export interface ConnectorAgentSummary {
  agentId: string
  name: string
  kind: 'builtin' | 'custom'
  protocol: 'acp' | 'aap'
  enabled: boolean
  status: 'disabled' | 'starting' | 'running' | 'error'
  sleeping: boolean
  installed: boolean
  program: string | null
  version: string | null
  lastError: string | null
  sessionCount: number
}
export interface OrchesAgentModelPolicy {
  defaultModel?: string
  defaultReasoningEffort?: string
  allowModelSelection: boolean
  allowedModels: string[]
}
export interface OrchesAgentModelOption {
  id: string
  label: string
  description?: string
}
export interface OrchesAgentEffortOption {
  value: string
  label: string
  description?: string
}
export interface OrchesAgentCatalogSummary {
  agentId: string
  fetchedAt: string
  models: OrchesAgentModelOption[]
  efforts: OrchesAgentEffortOption[]
  currentModel?: string
  currentEffort?: string
  error?: string
}
export interface OrchesSettings {
  enabled: boolean
  agentPolicies?: Record<string, OrchesAgentModelPolicy>
}
export const DEFAULT_ORCHES_SETTINGS: OrchesSettings = { enabled: false }
export interface OrchesSessionBindingSummary {
  dshSessionId: string
  agentId: string
  connectorSessionId: string
  cwd: string
  updatedAt: string
  modelId?: string
  reasoningEffort?: string
  title?: string
  name?: string
  parentTitle?: string
  parentSessionId?: string
}
export interface OrchesManagementState {
  enabled: boolean
  active: boolean
  providerId: string
  tools: string[]
  bindings: OrchesSessionBindingSummary[]
  agentPolicies?: Record<string, OrchesAgentModelPolicy>
  agentCatalogs?: Record<string, OrchesAgentCatalogSummary>
  lastError?: string
}
export interface ConnectorManagementState {
  ownership: ConnectorOwnership
  delegatedKind?: ConnectorDelegatedKind
  desktop?: ConnectorDesktopState
  dataDir: string
  defaultServerUrl: string
  settings: ConnectorSettings
  status?: ConnectorStatusSummary
  pendingLogin?: ConnectorPendingLogin
  pairings: ConnectorPairingSummary[]
  agents?: ConnectorAgentSummary[]
  lastError?: string
  update?: ConnectorUpdateState
}
export interface CliWebStartupOptions {
  host?: string
  port?: number
  command?: string
}
export interface StartupSettings {
  enabled: boolean
  defaultApp?: string
  applications?: Record<string, { mode: 'desktop' | 'cli'; profile: string; dshHome: string }>
  cliWeb?: Record<string, CliWebStartupOptions>
  mode: 'desktop' | 'cli'
  timeoutSeconds: number
  profile: string
}
export const DEFAULT_STARTUP: StartupSettings = { enabled: true, mode: 'desktop', timeoutSeconds: 90, profile: '' }
export interface ProfileCheck { name: string; valid: boolean; reason: string }
export type ApplicationIssue =
  | { code: 'missing-profile'; path: string }
  | { code: 'invalid-launch' }
  | { code: 'invalid-cli-profile'; reason: string }
export interface ApplicationCheck {
  id: string
  ok: boolean
  running: boolean
  current: boolean
  issues: ApplicationIssue[]
}
export interface ApplicationDetectionSummary {
  checkedAt: string
  pruned: number
  results: ApplicationCheck[]
}
export interface ManagementState {
  applications?: import('./applications.js').Application[]
  defaultApp?: string
  currentApp?: string
  applicationDetection?: ApplicationDetectionSummary
  live: ConnectionState
  ready: boolean
  connections: number
  sessions: number
  bridgeVersion: string
  runtimeVersion?: string
  profile: string
  host: string
  /** The Host's platform as Node.js names it (`win32`, `darwin`, `linux`). */
  platform: string
  launcher: string
  settings: StartupSettings
  routerSettings: RouterSettings
  routerPortOverridden?: boolean
  streamSettings?: StreamSettings
  desktopAvailable: boolean
  cliAvailable: boolean
  profiles: ProfileCheck[]
  checks: { label: string; ok: boolean; detail: string }[]
  lastStart?: { at: string; ok: boolean; message: string }
  aap?: AapManagementInfo
  connector?: ConnectorManagementState
  orches?: OrchesManagementState
}
