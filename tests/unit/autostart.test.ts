import assert from 'node:assert/strict'
import { spawn as spawnChild, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'
import { appBundle, BACKGROUND_ARGUMENT, desktopLaunch, INSPECTOR_HIDE_FIRST_SHOW_SCRIPT, isEndpointReachable, launchEnvironment, probeListenPort, startDesktop,
  waitForDsh, waitWhileRunning, windowsPowerShell, windowsTasklist, withInspectArgument,
  type DesktopLaunch, type RunPowerShell, type ScriptResult, type Spawn } from '../../src/autostart.js'

test('the launcher starts the DSH Desktop whose executable runs it, in the background', () => {
  assert.deepEqual(desktopLaunch('/Applications/DSH NEXT.app/Contents/MacOS/DSH NEXT', 'darwin', true), {
    name: 'DSH NEXT', command: 'open', args: ['-n', '-g', '/Applications/DSH NEXT.app', '--args', BACKGROUND_ARGUMENT], waitForExit: true,
  }, 'macOS starts the bundle through LaunchServices')
  assert.deepEqual(desktopLaunch('C:\\Program Files\\DSH NEXT\\DSH NEXT.EXE', 'win32', true), {
    name: 'DSH NEXT', command: 'C:\\Program Files\\DSH NEXT\\DSH NEXT.EXE', args: [BACKGROUND_ARGUMENT], waitForExit: false,
  })
  assert.deepEqual(desktopLaunch('/opt/DSH NEXT/dsh-desktop-next', 'linux', true), {
    name: 'dsh-desktop-next', command: '/opt/DSH NEXT/dsh-desktop-next', args: [BACKGROUND_ARGUMENT], waitForExit: false,
  })
  assert.equal(desktopLaunch('/usr/local/bin/node', 'linux', false), undefined, 'a launcher on Node.js has no app to start')
  assert.equal(desktopLaunch('/opt/electron/electron', 'darwin', true), undefined, 'an executable outside an app bundle is not started')
  assert.equal(appBundle('/Applications/A.app/Contents/Resources/A'), undefined)
})

test('a directly started app leaves the Node mode of the launcher behind', () => {
  assert.deepEqual(launchEnvironment({
    PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', NODE_OPTIONS: '--require /x.js',
    ELECTRON_OZONE_PLATFORM_HINT: 'wayland',
  }), { PATH: '/bin', ELECTRON_OZONE_PLATFORM_HINT: 'wayland' })
})

type FakeChild = EventEmitter & { unrefed: boolean, unref(): void }

function fakeSpawn(behave: (child: FakeChild) => void): { spawn: Spawn, calls: Array<{ command: string, args: readonly string[], options: SpawnOptions, child: FakeChild }> } {
  const calls: Array<{ command: string, args: readonly string[], options: SpawnOptions, child: FakeChild }> = []
  const spawn: Spawn = (command, args, options) => {
    const child: FakeChild = Object.assign(new EventEmitter(), { unrefed: false, unref() { child.unrefed = true } })
    calls.push({ command, args, options, child })
    queueMicrotask(() => behave(child))
    return child as unknown as ChildProcess
  }
  return { spawn, calls }
}

test('`open` is waited for; a directly started app is handed off', async () => {
  const mac = desktopLaunch('/Applications/D.app/Contents/MacOS/D', 'darwin', true)!
  const opened = fakeSpawn(child => child.emit('exit', 0, null))
  await startDesktop(mac, { spawn: opened.spawn, env: { HOME: '/h', ELECTRON_RUN_AS_NODE: '1' } })
  assert.equal(opened.calls[0]?.command, 'open')
  assert.equal(opened.calls[0]?.options.detached, false)
  assert.deepEqual(opened.calls[0]?.options.env, { HOME: '/h' })
  await assert.rejects(startDesktop(mac, { spawn: fakeSpawn(child => child.emit('exit', 1, null)).spawn, env: {} }), /open 以 1 退出/u)

  const linux = desktopLaunch('/opt/d/d', 'linux', true)!
  const direct = fakeSpawn(child => child.emit('spawn'))
  await startDesktop(linux, { spawn: direct.spawn, env: {} })
  assert.equal(direct.calls[0]?.options.detached, true)
  assert.equal(direct.calls[0]?.child.unrefed, true, 'the launcher does not wait for the app it started')
  const missing = Object.assign(new Error('spawn /opt/d/d ENOENT'), { code: 'ENOENT' })
  await assert.rejects(startDesktop(linux, { spawn: fakeSpawn(child => child.emit('error', missing)).spawn, env: {} }), /ENOENT/u)
})

test('an app is started with its window shown; only a process without windows hides its console', async () => {
  const direct = fakeSpawn(child => child.emit('spawn'))
  await startDesktop(desktopLaunch('C:\\DSH NEXT\\DSH NEXT.exe', 'win32', true)!, { spawn: direct.spawn, env: {} })
  // Hidden, Next/Beta started in the background would swallow the window of the first tray click.
  assert.equal(direct.calls[0]?.options.windowsHide, false)
  const node = fakeSpawn(child => child.emit('spawn'))
  await startDesktop({ ...desktopLaunch('C:\\DSH\\DSH.exe', 'win32', true)!, windowsHide: true }, { spawn: node.spawn, env: {} })
  assert.equal(node.calls[0]?.options.windowsHide, true)
})

function fakePowerShell(result: ScriptResult): { powershell: RunPowerShell, scripts: Array<{ script: string, env: NodeJS.ProcessEnv }> } {
  const scripts: Array<{ script: string, env: NodeJS.ProcessEnv }> = []
  return { scripts, powershell: async (script, env) => { scripts.push({ script, env }); return result } }
}

test('explorer starts an app without a background start hidden, and the app is started directly when it cannot', async () => {
  const home = 'C:\\Users\\张三\\.dsh'
  const launch: DesktopLaunch = { name: 'DeepSeek Harness', command: 'C:\\Users\\张三\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
    args: [], waitForExit: false, environment: { DSH_HOME: home }, hiddenStart: { dshHome: home } }
  const direct = fakeSpawn(child => child.emit('spawn'))
  const explorer = fakePowerShell({ code: 0, stdout: 'started\r\n', stderr: '' })
  assert.deepEqual(await startDesktop(launch, { spawn: direct.spawn, env: { SystemRoot: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' }, powershell: explorer.powershell }), {})
  assert.equal(direct.calls.length, 0, 'explorer started the app, so it has no right to the editor\'s foreground')
  const { script, env } = explorer.scripts[0]!
  assert.match(script, /ShellExecute\(\$env:DSH_BRIDGE_START_FILE, '', \$env:DSH_BRIDGE_START_DIRECTORY, 'open', 0\)/u, 'show command SW_HIDE')
  const homeCheck = script.indexOf('DSH_BRIDGE_START_HOME')
  assert.ok(homeCheck > 0 && homeCheck < script.indexOf('ShellExecute'), 'the data directory is checked before the start')
  assert.doesNotMatch(script, /张三|DeepSeek Harness/u, 'paths travel as environment variables, never inside the script')
  assert.deepEqual([env.DSH_BRIDGE_START_FILE, env.DSH_BRIDGE_START_DIRECTORY, env.DSH_BRIDGE_START_HOME, env.ELECTRON_RUN_AS_NODE],
    [launch.command, 'C:\\Users\\张三\\AppData\\Local\\Programs\\DeepSeek Harness', home, undefined])

  const failures: Array<[ScriptResult, RegExp]> = [
    [{ code: 3, stdout: '', stderr: '' }, /数据目录不是 C:\\Users\\张三\\\.dsh$/u],
    [{ code: 4, stdout: '', stderr: '' }, /^没有找到资源管理器的桌面$/u],
    [{ code: 1, stdout: '', stderr: 'New-Object : Cannot create the COM object\r\nAt line:1 char:1' }, /以 1 退出：New-Object : Cannot create the COM object$/u],
    [{ code: null, stdout: '', stderr: 'spawn C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe ENOENT' }, /^无法运行 Windows PowerShell：spawn /u],
    [{ code: 0, stdout: '', stderr: '' }, /以 0 退出$/u],
  ]
  for (const [result, reason] of failures) {
    const fallback = fakeSpawn(child => child.emit('spawn'))
    const started = await startDesktop(launch, { spawn: fallback.spawn, env: {}, powershell: fakePowerShell(result).powershell })
    assert.match(started.notHidden ?? '', reason)
    assert.equal(fallback.calls.length, 1, 'without explorer the app is started directly')
    assert.equal(started.child, fallback.calls[0]?.child)
    assert.equal(fallback.calls[0]?.options.windowsHide, false, 'its window shows rather than taking focus unseen')
    assert.equal(fallback.calls[0]?.options.env?.DSH_HOME, home, 'a direct start passes the data directory itself')
  }

  // Next/Beta fallback passes DSH_DESKTOP_NEXT_HOME and .dsh-beta defaults to EXPLORER_START.
  const betaHome = 'C:\\Users\\张三\\.dsh-beta'
  const betaLaunch: DesktopLaunch = {
    name: 'DSH Desktop Beta',
    command: 'C:\\Users\\张三\\AppData\\Local\\Programs\\DSH Desktop Beta\\DSH Desktop Beta.exe',
    args: [],
    waitForExit: false,
    environment: { DSH_HOME: betaHome },
    hiddenStart: { dshHome: betaHome, homeEnvVar: 'DSH_DESKTOP_NEXT_HOME', defaultHomeDir: '.dsh-beta' },
  }
  const betaExplorer = fakePowerShell({ code: 0, stdout: 'started\r\n', stderr: '' })
  assert.deepEqual(await startDesktop(betaLaunch, { spawn: direct.spawn, env: {}, powershell: betaExplorer.powershell }), {})
  const { script: betaScript, env: betaEnv } = betaExplorer.scripts[0]!
  assert.equal(betaEnv.DSH_BRIDGE_START_HOME, betaHome)
  assert.equal(betaEnv.DSH_BRIDGE_START_HOME_VAR, 'DSH_DESKTOP_NEXT_HOME')
  assert.equal(betaEnv.DSH_BRIDGE_START_DEFAULT_DIR, '.dsh-beta')
  assert.ok(betaScript.indexOf('DSH_BRIDGE_START_HOME_VAR') > 0 && betaScript.indexOf('DSH_BRIDGE_START_HOME_VAR') < betaScript.indexOf('ShellExecute'))
  assert.ok(betaScript.indexOf('DSH_BRIDGE_START_DEFAULT_DIR') > 0 && betaScript.indexOf('DSH_BRIDGE_START_DEFAULT_DIR') < betaScript.indexOf('ShellExecute'))
})

test('Windows PowerShell and tasklist are found by path, never through PATH', () => {
  assert.equal(windowsPowerShell({ SystemRoot: 'D:\\WINDOWS', PATH: 'C:\\evil' }), 'D:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(windowsPowerShell({ SYSTEMROOT: 'E:\\Win' }), 'E:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(windowsPowerShell({}), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(windowsTasklist({ SystemRoot: 'D:\\WINDOWS', PATH: 'C:\\evil' }), 'D:\\WINDOWS\\System32\\tasklist.exe')
  assert.equal(windowsTasklist({ SYSTEMROOT: 'E:\\Win' }), 'E:\\Win\\System32\\tasklist.exe')
  assert.equal(windowsTasklist({}), 'C:\\Windows\\System32\\tasklist.exe')
})

class NotYet extends Error {}

test('waiting retries until DSH answers and gives up with the last failure', async () => {
  let attempts = 0
  assert.equal(await waitForDsh(async () => {
    if (++attempts < 3) throw new NotYet('not yet')
    return 'connected'
  }, error => error instanceof NotYet, { timeoutMs: 5_000, intervalMs: 5 }), 'connected')
  assert.equal(attempts, 3)
  await assert.rejects(waitForDsh(async () => { throw new NotYet('still nothing') }, error => error instanceof NotYet,
    { timeoutMs: 60, intervalMs: 5 }), /still nothing/u)
  let other = 0
  await assert.rejects(waitForDsh(async () => { other++; throw new Error('refused') }, error => error instanceof NotYet,
    { timeoutMs: 5_000, intervalMs: 5 }), /refused/u)
  assert.equal(other, 1, 'a failure that waiting cannot fix is not retried')
})

test('waiting for a running DSH stops once none runs, so that the launcher starts one', async () => {
  let attempts = 0, checks = 0
  const quit = await waitWhileRunning(async () => { attempts++; throw new NotYet('no plugin') }, error => error instanceof NotYet,
    async () => ++checks < 2, { timeoutMs: 5_000, intervalMs: 5, checkMs: 20 })
  assert.equal(quit, undefined, 'an app that quit while the launcher waited is started rather than waited for')
  assert.equal(checks, 2)
  assert.ok(attempts > checks, 'the plugin is tried between the checks')
  assert.equal(await waitWhileRunning(async () => 'connected', error => error instanceof NotYet, async () => true,
    { timeoutMs: 5_000, intervalMs: 5 }), 'connected')
  await assert.rejects(waitWhileRunning(async () => { throw new NotYet('still loading') }, error => error instanceof NotYet,
    async () => true, { timeoutMs: 60, intervalMs: 5, checkMs: 10 }), /still loading/u, 'while DSH runs, the wait ends with the last failure')
})

test('withInspectArgument appends --inspect to open --args on macOS and directly on Windows', () => {
  assert.deepEqual(
    withInspectArgument('open', ['-g', '/Applications/DeepSeek Harness.app', '--env', 'DSH_HOME=/h'], 9229),
    ['-g', '/Applications/DeepSeek Harness.app', '--env', 'DSH_HOME=/h', '--args', '--inspect=127.0.0.1:9229'],
  )
  assert.deepEqual(
    withInspectArgument('open', ['-n', '-g', '/Applications/DSH.app', '--args', '--foo'], 9230),
    ['-n', '-g', '/Applications/DSH.app', '--args', '--foo', '--inspect=127.0.0.1:9230'],
  )
  assert.deepEqual(
    withInspectArgument('C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe', [], 9231),
    ['--inspect=127.0.0.1:9231'],
  )
})

function encodeUnmaskedWsText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const ext = payload.length < 126 ? 0 : payload.length <= 65_535 ? 2 : 8
  const frame = Buffer.allocUnsafe(2 + ext + payload.length)
  frame[0] = 0x81
  if (payload.length < 126) {
    frame[1] = payload.length
  } else if (payload.length <= 65_535) {
    frame[1] = 126
    frame.writeUInt16BE(payload.length, 2)
  } else {
    frame[1] = 127
    frame.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  payload.copy(frame, 2 + ext)
  return frame
}

async function startFakeInspector(value: unknown): Promise<{
  port: number
  requests: Array<{ method?: string, params?: { expression?: string, awaitPromise?: boolean, returnByValue?: boolean } }>
  close: () => Promise<void>
}> {
  const requests: Array<{ method?: string, params?: { expression?: string, awaitPromise?: boolean, returnByValue?: boolean } }> = []
  const sockets = new Set<{ destroy: () => void }>()
  const server = createHttpServer((req, res) => {
    if (req.url === '/json/list') {
      const port = (server.address() as AddressInfo).port
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(JSON.stringify([{ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/main` }]))
      return
    }
    res.writeHead(404)
    res.end()
  })
  server.on('upgrade', (req, socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    const key = req.headers['sec-websocket-key'] ?? ''
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let buf: Buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const lenByte = buf[1]! & 0x7f
        const masked = (buf[1]! & 0x80) !== 0
        let len = lenByte
        let offset = 2
        if (lenByte === 126) {
          if (buf.length < offset + 2) return
          len = buf.readUInt16BE(offset)
          offset += 2
        } else if (lenByte === 127) {
          if (buf.length < offset + 8) return
          len = Number(buf.readBigUInt64BE(offset))
          offset += 8
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
        if (masked) {
          const mask = buf.subarray(offset, offset + 4)
          for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!
        }
        buf = buf.subarray(offset + maskLen + len)
        const parsed = JSON.parse(payload.toString('utf8')) as { id: number, method?: string, params?: { expression?: string, awaitPromise?: boolean, returnByValue?: boolean } }
        requests.push(parsed)
        socket.write(encodeUnmaskedWsText(JSON.stringify({ id: parsed.id, result: { result: { type: 'object', value } } })))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    requests,
    close: () => {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections?.()
      return new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

test('official app starts with ephemeral --inspect to hide first show on macOS and Windows, and falls back without throwing', async (t) => {
  const okInspector = await startFakeInspector({ ok: true })
  t.after(() => okInspector.close())
  const opened = fakeSpawn(child => child.emit('exit', 0, null))
  const launch: DesktopLaunch = {
    name: 'DeepSeek Harness',
    command: 'open',
    args: ['-g', '/Applications/DeepSeek Harness.app', '--env', 'DSH_HOME=/tmp/dsh'],
    waitForExit: true,
    inspectorHiddenStart: true,
  }
  const started = await startDesktop(launch, { spawn: opened.spawn, env: {}, inspectPort: async () => okInspector.port })
  assert.equal(started.notHidden, undefined)
  assert.equal(started.child, opened.calls[0]?.child)
  assert.deepEqual(opened.calls[0]?.args, ['-g', '/Applications/DeepSeek Harness.app', '--env', 'DSH_HOME=/tmp/dsh', '--args', `--inspect=127.0.0.1:${okInspector.port}`])
  assert.equal(okInspector.requests.length, 1)
  assert.equal(okInspector.requests[0]?.method, 'Runtime.evaluate')
  assert.equal(okInspector.requests[0]?.params?.awaitPromise, true)
  assert.equal(okInspector.requests[0]?.params?.returnByValue, true)
  assert.equal(okInspector.requests[0]?.params?.expression, INSPECTOR_HIDE_FIRST_SHOW_SCRIPT)

  const visibleInspector = await startFakeInspector({ ok: false, reason: 'already-visible' })
  t.after(() => visibleInspector.close())
  const visibleSpawn = fakeSpawn(child => child.emit('exit', 0, null))
  const alreadyVisible = await startDesktop(launch, { spawn: visibleSpawn.spawn, env: {}, inspectPort: async () => visibleInspector.port })
  assert.match(alreadyVisible.notHidden ?? '', /已显示/u)

  // Closed loopback port simulates a future build with EnableNodeCliInspectArguments disabled.
  const closedPort = await new Promise<number>(resolve => {
    const s = createNetServer()
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => resolve(p)) })
  })
  const fallbackSpawn = fakeSpawn(child => child.emit('exit', 0, null))
  const fallback = await startDesktop(launch, { spawn: fallbackSpawn.spawn, env: {}, inspectPort: async () => closedPort, inspectTimeoutMs: 120 })
  assert.equal(fallbackSpawn.calls.length, 1, 'app is still started only once when inspector is unavailable')
  assert.equal(fallback.child, fallbackSpawn.calls[0]?.child)
  assert.match(fallback.notHidden ?? '', /无法连接调试端口/u)

  // Windows direct executable: passes --inspect directly without --args, windowsHide: false, detached: true.
  const winInspector = await startFakeInspector({ ok: true })
  t.after(() => winInspector.close())
  const winSpawn = fakeSpawn(child => child.emit('spawn'))
  const winLaunch: DesktopLaunch = {
    name: 'DeepSeek Harness',
    command: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
    args: [],
    waitForExit: false,
    environment: { DSH_HOME: 'C:\\Users\\Alice\\.dsh' },
    inspectorHiddenStart: true,
  }
  const winStarted = await startDesktop(winLaunch, { spawn: winSpawn.spawn, env: {}, inspectPort: async () => winInspector.port })
  assert.equal(winStarted.notHidden, undefined)
  assert.deepEqual(winSpawn.calls[0]?.args, [`--inspect=127.0.0.1:${winInspector.port}`])
  assert.equal(winSpawn.calls[0]?.options.detached, true)
  assert.equal(winSpawn.calls[0]?.options.windowsHide, false)

  // Early process exit on Windows aborts polling immediately instead of waiting out inspectTimeoutMs.
  const earlyExitSpawn = fakeSpawn(child => {
    child.emit('spawn')
    setTimeout(() => child.emit('exit', 1, null), 20)
  })
  const t0 = Date.now()
  const earlyExit = await startDesktop(winLaunch, { spawn: earlyExitSpawn.spawn, env: {}, inspectPort: async () => closedPort, inspectTimeoutMs: 5_000 })
  assert.ok(Date.now() - t0 < 1_000, 'should abort polling as soon as child exits')
  assert.match(earlyExit.notHidden ?? '', /提前退出/u)
})

async function runInspectorHideScript(scenario: (BrowserWindow: {
  prototype: { show(): unknown, focus(): unknown, maximize(): unknown }
  getAllWindows(): unknown[]
}, app: EventEmitter, calls: string[]) => void): Promise<unknown> {
  const calls: string[] = []
  let visible = false
  class MockBrowserWindow {
    constructor(private readonly resizable = true, private readonly parent: unknown = null) {}
    isDestroyed() { return false }
    isVisible() { return visible }
    isResizable() { return this.resizable }
    getParentWindow() { return this.parent }
    show() { visible = true; calls.push('show') }
    focus() { calls.push('focus') }
    maximize() { calls.push('maximize') }
  }
  const FakeBrowserWindow = Object.assign(MockBrowserWindow, {
    getAllWindows: () => [] as unknown[],
  })
  const app = new EventEmitter()
  let inspectorClosed = false
  const scheduledTimers: ReturnType<typeof setTimeout>[] = []
  const outcome = await vm.runInNewContext(INSPECTOR_HIDE_FIRST_SHOW_SCRIPT, {
    queueMicrotask,
    setTimeout: (fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms)
      id.unref?.()
      scheduledTimers.push(id)
      return id
    },
    clearTimeout,
    process: {
      execPath: '/mock/electron',
      getBuiltinModule: (name: string) => {
        if (name === 'node:inspector') return { close: () => { inspectorClosed = true } }
        if (name === 'node:module') {
          return {
            createRequire: () => (id: string) => {
              if (id === 'electron') return { app, BrowserWindow: FakeBrowserWindow }
              throw new Error(`Unexpected require(${id})`)
            },
          }
        }
        return undefined
      },
    },
  })
  assert.deepEqual({ ...(outcome as Record<string, unknown>) }, { ok: true })
  scenario(FakeBrowserWindow, app, calls)
  for (const id of scheduledTimers) clearTimeout(id)
  assert.equal(inspectorClosed, false)
  return outcome
}

test('INSPECTOR_HIDE_FIRST_SHOW_SCRIPT suppresses first main reveal for both show->maximize and Windows maximize->show sequences', async () => {
  assert.match(INSPECTOR_HIDE_FIRST_SHOW_SCRIPT, /findDescriptor\(BrowserWindow\.prototype,\s*'focus'\)/u)
  assert.match(INSPECTOR_HIDE_FIRST_SHOW_SCRIPT, /findDescriptor\(BrowserWindow\.prototype,\s*'maximize'\)/u)
  assert.match(INSPECTOR_HIDE_FIRST_SHOW_SCRIPT, /suppressedWindow/u)
  assert.match(INSPECTOR_HIDE_FIRST_SHOW_SCRIPT, /queueMicrotask\(restoreFollowups\)/u)

  // 1. macOS sequence: show() -> focus() -> maximize() suppressed on initial tick; restored after microtask.
  let macWin!: { show(): unknown, focus(): unknown, maximize(): unknown }
  let macCalls!: string[]
  await runInspectorHideScript((BW, _app, calls) => {
    macCalls = calls
    const WinCtor = BW as unknown as new (resizable?: boolean, parent?: unknown) => typeof macWin
    macWin = new WinCtor(true, null)
    macWin.show()
    macWin.focus()
    macWin.maximize()
    assert.deepEqual(calls, [])
  })
  await new Promise<void>(resolve => queueMicrotask(resolve))
  macWin.maximize()
  macWin.show()
  macWin.focus()
  assert.deepEqual(macCalls, ['maximize', 'show', 'focus'])

  // 2. Windows DSH NEXT sequence: pre-show maximize() -> show() -> focus() all suppressed on initial tick; restored after microtask.
  let winWin!: { show(): unknown, focus(): unknown, maximize(): unknown }
  let winCalls!: string[]
  await runInspectorHideScript((BW, _app, calls) => {
    winCalls = calls
    const WinCtor = BW as unknown as new (resizable?: boolean, parent?: unknown) => typeof winWin
    winWin = new WinCtor(true, null)
    winWin.maximize()
    winWin.show()
    winWin.focus()
    assert.deepEqual(calls, [])
  })
  await new Promise<void>(resolve => queueMicrotask(resolve))
  winWin.show()
  winWin.focus()
  winWin.maximize()
  assert.deepEqual(winCalls, ['show', 'focus', 'maximize'])

  // 3. Non-main window (unresizable) is not suppressed and disarms hooks.
  await runInspectorHideScript((BW, _app, calls) => {
    const WinCtor = BW as unknown as new (resizable?: boolean, parent?: unknown) => { show(): unknown, focus(): unknown, maximize(): unknown }
    const helper = new WinCtor(false, null)
    const main = new WinCtor(true, null)
    helper.show()
    main.show()
    assert.deepEqual(calls, ['show', 'show'])
  })
})

test('waitForDsh wakes immediately on endpoint directory writes, even when watchDir is created later', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-watch-wait-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  // Case 1: watchDir already exists.
  const existingDir = join(root, 'existing')
  await mkdir(existingDir, { recursive: true })
  let ready1 = false
  setTimeout(() => {
    ready1 = true
    void writeFile(join(existingDir, 'inst.json'), '{}')
  }, 30)
  const t1 = Date.now()
  const res1 = await waitForDsh(async () => {
    if (!ready1) throw new NotYet('not ready')
    return 'ok-existing'
  }, error => error instanceof NotYet, { timeoutMs: 5_000, intervalMs: 5_000, watchDir: existingDir })
  assert.equal(res1, 'ok-existing')
  assert.ok(Date.now() - t1 < 1_000, 'fs.watch wakes waitForDsh before the 5s polling interval')

  // Case 2: watchDir does not exist yet (parent exists).
  const deferredDir = join(root, 'deferred', 'endpoints')
  await mkdir(join(root, 'deferred'), { recursive: true })
  let ready2 = false
  setTimeout(() => {
    void mkdir(deferredDir, { recursive: true }).then(() => {
      ready2 = true
      return writeFile(join(deferredDir, 'inst.json'), '{}')
    })
  }, 30)
  const t2 = Date.now()
  const res2 = await waitForDsh(async () => {
    if (!ready2) throw new NotYet('not ready')
    return 'ok-deferred'
  }, error => error instanceof NotYet, { timeoutMs: 5_000, intervalMs: 5_000, watchDir: deferredDir })
  assert.equal(res2, 'ok-deferred')
  assert.ok(Date.now() - t2 < 1_000, 'ancestor watch upgrades and wakes waitForDsh once watchDir is created')
})

test('startInspectorHidden keeps a standalone process alive across polling sleeps until inspector connects', async (t) => {
  const inspector = await startFakeInspector({ ok: true })
  await new Promise<void>(resolve => inspector.close().then(resolve))
  // Re-create a fake inspector server only after reserving an ephemeral port and delaying bind().
  const probePort = await new Promise<number>((resolve, reject) => {
    const s = createNetServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port
      s.close(() => resolve(port))
    })
  })

  const delayedSockets = new Set<{ destroy: () => void }>()
  const requests: Array<{ method?: string, params?: { expression?: string } }> = []
  const delayedServer = createHttpServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(JSON.stringify([{ webSocketDebuggerUrl: `ws://127.0.0.1:${probePort}/devtools/page/main` }]))
      return
    }
    res.writeHead(404)
    res.end()
  })
  delayedServer.on('upgrade', (req, socket) => {
    delayedSockets.add(socket)
    socket.once('close', () => delayedSockets.delete(socket))
    const key = req.headers['sec-websocket-key'] ?? ''
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let buf: Buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const lenByte = buf[1]! & 0x7f
        const masked = (buf[1]! & 0x80) !== 0
        let len = lenByte
        let offset = 2
        if (lenByte === 126) {
          if (buf.length < offset + 2) return
          len = buf.readUInt16BE(offset)
          offset += 2
        } else if (lenByte === 127) {
          if (buf.length < offset + 8) return
          len = Number(buf.readBigUInt64BE(offset))
          offset += 8
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
        if (masked) {
          const mask = buf.subarray(offset, offset + 4)
          for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!
        }
        buf = buf.subarray(offset + maskLen + len)
        const parsed = JSON.parse(payload.toString('utf8')) as { id: number, method?: string, params?: { expression?: string } }
        requests.push(parsed)
        socket.write(encodeUnmaskedWsText(JSON.stringify({ id: parsed.id, result: { result: { type: 'object', value: { ok: true } } } })))
      }
    })
  })
  t.after(() => {
    for (const socket of delayedSockets) socket.destroy()
    delayedServer.closeAllConnections?.()
    return new Promise<void>(resolve => delayedServer.close(() => resolve()))
  })

  // Wait 120ms before listening so the child process encounters ECONNREFUSED and relies on its 40ms poll timer
  // as the sole ref'd handle in its Node.js event loop.
  const bindTimer = setTimeout(() => {
    delayedServer.listen(probePort, '127.0.0.1')
  }, 120)
  t.after(() => clearTimeout(bindTimer))

  const autostartUrl = pathToFileURL(join(process.cwd(), 'src/autostart.ts')).href
  const script = `
    import { EventEmitter } from 'node:events';
    import { startDesktop } from ${JSON.stringify(autostartUrl)};
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    };
    const res = await startDesktop(
      { name: 'DSH', command: 'open', args: ['-g', '/Applications/DeepSeek Harness.app'], waitForExit: true, inspectorHiddenStart: true },
      { spawn: fakeSpawn, env: {}, inspectPort: async () => ${probePort}, inspectTimeoutMs: 3000 },
    );
    process.stdout.write(JSON.stringify({ notHidden: res.notHidden ?? null }) + '\\n');
  `
  const tsxImport = import.meta.resolve('tsx')
  const child = spawnChild(process.execPath, ['--import', tsxImport, '--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
  const exit = await new Promise<{ code: number | null, signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim()
  const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
  assert.equal(exit.code, 0, `expected exit 0, got ${exit.code} (${exit.signal}); stderr=${stderr}`)
  assert.equal(stdout, JSON.stringify({ notHidden: null }), `standalone process must wait for inspector patch; stderr=${stderr}`)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.method, 'Runtime.evaluate')
  assert.equal(requests[0]?.params?.expression, INSPECTOR_HIDE_FIRST_SHOW_SCRIPT)
})

test('isEndpointReachable checks TCP reachability, and waitForDsh / waitWhileRunning / startInspectorHidden handle aborts and pre-exited children', async (t) => {
  const srv = createNetServer()
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => srv.close(() => resolve())))
  const openPort = (srv.address() as AddressInfo).port
  const closedPort = await new Promise<number>(resolve => {
    const s = createNetServer()
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => resolve(p)) })
  })

  assert.equal(await isEndpointReachable(`ws://127.0.0.1:${openPort}`), true)
  assert.equal(await isEndpointReachable(`ws://127.0.0.1:${closedPort}`, 100), false)
  assert.equal(await isEndpointReachable('not-a-url'), false)

  const ac1 = new AbortController()
  setTimeout(() => ac1.abort(new Error('cancelled-waitForDsh')), 20)
  await assert.rejects(
    waitForDsh(async () => { throw new Error('not-ready') }, () => true, { timeoutMs: 10_000, intervalMs: 5_000, signal: ac1.signal }),
    /cancelled-waitForDsh/u,
  )

  const ac2 = new AbortController()
  setTimeout(() => ac2.abort(new Error('cancelled-waitWhileRunning')), 20)
  await assert.rejects(
    waitWhileRunning(async () => { throw new Error('not-ready') }, () => true, async () => true, { timeoutMs: 10_000, intervalMs: 5_000, signal: ac2.signal }),
    /cancelled-waitWhileRunning/u,
  )

  // Already-exited child (exitCode set before listener attached) aborts inspector polling immediately.
  const preExitedSpawn = fakeSpawn(child => {
    (child as unknown as { exitCode: number | null }).exitCode = 1
    child.emit('spawn')
  })
  const t0 = Date.now()
  const preExited = await startDesktop({
    name: 'DSH NEXT',
    command: 'C:\\DSH NEXT\\DSH NEXT.exe',
    args: [],
    waitForExit: false,
    inspectorHiddenStart: true,
  }, { spawn: preExitedSpawn.spawn, env: {}, inspectPort: async () => closedPort, inspectTimeoutMs: 5_000 })
  assert.ok(Date.now() - t0 < 1_000)
  assert.match(preExited.notHidden ?? '', /提前退出/u)
})

test('probeListenPort distinguishes free and busy loopback TCP ports', async (t) => {
  const server = createNetServer()
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  assert.equal(await probeListenPort(port, '127.0.0.1'), 'busy')

  await new Promise<void>(resolve => server.close(() => resolve()))
  assert.equal(await probeListenPort(port, '127.0.0.1'), 'available')
})
