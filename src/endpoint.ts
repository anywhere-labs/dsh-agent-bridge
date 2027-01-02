/**
 * Endpoint discovery records: one 0600 JSON file per running plugin instance,
 * written atomically by the plugin and read by AA Connector and local RPC clients.
 * Part of the local RPC contract (see contract.ts): records of another contract
 * version are skipped. Node built-ins only.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseApplication, type Application } from './application-record.js'
import { CONTRACT_VERSION } from './contract.js'
import type { LauncherTarget } from './launcher.js'
import { endpointsDirectory } from './paths.js'

export interface EndpointRecord {
  v: typeof CONTRACT_VERSION
  protocol: 'meshcall'
  instance_id: string
  pid: number
  /** ISO time the plugin instance started serving; clients prefer the newest. */
  started_at: string
  router_url: string
  http_url: string
  /** Scoped MeshCall client API key (`mk_client_...`); the record file is readable by its owner only (0600). */
  token: string
  services: readonly string[]
  aap_protocol_version: string
  bridge_version: string
  runtime_version?: string
  profile_directory?: string
  /** What this instance's launcher runs, so that it can take the launcher over when another instance unloads. */
  application?: Application
  launcher?: LauncherTarget
}

export interface StoredRecord { path: string, record: EndpointRecord }

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function validUrl(value: unknown, protocols: readonly string[]): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  try {
    const parsed = new URL(value)
    return protocols.includes(parsed.protocol) ? value : undefined
  } catch {
    return undefined
  }
}

function launcherTarget(value: unknown): LauncherTarget | undefined {
  const target = object(value)
  return target && typeof target.runtime === 'string' && target.runtime && typeof target.electron === 'boolean'
    && typeof target.script === 'string' && target.script
    ? { runtime: target.runtime, electron: target.electron, script: target.script,
      ...(typeof target.home === 'string' ? { home: target.home } : {}),
      ...(typeof target.dshHome === 'string' ? { dshHome: target.dshHome } : {}) }
    : undefined
}

/** A record of this contract version; unknown fields are ignored, so later additions stay readable. */
export function parseRecord(text: string): EndpointRecord | undefined {
  let value: Record<string, unknown> | undefined
  try { value = object(JSON.parse(text)) } catch { return undefined }
  if (!value) return undefined
  const routerUrl = validUrl(value.router_url, ['ws:', 'wss:'])
  const httpUrl = validUrl(value.http_url, ['http:', 'https:'])
  if (value.v !== CONTRACT_VERSION || value.protocol !== 'meshcall'
    || typeof value.instance_id !== 'string' || !value.instance_id
    || typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0
    || typeof value.started_at !== 'string' || Number.isNaN(Date.parse(value.started_at))
    || !routerUrl || !httpUrl
    || typeof value.token !== 'string' || value.token.length < 32
    || !Array.isArray(value.services) || value.services.length === 0
    || !value.services.every((s): s is string => typeof s === 'string' && s.length > 0)
    || typeof value.aap_protocol_version !== 'string' || !value.aap_protocol_version
    || typeof value.bridge_version !== 'string') return undefined
  // Optional fields that do not parse are left out; the record itself stays usable.
  const launcher = launcherTarget(value.launcher)
  const application = parseApplication(value.application)
  return {
    v: CONTRACT_VERSION,
    protocol: 'meshcall',
    instance_id: value.instance_id,
    pid: value.pid,
    started_at: value.started_at,
    router_url: routerUrl,
    http_url: httpUrl,
    token: value.token,
    services: [...value.services],
    aap_protocol_version: value.aap_protocol_version,
    bridge_version: value.bridge_version,
    ...(typeof value.runtime_version === 'string' ? { runtime_version: value.runtime_version } : {}),
    ...(typeof value.profile_directory === 'string' ? { profile_directory: value.profile_directory } : {}),
    ...(application ? { application } : {}),
    ...(launcher ? { launcher } : {}),
  }
}

export function recordPath(home: string, instanceId: string): string {
  return join(endpointsDirectory(home), `${instanceId}.json`)
}

/** Write the record atomically, readable by its owner only. */
export async function writeRecord(home: string, record: EndpointRecord): Promise<string> {
  const directory = endpointsDirectory(home)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = recordPath(home, record.instance_id)
  const temporary = join(directory, `.${record.instance_id}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    if (process.platform !== 'win32') await chmod(temporary, 0o600)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
  return path
}

/** Every well-formed record, newest first. Unreadable or foreign files are skipped. */
export async function readRecords(home: string): Promise<StoredRecord[]> {
  const directory = endpointsDirectory(home)
  let names: string[]
  try { names = await readdir(directory) } catch { return [] }
  const records: StoredRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const path = join(directory, name)
    try {
      const record = parseRecord(await readFile(path, 'utf8'))
      if (record && `${record.instance_id}.json` === name) records.push({ path, record })
    } catch { /* A record removed while listing is simply gone. */ }
  }
  return records.sort((a, b) => Date.parse(b.record.started_at) - Date.parse(a.record.started_at))
}

/** Whether a process with this id exists; EPERM still proves it does. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function recordMatchesOwner(text: string, expectedInstanceId: string, expectedPid: number): boolean {
  const record = parseRecord(text)
  return record !== undefined && record.instance_id === expectedInstanceId && record.pid === expectedPid
}

/** Remove an endpoint record only if it still belongs to the given instance ID and PID. */
export async function removeRecordIfOwned(path: string, expectedInstanceId: string, expectedPid: number): Promise<boolean> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return false
  }
  if (!recordMatchesOwner(text, expectedInstanceId, expectedPid)) return false
  try {
    await rm(path, { force: true })
    return true
  } catch {
    return false
  }
}

/** Synchronous ownership-checked removal for `process.once('exit', ...)` handlers. */
export function removeRecordIfOwnedSync(path: string, expectedInstanceId: string, expectedPid: number): boolean {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return false
  }
  if (!recordMatchesOwner(text, expectedInstanceId, expectedPid)) return false
  try {
    rmSync(path, { force: true })
    return true
  } catch {
    return false
  }
}
