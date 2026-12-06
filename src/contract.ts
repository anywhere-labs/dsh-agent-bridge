/**
 * The local RPC contract, version 1: the identifiers a client and the plugin
 * share, and what `info` answers. Node built-ins only.
 *
 * Within a contract version only additions are allowed: new optional fields in
 * endpoint records and in `info`, and new methods. Anything else (renaming or
 * removing a field, a method, or changing the endpoint record schema) takes
 * the next version, which renames the service and writes records of that
 * version; clients of another version skip such records. The package version
 * follows semver for this contract.
 */

/** The contract version, carried by the service name, endpoint records and `info`. */
export const CONTRACT_VERSION = 1
/** Protocol name reported by `info`. */
export const PROTOCOL = 'agents-anywhere-dsh-agent-bridge'
/** Targeted MeshCall service the plugin serves on its local Router; one duplex call per ACP connection. */
export const RPC_SERVICE = 'aa.dsh.bridge.v1.Acp'

/** AAP metadata advertised in `info` responses (never includes secrets/tokens). */
export interface AapEndpointInfo {
  protocolVersion: string
  services: readonly string[]
  instanceId: string
  routerUrl: string
  httpUrl: string
  requestedPort?: number
  portFallbackReason?: string
}

/** What `info` reports. Later releases of this contract version may add fields. */
export type BridgeInfo = {
  protocol: typeof PROTOCOL
  version: typeof CONTRACT_VERSION
  /** ACP protocol version the bridge speaks; `initialize` still negotiates it per connection. */
  acpProtocolVersion: number
  bridgeVersion: string
  /** The DSH release the plugin runs in, when it could read it. */
  runtimeVersion?: string
  /** The DSH process. */
  pid: number
  /** ACP connections open now. */
  connections: number
  /** DSH sessions those connections follow. */
  followed: number
  /** Whether DSH delivers approvals and questions to the bridge yet. */
  interactions: { approvals: boolean, questions: boolean }
  /** Native AAP v0.1 services co-hosted on the same local MeshCall Router. */
  aap?: AapEndpointInfo
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function validUrlWithProtocols(value: unknown, protocols: readonly string[]): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  try {
    const parsed = new URL(value)
    return protocols.includes(parsed.protocol) ? value : undefined
  } catch {
    return undefined
  }
}

export function parseAapInfo(value: unknown): AapEndpointInfo | undefined {
  const aap = object(value)
  if (!aap || typeof aap.protocolVersion !== 'string' || !aap.protocolVersion) return undefined
  if (!Array.isArray(aap.services) || aap.services.length === 0
    || !aap.services.every((s): s is string => typeof s === 'string' && s.length > 0)) {
    return undefined
  }
  if (typeof aap.instanceId !== 'string' || !aap.instanceId) return undefined
  const routerUrl = validUrlWithProtocols(aap.routerUrl, ['ws:', 'wss:'])
  const httpUrl = validUrlWithProtocols(aap.httpUrl, ['http:', 'https:'])
  if (!routerUrl || !httpUrl) return undefined
  return {
    protocolVersion: aap.protocolVersion,
    services: [...aap.services],
    instanceId: aap.instanceId,
    routerUrl,
    httpUrl,
    ...(typeof aap.requestedPort === 'number' && Number.isInteger(aap.requestedPort) && aap.requestedPort >= 0
      ? { requestedPort: aap.requestedPort }
      : {}),
    ...(typeof aap.portFallbackReason === 'string' && aap.portFallbackReason
      ? { portFallbackReason: aap.portFallbackReason }
      : {}),
  }
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** An `info` answer of this contract version; fields added later pass through. Undefined for anything else. */
export function parseInfo(value: unknown): BridgeInfo | undefined {
  const info = object(value)
  const interactions = object(info?.interactions)
  if (!info || info.protocol !== PROTOCOL || info.version !== CONTRACT_VERSION || !count(info.acpProtocolVersion)
    || typeof info.bridgeVersion !== 'string' || (info.runtimeVersion !== undefined && typeof info.runtimeVersion !== 'string')
    || !count(info.pid) || !count(info.connections) || !count(info.followed)
    || typeof interactions?.approvals !== 'boolean' || typeof interactions.questions !== 'boolean') return undefined
  if (info.aap !== undefined) {
    const aap = parseAapInfo(info.aap)
    if (!aap) return undefined
  }
  return info as unknown as BridgeInfo
}
