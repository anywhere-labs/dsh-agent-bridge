/**
 * Package `@anywhere-labs/aa-connector-v3` from the sibling Agents-Anywhere checkout into
 * `vendor/connector/` so `dsh-agent-bridge` can install cleanly from GitHub or npm without
 * requiring an npm-published connector package or sibling monorepo.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'tsdown'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = resolve(process.env.AA_CONNECTOR_SRC ?? resolve(root, '../Agents-Anywhere/connector-v3'))

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function run(cmd, args, cwd, extraEnv) {
  const result = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  })
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${result.status ?? result.signal})`)
  }
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

const sourcePkgPath = join(sourceDir, 'package.json')
if (!(await exists(sourcePkgPath))) {
  throw new Error(`connector-v3 not found at ${sourceDir}; set AA_CONNECTOR_SRC to its directory`)
}

const cliRunnerDist = join(sourceDir, 'dist/src/cli/cli-runner.js')
const warningsDist = join(sourceDir, 'dist/src/common/warnings.js')
if (!(await exists(cliRunnerDist)) || !(await exists(warningsDist))) {
  if (!(await exists(join(sourceDir, 'node_modules')))) {
    console.log(`Installing connector-v3 dependencies in ${sourceDir}...`)
    run('corepack', ['yarn', 'install'], sourceDir, {
      YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
      YARN_NPM_MINIMAL_AGE_GATE: '0',
    })
  }
  console.log(`Building connector-v3 in ${sourceDir}...`)
  run('corepack', ['yarn', 'build'], sourceDir)
}
if (!(await exists(cliRunnerDist)) || !(await exists(warningsDist))) {
  throw new Error(`Expected built files ${cliRunnerDist} and ${warningsDist}`)
}

const updatePackage = process.argv.includes('--update-package')
const sourceManifest = JSON.parse(await readFile(sourcePkgPath, 'utf8'))
const version = String(sourceManifest.version || '3.0.0-alpha.1')
const tarballName = `anywhere-labs-aa-connector-v3-${version}.tgz`
const vendorDir = join(root, 'vendor', 'connector')
await mkdir(vendorDir, { recursive: true })
for (const entry of await readdir(vendorDir)) {
  if (entry.startsWith('anywhere-labs-aa-connector-v3-') && entry.endsWith('.tgz') && entry !== tarballName) {
    await rm(join(vendorDir, entry), { force: true })
  }
}

const stageRoot = await mkdtemp(join(tmpdir(), 'vendor-connector-'))
try {
  const entryPath = join(stageRoot, 'entry.mjs')
  await writeFile(
    entryPath,
    [
      `export { installSqliteWarningFilter } from ${JSON.stringify(warningsDist)};`,
      `export { runCli } from ${JSON.stringify(cliRunnerDist)};`,
      '',
    ].join('\n'),
  )

  const pkgDir = join(stageRoot, 'package')
  const distDir = join(pkgDir, 'dist')
  await mkdir(distDir, { recursive: true })

  await build({
    config: false,
    entry: { cli: entryPath },
    outDir: distDir,
    platform: 'node',
    format: 'esm',
    target: 'es2023',
    clean: false,
    sourcemap: false,
    dts: false,
    minify: false,
    deps: {
      alwaysBundle: [/^@anywhere-labs\/aap(?:[-/]|$)/u],
      neverBundle: true,
      onlyBundle: [
        '@anywhere-labs/aap',
        '@anywhere-labs/aap-adapter-acp',
        '@anywhere-labs/aap-adapter-agy',
        '@anywhere-labs/aap-adapter-claude',
        '@anywhere-labs/aap-adapter-codex',
      ],
    },
    outExtensions: () => ({ js: '.js' }),
  })

  await writeFile(
    join(distDir, 'cli.d.ts'),
    [
      'export declare function installSqliteWarningFilter(): void;',
      'export declare function runCli(argv: string[]): Promise<number>;',
      '',
    ].join('\n'),
  )

  const vendorManifest = {
    name: sourceManifest.name,
    version,
    description: sourceManifest.description,
    license: 'UNLICENSED',
    type: 'module',
    main: './dist/cli.js',
    types: './dist/cli.d.ts',
    exports: {
      '.': {
        types: './dist/cli.d.ts',
        default: './dist/cli.js',
      },
    },
    dependencies: {
      '@anthropic-ai/claude-agent-sdk': sourceManifest.dependencies['@anthropic-ai/claude-agent-sdk'] ?? '0.3.336',
      '@xterm/addon-serialize': sourceManifest.dependencies['@xterm/addon-serialize'] ?? '^0.14.0',
      '@xterm/headless': sourceManifest.dependencies['@xterm/headless'] ?? '^6.0.0',
      meshcall: sourceManifest.dependencies.meshcall ?? '^0.5.0',
      ws: '^8.18.0',
      zod: '^4.1.0',
    },
  }
  await writeFile(join(pkgDir, 'package.json'), `${JSON.stringify(vendorManifest, null, 2)}\n`)

  const readmePath = join(sourceDir, 'README.md')
  if (await exists(readmePath)) await cp(readmePath, join(pkgDir, 'README.md'))

  const tarballPath = join(vendorDir, tarballName)
  run('tar', ['-czf', tarballPath, 'package'], stageRoot)

  const repoRoot = dirname(sourceDir)
  const scopedCommit = spawnSync('git', ['log', '-1', '--format=%H', '--', 'connector-v3', 'vendor/aap'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  const fallbackCommit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: sourceDir, encoding: 'utf8' })
  const upstreamCommit = process.env.AA_CONNECTOR_COMMIT?.trim()
    || (scopedCommit.status === 0 ? scopedCommit.stdout.trim() : '')
    || (fallbackCommit.status === 0 ? fallbackCommit.stdout.trim() : '')

  const provenance = {
    package: sourceManifest.name,
    version,
    artifact: tarballName,
    sourceDir: 'Agents-Anywhere/connector-v3',
    ...(upstreamCommit ? { commit: upstreamCommit } : {}),
    sha256: await sha256File(tarballPath),
    bundledPackages: [
      '@anywhere-labs/aap',
      '@anywhere-labs/aap-adapter-acp',
      '@anywhere-labs/aap-adapter-agy',
      '@anywhere-labs/aap-adapter-claude',
      '@anywhere-labs/aap-adapter-codex',
    ],
    note: 'Vendored as a devDependency and bundled into lib/connector.js so GitHub/npm installs of dsh-agent-bridge stay standalone.',
  }
  await writeFile(join(vendorDir, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`)

  const bundledMetaSource = [
    '/** Auto-generated by scripts/vendor-connector.mjs. */',
    'export const BUNDLED_CONNECTOR_META = {',
    `  version: '${version}',`,
    `  commit: '${upstreamCommit}',`,
    '  localAdminProtocol: 1,',
    '} as const',
    '',
  ].join('\n')
  await writeFile(join(root, 'src', 'connector-bundled-meta.ts'), bundledMetaSource)

  if (updatePackage) {
    const pkgPath = join(root, 'package.json')
    const pkgText = await readFile(pkgPath, 'utf8')
    const pkg = JSON.parse(pkgText)
    pkg.devDependencies ??= {}
    pkg.devDependencies['@anywhere-labs/aa-connector-v3'] = `file:./vendor/connector/${tarballName}`
    await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  }
  console.log(`Vendored ${tarballPath} (sha256=${provenance.sha256})`)
} finally {
  await rm(stageRoot, { recursive: true, force: true })
}
