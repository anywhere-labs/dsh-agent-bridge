// Build AA's own desktop export from a clean checkout, without loading a developer's .env or touching their dev server.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const aa = resolve(process.env.AA_SOURCE ?? join(root, '../Agents-Anywhere'))
const web = 'alpha/web-alpha'
const base = '/agents-anywhere/workbench'
const stage = mkdtempSync(join(tmpdir(), 'dsh-aa-web-'))
const cwd = join(stage, web)
const git = (...args) => execFileSync('git', ['-C', aa, ...args], { encoding: 'utf8' }).trim()
const commit = git('rev-parse', '--verify', '--end-of-options', (process.env.AA_SOURCE_REV ?? 'HEAD') + '^{commit}')
const source = file => join(cwd, file)
function replace(file, before, after) {
  const input = readFileSync(source(file), 'utf8')
  const output = input.replace(before, after)
  if (output === input) throw new Error('AA integration point changed in ' + file)
  writeFileSync(source(file), output)
}
try {
  const archive = join(stage, 'source.tar')
  execFileSync('git', ['-C', aa, 'archive', '-o', archive, commit, ...[
    'app', 'components', 'lib', 'hooks', 'public', 'package.json', 'postcss.config.mjs', 'tsconfig.json', 'next.config.ts',
  ].map(name => web + '/' + name)])
  execFileSync('tar', ['-xf', archive, '-C', stage])
  symlinkSync(join(aa, web, 'node_modules'), source('node_modules'), 'junction')
  replace('next.config.ts', 'distDir: ".next-desktop",', 'distDir: ".next-desktop", basePath: "' + base + '",')
  replace('app/harmonyos-sans-sc.css', /url\("@luzixu\//g, 'url("../node_modules/@luzixu/')
  replace('app/layout.tsx', /"\/(?=favicon|site\.webmanifest|apple-touch-icon)/g, '"' + base + '/')
  // The Alpha UI does not select an Alpha account, server or trust tier.
  writeFileSync(source('lib/channel.ts'), git('show', commit + ':web-v3/lib/channel.ts') + '\n')
  replace('lib/platform/desktop.ts', 'return isDesktopApp() ? "verified_app" : "web_browser"', 'return "web_browser"')
  replace('lib/platform/desktop.ts', 'return `/api/remote?url=${encodeURIComponent(url)}`', 'return url')
  replace('lib/api/control-http.ts', /fetch\(controlFetchUrl\(/g, '((window as Window & { aaFetch?: typeof fetch }).aaFetch ?? fetch)(controlFetchUrl(')
  // Cordis host.http (including drive and the transfer stream) has a separate fetch injection point.
  replace('components/web-providers.tsx', 'createBrowserHostServices({', `createBrowserHostServices({
      fetchImpl: (globalThis as typeof globalThis & { aaFetch?: typeof fetch }).aaFetch,`)
  for (const file of ['components/workbench/onboarding-dialog.tsx', 'components/workbench/mobile-connect-page.tsx']) {
    replace(file, /"\/(onboarding|mobile-connect)\//g, '"' + base + '/$1/')
  }
  // Local calls use the Host SDK. AA's own cloud Mesh still owns pairing, encryption and reconnects.
  writeFileSync(source('lib/mesh/dsh-local-rpc.ts'), readFileSync(join(root, 'scripts/workbench/local-rpc.ts')))
  replace('lib/mesh/device-tunnel.ts', 'import { Mesh, Router,', 'import { localRpc } from "./dsh-local-rpc"\nimport { Mesh, Router,')
  replace('lib/mesh/device-tunnel.ts', /let pooledRef: PooledTunnel \| null = null(?=\s+let initialCredPending = true)[\s\S]*?pooledRef = pooled\n          return this.commitPooledTunnel\(device.id, gen, pooled, "Local tunnel was closed while connecting", true\)/, `return this.commitPooledTunnel(device.id, gen, {
            deviceId: device.id, mode: "local", tunnelId: "local", mesh: localRpc(device.id),
            expiresAtMs: Date.parse(localConn.expiresAt),
          }, "Local tunnel was closed while connecting", true)`)
  // Inject only into MeshCall's WebSocket option. Leave browser WebSockets untouched.
  writeFileSync(source('lib/mesh/dsh-socket.d.ts'), 'interface Window { aaMeshSocket: typeof WebSocket }\n')
  const socket = 'WebSocket: window.aaMeshSocket, '
  replace('lib/mesh/control-client.ts', '{ token: tokenSource }', '{ ' + socket + 'token: tokenSource }')
  for (const file of ['lib/mesh/device-tunnel.ts', 'lib/mesh/tunnel/sas-pairing.ts']) {
    replace(file, /tunnel: tunnelSource/g, socket + 'tunnel: tunnelSource')
  }
  // Share AA's existing sidebar state and commands with the DSH sidebar slots.
  const sidebar = 'components/workbench/workbench-sidebar.tsx'
  writeFileSync(source('components/workbench/dsh-sidebar.ts'), readFileSync(join(root, 'scripts/workbench/dsh-sidebar.tsx')))
  replace(sidebar, 'import { usePathname, useRouter }', 'import { useDshSidebar } from "./dsh-sidebar"\nimport { usePathname, useRouter }')
  replace(sidebar, '  const header = (', `  useDshSidebar({ orchesEnabled, driveEnabled, showMobileConnect, onOrchesRoute, pathname,
    activeDriveTransfers, deviceId: activeDrilledDevice?.id, openPalette, closeDrill: stableCloseDrill,
  })

  const header = (`)
  replace(sidebar, '<SidebarGroup className="pt-0 pb-0">', '<SidebarGroup data-dsh-nav="" className="pt-0 pb-0">')
  replace(sidebar, 'label={t("shell.navDevices")}', `label={t("shell.navDevices")}
          leftExtra={<button type="button" data-dsh-search="" title={t("wb.search")}
            aria-label={t("wb.search")} onClick={openPalette}>
            <SearchIcon className="size-3.5" />
          </button>}`)
  replace(sidebar, '<SidebarResizeRail resize={resize} />', '<div className="contents" data-dsh-resize=""><SidebarResizeRail resize={resize} /></div>')
  const shell = 'components/workbench/workbench-shell.tsx'
  replace(shell, 'open={sidebarOpen}', 'open={true}')
  // DSH's native sidebar and the embedded AA document share one desktop window.
  // Moving focus between them must not disable AA's progressive header blur.
  replace(shell, 'let blurTimer: number | null = null', `const focusWindow = window.frameElement ? window.parent : window
    let blurTimer: number | null = null`)
  replace(shell, 'setDesktopWindowFocused(document.hasFocus()', 'setDesktopWindowFocused(focusWindow.document.hasFocus()')
  replace(shell, /window\.(?=(?:add|remove)EventListener\("(?:focus", sync|blur", onBlur)\))/g, 'focusWindow.')
  writeFileSync(source('app/globals.css'), '\n' + readFileSync(join(root, 'scripts/workbench/sidebar.css'), 'utf8'), { flag: 'a' })
  // DSH already has a configured Connector. Do not run the standalone install wizard (auto-enables agents).
  replace(shell, 'if (hasSeenOnboarding()) return', 'if (window.parent !== window || hasSeenOnboarding()) return')
  // Narrow windows use AA's drawer. Offer the same one-click return next to its wordmark.
  replace(sidebar, '  ArrowLeftIcon,', '  ArrowLeftIcon, ArrowRightLeftIcon,')
  replace(sidebar, 'const { t } = useI18n()', 'const { t, locale } = useI18n()')
  replace(sidebar, 'destinations={adminDestinations}', 'destinations={[]}')
  replace(sidebar, '        <Tooltip hideOnWindowsDesktop>', `        <Button data-dsh-return="" variant="ghost" size="icon-sm"
          aria-label={locale.startsWith("zh") ? "切换到 DeepSeek Harness" : "Switch to DeepSeek Harness"}
          onClick={() => {
            closeOnMobile()
            window.parent.postMessage("agent-bridge:back", window.location.origin)
          }}>
          <ArrowRightLeftIcon className="size-4" />
        </Button>
        <Tooltip hideOnWindowsDesktop>`)
  for (const file of ['lib/help/content-en.ts', 'lib/help/content-zh.ts']) {
    replace(file, /"\/help\/img\//g, '"' + base + '/help/img/')
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NEXT_PUBLIC_') && !key.startsWith('AA_')))
  execFileSync(process.execPath, [source('node_modules/next/dist/bin/next'), 'build', '--webpack'], {
    cwd, stdio: 'inherit', env: { ...env, NEXT_TELEMETRY_DISABLED: '1', AA_DESKTOP_EXPORT: '1' },
  })
  const dir = join(root, 'vendor/workbench')
  mkdirSync(dir, { recursive: true })
  const wordmarks = readFileSync(source('components/brand-wordmark-path.ts'), 'utf8')
  const start = wordmarks.indexOf('export const AGENTS_ANYWHERE_WORDMARK = ')
  if (start < 0) throw new Error('Missing Agents Anywhere wordmark')
  writeFileSync(join(dir, 'wordmark.ts'), '// Generated from AA components/brand-wordmark-path.ts.\n' + wordmarks.slice(start))
  const output = join(dir, 'aa-web.tgz')
  const dist = source('.next-desktop')
  readFileSync(join(dist, 'index.html'))
  execFileSync('tar', ['-czf', output, '-C', dist, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  const sha256 = createHash('sha256').update(readFileSync(output)).digest('hex')
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ web, commit, base, sha256 }, null, 2) + '\n')
} finally {
  rmSync(stage, { recursive: true, force: true })
}
