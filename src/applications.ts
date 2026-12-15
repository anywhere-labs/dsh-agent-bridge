/** Persistent application identities. The shared launcher is only a transport, never the selection. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, open, readdir, readFile, realpath, rm, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join, posix, win32 } from 'node:path'
import {
  APPLICATION_KINDS,
  applicationId,
  applicationKind,
  applicationSupportsBackground,
  isBareElectronApplication,
  orderedInstances,
  parseApplication,
  supportsBackgroundVersion,
  type Application,
  type ApplicationKind,
} from './application-record.js'
import { appBundle, desktopLaunch, envBridgePort, type DesktopLaunch } from './autostart.js'
import { isChromiumHelperArgs, isCrashpadArgs, parseTasklistCsv, queryWindowsProcesses, windowsProcessRows, type ProcessRow, type RunPowerShell, type RunTasklist } from './windows-process.js'
import { bundledCli, checkProfile, exists } from './cli-launch.js'
import { isValidPort, validateCliWebCommand, validateCliWebHost } from './cli-web-options.js'
import { writePrivateJson } from './json-store.js'
import type { LauncherTarget } from './launcher.js'
import type { EndpointRecord } from './endpoint.js'
import type { ApplicationCheck, ApplicationDetectionSummary, ApplicationIssue, CliWebStartupOptions } from './management-contract.js'
import { readStartup, writeStartup } from './startup-settings.js'
import { withStartupLock } from './startup-lock.js'
const exec = promisify(execFile)
export {
  APPLICATION_KINDS,
  applicationId,
  applicationKind,
  applicationSupportsBackground,
  isBareElectronApplication,
  orderedInstances,
  parseApplication,
  supportsBackgroundVersion,
  type Application,
  type ApplicationKind,
}
export interface ProfileRuntimeInfo {
  readonly name?: string
  readonly dir?: string
  readonly home?: string
  readonly installAnchor?: string
  readonly startedBundles?: readonly string[]
  readonly hasWebApp?: boolean
  readonly entryScript?: string
  readonly platform?: NodeJS.Platform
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
const WEB_APP_BUNDLE = '@deepseek-ai/dsh-web-app'
function isWinPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]|^\\\\/u.test(path)
}
function pathsEqual(left: string, right: string, platform = process.platform): boolean {
  const caseInsensitive = platform === 'win32' || isWinPath(left) || isWinPath(right)
  return caseInsensitive ? left.toLowerCase() === right.toLowerCase() : left === right
}
async function readJsonObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    return asPlainObject(JSON.parse(await readFile(filePath, 'utf8')))
  } catch {
    return undefined
  }
}
async function isWebProfile(profileDirectory: string, runtimeInfo?: ProfileRuntimeInfo): Promise<boolean> {
  if (runtimeInfo?.hasWebApp || runtimeInfo?.startedBundles?.includes(WEB_APP_BUNDLE)) return true
  const pkg = await readJsonObject(join(profileDirectory, 'package.json'))
  const bundles = asPlainObject(asPlainObject(pkg?.dsh)?.profile)?.bundles
  return Array.isArray(bundles) && bundles.includes(WEB_APP_BUNDLE)
}
async function isBundledCliLaunch(runtime: string, platform: NodeJS.Platform, entryScript?: string): Promise<string | undefined> {
  if (!entryScript) return undefined
  const bundled = bundledCli(runtime, platform)
  if (!bundled || !(await exists(bundled))) return undefined
  const [realBundled, realEntry] = await Promise.all([
    realpath(bundled).catch(() => bundled),
    realpath(entryScript).catch(() => entryScript),
  ])
  return pathsEqual(realBundled, realEntry, platform) ? realBundled : undefined
}
function extractBinDsh(pkg: Record<string, unknown>): string | undefined {
  if (typeof pkg.bin === 'string') return pkg.bin || undefined
  const dshBin = asPlainObject(pkg.bin)?.dsh
  return typeof dshBin === 'string' && dshBin ? dshBin : undefined
}
async function resolveCliPackage(installAnchor?: string, entryScript?: string): Promise<{ cliEntry?: string; bundleId: string; version: string }> {
  let anchorPkg: Record<string, unknown> | undefined
  if (installAnchor) {
    anchorPkg = await readJsonObject(installAnchor)
    if (anchorPkg) {
      const binRel = extractBinDsh(anchorPkg)
      if (binRel) {
        const candidate = join(dirname(installAnchor), binRel)
        if (await exists(candidate)) {
          const cliEntry = await realpath(candidate).catch(() => candidate)
          return {
            cliEntry,
            bundleId: typeof anchorPkg.name === 'string' ? anchorPkg.name : '',
            version: typeof anchorPkg.version === 'string' ? anchorPkg.version : '',
          }
        }
      }
    }
  }
  if (entryScript && await exists(entryScript)) {
    const realEntry = await realpath(entryScript).catch(() => entryScript)
    let dir = dirname(realEntry)
    for (let depth = 0; depth < 4; depth++) {
      const pkg = await readJsonObject(join(dir, 'package.json'))
      const binRel = pkg ? extractBinDsh(pkg) : undefined
      if (pkg && (pkg.name === '@deepseek-ai/dsh' || binRel !== undefined)) {
        let cliEntry: string | undefined
        if (binRel) {
          const binCandidate = join(dir, binRel)
          if (await exists(binCandidate)) cliEntry = await realpath(binCandidate).catch(() => binCandidate)
        }
        if (!cliEntry && /\.[cm]?js$/iu.test(realEntry)) cliEntry = realEntry
        if (cliEntry) {
          return {
            cliEntry,
            bundleId: typeof pkg.name === 'string' ? pkg.name : '',
            version: typeof pkg.version === 'string' ? pkg.version : '',
          }
        }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return {
    bundleId: typeof anchorPkg?.name === 'string' ? anchorPkg.name : '',
    version: typeof anchorPkg?.version === 'string' ? anchorPkg.version : '',
  }
}
export async function identifyApplication(launcher: LauncherTarget, profileDirectory: string, bridgeVersion: string, runtimeInfo?: ProfileRuntimeInfo): Promise<Application | undefined> {
  if (!launcher.dshHome) return undefined
  const platform = runtimeInfo?.platform ?? process.platform
  const runtime = await realpath(launcher.runtime).catch(() => launcher.runtime)
  const dshHome = await realpath(launcher.dshHome).catch(() => launcher.dshHome!)
  const rawProfileDir = runtimeInfo?.dir || profileDirectory
  const resolvedProfileDir = await realpath(rawProfileDir).catch(() => rawProfileDir)
  const profile = runtimeInfo?.name?.trim() || basename(resolvedProfileDir)
  const bundledEntry = launcher.electron ? await isBundledCliLaunch(runtime, platform, runtimeInfo?.entryScript) : undefined
  if (!launcher.electron || bundledEntry !== undefined) {
    if (!/^[\w-]{1,80}$/u.test(profile) || profile.toLowerCase() === 'desktop') return undefined
    const expectedDir = await realpath(join(dshHome, 'profiles', profile)).catch(() => join(dshHome, 'profiles', profile))
    if (!pathsEqual(resolvedProfileDir, expectedDir, platform)) return undefined
    if (!(await isWebProfile(resolvedProfileDir, runtimeInfo))) return undefined
    let cliEntry = bundledEntry
    let bundleId = '@deepseek-ai/dsh'
    let version = ''
    if (bundledEntry !== undefined) {
      const pkg = runtimeInfo?.installAnchor ? await readJsonObject(runtimeInfo.installAnchor) : undefined
      if (typeof pkg?.name === 'string' && pkg.name) bundleId = pkg.name
      if (typeof pkg?.version === 'string') version = pkg.version
    } else {
      const resolved = await resolveCliPackage(runtimeInfo?.installAnchor, runtimeInfo?.entryScript)
      cliEntry = resolved.cliEntry
      if (resolved.bundleId) bundleId = resolved.bundleId
      version = resolved.version
    }
    if (!cliEntry) return undefined
    return {
      id: applicationId(runtime, dshHome, resolvedProfileDir),
      kind: 'cli',
      bundleId,
      name: 'DSH CLI',
      version,
      bridgeVersion,
      dshHome,
      profileDirectory: resolvedProfileDir,
      profile,
      background: true,
      registeredAt: new Date().toISOString(),
      launcher: { ...launcher, runtime, dshHome },
      cliEntry,
    }
  }
  const bundle = appBundle(runtime)
  let bundleId = '', version = '', name = bundle ? basename(bundle, '.app') : basename(runtime).replace(/\.exe$/iu, '')
  if (platform === 'darwin' && bundle) {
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
  const identified: Application = { id: applicationId(runtime, dshHome, resolvedProfileDir), kind, bundleId, name, version, bridgeVersion,
    dshHome, profileDirectory: resolvedProfileDir, profile, background: supportsBackgroundVersion(kind, version) ?? false,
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
      if (!a || `${a.id}.json` !== name || !APPLICATION_KINDS.includes(a.kind)
        || typeof a.registeredAt !== 'string' || typeof a.name !== 'string' || typeof a.profile !== 'string'
        || typeof a.background !== 'boolean' || typeof a.launcher?.runtime !== 'string' || typeof a.launcher.script !== 'string'
        || typeof a.dshHome !== 'string' || typeof a.profileDirectory !== 'string') continue
      if (await exists(a.launcher.runtime) && await exists(a.launcher.script)
        && (a.kind !== 'cli' || (Boolean(a.cliEntry) && await exists(a.cliEntry!)))) {
        result.push(a)
      }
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
  if (settings.cliWeb) {
    for (const key of Object.keys(settings.cliWeb)) {
      if (!ids.has(key) || key === removedId) {
        delete settings.cliWeb[key]
        changed = true
      }
    }
    if (Object.keys(settings.cliWeb).length === 0) {
      delete settings.cliWeb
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
      if (!parsed || `${parsed.id}.json` !== name || !(await exists(parsed.launcher.runtime))
        || !(await exists(parsed.launcher.script))
        || (parsed.kind === 'cli' && (!parsed.cliEntry || !(await exists(parsed.cliEntry))))) {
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
    app.id !== options.currentAppId && !liveMatchedIds.has(app.id)
    && (app.kind === 'cli' || !liveMatchedRuntimes.has(app.launcher.runtime)))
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
function buildCliPathEnv(app: Application, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Record<string, string> {
  const path = platform === 'win32' ? win32 : posix
  const pathEnv: Record<string, string> = {}
  if (!app.launcher.electron && path.isAbsolute(app.launcher.runtime)) {
    const runtimeDir = path.dirname(app.launcher.runtime)
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
    const currentPath = env[pathKey] ?? ''
    const sep = platform === 'win32' ? ';' : ':'
    const entries = currentPath.split(sep).filter(Boolean)
    const hasDir = entries.some(entry => platform === 'win32'
      ? entry.toLowerCase() === runtimeDir.toLowerCase()
      : entry === runtimeDir)
    if (!hasDir) pathEnv[pathKey] = currentPath ? `${runtimeDir}${sep}${currentPath}` : runtimeDir
  }
  return pathEnv
}
export function applicationLaunch(
  app: Application,
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cliWeb?: CliWebStartupOptions,
): DesktopLaunch | undefined {
  if (app.kind === 'cli') {
    if (!app.cliEntry || !/^[\w-]{1,80}$/u.test(app.profile) || app.profile.toLowerCase() === 'desktop') return undefined
    const bridgePort = envBridgePort(env)
    const pathEnv = buildCliPathEnv(app, platform, env)
    const checkedCommand = cliWeb?.command ? validateCliWebCommand(cliWeb.command) : undefined
    if (checkedCommand?.valid && checkedCommand.command) {
      return {
        name: `${app.name} (${app.profile})`,
        command: checkedCommand.command,
        args: [],
        shell: true,
        waitForExit: false,
        windowsHide: true,
        killOnFailure: true,
        cwd: app.profileDirectory,
        environment: {
          DSH_HOME: app.dshHome,
          ...pathEnv,
          ...(bridgePort !== undefined ? { DSH_AGENT_BRIDGE_PORT: String(bridgePort) } : {}),
        },
      }
    }
    const checkedHost = cliWeb?.host ? validateCliWebHost(cliWeb.host) : undefined
    const host = checkedHost?.valid && checkedHost.host ? checkedHost.host : undefined
    const port = typeof cliWeb?.port === 'number' && isValidPort(cliWeb.port) ? cliWeb.port : undefined
    return {
      name: `${app.name} (${app.profile})`,
      command: app.launcher.runtime,
      args: [
        ...(app.launcher.electron ? ['--expose-internals'] : []),
        app.cliEntry,
        '--profile', app.profile,
        '--no-open',
        ...(host ? ['--host', host] : []),
        ...(port !== undefined ? ['--port', String(port)] : []),
      ],
      waitForExit: false,
      windowsHide: true,
      killOnFailure: true,
      cwd: app.profileDirectory,
      environment: {
        ...(app.launcher.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        DSH_HOME: app.dshHome,
        ...pathEnv,
        ...(bridgePort !== undefined ? { DSH_AGENT_BRIDGE_PORT: String(bridgePort) } : {}),
      },
    }
  }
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
export { parseTasklistCsv, windowsProcessRows, type ProcessRow }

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
    rows = await queryWindowsProcesses(basenames, {
      env,
      excludePid: ownPid,
      ...(options.tasklist ? { tasklist: options.tasklist } : {}),
      ...(options.powershell ? { powershell: options.powershell } : {}),
    })
  } else {
    const { stdout } = await exec('ps', ['-axo', 'pid=,args='])
    rows = stdout.split('\n').map(line => { const m = /^\s*(\d+)\s+(.*)$/u.exec(line); return { pid: Number(m?.[1]), command: m?.[2] ?? '' } })
  }
  return applicationsInProcesses(apps, rows, ownPid)
}

function isAuxiliaryProcessArgs(rest: string): boolean {
  if (isCrashpadArgs(rest) || isChromiumHelperArgs(rest)) return true
  // Electron in Node mode (launchers, CLI helpers, bundled Node scripts, workers).
  if (/(?:^|\s)--expose-internals(?:\s|$)/iu.test(rest)) return true
  if (/\.(?:[cm]?[jt]sx?|node)"?(?:\s|$)/iu.test(rest)) return true
  if (/(?:^|\s)(?:-[epcrv]|--eval|--print|--check|--require|--import|--loader|--experimental-loader|--input-type|--run|--test|--no-warnings|--max-old-space-size|--inspect-brk)(?:=|\s|$)/u.test(rest)) return true
  if (/(?:^|[\s"'\\/])(?:desktop-entry\.mjs|aa-connector|anywhere-cli|dsh-agent-bridge)(?:["'\s]|$)|[\\/]node_modules[\\/]\.bin[\\/]/iu.test(rest)) return true
  return false
}

const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--input-type',
  '--env-file', '--env-file-if-exists', '-C', '--conditions', '--max-old-space-size',
  '--inspect', '--inspect-brk', '--inspect-port', '--title',
])
const NODE_NON_SCRIPT_FLAGS = /^(?:-[epcvhi]|--eval|--print|--check|--version|--help|--interactive|--run|--test|--completion-bash)(?:=|$)/u
const DSH_DUMP_OR_VERSION_FLAGS = new Set(['-V', '--version', '--dump-config', '--dump-config-schema', '--dump-default-config'])

function consumePathPrefix(text: string, target: string, win: boolean): string | undefined {
  const trimmed = text.trimStart()
  if (!trimmed) return undefined
  if (trimmed.startsWith('"')) {
    const close = trimmed.indexOf('"', 1)
    if (close < 0) return undefined
    const candidate = trimmed.slice(1, close)
    const after = trimmed.slice(close + 1)
    if (pathsEqual(candidate, target, win ? 'win32' : 'linux') && (after === '' || /^\s/u.test(after))) return after
    return undefined
  }
  const normTarget = win ? target.toLowerCase() : target
  const normTrimmed = win ? trimmed.toLowerCase() : trimmed
  if (!normTrimmed.startsWith(normTarget)) return undefined
  const after = trimmed.slice(target.length)
  return after === '' || /^\s/u.test(after) ? after : undefined
}

function consumeLeadingToken(text: string): { token: string; rest: string } | undefined {
  const trimmed = text.trimStart()
  if (!trimmed) return undefined
  const match = trimmed.startsWith('"')
    ? /^"([^"\n]*)"(.*)$/su.exec(trimmed)
    : /^(\S+)(.*)$/su.exec(trimmed)
  if (!match) return undefined
  const rest = match[2] ?? ''
  if (trimmed.startsWith('"') && rest !== '' && !/^\s/u.test(rest)) return undefined
  return { token: match[1] ?? '', rest }
}

function tokenizeArgs(input: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < input.length) {
    while (i < input.length && /\s/u.test(input[i]!)) i++
    if (i >= input.length) break
    let token = ''
    let quote: '"' | "'" | undefined
    while (i < input.length) {
      const ch = input[i]!
      if (quote) {
        if (ch === quote) { quote = undefined; i++ }
        else { token += ch; i++ }
      } else if (ch === '"' || ch === "'") {
        quote = ch; i++
      } else if (/\s/u.test(ch)) {
        break
      } else {
        token += ch; i++
      }
    }
    tokens.push(token)
  }
  return tokens
}

/** Extract the target profile booted by a `dsh` CLI invocation, or undefined for plugin/help/dump/version commands. */
export function extractDshCliProfile(args: readonly string[]): string | undefined {
  if (args.length === 0 || args[0] === 'plugin') return undefined
  if (args.some(arg => arg === '-h' || arg === '--help')) return undefined
  let profile: string | undefined
  if (!args[0]!.startsWith('-')) {
    profile = args[0]
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!
      if (DSH_DUMP_OR_VERSION_FLAGS.has(arg)) return undefined
      if (arg === '--from-default-profile' || arg === '--patch') { i++; continue }
      if (arg.startsWith('--from-default-profile=') || arg.startsWith('--patch=')) continue
      break
    }
  } else {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (DSH_DUMP_OR_VERSION_FLAGS.has(arg)) return undefined
      if (arg === '--profile') {
        const next = args[++i]
        if (next === undefined || next.startsWith('-')) return undefined
        profile = next
      } else if (arg.startsWith('--profile=')) {
        profile = arg.slice('--profile='.length)
      } else if (arg === '--from-default-profile' || arg === '--patch') {
        i++
      } else if (arg.startsWith('--from-default-profile=') || arg.startsWith('--patch=')) {
        continue
      } else {
        break
      }
    }
  }
  if (!profile || profile.toLowerCase() === 'desktop' || !/^[\w-]{1,80}$/u.test(profile)) return undefined
  return profile
}

function skipLeadingNodeFlags(input: string): string | undefined {
  let rest = input
  for (;;) {
    const trimmed = rest.trimStart()
    if (!trimmed.startsWith('-')) return trimmed
    const next = consumeLeadingToken(trimmed)
    if (!next) return undefined
    if (next.token === '--') return next.rest
    if (NODE_NON_SCRIPT_FLAGS.test(next.token)) return undefined
    if (NODE_VALUE_FLAGS.has(next.token)) {
      const value = consumeLeadingToken(next.rest)
      if (!value) return undefined
      rest = value.rest
      continue
    }
    rest = next.rest
  }
}

function matchesCliProcess(app: Application, row: ProcessRow): boolean {
  if (app.kind !== 'cli' || !app.cliEntry) return false
  const win = isWinPath(app.launcher.runtime) || isWinPath(app.cliEntry)
  if (isCrashpadArgs(row.command) || isChromiumHelperArgs(row.command)) return false
  let rest = consumePathPrefix(row.command, app.launcher.runtime, win)
  if (rest === undefined) {
    const tok = consumeLeadingToken(row.command)
    if (!tok) return false
    if (row.executablePath && pathsEqual(row.executablePath, app.launcher.runtime, win ? 'win32' : 'linux')) {
      rest = tok.rest
    } else if (!app.launcher.electron) {
      const exeBase = win32.basename(tok.token).toLowerCase()
      if (exeBase === 'node' || exeBase === 'node.exe') rest = tok.rest
    }
  }
  if (rest === undefined) return false
  const afterFlags = skipLeadingNodeFlags(rest)
  if (afterFlags === undefined) return false
  let afterScript = consumePathPrefix(afterFlags, app.cliEntry, win)
  if (afterScript === undefined && !app.launcher.electron) {
    const tok = consumeLeadingToken(afterFlags)
    if (tok && /(?:^|[/\\])dsh(?:\.[cm]?js)?$/iu.test(tok.token)) afterScript = tok.rest
  }
  if (afterScript === undefined) return false
  return extractDshCliProfile(tokenizeArgs(afterScript)) === app.profile
}

export function applicationsInProcesses(apps: Application[], rows: ProcessRow[], ownPid = process.pid): Application[] {
  return apps.filter(app => {
    const win = isWinPath(app.launcher.runtime)
    const runtime = win ? app.launcher.runtime.toLowerCase() : app.launcher.runtime
    return rows.some(row => {
      if (row.pid === ownPid) return false
      if (!row.command.trim()) return false
      if (app.kind === 'cli') return matchesCliProcess(app, row)
      const command = row.command.replace(/^"([^"\n]+)"/u, '$1')
      let rest: string | undefined
      if ((win ? command.toLowerCase() : command).startsWith(runtime)) {
        const after = command.slice(app.launcher.runtime.length)
        if (after === '' || /^\s/u.test(after)) rest = after
      } else if (row.executablePath && (win ? row.executablePath.toLowerCase() : row.executablePath) === runtime) {
        rest = row.command.replace(/^(?:"[^"\n]+"|\S+)/u, '')
      }
      if (rest === undefined) return false
      // The Windows launcher (`dsh-agent-bridge.cmd`) quotes its script path, so a closing quote may follow the extension.
      return !isAuxiliaryProcessArgs(rest)
    })
  })
}
