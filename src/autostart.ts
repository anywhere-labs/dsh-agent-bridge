/**
 * Starting DSH Desktop for the launcher when no DSH that loaded the plugin is running.
 *
 * The launcher runs on the executable of the DSH Desktop that wrote it (Electron in Node mode),
 * so that executable names the app to start. macOS starts the app through LaunchServices
 * (`open`): as a child of the editor it would count the editor as its responsible process,
 * which breaks Local Network access (anywhere-labs/deepseek-harness-desktop#1515). Windows and
 * Linux start the executable itself, detached, without this process's Node-mode variables.
 * DSH Desktop then starts with its tray only; releases without that argument open their window.
 *
 * An app without such a start (the official Desktop) is started by explorer on Windows, with its
 * first window hidden. Started by this process, it would inherit the editor's right to take the
 * foreground, and its hidden window would take keyboard focus from the editor seconds later.
 * Node built-ins only.
 */

import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createConnection, createServer, type AddressInfo } from 'node:net'
import { dirname, posix, win32 } from 'node:path'

/** DSH Desktop's argument for a start with the tray only, no window; a running instance leaves its windows alone. */
export const BACKGROUND_ARGUMENT = '--next-background'

/** How to start one DSH Desktop. */
export interface DesktopLaunch {
  /** The app's name, for messages. */
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  /** `open` exits once LaunchServices started the app; a directly started app is not waited for. */
  readonly waitForExit: boolean
  readonly environment?: NodeJS.ProcessEnv
  readonly cwd?: string
  /**
   * Hide the console of a process without windows of its own (Electron in Node mode). Never for an
   * app: Windows would hide the first window the app shows, such as Next/Beta's first tray click.
   */
  readonly windowsHide?: boolean
  /**
   * Windows: explorer starts `command`, without arguments, with its first window hidden, provided
   * explorer's environment gives the app `dshHome` as its data directory. Otherwise, or when explorer
   * cannot, the app is started directly with `environment`.
   */
  readonly hiddenStart?: {
    readonly dshHome: string
    readonly homeEnvVar?: string
    readonly defaultHomeDir?: string
  }
  /**
   * macOS and older Windows Next/Beta without native `--next-background`: pass `--inspect=127.0.0.1:<port>`
   * via `open --args` (macOS) or directly (Windows), patch `BrowserWindow.prototype.{show,focus,maximize}`
   * over loopback CDP to swallow the first top-level resizable window's initial reveal, then close the inspector.
   */
  readonly inspectorHiddenStart?: boolean
}

/** The `.app` bundle whose main executable is `executable` (`…/Name.app/Contents/MacOS/Name`). */
export function appBundle(executable: string): string | undefined {
  const macos = posix.dirname(executable)
  const contents = posix.dirname(macos)
  const bundle = posix.dirname(contents)
  if (posix.basename(macos) !== 'MacOS' || posix.basename(contents) !== 'Contents' || !bundle.endsWith('.app')) return undefined
  return bundle
}

/**
 * The DSH Desktop this launcher belongs to.
 * @param executable - `process.execPath` of the launcher.
 * @param platform - Node platform.
 * @param electron - whether the launcher runs on Electron; a launcher on plain Node has no app to start.
 * @returns how to start it, or undefined when there is none.
 */
export function desktopLaunch(executable: string, platform: NodeJS.Platform, electron: boolean): DesktopLaunch | undefined {
  if (!electron) return undefined
  if (platform === 'darwin') {
    const bundle = appBundle(executable)
    if (bundle === undefined) return undefined
    // `-n` starts a new instance even when one runs: it hands the argument to the running one and exits.
    return { name: posix.basename(bundle, '.app'), command: 'open', args: ['-n', '-g', bundle, '--args', BACKGROUND_ARGUMENT], waitForExit: true }
  }
  const path = platform === 'win32' ? win32 : posix
  const base = path.basename(executable)
  return { name: platform === 'win32' ? base.replace(/\.exe$/iu, '') : base, command: executable, args: [BACKGROUND_ARGUMENT], waitForExit: false }
}

/** Variables that put Electron in Node mode or load code into Node: the app must start as itself. */
const NODE_MODE_VARIABLES = /^(?:ELECTRON_RUN_AS_NODE|ELECTRON_NO_ATTACH_CONSOLE|NODE_OPTIONS)$/iu

/** The environment of a directly started app: this one without the Node-mode variables. */
export function launchEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !NODE_MODE_VARIABLES.test(name)))
}

export type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

/** How a Windows PowerShell script ended; `code` is null when it did not start or did not finish. */
export interface ScriptResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

export type RunPowerShell = (script: string, env: NodeJS.ProcessEnv) => Promise<ScriptResult>
export type RunTasklist = (env: NodeJS.ProcessEnv) => Promise<ScriptResult>

/** Windows PowerShell 5.1, part of every supported Windows release; by path, so `PATH` cannot replace it. */
export function windowsPowerShell(env: NodeJS.ProcessEnv): string {
  const root = Object.entries(env).find(([name]) => name.toLowerCase() === 'systemroot')?.[1]
  return win32.join(root || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** Windows `tasklist.exe` by SystemRoot path, so `PATH` cannot replace it. */
export function windowsTasklist(env: NodeJS.ProcessEnv): string {
  const root = Object.entries(env).find(([name]) => name.toLowerCase() === 'systemroot')?.[1]
  return win32.join(root || 'C:\\Windows', 'System32', 'tasklist.exe')
}

/** List Windows processes as CSV without headers via native `tasklist.exe` (fast-path, no .NET CLR startup). */
export function runTasklist(env: NodeJS.ProcessEnv): Promise<ScriptResult> {
  return new Promise(resolve => {
    execFile(windowsTasklist(env), ['/NH', '/FO', 'CSV'],
      { env, windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error === null) { resolve({ code: 0, stdout, stderr }); return }
        resolve({ code: typeof error.code === 'number' ? error.code : null, stdout,
          stderr: stderr || (error.killed ? 'no answer within 10 s' : error.message) })
      })
  })
}

/** Run a one-line script without a console window. Its output is read as UTF-8; keep it ASCII. */
export function runPowerShell(script: string, env: NodeJS.ProcessEnv): Promise<ScriptResult> {
  return new Promise(resolve => {
    execFile(windowsPowerShell(env), ['-NoProfile', '-NonInteractive', '-Command', script],
      { env, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error === null) { resolve({ code: 0, stdout, stderr }); return }
        resolve({ code: typeof error.code === 'number' ? error.code : null, stdout,
          stderr: stderr || (error.killed ? 'no answer within 30 s' : error.message) })
      })
  })
}

/**
 * Explorer starts the app through the desktop's folder view (`ShellWindows.FindWindowSW` with SWC_DESKTOP 8 and
 * SWFO_NEEDDISPATCH 1, then `IShellDispatch2.ShellExecute` with SW_HIDE 0), so the app is explorer's child and
 * gets explorer's environment. First the script resolves the data directory that environment gives DSH: the
 * user's `DSH_HOME`, else the machine's, else `~\.dsh` (`~` expanded like DSH does). Exit 3: another directory;
 * exit 4: no desktop to ask. Inputs arrive as environment variables, never inside the script.
 */
const EXPLORER_START = [
  "$ErrorActionPreference = 'Stop'",
  "$homeVar = if ([string]::IsNullOrWhiteSpace($env:DSH_BRIDGE_START_HOME_VAR)) { 'DSH_HOME' } else { $env:DSH_BRIDGE_START_HOME_VAR }",
  "$defaultDir = if ([string]::IsNullOrWhiteSpace($env:DSH_BRIDGE_START_DEFAULT_DIR)) { '.dsh' } else { $env:DSH_BRIDGE_START_DEFAULT_DIR }",
  "$configured = [Environment]::GetEnvironmentVariable($homeVar, 'User')",
  "if ([string]::IsNullOrWhiteSpace($configured)) { $configured = [Environment]::GetEnvironmentVariable($homeVar, 'Machine') }",
  "if ([string]::IsNullOrWhiteSpace($configured)) { $configured = Join-Path $env:USERPROFILE $defaultDir } elseif ($configured -eq '~') { $configured = $env:USERPROFILE } elseif ($configured.StartsWith('~/') -or $configured.StartsWith('~\\')) { $configured = Join-Path $env:USERPROFILE $configured.Substring(2) }",
  "if ([IO.Path]::GetFullPath($configured).TrimEnd('\\') -ne [IO.Path]::GetFullPath($env:DSH_BRIDGE_START_HOME).TrimEnd('\\')) { exit 3 }",
  '$hwnd = 0',
  '$desktop = (New-Object -ComObject Shell.Application).Windows().FindWindowSW(0, $null, 8, [ref]$hwnd, 1)',
  'if ($null -eq $desktop) { exit 4 }',
  "$desktop.Document.Application.ShellExecute($env:DSH_BRIDGE_START_FILE, '', $env:DSH_BRIDGE_START_DIRECTORY, 'open', 0)",
  "[Console]::Out.WriteLine('started')",
].join('; ')

/** What starting the app did. */
export interface StartedDesktop {
  /** The process this launcher started: `open` or the app; none when explorer started the app. */
  readonly child?: ChildProcess
  /** Why explorer did not start the app hidden; it was then started directly and may show a window. */
  readonly notHidden?: string
}

export interface StartOptions {
  readonly spawn?: Spawn
  readonly env?: NodeJS.ProcessEnv
  readonly powershell?: RunPowerShell
  readonly inspectPort?: () => Promise<number>
  readonly inspectTimeoutMs?: number
}

/** Append `--inspect=127.0.0.1:<port>` directly for executables, or after `--args` for macOS `open`. */
export function withInspectArgument(command: string, args: readonly string[], port: number): string[] {
  const flag = `--inspect=127.0.0.1:${port}`
  if (command === 'open') return args.includes('--args') ? [...args, flag] : [...args, '--args', flag]
  return [...args, flag]
}

/**
 * Evaluated inside the launched Electron main process via CDP `Runtime.evaluate`.
 * Swallows only the first `show()` of a top-level resizable window and immediately closes the inspector.
 */
export const INSPECTOR_HIDE_FIRST_SHOW_SCRIPT = `(async () => {
  let inspector
  try {
    inspector = process.getBuiltinModule?.('node:inspector') ?? await import('node:inspector')
  } catch {}
  try {
    let electron
    try {
      const mod = await import('electron')
      electron = mod.default ?? mod
    } catch {}
    if (!electron) {
      electron = process.getBuiltinModule?.('node:module')?.createRequire?.(process.execPath)?.('electron')
    }
    const { app, BrowserWindow } = electron ?? {}
    if (!app || !BrowserWindow) return { ok: false, reason: 'no-electron' }
    const isMainWindow = (w) => typeof w?.isResizable === 'function' && w.isResizable()
      && (!w.getParentWindow || w.getParentWindow() === null)
    const alreadyVisible = BrowserWindow.getAllWindows().some(w => !w.isDestroyed() && w.isVisible() && isMainWindow(w))
    if (alreadyVisible) return { ok: false, reason: 'already-visible' }
    const findDescriptor = (start, name) => {
      let current = start
      while (current) {
        const desc = Object.getOwnPropertyDescriptor(current, name)
        if (desc && typeof desc.value === 'function') return { owner: current, descriptor: desc }
        current = Object.getPrototypeOf(current)
      }
      return undefined
    }
    const showFound = findDescriptor(BrowserWindow.prototype, 'show')
    if (!showFound) return { ok: false, reason: 'no-show-descriptor' }
    const focusFound = findDescriptor(BrowserWindow.prototype, 'focus')
    const maximizeFound = findDescriptor(BrowserWindow.prototype, 'maximize')
    let armed = true
    let suppressedWindow = null
    let followupScheduled = false
    let safetyTimer
    const restoreFollowups = () => {
      followupScheduled = false
      suppressedWindow = null
      if (focusFound) { try { Object.defineProperty(focusFound.owner, 'focus', focusFound.descriptor) } catch {} }
      if (maximizeFound) { try { Object.defineProperty(maximizeFound.owner, 'maximize', maximizeFound.descriptor) } catch {} }
      app.off('activate', restoreFollowups)
      app.off('second-instance', restoreFollowups)
      app.off('open-url', restoreFollowups)
    }
    const scheduleFollowupRestore = () => {
      if (followupScheduled) return
      followupScheduled = true
      app.once('activate', restoreFollowups)
      app.once('second-instance', restoreFollowups)
      app.once('open-url', restoreFollowups)
      queueMicrotask(restoreFollowups)
    }
    const restoreShow = () => {
      if (!armed) return
      armed = false
      try { Object.defineProperty(showFound.owner, 'show', showFound.descriptor) } catch {}
      if (safetyTimer !== undefined) { clearTimeout(safetyTimer); safetyTimer = undefined }
      app.off('activate', restoreAll)
      app.off('second-instance', restoreAll)
      app.off('open-url', restoreAll)
    }
    const restoreAll = () => {
      restoreShow()
      restoreFollowups()
    }
    if (focusFound) {
      const originalFocus = focusFound.descriptor.value
      Object.defineProperty(focusFound.owner, 'focus', {
        configurable: true,
        writable: true,
        enumerable: focusFound.descriptor.enumerable ?? false,
        value: function focus(...args) {
          if (this === suppressedWindow) return undefined
          return originalFocus.apply(this, args)
        },
      })
    }
    if (maximizeFound) {
      const originalMaximize = maximizeFound.descriptor.value
      Object.defineProperty(maximizeFound.owner, 'maximize', {
        configurable: true,
        writable: true,
        enumerable: maximizeFound.descriptor.enumerable ?? false,
        value: function maximize(...args) {
          if (this === suppressedWindow) return undefined
          if (armed && isMainWindow(this) && (typeof this?.isVisible !== 'function' || !this.isVisible())) {
            suppressedWindow = this
            scheduleFollowupRestore()
            return undefined
          }
          return originalMaximize.apply(this, args)
        },
      })
    }
    const originalShow = showFound.descriptor.value
    Object.defineProperty(showFound.owner, 'show', {
      configurable: true,
      writable: true,
      enumerable: showFound.descriptor.enumerable ?? false,
      value: function show(...args) {
        if (!armed) return originalShow.apply(this, args)
        if (!isMainWindow(this)) {
          restoreAll()
          return originalShow.apply(this, args)
        }
        restoreShow()
        suppressedWindow = this
        scheduleFollowupRestore()
        return undefined
      },
    })
    app.once('activate', restoreAll)
    app.once('second-instance', restoreAll)
    app.once('open-url', restoreAll)
    safetyTimer = setTimeout(restoreAll, 90_000)
    safetyTimer.unref?.()
    return { ok: true }
  } finally {
    const closeTimer = setTimeout(() => { try { inspector?.close?.() } catch {} }, 50)
    closeTimer.unref?.()
  }
})()`

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo | null
      const port = address?.port
      server.close(error => {
        if (error) reject(error)
        else if (typeof port !== 'number' || port <= 0) reject(new Error('无法分配本机调试端口'))
        else resolve(port)
      })
    })
  })
}

function httpGetJson(port: number, path: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', timeout: timeoutMs, agent: false }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode ?? 'unknown'}`))
          return
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    })
    req.once('timeout', () => req.destroy(new Error('请求超时')))
    req.once('error', reject)
    req.end()
  })
}

async function pollInspectorWebSocketUrl(port: number, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  for (;;) {
    if (signal?.aborted) throw new Error('目标进程已提前退出')
    try {
      const list = await httpGetJson(port, '/json/list', 500)
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item === 'object' && typeof (item as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl === 'string') {
            return (item as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl
          }
        }
      }
      lastError = new Error('调试目标列表为空')
    } catch (error) {
      lastError = error
    }
    if (signal?.aborted) throw new Error('目标进程已提前退出')
    if (Date.now() >= deadline) {
      throw new Error(`等待调试端口超时：${lastError instanceof Error ? lastError.message : String(lastError)}`)
    }
    await new Promise<void>(resolve => {
      if (signal?.aborted) { resolve(); return }
      const onAbort = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, 40)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4)
  const len = payload.length
  const extBytes = len < 126 ? 0 : len <= 65_535 ? 2 : 8
  const frame = Buffer.allocUnsafe(2 + extBytes + 4 + len)
  frame[0] = 0x80 | (opcode & 0x0f)
  if (len < 126) {
    frame[1] = 0x80 | len
  } else if (len <= 65_535) {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(len, 2)
  } else {
    frame[1] = 0x80 | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
  }
  const maskOffset = 2 + extBytes
  mask.copy(frame, maskOffset)
  const dataOffset = maskOffset + 4
  for (let i = 0; i < len; i++) {
    frame[dataOffset + i] = payload[i]! ^ mask[i & 3]!
  }
  return frame
}

function evalInspectorExpression(wsUrl: string, expression: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const url = new URL(wsUrl)
    const port = Number(url.port)
    if (!Number.isInteger(port) || port <= 0) {
      reject(new Error(`无效的调试地址：${wsUrl}`))
      return
    }
    let settled = false
    let socketToClose: { destroy: () => void } | undefined
    const timer = setTimeout(() => {
      fail(new Error('调试执行超时'))
    }, timeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      try { socketToClose?.destroy() } catch {}
    }
    const succeed = (value: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error instanceof Error ? error : new Error(String(error)))
    }

    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      agent: false,
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    })
    req.once('error', fail)
    req.once('response', res => {
      res.resume()
      fail(new Error(`WebSocket 握手失败：HTTP ${res.statusCode ?? 'unknown'}`))
    })
    req.once('upgrade', (_res, socket, head) => {
      socketToClose = socket
      let incoming: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
      let fragments: Buffer[] = []
      let fragmentOpcode = 0

      const consumeFrames = () => {
        while (!settled && incoming.length >= 2) {
          const b0 = incoming[0]!
          const b1 = incoming[1]!
          const fin = (b0 & 0x80) !== 0
          const opcode = b0 & 0x0f
          const masked = (b1 & 0x80) !== 0
          let len = b1 & 0x7f
          let offset = 2
          if (len === 126) {
            if (incoming.length < offset + 2) return
            len = incoming.readUInt16BE(offset)
            offset += 2
          } else if (len === 127) {
            if (incoming.length < offset + 8) return
            len = Number(incoming.readBigUInt64BE(offset))
            offset += 8
          }
          const maskLen = masked ? 4 : 0
          if (incoming.length < offset + maskLen + len) return
          const payload = Buffer.from(incoming.subarray(offset + maskLen, offset + maskLen + len))
          if (masked) {
            const maskKey = incoming.subarray(offset, offset + 4)
            for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ maskKey[i & 3]!
          }
          incoming = incoming.subarray(offset + maskLen + len)

          if (opcode === 0x8) {
            fail(new Error('调试连接提前关闭'))
            return
          }
          if (opcode === 0x9) {
            try { socket.write(encodeWsFrame(0x0a, payload)) } catch {}
            continue
          }
          if (opcode === 0x1) {
            fragments = [payload]
            fragmentOpcode = 0x1
          } else if (opcode === 0x0 && fragmentOpcode === 0x1) {
            fragments.push(payload)
          } else {
            continue
          }
          if (fin && fragmentOpcode === 0x1) {
            const text = Buffer.concat(fragments).toString('utf8')
            fragments = []
            fragmentOpcode = 0
            let message: {
              id?: unknown
              error?: { message?: unknown }
              result?: { result?: { value?: unknown }, exceptionDetails?: { text?: unknown, exception?: { description?: unknown } } }
            }
            try {
              message = JSON.parse(text) as typeof message
            } catch (error) {
              fail(error)
              return
            }
            if (message.id !== 1) continue
            if (message.error) {
              fail(new Error(typeof message.error.message === 'string' ? message.error.message : JSON.stringify(message.error)))
              return
            }
            if (message.result?.exceptionDetails) {
              const ex = message.result.exceptionDetails
              const desc = typeof ex.exception?.description === 'string' ? ex.exception.description
                : typeof ex.text === 'string' ? ex.text : 'Runtime.evaluate failed'
              fail(new Error(desc))
              return
            }
            succeed(message.result?.result?.value)
            return
          }
        }
      }

      socket.on('data', (chunk: Buffer) => {
        incoming = incoming.length > 0 ? Buffer.concat([incoming, chunk]) : chunk
        consumeFrames()
      })
      socket.once('error', fail)
      socket.once('close', () => fail(new Error('调试连接已关闭')))
      consumeFrames()
      const requestPayload = Buffer.from(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true },
      }), 'utf8')
      socket.write(encodeWsFrame(0x1, requestPayload))
    })
    req.end()
  })
}

/**
 * Start the app. Resolves once it was handed to the system; DSH is not ready yet.
 * @throws when the app cannot be started.
 */
export async function startDesktop(launch: DesktopLaunch, options: StartOptions = {}): Promise<StartedDesktop> {
  if (launch.hiddenStart !== undefined) {
    const notHidden = await startHidden(launch.command, launch.hiddenStart, options)
    return notHidden === undefined ? {} : { child: await startDirectly(launch, options), notHidden }
  }
  if (launch.inspectorHiddenStart) return startInspectorHidden(launch, options)
  return { child: await startDirectly(launch, options) }
}

async function startInspectorHidden(launch: DesktopLaunch, options: StartOptions): Promise<StartedDesktop> {
  const port = await (options.inspectPort ?? reserveLoopbackPort)()
  const child = await startDirectly({ ...launch, args: withInspectArgument(launch.command, launch.args, port) }, options)
  const controller = launch.waitForExit ? undefined : new AbortController()
  const onExit = () => controller?.abort()
  if (controller) {
    child.once('exit', onExit)
    if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') controller.abort()
  }
  try {
    const wsUrl = await pollInspectorWebSocketUrl(port, options.inspectTimeoutMs ?? 5_000, controller?.signal)
    const outcome = await evalInspectorExpression(wsUrl, INSPECTOR_HIDE_FIRST_SHOW_SCRIPT, 3_000) as { ok?: boolean, reason?: string } | undefined
    if (outcome?.ok === true) return { child }
    return {
      child,
      notHidden: outcome?.reason === 'already-visible'
        ? '窗口在拦截前已显示'
        : `拦截未生效（${outcome?.reason ?? '未知原因'}）`,
    }
  } catch (error) {
    return {
      child,
      notHidden: `无法连接调试端口以隐藏窗口：${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    if (controller) child.off('exit', onExit)
  }
}

/** Ask explorer to start `file` hidden. @returns why it did not, or undefined once it did. */
async function startHidden(file: string, hiddenStart: NonNullable<DesktopLaunch['hiddenStart']>, options: StartOptions): Promise<string | undefined> {
  const result = await (options.powershell ?? runPowerShell)(EXPLORER_START, {
    ...launchEnvironment(options.env ?? process.env),
    DSH_BRIDGE_START_FILE: file,
    DSH_BRIDGE_START_DIRECTORY: win32.dirname(file),
    DSH_BRIDGE_START_HOME: hiddenStart.dshHome,
    ...(hiddenStart.homeEnvVar ? { DSH_BRIDGE_START_HOME_VAR: hiddenStart.homeEnvVar } : {}),
    ...(hiddenStart.defaultHomeDir ? { DSH_BRIDGE_START_DEFAULT_DIR: hiddenStart.defaultHomeDir } : {}),
  })
  if (result.code === 0 && /^started\r?$/mu.test(result.stdout)) return undefined
  if (result.code === 3) return `资源管理器给新进程的数据目录不是 ${hiddenStart.dshHome}`
  if (result.code === 4) return '没有找到资源管理器的桌面'
  const detail = result.stderr.trim().split(/\r?\n/u)[0] ?? ''
  if (result.code === null) return `无法运行 Windows PowerShell：${detail}`
  return `Windows PowerShell 以 ${result.code} 退出${detail ? `：${detail}` : ''}`
}

function startDirectly(launch: DesktopLaunch, options: StartOptions): Promise<ChildProcess> {
  const spawn = options.spawn ?? nodeSpawn
  return new Promise<ChildProcess>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(launch.command, launch.args, {
        detached: !launch.waitForExit, stdio: 'ignore', windowsHide: launch.windowsHide ?? false,
        env: { ...launchEnvironment(options.env ?? process.env), ...launch.environment },
        ...(launch.cwd ? { cwd: launch.cwd } : {}),
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    child.once('error', reject)
    if (launch.waitForExit) {
      child.once('exit', (code, signal) => {
        if (code === 0) resolve(child)
        else reject(new Error(`${launch.command} 以 ${code ?? signal} 退出`))
      })
    } else {
      child.once('spawn', () => {
        child.unref()
        resolve(child)
      })
    }
  })
}

interface WakeupState {
  dirty: boolean
  wake?: () => void
}

function createDirectoryWakeup(dir: string, onEvent: () => void): { refresh(): void, close(): void } {
  let watcher: FSWatcher | undefined
  let watchingTarget = false
  let closed = false

  const closeWatcher = () => {
    if (!watcher) return
    try { watcher.close() } catch {}
    watcher = undefined
    watchingTarget = false
  }

  const refresh = () => {
    if (closed || watchingTarget) return
    const wasWatchingAncestor = watcher !== undefined
    closeWatcher()
    try {
      watcher = watch(dir, { persistent: false }, () => onEvent())
      watcher.on('error', () => { closeWatcher() })
      watchingTarget = true
      if (wasWatchingAncestor) onEvent()
      return
    } catch {
      // `dir` may not exist yet; watch the deepest existing ancestor until `dir` is created.
    }
    let candidate = dirname(dir)
    for (;;) {
      try {
        watcher = watch(candidate, { persistent: false }, () => {
          refresh()
          onEvent()
        })
        watcher.on('error', () => { closeWatcher() })
        return
      } catch {
        const next = dirname(candidate)
        if (next === candidate) return
        candidate = next
      }
    }
  }

  refresh()
  return { refresh, close: () => { closed = true; closeWatcher() } }
}

/** Whether a local Router TCP endpoint is currently accepting connections. */
export function isEndpointReachable(routerUrl: string, timeoutMs = 500): Promise<boolean> {
  let parsed: URL
  try { parsed = new URL(routerUrl) } catch { return Promise.resolve(false) }
  const host = parsed.hostname.replace(/^\[(.*)\]$/u, '$1')
  const port = Number(parsed.port || (parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 443 : parsed.protocol === 'ws:' || parsed.protocol === 'http:' ? 80 : 0))
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(false)
  return new Promise(resolve => {
    let settled = false
    const socket = createConnection({ host, port })
    const finish = (reachable: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reachable)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('已取消启动等待')
}

function waitForNextAttempt(intervalMs: number, wakeup: WakeupState, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  const coalesceMs = Math.min(intervalMs, 15)
  return new Promise((resolve, reject) => {
    let settled = false
    let coalesceTimer: ReturnType<typeof setTimeout> | undefined
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      delete wakeup.wake
      if (pollTimer !== undefined) clearTimeout(pollTimer)
      if (coalesceTimer !== undefined) clearTimeout(coalesceTimer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortError(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (wakeup.dirty) {
      wakeup.dirty = false
      coalesceTimer = setTimeout(finish, coalesceMs)
      return
    }
    pollTimer = setTimeout(finish, intervalMs)
    wakeup.wake = () => {
      if (settled || coalesceTimer !== undefined) return
      wakeup.dirty = false
      if (pollTimer !== undefined) clearTimeout(pollTimer)
      coalesceTimer = setTimeout(finish, coalesceMs)
    }
  })
}

/**
 * Connect once DSH is ready: retry while `retryable` accepts the failure, until `timeoutMs` passed.
 * @returns the connection.
 * @throws the last failure when the time is up, or the first one `retryable` rejects.
 */
export async function waitForDsh<T>(connect: () => Promise<T>, retryable: (error: unknown) => boolean,
  options: { timeoutMs: number, intervalMs?: number, watchDir?: string, signal?: AbortSignal }): Promise<T> {
  const intervalMs = options.intervalMs ?? 500
  const deadline = Date.now() + options.timeoutMs
  const wakeup: WakeupState = { dirty: false }
  const dirWatch = options.watchDir ? createDirectoryWakeup(options.watchDir, () => {
    wakeup.dirty = true
    wakeup.wake?.()
  }) : undefined
  try {
    for (;;) {
      await waitForNextAttempt(intervalMs, wakeup, options.signal)
      dirWatch?.refresh()
      try {
        return await connect()
      } catch (error) {
        if (!retryable(error) || Date.now() >= deadline) throw error
      }
    }
  } finally {
    dirWatch?.close()
  }
}

/**
 * Wait for the plugin of a DSH that already runs: `connect` is retried as in {@link waitForDsh}, and every `checkMs`
 * (2000 by default) `running` says whether a DSH still runs. Once none does, such as an app that was still quitting
 * when the launcher looked, the wait ends, so that the launcher starts one instead of waiting for a plugin that cannot come.
 * @returns the connection, or undefined once no DSH runs.
 * @throws the last failure when the time is up while a DSH still runs, or the first one `retryable` rejects.
 */
export async function waitWhileRunning<T>(connect: () => Promise<T>, retryable: (error: unknown) => boolean, running: () => Promise<boolean>,
  options: { timeoutMs: number, intervalMs?: number, checkMs?: number, watchDir?: string, signal?: AbortSignal }): Promise<T | undefined> {
  const intervalMs = options.intervalMs ?? 500
  const deadline = Date.now() + options.timeoutMs
  const checkMs = options.checkMs ?? 2_000
  let check = Date.now() + checkMs
  const wakeup: WakeupState = { dirty: false }
  const dirWatch = options.watchDir ? createDirectoryWakeup(options.watchDir, () => {
    wakeup.dirty = true
    wakeup.wake?.()
  }) : undefined
  try {
    for (;;) {
      await waitForNextAttempt(intervalMs, wakeup, options.signal)
      dirWatch?.refresh()
      try {
        return await connect()
      } catch (error) {
        if (!retryable(error) || Date.now() >= deadline) throw error
      }
      if (Date.now() >= check) {
        if (!await running()) return undefined
        check = Date.now() + checkMs
      }
    }
  } finally {
    dirWatch?.close()
  }
}
