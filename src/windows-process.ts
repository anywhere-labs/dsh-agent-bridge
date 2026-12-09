/**
 * Stateless Windows process inspection, orphan filtering, and process-tree termination helpers.
 * Node built-ins only; shared across autostart, application lookup, Desktop detection, and supervision.
 */
import { execFile, type ChildProcess } from 'node:child_process'
import { win32 } from 'node:path'

export interface ScriptResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

export type RunPowerShell = (script: string, env: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<ScriptResult>
export type RunTasklist = (env: NodeJS.ProcessEnv) => Promise<ScriptResult>
export type RunTaskkill = (pid: number, env: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<ScriptResult>

export interface TasklistRow {
  readonly image: string
  readonly pid: number
}

export interface ProcessRow {
  readonly pid: number
  readonly command: string
  readonly executablePath?: string
}

function systemRoot(env: NodeJS.ProcessEnv): string {
  return Object.entries(env).find(([name]) => name.toLowerCase() === 'systemroot')?.[1] || 'C:\\Windows'
}

/** Windows PowerShell 5.1, resolved under SystemRoot so `PATH` cannot replace it. */
export function windowsPowerShell(env: NodeJS.ProcessEnv): string {
  return win32.join(systemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** Windows `tasklist.exe`, resolved under SystemRoot so `PATH` cannot replace it. */
export function windowsTasklist(env: NodeJS.ProcessEnv): string {
  return win32.join(systemRoot(env), 'System32', 'tasklist.exe')
}

/** Windows `taskkill.exe`, resolved under SystemRoot so `PATH` cannot replace it. */
export function windowsTaskkill(env: NodeJS.ProcessEnv): string {
  return win32.join(systemRoot(env), 'System32', 'taskkill.exe')
}

/** List Windows processes as CSV without headers via native `tasklist.exe` (fast-path, no .NET CLR startup). */
export function runTasklist(env: NodeJS.ProcessEnv): Promise<ScriptResult> {
  return new Promise(resolve => {
    execFile(windowsTasklist(env), ['/NH', '/FO', 'CSV'],
      { env, windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error === null) { resolve({ code: 0, stdout, stderr }); return }
        resolve({
          code: typeof error.code === 'number' ? error.code : null,
          stdout,
          stderr: stderr || (error.killed ? 'no answer within 10 s' : error.message),
        })
      })
  })
}

/** Run a one-line PowerShell script without a console window; keep stdout ASCII/Base64. */
export function runPowerShell(script: string, env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<ScriptResult> {
  return new Promise(resolve => {
    execFile(windowsPowerShell(env), ['-NoProfile', '-NonInteractive', '-Command', script],
      { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error === null) { resolve({ code: 0, stdout, stderr }); return }
        resolve({
          code: typeof error.code === 'number' ? error.code : null,
          stdout,
          stderr: stderr || (error.killed ? `no answer within ${Math.round(timeoutMs / 1000)} s` : error.message),
        })
      })
  })
}

/** Terminate a Windows process tree via native `taskkill.exe /PID <pid> /T /F`. */
export function runTaskkill(pid: number, env: NodeJS.ProcessEnv, timeoutMs = 5_000): Promise<ScriptResult> {
  return new Promise(resolve => {
    execFile(windowsTaskkill(env), ['/PID', String(pid), '/T', '/F'],
      { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error === null) { resolve({ code: 0, stdout, stderr }); return }
        resolve({
          code: typeof error.code === 'number' ? error.code : null,
          stdout,
          stderr: stderr || (error.killed ? `no answer within ${Math.round(timeoutMs / 1000)} s` : error.message),
        })
      })
  })
}

/** Parse `tasklist /NH /FO CSV` output into lower-cased image names and PIDs. */
export function parseTasklistCsv(output: string): TasklistRow[] {
  const rows: TasklistRow[] = []
  for (const line of output.split(/\r?\n/u)) {
    const match = /^"([^"]+)","(\d+)"/u.exec(line.trim())
    if (!match) continue
    rows.push({ image: match[1]!.toLowerCase(), pid: Number(match[2]) })
  }
  return rows
}

/**
 * Fetch command lines and executable paths through CIM only for matching process IDs.
 * Base64 preserves Unicode paths across the PowerShell console code page, and handles are disposed per process.
 * Skips unstarted `CREATE_SUSPENDED` orphans (0 CPU ticks, every thread stuck in Wait/Suspended for >= 1s)
 * after short-circuiting live processes with CPU time so thread enumeration runs only on zero-CPU candidates.
 */
const WINDOWS_PROCESSES = `
$ErrorActionPreference = 'Stop'
$names = ConvertFrom-Json $env:DSH_BRIDGE_PROCESS_NAMES
$excludePid = if ($env:DSH_BRIDGE_LAUNCHER_PID -match '^\\d+$') { [int]$env:DSH_BRIDGE_LAUNCHER_PID } else { 0 }
$ids = @(foreach ($name in $names) {
  foreach ($p in [Diagnostics.Process]::GetProcessesByName($name)) {
    try {
      if ($excludePid -gt 0 -and $p.Id -eq $excludePid) { continue }
      try { if ($p.HasExited) { continue } } catch {}
      $suspendedOrphan = $false
      try {
        if ($p.TotalProcessorTime.Ticks -eq 0 -and ([DateTime]::Now - $p.StartTime).TotalSeconds -ge 1) {
          $threads = @($p.Threads)
          if ($threads.Count -gt 0) {
            $active = @($threads | Where-Object { $_.ThreadState -ne 'Wait' -or $_.WaitReason -ne 'Suspended' })
            if ($active.Count -eq 0) { $suspendedOrphan = $true }
          }
        }
      } catch {}
      if ($suspendedOrphan) { continue }
      $p.Id
    } finally {
      $p.Dispose()
    }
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

/** Parse Base64-encoded JSON rows produced by `WINDOWS_PROCESSES`; single items come as an object instead of an array. */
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

export interface QueryWindowsProcessesOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly excludePid?: number
  readonly skipTasklist?: boolean
  readonly timeoutMs?: number
  readonly tasklist?: RunTasklist
  readonly powershell?: RunPowerShell
}

/**
 * Inspect Windows processes matching `imageNames`, using the fast `tasklist.exe` gate when all names are ASCII
 * unless `skipTasklist` is set by a caller that already checked `tasklist`.
 */
export async function queryWindowsProcesses(
  imageNames: readonly string[],
  options: QueryWindowsProcessesOptions = {},
): Promise<ProcessRow[]> {
  const uniqueImages = [...new Set(imageNames.filter(Boolean))]
  if (uniqueImages.length === 0) return []
  const env = options.env ?? process.env
  const excludePid = options.excludePid ?? 0
  if (!options.skipTasklist && uniqueImages.every(name => /^[\x20-\x7e]+$/u.test(name))) {
    const fast = await (options.tasklist ?? runTasklist)(env)
    if (fast.code === 0) {
      const parsed = parseTasklistCsv(fast.stdout)
      const targetImages = new Set(uniqueImages.map(name => name.toLowerCase()))
      if (parsed.length > 0 && !parsed.some(row => row.pid !== excludePid && targetImages.has(row.image))) {
        return []
      }
    }
  }
  const names = [...new Set(uniqueImages.map(name => name.replace(/\.exe$/iu, '')))]
  const result = await (options.powershell ?? runPowerShell)(
    WINDOWS_PROCESSES,
    {
      ...env,
      DSH_BRIDGE_PROCESS_NAMES: JSON.stringify(names),
      DSH_BRIDGE_LAUNCHER_PID: String(excludePid),
    },
    options.timeoutMs,
  )
  if (result.code !== 0) {
    throw new Error(`Cannot list processes: ${result.stderr.trim() || `Windows PowerShell exited ${result.code}`}`)
  }
  return windowsProcessRows(result.stdout)
}

/** Electron crashpad_handler on Windows spawns the main executable itself without `--type=`. */
export function isCrashpadArgs(args: string): boolean {
  if (/(?:^|\s)--(?:initial-client-data|crashpad-handler)(?:=|\s|$)/iu.test(args)) return true
  if (/(?:^|\s)--monitor-self(?:[=\s-]|$)/iu.test(args)) return true
  return /(?:^|\s)--database=\S/iu.test(args)
    && /(?:^|\s)--(?:no-rate-limit|metrics-dir=|annotation=|url=)/iu.test(args)
}

/** Chromium/Electron helper child processes (renderer, gpu, utility, network, crashpad). */
export function isChromiumHelperArgs(args: string): boolean {
  if (/(?:^|\s)--type(?:=|\s)/iu.test(args)) return true
  return /(?:^|\s)--(?:utility-sub-type|service-sandbox-type|mojo-platform-channel-handle|field-trial-handle|renderer-client-id|gpu-preferences)=/iu.test(args)
}

export type KillableChild = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'>

export interface TerminateProcessTreeOptions {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: NodeJS.Signals
  readonly ownPid?: number
  readonly timeoutMs?: number
  readonly taskkill?: RunTaskkill
}

/**
 * Terminate a spawned child and, on Windows, its entire descendant tree so grandchildren do not linger as orphans.
 * Checks live exit state before calling `taskkill` to prevent PID-reuse collisions.
 */
export async function terminateProcessTree(
  child: KillableChild | undefined,
  options: TerminateProcessTreeOptions = {},
): Promise<void> {
  if (!child) return
  if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    try { child.kill(options.signal ?? 'SIGTERM') } catch { /* Already exited. */ }
    return
  }
  const pid = child.pid
  const ownPid = options.ownPid ?? process.pid
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid === ownPid) return
  const result = await (options.taskkill ?? runTaskkill)(pid, options.env ?? process.env, options.timeoutMs)
  if (result.code === 0 || result.code === 128) return
  if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return
  try { child.kill('SIGKILL') } catch { /* Already exited or unkillable. */ }
}
