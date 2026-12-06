/**
 * Embedded `meshcall-router` host for the DSH Agent Bridge plugin.
 *
 * - Listens strictly on `127.0.0.1` (port `0` = ephemeral by default).
 * - Writes a `0600` auth file atomically with two 256-bit API keys (`mk_...`) and NO `anonymous` user:
 *   - `server`: allowed only to register the configured service names under `instanceId`.
 *   - `client`: allowed only to call those services and `meshcall.router.v1.Registry/*` (never register).
 * - Connects a server `Mesh`, mounts the AAP (`aap.v1.Agents`, `aap.v1.Sessions`) and ACP (`aa.dsh.bridge.v1.Acp`)
 *   services, and tears down cleanly in reverse order on `close()`.
 */

import {
  findRouterBinary,
  LocalRouter,
  Mesh,
  Router,
  type RpcLogger,
  type RunningServer,
} from 'meshcall'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const REGISTRY_CALL_PATTERN = 'meshcall.router.v1.Registry/*'

export interface GeneratedApiKey {
  readonly id: string
  readonly key: string
  readonly keyHash: string
}

/**
 * Generates an API key matching `meshcall-router new-api-key <id>` format:
 * `mk_<id>_<64-hex>` with its SHA-256 hex digest for the router auth file.
 */
export function generateApiKey(id: string): GeneratedApiKey {
  if (!id || /[_:\r\n\s]/u.test(id)) {
    throw new Error(`Invalid API key id "${id}": must be non-empty without "_", ":" or whitespace`)
  }
  const secret = randomBytes(32).toString('hex')
  const key = `mk_${id}_${secret}`
  const keyHash = createHash('sha256').update(key, 'utf8').digest('hex')
  return { id, key, keyHash }
}

export interface BridgeLocalRouterOptions {
  /** Path where the `0600` router auth JSON file is written. */
  readonly authFilePath: string
  /** Per-instance UUID bound to both registration (`instance_ids`) and MeshCall calls. */
  readonly instanceId: string
  /** `@service` instances to mount under `instanceId`. */
  readonly services: readonly object[]
  /** Exact service names permitted for server registration and client calls. */
  readonly serviceNames: readonly string[]
  /** Loopback bind address (default: `'127.0.0.1'`). */
  readonly host?: string
  /** TCP port (`0` = ephemeral OS-assigned port, default: `0`). */
  readonly port?: number
  /** Optional explicit `meshcall-router` binary override. */
  readonly binaryPath?: string
  /** Optional MeshCall logger. */
  readonly logger?: RpcLogger
}

export interface BridgeLocalRouterHandle {
  readonly host: string
  readonly port: number
  readonly requestedPort: number
  readonly portFallbackReason?: string
  readonly url: string
  readonly httpUrl: string
  readonly pid: number | undefined
  readonly instanceId: string
  readonly clientToken: string
  readonly authFilePath: string
  close(): Promise<void>
}

async function writeAtomicAuthFile(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(dir, 0o700)
  const tmp = join(dir, `.${basename(filePath)}.${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, content, { mode: 0o600, flag: 'wx' })
    if (process.platform !== 'win32') await chmod(tmp, 0o600)
    await rename(tmp, filePath)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function startBridgeLocalRouter(
  options: BridgeLocalRouterOptions,
): Promise<BridgeLocalRouterHandle> {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const serverKey = generateApiKey('server')
  const clientKey = generateApiKey('client')
  const serviceNames = [...new Set(options.serviceNames)]

  const authDoc = {
    api_keys: [
      {
        id: serverKey.id,
        key_hash: serverKey.keyHash,
        roles: ['server'],
        register: serviceNames,
        instance_ids: [options.instanceId],
      },
      {
        id: clientKey.id,
        key_hash: clientKey.keyHash,
        roles: ['client'],
        call: [...serviceNames.map(name => `${name}/*`), REGISTRY_CALL_PATTERN],
      },
    ],
  }

  await writeAtomicAuthFile(options.authFilePath, `${JSON.stringify(authDoc, null, 2)}\n`)

  let router: LocalRouter | undefined
  let serverMesh: Mesh | undefined
  let runningServer: RunningServer | undefined

  let portFallbackReason: string | undefined

  try {
    const binaryPath = findRouterBinary(options.binaryPath)
    try {
      router = await LocalRouter.start({
        host,
        port,
        authFile: options.authFilePath,
        binaryPath,
      })
    } catch (error) {
      if (port <= 0) throw error
      portFallbackReason = error instanceof Error ? error.message : String(error)
      options.logger?.warning(
        `agent-bridge: configured router port ${port} unavailable (${portFallbackReason}); falling back to ephemeral port 0`,
      )
      router = await LocalRouter.start({
        host,
        port: 0,
        authFile: options.authFilePath,
        binaryPath,
      })
    }

    serverMesh = new Mesh(new Router(router.url), {
      token: serverKey.key,
      peerId: `dsh-agent-bridge-host-${options.instanceId.slice(0, 8)}`,
      ...(options.logger ? { logger: options.logger } : {}),
    })

    serverMesh.mount(...options.services, {
      instanceId: options.instanceId,
      accessLog: false,
      ...(options.logger ? { logger: options.logger } : {}),
    })

    runningServer = await serverMesh.startServing({
      instanceId: options.instanceId,
      accessLog: false,
      ...(options.logger ? { logger: options.logger } : {}),
    })
  } catch (error) {
    await runningServer?.close({ drain: false }).catch(() => undefined)
    await serverMesh?.close().catch(() => undefined)
    await router?.close().catch(() => undefined)
    await rm(options.authFilePath, { force: true }).catch(() => undefined)
    throw error
  }

  let closed = false
  const activeRouter = router
  const activeMesh = serverMesh
  const activeServer = runningServer

  return {
    host,
    port: activeRouter.boundPort,
    requestedPort: port,
    ...(portFallbackReason ? { portFallbackReason } : {}),
    url: activeRouter.url,
    httpUrl: activeRouter.httpUrl,
    pid: activeRouter.pid,
    instanceId: options.instanceId,
    clientToken: clientKey.key,
    authFilePath: options.authFilePath,
    async close() {
      if (closed) return
      closed = true
      await activeServer.close({ drain: false }).catch(() => undefined)
      await activeMesh.close().catch(() => undefined)
      await activeRouter.close().catch(() => undefined)
      await rm(options.authFilePath, { force: true }).catch(() => undefined)
    },
  }
}
