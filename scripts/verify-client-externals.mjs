/**
 * Build-time external import verification:
 * 1. Browser panel bundle (`lib/panel.js`) may require only the 4 modules provided by DSH Web shell.
 * 2. Host/CLI/client bundles (`lib/*.js` excluding `panel.js` and `connector.js`) may only import
 *    Node built-ins, relative chunks, or packages declared in `package.json` `dependencies` / `peerDependencies`
 *    (never devDependencies like `@deepseek-ai/dsh-tools`, `dsh-llm`, `dsh-error`, etc.).
 */
import { readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8'))

const ALLOWED_PANEL_EXTERNALS = new Set([
  'react',
  'react/jsx-runtime',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-primitives',
])

const panelBundle = readFileSync(resolve(packageRoot, 'lib', 'panel.js'), 'utf8')
const unexpectedPanel = [...new Set([...panelBundle.matchAll(/\brequire\((['"])([^'"]+)\1\)/gu)].map(match => match[2]))]
  .filter(spec => !ALLOWED_PANEL_EXTERNALS.has(spec))
if (unexpectedPanel.length > 0) {
  console.error(`dsh-agent-bridge: panel bundle requires undeclared externals: ${unexpectedPanel.join(', ')}`)
  process.exitCode = 1
} else {
  console.log(`dsh-agent-bridge: panel externals are all declared (${ALLOWED_PANEL_EXTERNALS.size} allowed).`)
}

const ALLOWED_HOST_PACKAGES = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}),
  'electron',
])
const NODE_BUILTINS = new Set(builtinModules.flatMap(name => [name, `node:${name}`]))

function packageNameOf(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier
  }
  return specifier.split('/')[0]
}

const hostFiles = readdirSync(resolve(packageRoot, 'lib'))
  .filter(name => name.endsWith('.js') && name !== 'panel.js' && name !== 'connector.js')

const undeclaredHostImports = []
const STATIC_IMPORT_RE = /^import\s+(?:[\s\S]*?\s+from\s+)?(['"])([^'"]+)\1/gmu
const DYNAMIC_IMPORT_RE = /\bimport\(\s*(['"])([^'"]+)\1\s*\)/gu

for (const file of hostFiles) {
  const code = readFileSync(resolve(packageRoot, 'lib', file), 'utf8')
  const specs = new Set()
  for (const match of code.matchAll(STATIC_IMPORT_RE)) specs.add(match[2])
  for (const match of code.matchAll(DYNAMIC_IMPORT_RE)) specs.add(match[2])
  for (const spec of specs) {
    if (spec.startsWith('./') || spec.startsWith('../')) continue
    if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) continue
    const pkgName = packageNameOf(spec)
    if (!ALLOWED_HOST_PACKAGES.has(pkgName)) {
      undeclaredHostImports.push(`${file} -> ${spec}`)
    }
  }
}

if (undeclaredHostImports.length > 0) {
  console.error(`dsh-agent-bridge: host bundles import undeclared dependencies/devDependencies:\n  ${undeclaredHostImports.join('\n  ')}`)
  process.exitCode = 1
} else {
  console.log(`dsh-agent-bridge: host bundle externals are all declared across ${hostFiles.length} file(s).`)
}
