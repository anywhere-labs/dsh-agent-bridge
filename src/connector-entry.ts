/**
 * Child-process entry for the embedded `connector-v3` runtime (`lib/connector.js`).
 * Strips `ELECTRON_RUN_AS_NODE` before starting `runCli` so spawned agent CLIs never inherit it.
 * When `DSH_BRIDGE_CONNECTOR_OVERRIDE` is set, resolves external dependencies from the plugin's own
 * `node_modules` via `module.registerHooks` and bootstraps the cached hot-update `.mjs` bundle.
 */
import { installSqliteWarningFilter, runCli } from '@anywhere-labs/aa-connector-v3'
import { existsSync, realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

function installArchivedMeshcallRouterHook(): void {
  const selfPath = fileURLToPath(import.meta.url)
  const marker = `${sep}app.asar${sep}`
  const idx = selfPath.indexOf(marker)
  if (idx < 0) return
  const archive = selfPath.slice(0, idx + marker.length - 1)
  const source = `${pathToFileURL(archive).href}/`
  const destination = `${pathToFileURL(`${archive}.unpacked`).href}/`
  const pattern = /\/node_modules\/meshcall-router-(?:darwin|win32|linux)-[^/]+\//u
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context)
      if (!resolved.url.startsWith('file:') || !pattern.test(new URL(resolved.url).pathname)) return resolved
      const canonical = pathToFileURL(realpathSync(fileURLToPath(resolved.url))).href
      if (!canonical.startsWith(source)) return resolved
      const targetPath = fileURLToPath(destination + canonical.slice(source.length))
      if (!existsSync(targetPath)) return resolved
      return {
        ...resolved,
        url: pathToFileURL(realpathSync(targetPath)).href,
      }
    },
  })
}

async function main(): Promise<void> {
  delete process.env.ELECTRON_RUN_AS_NODE
  installArchivedMeshcallRouterHook()
  installSqliteWarningFilter()

  // Backup watchdog in case the parent DSH process dies abruptly without closing stdin.
  const parent = process.ppid
  const watchdog = setInterval(() => {
    try {
      process.kill(parent, 0)
    } catch {
      clearInterval(watchdog)
      try {
        process.kill(process.pid, 'SIGTERM')
      } catch {
        process.exit(1)
      }
    }
  }, 5_000)
  watchdog.unref()

  const override = process.env.DSH_BRIDGE_CONNECTOR_OVERRIDE?.trim()
  if (override) {
    delete process.env.DSH_BRIDGE_CONNECTOR_OVERRIDE
    let resolvedOverride = override
    try { resolvedOverride = realpathSync(override) } catch {}
    const bundleUrl = pathToFileURL(resolvedOverride).href
    const rawBundleUrl = pathToFileURL(override).href
    const baseUrl = import.meta.url
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (context.parentURL === bundleUrl || context.parentURL === rawBundleUrl)
          && !specifier.startsWith('.')
          && !specifier.startsWith('/')
          && !specifier.startsWith('file:')
          && !specifier.startsWith('node:')
        ) {
          return nextResolve(specifier, { ...context, parentURL: baseUrl })
        }
        return nextResolve(specifier, context)
      },
    })
    await import(bundleUrl)
    return
  }

  const code = await runCli(process.argv.slice(2))
  process.exit(code)
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
