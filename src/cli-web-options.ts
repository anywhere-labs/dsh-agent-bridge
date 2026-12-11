/** Pure browser-safe validation and normalization for CLI Web UI listen options (`--host`, `--port`). */
import type { CliWebStartupOptions, StartupSettings } from './management-contract.js'

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && (port === 0 || (port >= 1024 && port <= 65535))
}

export function parsePortInput(text: string): { valid: boolean; port: number | undefined } {
  const trimmed = text.trim()
  if (trimmed === '') return { valid: true, port: undefined }
  if (!/^\d+$/u.test(trimmed)) return { valid: false, port: undefined }
  const port = Number(trimmed)
  return { valid: isValidPort(port), port }
}

function parseIpv4(input: string): readonly [number, number, number, number] | undefined {
  const parts = input.split('.')
  if (parts.length !== 4) return undefined
  const octets: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return undefined
    const n = Number(part)
    if (n < 0 || n > 255) return undefined
    octets.push(n)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function parseIpv6Side(segment: string, allowIpv4Tail: boolean): number[] | undefined {
  if (segment === '') return []
  const parts = segment.split(':')
  const groups: number[] = []
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (part.includes('.')) {
      if (!allowIpv4Tail || i !== parts.length - 1) return undefined
      const ipv4 = parseIpv4(part)
      if (!ipv4) return undefined
      groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
      continue
    }
    if (!/^[0-9a-fA-F]{1,4}$/u.test(part)) return undefined
    groups.push(Number.parseInt(part, 16))
  }
  return groups
}

function parseIpv6(input: string): readonly number[] | undefined {
  if (!input || input.includes('[') || input.includes(']') || /\s/u.test(input)) return undefined
  const firstCompress = input.indexOf('::')
  if (firstCompress === -1) {
    const groups = parseIpv6Side(input, true)
    return groups && groups.length === 8 ? groups : undefined
  }
  if (input.includes('::', firstCompress + 2)) return undefined
  const left = parseIpv6Side(input.slice(0, firstCompress), false)
  const right = parseIpv6Side(input.slice(firstCompress + 2), true)
  if (!left || !right) return undefined
  const missing = 8 - left.length - right.length
  if (missing < 1) return undefined
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isWildcardIpv6(groups: readonly number[]): boolean {
  if (groups.every(g => g === 0)) return true
  return groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
    && groups[4] === 0 && groups[5] === 0xffff && groups[6] === 0 && groups[7] === 0
}

export type CliWebHostValidation =
  | { valid: true; host: string }
  | { valid: false; reason: 'invalid' | 'wildcard' }

export function validateCliWebHost(raw: string): CliWebHostValidation {
  const trimmed = raw.trim()
  if (trimmed === '') return { valid: true, host: '' }
  if (/\s/u.test(trimmed)) return { valid: false, reason: 'invalid' }
  const zoneIdx = trimmed.indexOf('%')
  if (zoneIdx !== -1) {
    const zone = trimmed.slice(zoneIdx + 1)
    if (!zone) return { valid: false, reason: 'invalid' }
    const addr = trimmed.slice(0, zoneIdx)
    const ipv6 = parseIpv6(addr)
    if (!ipv6) return { valid: false, reason: 'invalid' }
    if (isWildcardIpv6(ipv6)) return { valid: false, reason: 'wildcard' }
    return { valid: true, host: trimmed }
  }
  const ipv4 = parseIpv4(trimmed)
  if (ipv4) {
    return ipv4.every(octet => octet === 0)
      ? { valid: false, reason: 'wildcard' }
      : { valid: true, host: trimmed }
  }
  const ipv6 = parseIpv6(trimmed)
  if (ipv6) {
    return isWildcardIpv6(ipv6)
      ? { valid: false, reason: 'wildcard' }
      : { valid: true, host: trimmed }
  }
  return { valid: false, reason: 'invalid' }
}

export type CliWebCommandValidation =
  | { valid: true; command: string }
  | { valid: false; reason: 'multiline' | 'too-long' }

const MAX_CLI_WEB_COMMAND_LENGTH = 2048

export function validateCliWebCommand(raw: string): CliWebCommandValidation {
  if (/[\r\n\0]/u.test(raw)) return { valid: false, reason: 'multiline' }
  const trimmed = raw.trim()
  if (trimmed === '') return { valid: true, command: '' }
  if (trimmed.length > MAX_CLI_WEB_COMMAND_LENGTH) return { valid: false, reason: 'too-long' }
  return { valid: true, command: trimmed }
}

export function normalizeCliWebOptions(raw: unknown): CliWebStartupOptions | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid CLI web startup options')
  }
  const entry = raw as Record<string, unknown>
  let host = ''
  if (entry.host !== undefined) {
    if (typeof entry.host !== 'string') throw new Error('Invalid CLI web listen host')
    const checked = validateCliWebHost(entry.host)
    if (!checked.valid) {
      throw new Error(checked.reason === 'wildcard'
        ? 'Invalid CLI web listen host: wildcard address is not allowed'
        : 'Invalid CLI web listen host')
    }
    host = checked.host
  }
  let port: number | undefined
  if (entry.port !== undefined) {
    if (typeof entry.port !== 'number' || !isValidPort(entry.port)) {
      throw new Error('Invalid CLI web listen port: must be 0 or 1024–65535')
    }
    port = entry.port
  }
  let command = ''
  if (entry.command !== undefined) {
    if (typeof entry.command !== 'string') throw new Error('Invalid CLI launch command')
    const checked = validateCliWebCommand(entry.command)
    if (!checked.valid) {
      throw new Error(checked.reason === 'multiline'
        ? 'Invalid CLI launch command: multi-line commands are not allowed'
        : 'Invalid CLI launch command: exceeds maximum length')
    }
    command = checked.command
  }
  if (!host && port === undefined && !command) return undefined
  return {
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(command ? { command } : {}),
  }
}

export function applyCliWebDraft(
  settings: StartupSettings,
  appId: string,
  hostText: string,
  portText: string,
  commandText = '',
): StartupSettings {
  const checkedHost = validateCliWebHost(hostText)
  const parsedPort = parsePortInput(portText)
  const checkedCommand = validateCliWebCommand(commandText)
  const normalized = normalizeCliWebOptions({
    ...(checkedHost.valid && checkedHost.host ? { host: checkedHost.host } : {}),
    ...(parsedPort.valid && parsedPort.port !== undefined ? { port: parsedPort.port } : {}),
    ...(checkedCommand.valid && checkedCommand.command ? { command: checkedCommand.command } : {}),
  })
  const nextMap: Record<string, CliWebStartupOptions> = { ...(settings.cliWeb ?? {}) }
  if (normalized) nextMap[appId] = normalized
  else delete nextMap[appId]
  const { cliWeb: _prev, ...rest } = settings
  return Object.keys(nextMap).length > 0 ? { ...rest, cliWeb: nextMap } : rest
}
