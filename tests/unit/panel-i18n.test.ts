import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CHECK_LABEL_KEYS, createPanelTranslator, formatTemplate, PANEL_LOCALE_DICTS, resolvePanelTranslator, tCount,
  type PanelLocaleKey,
} from '../../src/panel/i18n.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/gu)].map(match => match[1]!).sort()
}

test('PANEL_LOCALE_DICTS zh and en share identical non-empty keys and placeholder variables', () => {
  const zhKeys = Object.keys(PANEL_LOCALE_DICTS.zh).sort()
  const enKeys = Object.keys(PANEL_LOCALE_DICTS.en).sort()
  assert.deepEqual(zhKeys, enKeys)
  assert.ok(zhKeys.length > 100)

  for (const key of zhKeys as PanelLocaleKey[]) {
    const zhVal = PANEL_LOCALE_DICTS.zh[key]
    const enVal = PANEL_LOCALE_DICTS.en[key]
    assert.equal(typeof zhVal, 'string', `zh[${key}] must be a string`)
    assert.equal(typeof enVal, 'string', `en[${key}] must be a string`)
    assert.ok(zhVal.trim().length > 0, `zh[${key}] must be non-empty`)
    assert.ok(enVal.trim().length > 0, `en[${key}] must be non-empty`)
    assert.deepEqual(
      extractPlaceholders(zhVal),
      extractPlaceholders(enVal),
      `Placeholder mismatch between zh and en for key "${key}"`,
    )
  }

  for (const mappedKey of Object.values(CHECK_LABEL_KEYS)) {
    assert.ok(Object.hasOwn(PANEL_LOCALE_DICTS.zh, mappedKey))
    assert.ok(Object.hasOwn(PANEL_LOCALE_DICTS.en, mappedKey))
  }
})

test('createPanelTranslator, formatTemplate, and tCount resolve languages and parameters safely', () => {
  const tZh = createPanelTranslator('zh-CN')
  const tEn = createPanelTranslator('en-US')

  assert.equal(tZh('language'), 'zh')
  assert.equal(tEn('language'), 'en')

  assert.equal(
    tZh('orches.summaryActive', { installedCount: 4, readyCount: 3 }),
    '本机已发现 4 个 Agent（3 个已启用），支持通过 DSH 协调本机 Agent 及接入 ACP 客户端。',
  )
  assert.equal(
    tEn('orches.summaryActive', { installedCount: 4, readyCount: 3 }),
    'Detected 4 local agents (3 enabled) for DSH orchestration and ACP client access.',
  )
  assert.equal(tZh('orches.binding.fromSession', { title: '分析代码' }), '来自会话「分析代码」')
  assert.equal(tEn('orches.binding.fromSession', { title: 'Inspect code' }), 'From session "Inspect code"')

  assert.equal(tEn('connections.aapPort', { port: 8080 }), 'Port 8080')
  assert.equal(formatTemplate('Hello {name}, {missing}!', { name: 'World' }), 'Hello World, {missing}!')
  assert.equal(formatTemplate('Value: {val}', { val: undefined }), 'Value: ')

  assert.equal(tCount(tEn, 1, 'count.sessions.one', 'count.sessions.other'), '1 session')
  assert.equal(tCount(tEn, 2, 'count.sessions.one', 'count.sessions.other'), '2 sessions')
  assert.equal(tCount(tZh, 2, 'count.sessions.one', 'count.sessions.other'), '2 个会话')

  const fromLang = resolvePanelTranslator('zh-CN')
  assert.equal(fromLang('title'), 'Agent Bridge')
  const custom = resolvePanelTranslator(key => `custom:${key}`)
  assert.equal(custom('common.retry'), 'custom:common.retry')
})

test('panel source files avoid ad-hoc language.startsWith("zh") outside src/panel/i18n.ts', () => {
  const panelDir = resolve(packageRoot, 'src', 'panel')
  const files = readdirSync(panelDir).filter(name => (name.endsWith('.ts') || name.endsWith('.tsx')) && name !== 'i18n.ts')
  for (const file of files) {
    const content = readFileSync(resolve(panelDir, file), 'utf8')
    assert.doesNotMatch(content, /language\.startsWith\(['"]zh['"]\)/u, `${file} should use src/panel/i18n.ts instead`)
  }
})

test('orches locale strings reflect DSH orchestration without framing local agents as subagents', () => {
  for (const [key, val] of Object.entries(PANEL_LOCALE_DICTS.zh)) {
    if (!key.startsWith('orches.')) continue
    assert.doesNotMatch(val, /子\s*Agent|子代理/u, `zh[${key}] should not describe local agents as subagents`)
  }
  for (const [key, val] of Object.entries(PANEL_LOCALE_DICTS.en)) {
    if (!key.startsWith('orches.')) continue
    assert.doesNotMatch(val, /\bsubagents?\b|child session/iu, `en[${key}] should not describe local agents as subagents`)
  }
})
