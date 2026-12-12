/**
 * Child-process entry for the embedded `connector-v3` runtime (`lib/connector.js`).
 * Strips `ELECTRON_RUN_AS_NODE` before starting `runCli` so spawned agent CLIs never inherit it.
 * When `DSH_BRIDGE_CONNECTOR_OVERRIDE` is set, resolves external dependencies from the plugin's own
 * `node_modules` via `module.registerHooks` and bootstraps the cached hot-update `.mjs` bundle.
 */
import { installSqliteWarningFilter, runCli } from '@anywhere-labs/aa-connector-v3'
import { realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

async function main(): Promise<void> {
  delete process.env.ELECTRON_RUN_AS_NODE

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

  installSqliteWarningFilter()

  // Backup watchdog for the long-lived `serve` child in case DSH dies abruptly without closing stdin.
  if (process.argv[2] === 'serve') {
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
  }

  const code = await runCli(process.argv.slice(2))
  process.exit(code)
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
