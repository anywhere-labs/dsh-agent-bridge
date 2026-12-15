import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  ORCHES_CLI_MARKER,
  detectSystemOrchesCli,
  orchesCliScript,
  withdrawOrchesCliLauncher,
  writeOrchesCliLauncher,
} from '../../src/orches-cli-launcher.js'
import { ORCHES_CLI_SKILL_NAME, buildOrchesCliSkillContent } from '../../src/orches-cli-plugin.js'
import { orchesCliPath } from '../../src/paths.js'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('orchesCliScript generates POSIX and Windows shims with marker, Electron mode, and env fallback', () => {
  const posixText = orchesCliScript({
    runtime: '/Applications/DSH.app/Contents/MacOS/DSH',
    electron: true,
    connectorScript: '/path/to/lib/connector.js',
    connectorDataDir: '/Users/test/.agents-anywhere/connector-v3',
  }, 'darwin')

  assert.match(posixText, new RegExp(ORCHES_CLI_MARKER, 'u'))
  assert.match(posixText, /ELECTRON_RUN_AS_NODE=1 exec '\/Applications\/DSH\.app\/Contents\/MacOS\/DSH' '\/path\/to\/lib\/connector\.js' orches "\$@"/u)
  assert.match(posixText, /AA_CONNECTOR_DATA_DIR="\$\{AA_CONNECTOR_DATA_DIR:-\/Users\/test\/\.agents-anywhere\/connector-v3\}"/u)

  const winText = orchesCliScript({
    runtime: 'C:\\Program Files\\DSH\\DSH.exe',
    electron: true,
    connectorScript: 'C:\\plugin\\lib\\connector.js',
    connectorDataDir: 'C:\\Users\\test\\.agents-anywhere\\connector-v3',
  }, 'win32')

  assert.match(winText, new RegExp(`rem ${ORCHES_CLI_MARKER}`, 'u'))
  assert.match(winText, /set ELECTRON_RUN_AS_NODE=1/u)
  assert.match(winText, /if not defined AA_CONNECTOR_DATA_DIR set "AA_CONNECTOR_DATA_DIR=C:\\Users\\test\\\.agents-anywhere\\connector-v3"/u)
  assert.match(winText, /"C:\\Program Files\\DSH\\DSH\.exe" "C:\\plugin\\lib\\connector\.js" orches %\*/u)
})

test('writeOrchesCliLauncher writes executable shim and withdrawOrchesCliLauncher only removes marker-owned files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orches-cli-shim-test-'))
  try {
    const writtenPath = await writeOrchesCliLauncher(dir, {
      runtime: process.execPath,
      electron: false,
      connectorScript: '/tmp/nonexistent-connector.js',
      connectorDataDir: join(dir, 'connector-v3'),
    }, 'darwin')

    assert.equal(writtenPath, orchesCliPath(dir, 'darwin'))
    assert.equal(existsSync(writtenPath), true)
    assert.ok((statSync(writtenPath).mode & 0o100) !== 0, 'shim should be executable')

    const removed = await withdrawOrchesCliLauncher(dir, 'darwin')
    assert.equal(removed, true)
    assert.equal(existsSync(writtenPath), false)

    // Unmarked user file must never be removed
    await mkdir(dirname(writtenPath), { recursive: true })
    await writeFile(writtenPath, '#!/bin/sh\necho custom-orches\n', 'utf8')
    const kept = await withdrawOrchesCliLauncher(dir, 'darwin')
    assert.equal(kept, false)
    assert.equal(existsSync(writtenPath), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('detectSystemOrchesCli finds runnable binary on PATH while excluding DSH shim path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orches-detect-test-'))
  try {
    const shimDir = join(dir, 'shim-bin')
    const sysDir = join(dir, 'usr-bin')
    await mkdir(shimDir, { recursive: true })
    await mkdir(sysDir, { recursive: true })

    const shimPath = join(shimDir, 'orches')
    const sysPath = join(sysDir, 'orches')
    await writeFile(shimPath, '#!/bin/sh\necho shim\n', 'utf8')
    await writeFile(sysPath, '#!/bin/sh\necho sys\n', 'utf8')
    await chmod(shimPath, 0o755)
    await chmod(sysPath, 0o755)

    const envPath = `${shimDir}:${sysDir}`
    const detected = detectSystemOrchesCli({ envPath, excludePath: shimPath, platform: 'darwin' })
    assert.equal(detected, sysPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('orches-cli subpath metadata, cordis.patch.yml disabled default, SVG icon, locales, and skill text satisfy DSH invariants', () => {
  const pkg = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
    exports: Record<string, unknown>
    files: string[]
  }
  assert.deepEqual(pkg.exports['./orches-cli'], {
    types: './lib/orches-cli.d.ts',
    default: './lib/orches-cli.js',
  })
  assert.equal(pkg.exports['./orches-cli/icon'], './orches-cli-icon.svg')
  assert.equal(pkg.exports['./orches-cli/locale/*.json'], './locale/orches-cli/*.json')
  assert.ok(pkg.files.includes('orches-cli-icon.svg'))

  const patch = readFileSync(resolve(packageRoot, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id:\s*agents-anywhere-orches-cli[\s\S]*name:\s*['"]@agents-anywhere\/dsh-agent-bridge\/orches-cli['"][\s\S]*disabled:\s*true/u)

  const iconPath = resolve(packageRoot, 'orches-cli-icon.svg')
  assert.equal(existsSync(iconPath), true)
  const svg = readFileSync(iconPath, 'utf8')
  assert.match(svg, /width="36"/u)
  assert.match(svg, /height="36"/u)
  assert.match(svg, /viewBox="0 0 36 36"/u)
  assert.doesNotMatch(svg, /<(?:script|style|image|foreignObject|text|animate|animateTransform|animateMotion|set)\b/u)

  for (const lang of ['en', 'zh']) {
    const locale = JSON.parse(readFileSync(resolve(packageRoot, 'locale', 'orches-cli', `${lang}.json`), 'utf8')) as {
      meta?: { title?: string; description?: string }
    }
    assert.ok(locale.meta?.title?.trim(), `locale/orches-cli/${lang}.json meta.title required`)
    assert.ok(locale.meta?.description?.trim(), `locale/orches-cli/${lang}.json meta.description required`)
    assert.doesNotMatch(locale.meta!.description!, /子\s*Agent|子代理/u)
  }

  assert.equal(ORCHES_CLI_SKILL_NAME, 'agents-anywhere-orches-cli')
  const skillText = buildOrchesCliSkillContent({
    shimPath: '/home/user/.agents-anywhere/dsh-agent-bridge/bin/orches',
    systemCliPath: '/usr/local/bin/orches',
    connectorDataDir: '/home/user/.agents-anywhere/connector-v3',
  })
  assert.match(skillText, /--local/u)
  assert.match(skillText, /--json/u)
  assert.match(skillText, /anywhere-cli mcp local on\|off/u)
  assert.match(skillText, /s1/u)
  assert.match(skillText, /--stdin/u)
  assert.match(skillText, /--prompt-file/u)
  assert.match(skillText, /--idempotency-key/u)
  assert.match(skillText, /blocking: false/u)
  assert.match(skillText, /\/usr\/local\/bin\/orches/u)
})

test('built lib/connector.js runs `orches --version --json` via generated shim without arming serve watchdog', async () => {
  const connectorJs = resolve(packageRoot, 'lib', 'connector.js')
  assert.equal(existsSync(connectorJs), true, 'lib/connector.js must be built before running unit tests')

  if (process.platform === 'win32') return

  const dir = await mkdtemp(join(tmpdir(), 'orches-cli-exec-test-'))
  try {
    const shimPath = await writeOrchesCliLauncher(dir, {
      runtime: process.execPath,
      electron: false,
      connectorScript: connectorJs,
      connectorDataDir: join(dir, 'connector-data'),
    }, process.platform)

    const { stdout } = await execFileAsync(shimPath, ['--version', '--json'], { timeout: 10_000 })
    const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; data?: { version?: string } }
    assert.equal(parsed.ok, true)
    assert.equal(typeof parsed.data?.version, 'string')
    assert.ok(parsed.data!.version!.length > 0)

    const writtenContent = await readFile(shimPath, 'utf8')
    assert.match(writtenContent, new RegExp(ORCHES_CLI_MARKER, 'u'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
