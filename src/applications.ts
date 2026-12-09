/** Persistent application identities. The shared launcher is only a transport, never the selection. */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, open, readdir, readFile, realpath, rm, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join, win32 } from 'node:path'
import { appBundle, desktopLaunch, runPowerShell, runTasklist, type DesktopLaunch, type RunPowerShell, type RunTasklist } from './autostart.js'
import { bundledCli, checkProfile, exists } from './cli-launch.js'
import type { LauncherTarget } from './launcher.js'
import type { EndpointRecord } from './endpoint.js'
import type { ApplicationCheck, ApplicationDetectionSummary, ApplicationIssue } from './management-contract.js'
import { readStartup, writePrivateJson, writeStartup } from './startup-settings.js'
import { withStartupLock } from './startup-lock.js'
const exec = promisify(execFile)
export interface Application {
  id: string
  kind: 'next' | 'beta' | 'official' | 'other'
  bundleId: string
  name: string
  version: string
  bridgeVersion: string
  dshHome: string
  profileDirectory: string
  profile: string
  background: boolean
  registeredAt: string
  launcher: LauncherTarget
}
/** Ignore malformed additive metadata or bare dev Electron binaries that cannot launch DSH standalone. */
export function parseApplication(value: unknown): Application | undefined {
  if (!value || typeof value !== 'object') return undefined
  const a = value as Application
  if (typeof a.id !== 'string' || !/^[a-f0-9]{24}$/u.test(a.id)
    || !['next', 'beta', 'official', 'other'].includes(a.kind) || typeof a.background !== 'boolean'
    || !['bundleId', 'name', 'version', 'bridgeVersion', 'dshHome', 'profileDirectory', 'profile', 'registeredAt']
      .every(key => typeof (value as Record<string, unknown>)[key] === 'string')
    || typeof a.launcher?.runtime !== 'string' || typeof a.launcher.script !== 'string'
    || typeof a.launcher.electron !== 'boolean') return undefined
  if (isBareElectronApplication(a)) return undefined
  return { ...a, background: applicationSupportsBackground(a) }
}
/** Bare dev Electron binaries (`electron` / `electron.exe` without packaged app metadata) open `default_app.asar` when launched standalone. */
export function isBareElectronApplication(app: Pick<Application, 'kind' | 'bundleId' | 'version' | 'launcher'>): boolean {
  const base = win32.basename(app.launcher.runtime).toLowerCase()
  if (base !== 'electron' && base !== 'electron.exe') return false
  if (app.kind !== 'other') return false
  if (app.bundleId.toLowerCase() === 'com.github.electron') return true
  return app.bundleId === '' && app.version === ''
}
interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}
function parseSemver(version: string): ParsedSemver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version.trim())
  if (!match) return undefined
  const prerelease = match[4]
    ? match[4].split('.').map(part => (/^\d+$/u.test(part) ? Number(part) : part))
    : []
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease }
}
function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.min(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i++) {
    const left = a.prerelease[i]!
    const right = b.prerelease[i]!
    if (left === right) continue
    if (typeof left === 'number' && typeof right === 'number') return left - right
    if (typeof left === 'number') return -1
    if (typeof right === 'number') return 1
    return left < right ? -1 : 1
  }
  return a.prerelease.length - b.prerelease.length
}
const MIN_BACKGROUND_VERSION: Record<'next' | 'beta', ParsedSemver> = {
  next: { major: 2, minor: 0, patch: 24, prerelease: ['next', 1] },
  beta: { major: 2, minor: 0, patch: 24, prerelease: ['beta', 2] },
}
/** Whether `version` of a Next/Beta package supports `--next-background`, or `undefined` when unparseable. */
export function supportsBackgroundVersion(kind: Application['kind'], version: string): boolean | undefined {
  if (kind !== 'next' && kind !== 'beta') return false
  const parsed = parseSemver(version)
  if (!parsed) return undefined
  return compareSemver(parsed, MIN_BACKGROUND_VERSION[kind]) >= 0
}
/** Whether the registered application supports native `--next-background`, re-evaluating known SemVer strings. */
export function applicationSupportsBackground(app: Pick<Application, 'kind' | 'version' | 'background'>): boolean {
  const byVersion = supportsBackgroundVersion(app.kind, app.version)
  if (byVersion !== undefined) return byVersion
  if ((app.kind === 'next' || app.kind === 'beta') && app.version.trim() === '') return false
  return app.background
}
function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
async function readExact(handle: FileHandle, length: number, position: number): Promise<Buffer | undefined> {
  const buffer = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, position + total)
    if (bytesRead === 0) return undefined
    total += bytesRead
  }
  return buffer
}
/** Read top-level `package.json` directly from an Electron ASAR binary archive (Chromium Pickle header). */
export async function readAsarPackageJson(asarPath: string): Promise<Record<string, unknown> | undefined> {
  let handle: FileHandle | undefined
  try {
    handle = await open(asarPath, 'r')
    const preamble = await readExact(handle, 16, 0)
    if (!preamble) return undefined
    const headerSize = preamble.readUInt32LE(4)
    const jsonLength = preamble.readUInt32LE(12)
    if (headerSize <= 8 || headerSize > 64 * 1024 * 1024 || jsonLength <= 0 || jsonLength > headerSize - 8) return undefined
    const headerBuffer = await readExact(handle, jsonLength, 16)
    if (!headerBuffer) return undefined
    const header = asPlainObject(JSON.parse(headerBuffer.toString('utf8')))
    const files = asPlainObject(header?.files)
    const entry = asPlainObject(files?.['package.json'])
    if (!entry || entry.unpacked) return undefined
    if (typeof entry.size !== 'number' || !Number.isInteger(entry.size) || entry.size < 0 || entry.size > 4 * 1024 * 1024) return undefined
    const offset = Number(entry.offset)
    if (!Number.isSafeInteger(offset) || offset < 0) return undefined
    const payload = await readExact(handle, entry.size, 8 + headerSize + offset)
    if (!payload) return undefined
    return asPlainObject(JSON.parse(payload.toString('utf8')))
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}
/** Read packaged desktop `package.json`, falling back from Electron asar fs to direct binary ASAR parsing and unpacked `resources/app`. */
export async function readPackagedMetadata(runtime: string): Promise<Record<string, unknown> | undefined> {
  const resources = join(dirname(runtime), 'resources')
  for (const candidate of [
    () => readFile(join(resources, 'app.asar', 'package.json'), 'utf8').then(raw => asPlainObject(JSON.parse(raw))),
    () => readAsarPackageJson(join(resources, 'app.asar')),
    () => readFile(join(resources, 'app', 'package.json'), 'utf8').then(raw => asPlainObject(JSON.parse(raw))),
  ]) {
    try {
      const pkg = await candidate()
      if (pkg) return pkg
    } catch { /* Try next metadata source. */ }
  }
  return undefined
}
export function applicationId(runtime: string, home: string, profile: string): string {
  return createHash('sha256').update(JSON.stringify([runtime, home, profile])).digest('hex').slice(0, 24)
}
export function applicationKind(identity: string): Application['kind'] {
  if (/next/iu.test(identity)) return 'next'
  if (/beta/iu.test(identity)) return 'beta'
  if (/deepseek|dsh/iu.test(identity)) return 'official'
  return 'other'
}
export async function identifyApplication(launcher: LauncherTarget, profileDirectory: string, bridgeVersion: string): Promise<Application | undefined> {
  if (!launcher.electron || !launcher.dshHome) return undefined
  const runtime = await realpath(launcher.runtime).catch(() => launcher.runtime)
  const dshHome = await realpath(launcher.dshHome).catch(() => launcher.dshHome!)
  profileDirectory = await realpath(profileDirectory).catch(() => profileDirectory)
  const bundle = appBundle(runtime)
  let bundleId = '', version = '', name = bundle ? basename(bundle, '.app') : basename(runtime).replace(/\.exe$/iu, '')
  if (process.platform === 'darwin' && bundle) {
    const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(bundle, 'Contents', 'Info.plist')])
    const info = JSON.parse(stdout)
    bundleId = String(info.CFBundleIdentifier ?? '')
    version = String(info.CFBundleShortVersionString ?? '')
    name = String(info.CFBundleDisplayName ?? info.CFBundleName ?? name)
  } else {
    const pkg = await readPackagedMetadata(runtime)
    if (pkg) {
      const build = asPlainObject(pkg.build)
      bundleId = String(build?.appId ?? pkg.name ?? '')
      version = String(pkg.version ?? '')
      name = String(build?.productName ?? name)
    }
  }
  const kind = applicationKind(bundleId || name)
  const identified: Application = { id: applicationId(runtime, dshHome, profileDirectory), kind, bundleId, name, version, bridgeVersion,
    dshHome, profileDirectory, profile: basename(profileDirectory), background: supportsBackgroundVersion(kind, version) ?? false,
    registeredAt: new Date().toISOString(), launcher: { ...launcher, runtime, dshHome } }
  if (isBareElectronApplication(identified)) return undefined
  return identified
}
export async function applications(home: string): Promise<Application[]> {
  const directory = join(home, 'apps')
  const result: Application[] = []
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (!/^[a-f0-9]{24}\.json$/u.test(name)) continue
    try {
      const a = parseApplication(JSON.parse(await readFile(join(directory, name), 'utf8')))
      if (!a || `${a.id}.json` !== name || !['next', 'beta', 'official', 'other'].includes(a.kind)
        || typeof a.registeredAt !== 'string' || typeof a.name !== 'string' || typeof a.profile !== 'string'
        || typeof a.background !== 'boolean' || typeof a.launcher?.runtime !== 'string' || typeof a.launcher.script !== 'string'
        || typeof a.dshHome !== 'string' || typeof a.profileDirectory !== 'string') continue
      if (await exists(a.launcher.runtime) && await exists(a.launcher.script)) result.push(a)
    } catch { /* Invalid or removed registrations cannot be startup targets. */ }
  }
  return result.sort((a, b) => a.id.localeCompare(b.id))
}
export function defaultApplication(apps: Application[], preferred?: string): Application | undefined {
  return apps.find(a => a.id === preferred) ?? [...apps].sort((a, b) =>
    Number(!a.background) - Number(!b.background) || a.registeredAt.localeCompare(b.registeredAt) || a.id.localeCompare(b.id))[0]
}
export async function registerApplication(home: string, app: Application): Promise<void> {
  await withStartupLock(home, 10_000, async () => {
    const previous = (await applications(home)).find(a => a.id === app.id)
    await mkdir(join(home, 'apps'), { recursive: true, mode: 0o700 })
    await writePrivateJson(join(home, 'apps'), `${app.id}.json`, { ...app, registeredAt: previous?.registeredAt ?? app.registeredAt })
    // Only the first registration chooses the default. Later startup order never changes it.
    const settings = await readStartup(home).catch(() => undefined)
    if (settings && !settings.defaultApp) await writeStartup(home, { ...settings, defaultApp: app.id })
  }, 'applications.lock')
}
export async function unregisterApplication(home: string, id: string): Promise<void> {
  await rm(join(home, 'apps', `${id}.json`), { force: true })
}
async function reconcileStartupSettings(home: string, remaining: readonly Application[], removedId?: string): Promise<void> {
  let settings
  try { settings = await readStartup(home) } catch { return }
  const ids = new Set(remaining.map(app => app.id))
  let changed = false
  if (settings.defaultApp && (!ids.has(settings.defaultApp) || settings.defaultApp === removedId)) {
    const fallback = defaultApplication([...remaining])
    if (fallback) settings.defaultApp = fallback.id
    else delete settings.defaultApp
    changed = true
  }
  if (settings.applications) {
    for (const key of Object.keys(settings.applications)) {
      if (!ids.has(key) || key === removedId) {
        delete settings.applications[key]
        changed = true
      }
    }
    if (Object.keys(settings.applications).length === 0) {
      delete settings.applications
      changed = true
    }
  }
  if (changed) await writeStartup(home, settings)
}
export async function removeApplication(home: string, id: string): Promise<void> {
  if (!/^[a-f0-9]{24}$/u.test(id)) throw new Error('Invalid application ID')
  await withStartupLock(home, 10_000, async () => {
    await unregisterApplication(home, id)
    const remaining = await applications(home)
    await reconcileStartupSettings(home, remaining, id)
  }, 'applications.lock')
}
export interface DetectApplicationsOptions {
  readonly currentAppId?: string | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly liveRecords?: readonly EndpointRecord[] | undefined
  readonly runningProcesses?: ((apps: Application[]) => Promise<Application[]>) | undefined
}
export async function detectApplications(home: string, options: DetectApplicationsOptions = {}): Promise<{ applications: Application[]; detection: ApplicationDetectionSummary }> {
  const platform = options.platform ?? process.platform
  const { surviving, pruned } = await withStartupLock(home, 10_000, async () => {
    const directory = join(home, 'apps')
    const result: Application[] = []
    let prunedCount = 0
    for (const name of await readdir(directory).catch(() => [] as string[])) {
      if (!/^[a-f0-9]{24}\.json$/u.test(name)) continue
      const filePath = join(directory, name)
      let parsed: Application | undefined
      try {
        parsed = parseApplication(JSON.parse(await readFile(filePath, 'utf8')))
      } catch {
        parsed = undefined
      }
      if (!parsed || `${parsed.id}.json` !== name || !(await exists(parsed.launcher.runtime)) || !(await exists(parsed.launcher.script))) {
        await rm(filePath, { force: true }).catch(() => undefined)
        prunedCount++
        continue
      }
      result.push(parsed)
    }
    const sorted = result.sort((a, b) => a.id.localeCompare(b.id))
    await reconcileStartupSettings(home, sorted)
    return { surviving: sorted, pruned: prunedCount }
  }, 'applications.lock')

  const settings = await readStartup(home).catch(() => undefined)
  const liveRecords = options.liveRecords ?? []
  const liveMatchedIds = new Set<string>()
  const liveMatchedRuntimes = new Set<string>()
  for (const rec of liveRecords) {
    if (rec.launcher?.runtime) liveMatchedRuntimes.add(rec.launcher.runtime)
    for (const app of surviving) {
      if (rec.application?.id === app.id || (rec.launcher?.runtime === app.launcher.runtime && rec.profile_directory === app.profileDirectory)) {
        liveMatchedIds.add(app.id)
      }
    }
  }
  const appsForProcessCheck = surviving.filter(app =>
    app.id !== options.currentAppId && !liveMatchedIds.has(app.id) && !liveMatchedRuntimes.has(app.launcher.runtime))
  const processMatched = appsForProcessCheck.length > 0
    ? await (options.runningProcesses ?? runningApplications)(appsForProcessCheck).catch(() => [] as Application[])
    : []
  const processMatchedIds = new Set(processMatched.map(app => app.id))

  const results: ApplicationCheck[] = await Promise.all(surviving.map(async app => {
    const issues: ApplicationIssue[] = []
    if (!(await exists(app.profileDirectory))) {
      issues.push({ code: 'missing-profile', path: app.profileDirectory })
    }
    const scoped = settings?.applications?.[app.id]
    if (scoped?.mode === 'cli') {
      const cliEntry = bundledCli(app.launcher.runtime, platform)
      if (!cliEntry || !(await exists(cliEntry))) {
        issues.push({ code: 'invalid-cli-profile', reason: 'This installation does not provide the official Desktop CLI' })
      } else {
        const check = await checkProfile(app.dshHome, scoped.profile)
        if (!check.valid) issues.push({ code: 'invalid-cli-profile', reason: check.reason })
      }
    } else if (!applicationLaunch(app, platform)) {
      issues.push({ code: 'invalid-launch' })
    }
    const current = Boolean(options.currentAppId && app.id === options.currentAppId)
    const running = current || liveMatchedIds.has(app.id) || processMatchedIds.has(app.id)
    return { id: app.id, ok: issues.length === 0, running, current, issues }
  }))

  return {
    applications: surviving,
    detection: { checkedAt: new Date().toISOString(), pruned, results },
  }
}
export function selectApplication(apps: Application[], selector?: string, preferred?: string): Application | undefined {
  if (!selector) return defaultApplication(apps, preferred)
  const matches = apps.filter(a => a.id === selector || a.kind === selector)
  if (matches.length !== 1) throw new Error(`Application ${selector}: ${matches.length ? 'multiple installations; use the application ID shown in the panel' : 'not registered; open it and enable ACP first'}`)
  return matches[0]
}
export function orderedInstances(records: EndpointRecord[], preferred?: Application, strict = false): EndpointRecord[] {
  const matching = (r: EndpointRecord) => r.application?.id === preferred?.id
    || (preferred !== undefined && r.launcher?.runtime === preferred.launcher.runtime && r.profile_directory === preferred.profileDirectory)
  return records.filter(r => !strict || matching(r)).sort((a, b) => {
    const rank = (r: EndpointRecord) => matching(r) ? 0 : preferred && r.profile_directory === preferred.profileDirectory ? 1 : 2
    return rank(a) - rank(b) || (a.application?.id ?? a.instance_id).localeCompare(b.application?.id ?? b.instance_id)
  })
}
function envBridgePort(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.DSH_AGENT_BRIDGE_PORT?.trim()
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : undefined
}
export function applicationLaunch(app: Application, platform = process.platform, env: NodeJS.ProcessEnv = process.env): DesktopLaunch | undefined {
  const launch = desktopLaunch(app.launcher.runtime, platform, app.launcher.electron)
  if (!launch) return undefined
  const bridgePort = envBridgePort(env)
  const background = applicationSupportsBackground(app)
  const isNextFamily = app.kind === 'next' || app.kind === 'beta'
  const hiddenStart = platform === 'win32' && !background && !isNextFamily
    ? { dshHome: app.dshHome }
    : undefined
  const inspectorHiddenStart = !background && (platform === 'darwin' || (platform === 'win32' && isNextFamily))
  return {
    ...launch,
    name: app.name,
    environment: {
      DSH_HOME: app.dshHome,
      ...(isNextFamily ? { DSH_DESKTOP_NEXT_HOME: app.dshHome } : {}),
      ...(bridgePort !== undefined ? { DSH_AGENT_BRIDGE_PORT: String(bridgePort) } : {}),
    },
    args: platform === 'darwin'
      ? [
          ...(background ? ['-n'] : []),
          '-g', appBundle(app.launcher.runtime)!,
          '--env', `DSH_HOME=${app.dshHome}`,
          ...(isNextFamily ? ['--env', `DSH_DESKTOP_NEXT_HOME=${app.dshHome}`] : []),
          ...(bridgePort !== undefined ? ['--env', `DSH_AGENT_BRIDGE_PORT=${bridgePort}`] : []),
          ...(background ? ['--args', '--next-background'] : []),
        ]
      : background ? ['--next-background'] : [],
    // Without a background start of its own: official Desktop on Windows starts via explorer SW_HIDE,
    // while macOS and pre-background Windows Next/Beta swallow their initial reveal over loopback --inspect.
    ...(hiddenStart ? { hiddenStart } : {}),
    ...(inspectorHiddenStart ? { inspectorHiddenStart: true } : {}),
  }
}
/**
 * The launcher may be the only process with a registered image name. Fetch command lines through
 * CIM only for other matching processes. Base64 preserves Unicode paths across the PowerShell console code page.
 * Skip unstarted `CREATE_SUSPENDED` orphans (0 CPU ticks, every thread stuck in Wait/Suspended for >= 1s),
 * which Windows leaves behind if a previous launcher was force-killed between `CreateProcessW` and `ResumeThread`.
 */
const WINDOWS_PROCESSES = `
$ErrorActionPreference = 'Stop'
$names = ConvertFrom-Json $env:DSH_BRIDGE_PROCESS_NAMES
$ids = @(foreach ($name in $names) {
  foreach ($p in [Diagnostics.Process]::GetProcessesByName($name)) {
    if ($p.Id -eq [int]$env:DSH_BRIDGE_LAUNCHER_PID) { continue }
    try { if ($p.HasExited) { continue } } catch {}
    $suspendedOrphan = $false
    try {
      $threads = @($p.Threads)
      if ($threads.Count -gt 0 -and $p.TotalProcessorTime.Ticks -eq 0 -and ([DateTime]::Now - $p.StartTime).TotalSeconds -ge 1) {
        $active = @($threads | Where-Object { $_.ThreadState -ne 'Wait' -or $_.WaitReason -ne 'Suspended' })
        if ($active.Count -eq 0) { $suspendedOrphan = $true }
      }
    } catch {}
    if ($suspendedOrphan) { continue }
    $p.Id
  }
})
$rows = @()
if ($ids.Count) {
  $filter = ($ids | ForEach-Object { "ProcessId = $_" }) -join " OR "
  $rows = @(Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ExecutablePath,CommandLine | Select-Object ProcessId,ExecutablePath,CommandLine)
}
$json = ConvertTo-Json -InputObject $rows -Compress
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
`
export interface ProcessRow {
  pid: number
  command: string
  executablePath?: string
}
/** The rows in WINDOWS_PROCESSES' output; a single process comes as an object instead of an array. */
export function windowsProcessRows(output: string): ProcessRow[] {
  const trimmed = Buffer.from(output.trim(), 'base64').toString('utf8').trim()
  if (!trimmed) return []
  const listed = JSON.parse(trimmed) as unknown
  const entries = Array.isArray(listed) ? listed : listed ? [listed] : []
  const rows: ProcessRow[] = []
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue
    const p = item as { ProcessId?: unknown; CommandLine?: unknown; ExecutablePath?: unknown }
    if (typeof p.ProcessId !== 'number' || !Number.isSafeInteger(p.ProcessId)) continue
    rows.push({
      pid: p.ProcessId,
      command: typeof p.CommandLine === 'string' ? p.CommandLine : '',
      ...(typeof p.ExecutablePath === 'string' && p.ExecutablePath ? { executablePath: p.ExecutablePath } : {}),
    })
  }
  return rows
}
/** Parse `tasklist /NH /FO CSV` output into lower-cased image names and PIDs. */
export function parseTasklistCsv(output: string): { image: string, pid: number }[] {
  const rows: { image: string, pid: number }[] = []
  for (const line of output.split(/\r?\n/u)) {
    const match = /^"([^"]+)","(\d+)"/u.exec(line.trim())
    if (!match) continue
    rows.push({ image: match[1]!.toLowerCase(), pid: Number(match[2]) })
  }
  return rows
}

/** Whether any non-launcher Windows process shares an executable basename with `apps`. */
export function hasOtherWindowsProcess(apps: readonly Application[], rows: readonly { image: string, pid: number }[], ownPid = process.pid): boolean {
  const targets = new Set(apps.map(app => win32.basename(app.launcher.runtime).toLowerCase()))
  return rows.some(row => row.pid !== ownPid && targets.has(row.image))
}

export interface RunningApplicationsOptions {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly ownPid?: number
  readonly tasklist?: RunTasklist
  readonly powershell?: RunPowerShell
}

/** Inspect main application processes before launching, including those whose plugin is not ready yet. */
export async function runningApplications(apps: Application[], options: RunningApplicationsOptions = {}): Promise<Application[]> {
  if (!apps.length) return []
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const ownPid = options.ownPid ?? process.pid
  let rows: ProcessRow[]
  if (platform === 'win32') {
    const basenames = apps.map(app => win32.basename(app.launcher.runtime))
    if (basenames.every(name => /^[\x20-\x7e]+$/u.test(name))) {
      const fast = await (options.tasklist ?? runTasklist)(env)
      if (fast.code === 0) {
        const parsed = parseTasklistCsv(fast.stdout)
        if (parsed.length > 0 && !hasOtherWindowsProcess(apps, parsed, ownPid)) return []
      }
    }
    const names = basenames.map(name => name.replace(/\.exe$/iu, ''))
    const result = await (options.powershell ?? runPowerShell)(WINDOWS_PROCESSES, { ...env,
      DSH_BRIDGE_PROCESS_NAMES: JSON.stringify([...new Set(names)]), DSH_BRIDGE_LAUNCHER_PID: String(ownPid) })
    if (result.code !== 0) throw new Error(`Cannot list processes: ${result.stderr.trim() || `Windows PowerShell exited ${result.code}`}`)
    rows = windowsProcessRows(result.stdout)
  } else {
    const { stdout } = await exec('ps', ['-axo', 'pid=,args='])
    rows = stdout.split('\n').map(line => { const m = /^\s*(\d+)\s+(.*)$/u.exec(line); return { pid: Number(m?.[1]), command: m?.[2] ?? '' } })
  }
  return applicationsInProcesses(apps, rows, ownPid)
}

function isAuxiliaryProcessArgs(rest: string): boolean {
  // Electron crashpad_handler on Windows spawns the main executable itself without `--type=`.
  if (/(?:^|\s)--(?:initial-client-data|crashpad-handler)(?:=|\s|$)/iu.test(rest)) return true
  if (/(?:^|\s)--monitor-self(?:[=\s-]|$)/iu.test(rest)) return true
  if (/(?:^|\s)--database=\S/iu.test(rest) && /(?:^|\s)--(?:no-rate-limit|metrics-dir=|annotation=|url=)/iu.test(rest)) return true
  // Chromium / Electron subprocesses.
  if (/(?:^|\s)--type(?:=|\s)/iu.test(rest)) return true
  if (/(?:^|\s)--(?:utility-sub-type|service-sandbox-type|mojo-platform-channel-handle|field-trial-handle|renderer-client-id|gpu-preferences)=/iu.test(rest)) return true
  // Electron in Node mode (launchers, CLI helpers, bundled Node scripts, workers).
  if (/(?:^|\s)--expose-internals(?:\s|$)/iu.test(rest)) return true
  if (/\.(?:[cm]?[jt]sx?|node)"?(?:\s|$)/iu.test(rest)) return true
  if (/(?:^|\s)(?:-[epcrv]|--eval|--print|--check|--require|--import|--loader|--experimental-loader|--input-type|--run|--test|--no-warnings|--max-old-space-size|--inspect-brk)(?:=|\s|$)/u.test(rest)) return true
  if (/(?:^|[\s"'\\/])(?:desktop-entry\.mjs|aa-connector|dsh-agent-bridge)(?:["'\s]|$)|[\\/]node_modules[\\/]\.bin[\\/]/iu.test(rest)) return true
  return false
}

export function applicationsInProcesses(apps: Application[], rows: ProcessRow[], ownPid = process.pid): Application[] {
  const isWinPath = (path: string) => /^[A-Za-z]:[\\/]|^\\\\/u.test(path)
  const normalize = (path: string, win: boolean) => win ? path.toLowerCase() : path
  return apps.filter(app => {
    const win = isWinPath(app.launcher.runtime)
    const runtime = normalize(app.launcher.runtime, win)
    return rows.some(row => {
      if (row.pid === ownPid) return false
      if (!row.command.trim()) return false
      const command = row.command.replace(/^"([^"\n]+)"/u, '$1')
      let rest: string | undefined
      if (normalize(command, win).startsWith(runtime)) {
        const after = command.slice(app.launcher.runtime.length)
        if (after === '' || /^\s/u.test(after)) rest = after
      } else if (row.executablePath && normalize(row.executablePath, win) === runtime) {
        rest = row.command.replace(/^(?:"[^"\n]+"|\S+)/u, '')
      }
      if (rest === undefined) return false
      // The Windows launcher (`dsh-agent-bridge.cmd`) quotes its script path, so a closing quote may follow the extension.
      return !isAuxiliaryProcessArgs(rest)
    })
  })
}
