/**
 * Child-process entry for the embedded `connector-v3` runtime (`lib/connector.js`).
 * Strips `ELECTRON_RUN_AS_NODE` before starting `runCli` so spawned agent CLIs never inherit it.
 */
import { installSqliteWarningFilter, runCli } from '@anywhere-labs/aa-connector-v3'

delete process.env.ELECTRON_RUN_AS_NODE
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

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exit(code)
  },
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  },
)
