/** Pure persisted application metadata, semver capability helpers, and instance selection. */
import { createHash } from 'node:crypto'
import { win32 } from 'node:path'
import type { EndpointRecord } from './endpoint.js'
import type { LauncherTarget } from './launcher.js'

export const APPLICATION_KINDS = ['next', 'beta', 'official', 'cli', 'other'] as const
export type ApplicationKind = (typeof APPLICATION_KINDS)[number]

export interface Application {
  id: string
  kind: ApplicationKind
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
  cliEntry?: string
}

/** Ignore malformed additive metadata or bare dev Electron binaries that cannot launch DSH standalone. */
export function parseApplication(value: unknown): Application | undefined {
  if (!value || typeof value !== 'object') return undefined
  const a = value as Application
  if (typeof a.id !== 'string' || !/^[a-f0-9]{24}$/u.test(a.id)
    || !APPLICATION_KINDS.includes(a.kind) || typeof a.background !== 'boolean'
    || !['bundleId', 'name', 'version', 'bridgeVersion', 'dshHome', 'profileDirectory', 'profile', 'registeredAt']
      .every(key => typeof (value as Record<string, unknown>)[key] === 'string')
    || typeof a.launcher?.runtime !== 'string' || typeof a.launcher.script !== 'string'
    || typeof a.launcher.electron !== 'boolean') return undefined
  if (a.kind === 'cli') {
    if (typeof a.cliEntry !== 'string' || !a.cliEntry.trim()) return undefined
    if (!/^[\w-]{1,80}$/u.test(a.profile) || a.profile.toLowerCase() === 'desktop') return undefined
    return { ...a, background: applicationSupportsBackground(a), cliEntry: a.cliEntry }
  }
  if (isBareElectronApplication(a)) return undefined
  const { cliEntry: _cliEntry, ...desktopApp } = a
  return { ...desktopApp, background: applicationSupportsBackground(a) }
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
  if (kind === 'cli') return true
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

export function applicationId(runtime: string, home: string, profile: string): string {
  return createHash('sha256').update(JSON.stringify([runtime, home, profile])).digest('hex').slice(0, 24)
}

export function applicationKind(identity: string): Application['kind'] {
  if (/next/iu.test(identity)) return 'next'
  if (/beta/iu.test(identity)) return 'beta'
  if (/deepseek|dsh/iu.test(identity)) return 'official'
  return 'other'
}

export function orderedInstances(records: EndpointRecord[], preferred?: Application, strict = false): EndpointRecord[] {
  const matching = (r: EndpointRecord) => r.application?.id === preferred?.id
    || (preferred !== undefined && r.launcher?.runtime === preferred.launcher.runtime && r.profile_directory === preferred.profileDirectory)
  return records.filter(r => !strict || matching(r)).sort((a, b) => {
    const rank = (r: EndpointRecord) => matching(r) ? 0 : preferred && r.profile_directory === preferred.profileDirectory ? 1 : 2
    return rank(a) - rank(b) || (a.application?.id ?? a.instance_id).localeCompare(b.application?.id ?? b.instance_id)
  })
}
