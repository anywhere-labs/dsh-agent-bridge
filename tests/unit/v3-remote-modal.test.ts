import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BRIDGE_PACKAGE_NAME, BRIDGE_PANEL_ID, BRIDGE_SIDEBAR_ACTION_ID, registerBridgeEntrySlots,
} from '../../src/panel/entry-registry.js'
import { buildQrSvgPath, encodeQrMatrix } from '../../src/panel/qr-svg.js'
import { createPanelTranslator } from '../../src/panel/i18n.js'
import { formatConnectorVersionBadge, resolveConnectorDisplayVersion } from '../../src/panel/connector-update-view.js'
import type { BridgePlacement } from '../../src/panel/placement.js'

const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))

test('locale metadata uses Remote Desktop & Connect naming and omits preview diagram detail', () => {
  const zh = JSON.parse(readFileSync(resolve(packageRoot, 'locale', 'zh.json'), 'utf8')) as { meta: Record<string, unknown> }
  const en = JSON.parse(readFileSync(resolve(packageRoot, 'locale', 'en.json'), 'utf8')) as { meta: Record<string, unknown> }

  assert.equal(zh.meta.title, '远程桌面与连接')
  assert.equal(en.meta.title, 'Remote Desktop & Connect')
  assert.equal('detail' in zh.meta, false)
  assert.equal('detail' in en.meta, false)
  assert.equal(existsSync(resolve(packageRoot, 'docs', 'DETAIL.zh.md')), false)
  assert.equal(existsSync(resolve(packageRoot, 'docs', 'DETAIL.md')), false)
  assert.equal(existsSync(resolve(packageRoot, 'docs', 'preview.zh.svg')), false)
  assert.equal(existsSync(resolve(packageRoot, 'docs', 'preview.svg')), false)

  assert.equal(createPanelTranslator('zh')('title'), '远程桌面与连接')
  assert.equal(createPanelTranslator('en')('title'), 'Remote Desktop & Connect')
})

test('registerBridgeEntrySlots mounts sidebar.footer.action remote entry alongside main and plugin config', () => {
  const registered: { slot: string; options: Record<string, unknown> }[] = []
  const listeners = new Set<() => void>()
  const placement: BridgePlacement = {
    getSnapshot: () => ({ sidebar: false, conversation: true }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    load: async () => {},
    clear: () => {},
    set: async () => {},
  }
  const fakeCtx = {
    slots: {
      register: (options: Record<string, unknown>) => {
        registered.push({ slot: String(options.name), options })
        return () => {}
      },
      inject: (_slot: string, fn: () => () => void) => fn(),
    },
    effect: (fn: () => (() => void) | void) => { fn() },
  }
  const Dummy = () => null
  registerBridgeEntrySlots(fakeCtx as never, {
    label: () => '远程桌面与连接',
    placement,
    components: {
      Page: Dummy as never,
      View: Dummy as never,
      Section: Dummy as never,
      SidebarAction: Dummy as never,
    },
  })

  assert.ok(registered.some(item => item.slot === 'main' && item.options.key === BRIDGE_PANEL_ID))
  assert.ok(registered.some(item => item.slot === 'plugins.bundle.config' && item.options.key === BRIDGE_PACKAGE_NAME))
  assert.ok(registered.some(item => item.slot === 'sidebar.footer.action' && item.options.id === BRIDGE_SIDEBAR_ACTION_ID))
})

test('v3 mobile login QR payload encodes into a valid crisp SVG matrix', () => {
  const payload = JSON.stringify({
    type: 'agents-anywhere.mobile-login',
    version: 3,
    serverUrl: 'https://www.agents-anywhere.com/api/control',
    userId: 'usr_123456',
    userLabel: 'Demo · demo@example.com',
    loginToken: 'aaml_0123456789abcdef0123456789abcdef',
    expiresAt: '2026-12-17T06:00:00.000Z',
  })
  const matrix = encodeQrMatrix(payload, 'M')
  assert.ok(matrix.size >= 21)
  assert.equal(matrix.modules.length, matrix.size * matrix.size)
  const svg = buildQrSvgPath(matrix, 4)
  assert.equal(svg.viewBoxSize, matrix.size + 8)
  assert.ok(svg.pathData.includes('M'))
})

test('remote modal Connector version badge normalizes v-prefix and syncs across live and delegated states', () => {
  assert.equal(formatConnectorVersionBadge('3.0.0-beta.10'), 'v3.0.0-beta.10')
  assert.equal(formatConnectorVersionBadge('v3.0.0-beta.10'), 'v3.0.0-beta.10')
  assert.equal(formatConnectorVersionBadge(' V3.1.2 '), 'v3.1.2')
  assert.equal(formatConnectorVersionBadge(''), undefined)
  assert.equal(formatConnectorVersionBadge('   '), undefined)
  assert.equal(formatConnectorVersionBadge(undefined), undefined)

  assert.equal(resolveConnectorDisplayVersion({ connectorVersion: '3.0.0-beta.10' }), 'v3.0.0-beta.10')
  assert.equal(
    resolveConnectorDisplayVersion({
      ownership: 'delegated',
      status: { connectorVersion: '3.0.0-beta.11' },
      update: { version: '3.0.0-beta.10' },
    }),
    'v3.0.0-beta.11',
  )
  assert.equal(
    resolveConnectorDisplayVersion({
      ownership: 'delegated',
      update: { version: '3.0.0-beta.10' },
    }),
    undefined,
  )
  assert.equal(
    resolveConnectorDisplayVersion({
      ownership: 'starting',
      update: { version: '3.0.0-beta.10' },
    }),
    'v3.0.0-beta.10',
  )

  assert.equal(
    createPanelTranslator('zh')('remoteModal.connectorVersionTitle', { version: 'v3.0.0-beta.10' }),
    'Connector 版本：v3.0.0-beta.10',
  )
  assert.equal(
    createPanelTranslator('en')('remoteModal.connectorVersionTitle', { version: 'v3.0.0-beta.10' }),
    'Connector version: v3.0.0-beta.10',
  )
})
