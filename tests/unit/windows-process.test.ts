import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isChromiumHelperArgs, isCrashpadArgs, queryWindowsProcesses, terminateProcessTree,
  windowsPowerShell, windowsTaskkill, windowsTasklist, type KillableChild,
} from '../../src/windows-process.js'

const encodeRows = (value: unknown) => `${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}\r\n`

test('SystemRoot paths resolve powershell.exe, tasklist.exe, and taskkill.exe safely', () => {
  assert.equal(windowsPowerShell({ SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(windowsTasklist({ SYSTEMROOT: 'E:\\Windows' }), 'E:\\Windows\\System32\\tasklist.exe')
  assert.equal(windowsTaskkill({ SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\taskkill.exe')
  assert.equal(windowsTaskkill({}), 'C:\\Windows\\System32\\taskkill.exe')
})

test('isCrashpadArgs and isChromiumHelperArgs identify orphan Crashpad and helper flags cleanly', () => {
  assert.equal(isCrashpadArgs('--no-rate-limit --database=C:\\Crashpad --initial-client-data=0x1,0x2'), true)
  assert.equal(isCrashpadArgs('--monitor-self-annotation=ptype=browser'), true)
  assert.equal(isCrashpadArgs('--database=C:\\Crashpad --metrics-dir=C:\\Crashpad'), true)
  assert.equal(isCrashpadArgs('--next-background'), false)
  assert.equal(isCrashpadArgs(''), false)

  assert.equal(isChromiumHelperArgs('--type renderer --no-sandbox'), true)
  assert.equal(isChromiumHelperArgs('--utility-sub-type=network.mojom.NetworkService'), true)
  assert.equal(isChromiumHelperArgs('--mojo-platform-channel-handle=99 --gpu-preferences=abc'), true)
  assert.equal(isChromiumHelperArgs('--inspect=127.0.0.1:9229'), false)
})

test('queryWindowsProcesses skips PowerShell on ASCII tasklist miss, honors skipTasklist, and forwards excludePid', async () => {
  let psCalls = 0
  const miss = await queryWindowsProcesses(['DSH NEXT.exe'], {
    env: {},
    excludePid: 42,
    tasklist: async () => ({ code: 0, stdout: '"explorer.exe","10"\r\n"DSH NEXT.exe","42"\r\n', stderr: '' }),
    powershell: async () => { psCalls++; return { code: 0, stdout: '', stderr: '' } },
  })
  assert.deepEqual(miss, [])
  assert.equal(psCalls, 0)

  let tasklistCalls = 0
  const capturedEnv: NodeJS.ProcessEnv[] = []
  const capturedTimeout: Array<number | undefined> = []
  const hit = await queryWindowsProcesses(['DSH NEXT.exe'], {
    env: {},
    excludePid: 0,
    skipTasklist: true,
    timeoutMs: 5_000,
    tasklist: async () => { tasklistCalls++; return { code: 0, stdout: '', stderr: '' } },
    powershell: async (_script, env, timeoutMs) => {
      capturedEnv.push(env)
      capturedTimeout.push(timeoutMs)
      return { code: 0, stdout: encodeRows([{ ProcessId: 77, ExecutablePath: 'C:\\DSH NEXT.exe', CommandLine: '"C:\\DSH NEXT.exe"' }]), stderr: '' }
    },
  })
  assert.equal(tasklistCalls, 0)
  assert.equal(capturedEnv[0]?.DSH_BRIDGE_LAUNCHER_PID, '0')
  assert.equal(capturedEnv[0]?.DSH_BRIDGE_PROCESS_NAMES, '["DSH NEXT"]')
  assert.equal(capturedTimeout[0], 5_000)
  assert.deepEqual(hit, [{ pid: 77, executablePath: 'C:\\DSH NEXT.exe', command: '"C:\\DSH NEXT.exe"' }])

  let nonAsciiTasklistCalls = 0
  await queryWindowsProcesses(['测试应用.exe'], {
    env: {},
    tasklist: async () => { nonAsciiTasklistCalls++; return { code: 0, stdout: '', stderr: '' } },
    powershell: async () => ({ code: 0, stdout: encodeRows([]), stderr: '' }),
  })
  assert.equal(nonAsciiTasklistCalls, 0)

  await assert.rejects(
    queryWindowsProcesses(['DSH.exe'], {
      env: {},
      skipTasklist: true,
      powershell: async () => ({ code: 1, stdout: '', stderr: 'Access denied' }),
    }),
    /Access denied/u,
  )
})

test('terminateProcessTree runs taskkill on live Windows children, guards PID reuse, and falls back only when needed', async () => {
  const makeChild = (overrides: Partial<KillableChild> = {}): { child: KillableChild; kills: Array<NodeJS.Signals | number | undefined> } => {
    const kills: Array<NodeJS.Signals | number | undefined> = []
    const child: KillableChild = {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      kill(signal) {
        kills.push(signal)
        return true
      },
      ...overrides,
    }
    return { child, kills }
  }

  // 1. Live Windows child: taskkill /T /F succeeds (code 0 or 128) without calling child.kill().
  for (const code of [0, 128]) {
    const { child, kills } = makeChild()
    const taskkillCalls: Array<{ pid: number; timeoutMs?: number }> = []
    await terminateProcessTree(child, {
      platform: 'win32',
      ownPid: 99,
      timeoutMs: 3_000,
      taskkill: async (pid, _env, timeoutMs) => {
        taskkillCalls.push({ pid, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
        return { code, stdout: '', stderr: '' }
      },
    })
    assert.deepEqual(taskkillCalls, [{ pid: 4242, timeoutMs: 3_000 }])
    assert.deepEqual(kills, [])
  }

  // 2. taskkill failure on still-alive child falls back to child.kill('SIGKILL').
  const failCase = makeChild()
  await terminateProcessTree(failCase.child, {
    platform: 'win32',
    ownPid: 99,
    taskkill: async () => ({ code: 1, stdout: '', stderr: 'failed' }),
  })
  assert.deepEqual(failCase.kills, ['SIGKILL'])

  // 3. Exited child (exitCode or signalCode set) is never passed to taskkill (guards PID reuse).
  for (const exited of [makeChild({ exitCode: 0 }), makeChild({ signalCode: 'SIGTERM' })]) {
    let taskkillCalls = 0
    await terminateProcessTree(exited.child, {
      platform: 'win32',
      ownPid: 99,
      taskkill: async () => { taskkillCalls++; return { code: 0, stdout: '', stderr: '' } },
    })
    assert.equal(taskkillCalls, 0)
    assert.deepEqual(exited.kills, [])
  }

  // 4. Invalid or self PID skips taskkill.
  for (const invalidPid of [undefined, 0, -5, 99]) {
    const bad = makeChild({ ...(invalidPid === undefined ? {} : { pid: invalidPid }) })
    if (invalidPid === undefined) (bad.child as { pid: number | undefined }).pid = undefined
    let taskkillCalls = 0
    await terminateProcessTree(bad.child, {
      platform: 'win32',
      ownPid: 99,
      taskkill: async () => { taskkillCalls++; return { code: 0, stdout: '', stderr: '' } },
    })
    assert.equal(taskkillCalls, 0)
  }

  // 5. POSIX calls child.kill(signal ?? 'SIGTERM') without invoking taskkill.
  const posixCase = makeChild()
  let posixTaskkill = 0
  await terminateProcessTree(posixCase.child, {
    platform: 'darwin',
    signal: 'SIGINT',
    taskkill: async () => { posixTaskkill++; return { code: 0, stdout: '', stderr: '' } },
  })
  assert.equal(posixTaskkill, 0)
  assert.deepEqual(posixCase.kills, ['SIGINT'])
})
