import assert from 'node:assert/strict'
import test from 'node:test'
import type { Application } from '../../src/applications.js'
import {
  applicationDisplay,
  applicationInstallPath,
  applicationTooltip,
  buildAutoStartPreferenceSettings,
  formatApplicationIssue,
  formatDetectionSummary,
} from '../../src/panel/applications-view.js'

function makeApp(overrides: Partial<Application> & { id: string }): Application {
  return {
    kind: 'other',
    bundleId: 'com.github.Electron',
    name: 'Electron',
    version: '1.0.0',
    bridgeVersion: '1.0.0',
    dshHome: '/Users/xipian/.dsh-beta',
    profileDirectory: '/Users/xipian/.dsh-beta/profiles/1',
    profile: '1',
    background: false,
    registeredAt: '2026-12-01T00:00:00Z',
    launcher: {
      runtime: '/Applications/Beta1.app/Contents/MacOS/Electron',
      script: '/path/stdio.js',
      electron: true,
      dshHome: '/Users/xipian/.dsh-beta',
    },
    ...overrides,
  }
}

test('applicationInstallPath extracts macOS .app bundle root and keeps other executables', () => {
  assert.equal(
    applicationInstallPath('/Users/xipian/Dev/dsh-next/dist/DeepSeek Harness.app/Contents/MacOS/Electron'),
    '/Users/xipian/Dev/dsh-next/dist/DeepSeek Harness.app',
  )
  assert.equal(
    applicationInstallPath('C:\\Users\\Alice\\dsh\\DeepSeek Harness.exe'),
    'C:\\Users\\Alice\\dsh\\DeepSeek Harness.exe',
  )
  assert.equal(
    applicationInstallPath('/opt/dsh/dsh-desktop'),
    '/opt/dsh/dsh-desktop',
  )
})

test('applicationDisplay progressively disambiguates name, profile, dshHome, and install path', () => {
  const unique = makeApp({ id: '1'.repeat(24), name: 'DeepSeek Harness' })
  assert.deepEqual(applicationDisplay(unique, [unique]), { title: 'DeepSeek Harness' })

  const sameNameDiffProfile = makeApp({ id: '2'.repeat(24), name: 'DSH NEXT', profile: 'work' })
  const sameNameOtherProfile = makeApp({ id: '3'.repeat(24), name: 'DSH NEXT', profile: 'play' })
  assert.deepEqual(applicationDisplay(sameNameDiffProfile, [sameNameDiffProfile, sameNameOtherProfile]), {
    title: 'DSH NEXT · work',
  })

  const sameProfileDiffHome = makeApp({ id: '4'.repeat(24), name: 'Electron', profile: '1', dshHome: '/home/a' })
  const sameProfileOtherHome = makeApp({ id: '5'.repeat(24), name: 'Electron', profile: '1', dshHome: '/home/b' })
  assert.deepEqual(applicationDisplay(sameProfileDiffHome, [sameProfileDiffHome, sameProfileOtherHome]), {
    title: 'Electron · 1 · /home/a',
  })

  const dupA = makeApp({
    id: 'a'.repeat(24),
    launcher: {
      runtime: '/Users/xipian/work/app-a/DSH.app/Contents/MacOS/Electron',
      script: '/s.js',
      electron: true,
      dshHome: '/Users/xipian/.dsh-beta',
    },
  })
  const dupB = makeApp({
    id: 'b'.repeat(24),
    launcher: {
      runtime: '/Users/xipian/work/app-b/DSH.app/Contents/MacOS/Electron',
      script: '/s.js',
      electron: true,
      dshHome: '/Users/xipian/.dsh-beta',
    },
  })
  assert.deepEqual(applicationDisplay(dupA, [dupA, dupB]), {
    title: 'Electron · 1 · /Users/xipian/.dsh-beta',
    disambiguator: '/Users/xipian/work/app-a/DSH.app',
  })
  assert.deepEqual(applicationDisplay(dupB, [dupA, dupB]), {
    title: 'Electron · 1 · /Users/xipian/.dsh-beta',
    disambiguator: '/Users/xipian/work/app-b/DSH.app',
  })

  const identicalRuntimeA = makeApp({ id: 'c'.repeat(24) })
  const identicalRuntimeB = makeApp({ id: 'd'.repeat(24) })
  assert.deepEqual(applicationDisplay(identicalRuntimeA, [identicalRuntimeA, identicalRuntimeB]), {
    title: 'Electron · 1 · /Users/xipian/.dsh-beta',
    disambiguator: '/Users/xipian/.dsh-beta/profiles/1 (cccccccc)',
  })

  const cliWeb = makeApp({
    id: 'f'.repeat(24),
    kind: 'cli',
    name: 'DSH CLI',
    profile: 'web',
    dshHome: '/Users/xipian/.dsh',
    profileDirectory: '/Users/xipian/.dsh/profiles/web',
    cliEntry: '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
  })
  assert.deepEqual(applicationDisplay(cliWeb, [cliWeb]), { title: 'DSH CLI · web' })

  const cliWorkHomeB = makeApp({
    id: '0'.repeat(24),
    kind: 'cli',
    name: 'DSH CLI',
    profile: 'web',
    dshHome: '/Users/xipian/.dsh-work',
    profileDirectory: '/Users/xipian/.dsh-work/profiles/web',
    cliEntry: '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
  })
  assert.deepEqual(applicationDisplay(cliWeb, [cliWeb, cliWorkHomeB]), {
    title: 'DSH CLI · web · /Users/xipian/.dsh',
  })
})

test('applicationTooltip, formatApplicationIssue, and formatDetectionSummary localize in zh and en', () => {
  const app = makeApp({ id: 'e'.repeat(24) })
  const zhTip = applicationTooltip(app, 'zh-CN')
  assert.match(zhTip, /ID：eeeeeeeeeeeeeeeeeeeeeeee/u)
  assert.match(zhTip, /程序：\/Applications\/Beta1\.app\/Contents\/MacOS\/Electron/u)
  assert.match(zhTip, /数据目录：\/Users\/xipian\/\.dsh-beta/u)
  assert.match(zhTip, /Profile 目录：\/Users\/xipian\/\.dsh-beta\/profiles\/1/u)

  const cliApp = makeApp({
    id: 'a'.repeat(24),
    kind: 'cli',
    cliEntry: '/opt/dsh/lib/bin.js',
  })
  assert.match(applicationTooltip(cliApp, 'zh-CN'), /CLI 入口：\/opt\/dsh\/lib\/bin\.js/u)
  assert.match(applicationTooltip(cliApp, 'en-US'), /CLI entry: \/opt\/dsh\/lib\/bin\.js/u)

  const enTip = applicationTooltip(app, 'en-US')
  assert.match(enTip, /ID: eeeeeeeeeeeeeeeeeeeeeeee/u)
  assert.match(enTip, /Executable: \/Applications\/Beta1\.app\/Contents\/MacOS\/Electron/u)

  assert.equal(
    formatApplicationIssue({ code: 'missing-profile', path: '/tmp/p' }, 'zh-CN'),
    'Profile 目录不存在：/tmp/p',
  )
  assert.equal(
    formatApplicationIssue({ code: 'invalid-launch' }, 'en-US'),
    'Cannot determine how to launch this application',
  )
  assert.equal(
    formatApplicationIssue({ code: 'invalid-cli-profile', reason: 'missing' }, 'zh-CN'),
    'CLI Profile 不可用：missing',
  )

  assert.deepEqual(
    formatDetectionSummary({ checkedAt: '2026-12-01T00:00:00Z', pruned: 0, results: [] }, 'en-US'),
    { ok: true, text: 'No configurations available.' },
  )
  assert.deepEqual(
    formatDetectionSummary({ checkedAt: '2026-12-01T00:00:00Z', pruned: 2, results: [] }, 'zh-CN'),
    { ok: true, text: '已清理 2 条失效配置；当前暂无可用配置。' },
  )
  assert.deepEqual(
    formatDetectionSummary({
      checkedAt: '2026-12-01T00:00:00Z',
      pruned: 1,
      results: [
        { id: '1', ok: true, running: true, current: true, issues: [] },
        { id: '2', ok: false, running: false, current: false, issues: [{ code: 'invalid-launch' }] },
      ],
    }, 'zh-CN'),
    { ok: false, text: '共检测 2 项：1 项可用，1 项异常，已清理 1 条失效残留' },
  )
  assert.deepEqual(
    formatDetectionSummary({
      checkedAt: '2026-12-01T00:00:00Z',
      pruned: 1,
      results: [
        { id: '1', ok: true, running: true, current: true, issues: [] },
        { id: '2', ok: false, running: false, current: false, issues: [{ code: 'invalid-launch' }] },
      ],
    }, 'en-US'),
    { ok: false, text: 'Checked 2: 1 available, 1 with issues, removed 1 stale' },
  )
})

test('buildAutoStartPreferenceSettings allows re-enabling without apps, fills active defaultApp, and clears stale defaultApp', () => {
  const appA = makeApp({ id: 'a'.repeat(24) })
  const staleId = 'f'.repeat(24)
  const base = { enabled: true, mode: 'desktop' as const, timeoutSeconds: 90, profile: '' }

  // Turning off preserves existing settings while setting enabled: false.
  assert.deepEqual(
    buildAutoStartPreferenceSettings({ ...base, defaultApp: staleId }, false, [appA], appA.id),
    { ...base, enabled: false, defaultApp: staleId },
  )

  // Re-enabling in Web with no registered applications keeps enabled: true and drops stale defaultApp.
  assert.deepEqual(
    buildAutoStartPreferenceSettings({ ...base, enabled: false, defaultApp: staleId }, true, [], undefined),
    { ...base, enabled: true },
  )
  assert.deepEqual(
    buildAutoStartPreferenceSettings({ ...base, enabled: false }, true, [], undefined),
    { ...base, enabled: true },
  )

  // Re-enabling with a stale defaultApp falls back to the currently available app.
  assert.deepEqual(
    buildAutoStartPreferenceSettings({ ...base, enabled: false, defaultApp: staleId }, true, [appA], appA.id),
    { ...base, enabled: true, defaultApp: appA.id },
  )

  // Re-enabling without defaultApp populates the resolved fallback defaultApp when present.
  assert.deepEqual(
    buildAutoStartPreferenceSettings({ ...base, enabled: false }, true, [appA], appA.id),
    { ...base, enabled: true, defaultApp: appA.id },
  )

  // Existing valid defaultApp is preserved over fallback.
  const appB = makeApp({ id: 'b'.repeat(24) })
  assert.deepEqual(
    buildAutoStartPreferenceSettings({ ...base, enabled: false, defaultApp: appB.id }, true, [appA, appB], appA.id),
    { ...base, enabled: true, defaultApp: appB.id },
  )
})
