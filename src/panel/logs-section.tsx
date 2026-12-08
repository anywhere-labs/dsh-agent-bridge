/**
 * Unified Runtime Logs (`plugin`, `bridge`, `connector`) & Pre-startup Diagnostics panel,
 * modeled after `Agents-Anywhere/dsh-bridge-next`'s BridgeLogsPanel & ConnectorLogsPanel
 * using `@deepseek-ai/dsh-client-ui-primitives` and DSH `--dsw-*` design tokens.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ConnectorLogEntry, RuntimeLogEntry, RuntimeLogLevel, RuntimeLogPage, RuntimeLogSource,
  StartupFailureDiagnostic,
} from '../management-contract.js'
import { CopyActionButton } from './controls.js'
import { readConnectorLogs, readRuntimeLogs, readStartupDiagnostics } from './logs-client.js'

type LogViewMode = 'all' | RuntimeLogSource | 'bootstrap'

const LEVELS: readonly RuntimeLogLevel[] = ['debug', 'info', 'warn', 'error']
const MAX_UI_ENTRIES = 10_000
const PAGE_LIMIT = 200
const POLL_INTERVAL_MS = 2_000

const DIAGNOSTIC_EN: Record<string, string> = {
  '本机连接被占用，无法启动。': 'The local connection is in use and cannot start.',
  '本机连接启动失败：访问权限不足。': 'The local connection could not start: permission denied.',
  '本机连接启动失败：无法保存连接信息。': 'The local connection could not start: unable to save connection information.',
  '本机连接未能启动。': 'The local connection could not start.',
  'Connector 连接失败，详情见下方错误信息和终端输出。': 'The Connector failed to connect. See the error details and terminal output below.',
}

function translateDiagnostic(message: string, zh: boolean): string {
  if (zh || !message) return message
  return DIAGNOSTIC_EN[message] ?? message
}

function formatTime(iso: string, zh: boolean): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  return date.toLocaleTimeString(zh ? 'zh-CN' : 'en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function mergeBySeq(entries: readonly RuntimeLogEntry[]): RuntimeLogEntry[] {
  const map = new Map<number, RuntimeLogEntry>()
  for (const entry of entries) map.set(entry.seq, entry)
  return [...map.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_UI_ENTRIES)
}

function formatEntriesForCopy(entries: readonly RuntimeLogEntry[]): string {
  return entries.map(entry => {
    const head = `${entry.time} [${entry.source.toUpperCase()}] [${entry.level.toUpperCase()}] [${entry.name}] ${entry.message}`
    const parts = [head]
    if (entry.details && entry.details !== '{}') parts.push(entry.details)
    if (entry.exception) parts.push(entry.exception)
    return parts.join('\n')
  }).join('\n')
}

export function LogsSection({ language, active }: { language: string; active: boolean }) {
  const zh = language.startsWith('zh')
  const t = useCallback((chinese: string, english: string) => zh ? chinese : english, [zh])
  const [view, setView] = useState<LogViewMode>('all')

  return (
    <div className="aaBridgeLogsWrap">
      <div className="aaBridgeLogSources" role="group" aria-label={t('日志来源', 'Log source')}>
        <Button size="sm" variant={view === 'all' ? 'primary' : 'outline'} aria-pressed={view === 'all'} onClick={() => setView('all')}>
          {t('全部', 'All')}
        </Button>
        <Button size="sm" variant={view === 'plugin' ? 'primary' : 'outline'} aria-pressed={view === 'plugin'} onClick={() => setView('plugin')}>
          {t('插件', 'Plugin')}
        </Button>
        <Button size="sm" variant={view === 'bridge' ? 'primary' : 'outline'} aria-pressed={view === 'bridge'} onClick={() => setView('bridge')}>
          Bridge
        </Button>
        <Button size="sm" variant={view === 'connector' ? 'primary' : 'outline'} aria-pressed={view === 'connector'} onClick={() => setView('connector')}>
          Connector
        </Button>
        <Button size="sm" variant={view === 'bootstrap' ? 'primary' : 'outline'} aria-pressed={view === 'bootstrap'} onClick={() => setView('bootstrap')}>
          {t('启动前诊断', 'Pre-startup diagnostics')}
        </Button>
      </div>
      {view === 'bootstrap'
        ? <PreStartupDiagnosticsView zh={zh} active={active} />
        : <UnifiedRuntimeLogView zh={zh} active={active} source={view} onOpenBootstrap={() => setView('bootstrap')} />}
    </div>
  )
}

function UnifiedRuntimeLogView({
  zh,
  active,
  source,
  onOpenBootstrap,
}: {
  zh: boolean
  active: boolean
  source: 'all' | RuntimeLogSource
  onOpenBootstrap: () => void
}) {
  const t = useCallback((chinese: string, english: string) => zh ? chinese : english, [zh])
  const [minLevel, setMinLevel] = useState<RuntimeLogLevel>('debug')
  const [entries, setEntries] = useState<RuntimeLogEntry[]>([])
  const [pageMeta, setPageMeta] = useState<Pick<RuntimeLogPage, 'available' | 'updatedAt' | 'logsPath'> | null>(null)
  const [older, setOlder] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [paused, setPaused] = useState(false)
  const [busy, setBusy] = useState(false)

  const current = useRef<RuntimeLogEntry[]>([])
  const olderRef = useRef(false)
  const lastSeqRef = useRef(0)
  const initialized = useRef(false)
  const loading = useRef(false)
  const generation = useRef(0)

  const filterSource: RuntimeLogSource | null = source === 'all' ? null : source
  const filterMinLevel: RuntimeLogLevel | null = minLevel === 'debug' ? null : minLevel

  const refresh = useCallback(async (mode: 'latest' | 'older' | 'reset' = 'latest') => {
    if (loading.current && mode !== 'reset') return
    if (mode === 'older' && (!initialized.current || current.current.length === 0 || !olderRef.current)) return
    loading.current = true
    setBusy(true)
    const version = generation.current
    const previous = mode === 'reset' ? [] : current.current
    const query = mode === 'older' && previous.length > 0
      ? { source: filterSource, minLevel: filterMinLevel, beforeSeq: previous[0]!.seq, limit: PAGE_LIMIT }
      : initialized.current && mode === 'latest' && previous.length > 0
        ? { source: filterSource, minLevel: filterMinLevel, afterSeq: previous.at(-1)!.seq, limit: PAGE_LIMIT }
        : { source: filterSource, minLevel: filterMinLevel, limit: PAGE_LIMIT }

    try {
      let page = await readRuntimeLogs(query)
      if (version !== generation.current) return

      if (!page.available) {
        current.current = []
        olderRef.current = false
        lastSeqRef.current = 0
        initialized.current = false
        setEntries([])
        setOlder(false)
        setPageMeta({ available: false, updatedAt: page.updatedAt, logsPath: page.logsPath })
        setError(null)
        return
      }

      const seqRegressed = initialized.current && (
        (page.total === 0 && previous.length > 0)
        || (page.items.length > 0 && page.lastSeq !== null && page.lastSeq < lastSeqRef.current)
        || (page.items.length > 0 && page.lastSeq !== null && previous.length > 0 && mode === 'latest' && page.lastSeq < previous.at(-1)!.seq)
      )
      if (seqRegressed) {
        page = await readRuntimeLogs({ source: filterSource, minLevel: filterMinLevel, limit: PAGE_LIMIT })
        if (version !== generation.current) return
      }

      const isInitialOrReset = !initialized.current || mode === 'reset' || seqRegressed || previous.length === 0
      const merged = isInitialOrReset
        ? mergeBySeq(page.items)
        : mode === 'older'
          ? mergeBySeq([...page.items, ...previous])
          : mergeBySeq([...previous, ...page.items])

      const nextOlder = isInitialOrReset || mode === 'older'
        ? page.hasMoreBefore
        : olderRef.current || (merged.length > 0 && previous.length > 0 && merged[0]!.seq > previous[0]!.seq)

      current.current = merged
      olderRef.current = nextOlder
      if (page.lastSeq !== null) lastSeqRef.current = page.lastSeq
      else if (isInitialOrReset) lastSeqRef.current = 0
      initialized.current = true
      setEntries(merged)
      setOlder(nextOlder)
      setPageMeta({ available: true, updatedAt: page.updatedAt, logsPath: page.logsPath })
      setError(null)
    } catch {
      if (version === generation.current) {
        setError(zh ? '运行日志读取失败。请点击“刷新”重试。' : 'Unable to read runtime logs. Click Refresh to try again.')
      }
    } finally {
      if (version === generation.current) {
        loading.current = false
        setBusy(false)
      }
    }
  }, [filterSource, filterMinLevel, zh])

  // Reset buffer whenever source or level filter changes; load immediately if tab is active.
  useEffect(() => {
    generation.current += 1
    loading.current = false
    current.current = []
    olderRef.current = false
    lastSeqRef.current = 0
    initialized.current = false
    setEntries([])
    setOlder(false)
    setPageMeta(null)
    setError(null)
    if (active) {
      void refresh('reset')
    }
    return () => { generation.current += 1 }
  }, [refresh, active])

  // Poll every 2 seconds strictly while the Logs tab is active and page is visible.
  useEffect(() => {
    if (!active || paused) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void refresh('latest')
      }
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [active, paused, refresh])

  const sourceLabel = (entrySource: RuntimeLogSource) =>
    entrySource === 'plugin' ? t('插件', 'Plugin') : entrySource === 'bridge' ? 'Bridge' : 'Connector'

  const levelButtonLabel = (lvl: RuntimeLogLevel) =>
    lvl === 'debug' ? 'ALL' : lvl === 'error' ? 'ERROR' : `${lvl.toUpperCase()}+`

  const copyText = useMemo(() => formatEntriesForCopy(entries), [entries])
  const scopeText = source === 'all' ? t('全部', 'All') : sourceLabel(source)
  const refreshText = paused ? t('已暂停', 'Paused') : t('每 2 秒刷新', 'Updates every 2 seconds')

  return (
    <section className="aaBridgeLogPanel" aria-label={t('运行日志', 'Runtime logs')}>
      <div className="aaBridgeLogToolbar">
        <div className="aaBridgeLogHeading">
          <h3>{t('运行日志', 'Runtime logs')}</h3>
          <p>{t('插件、Bridge 与 Connector 统一运行日志 · 点击查看详情', 'Unified Plugin, Bridge, and Connector runtime logs · Click for details')}</p>
        </div>
        <div className="aaBridgeActions">
          {entries.length > 0 && (
            <CopyActionButton text={copyText} label={t('复制日志', 'Copy')} copiedLabel={t('已复制', 'Copied')} />
          )}
          <Button size="sm" variant="ghost" onClick={() => setPaused(value => !value)}>
            {paused ? t('继续刷新', 'Resume updates') : t('暂停刷新', 'Pause updates')}
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh('latest')}>
            {t('刷新', 'Refresh')}
          </Button>
        </div>
      </div>

      <div className="aaBridgeLogFilters">
        <div className="aaBridgeLogLevels" role="group" aria-label={t('日志级别筛选', 'Log level filter')}>
          {LEVELS.map(level => (
            <Button
              key={level}
              size="sm"
              variant={minLevel === level ? 'primary' : 'ghost'}
              aria-pressed={minLevel === level}
              onClick={() => setMinLevel(level)}
            >
              {levelButtonLabel(level)}
            </Button>
          ))}
        </div>
        <p className="aaBridgeLogStatus" role="status">
          {pageMeta
            ? `${refreshText} · ${t(`更新于 ${formatTime(pageMeta.updatedAt, zh)}`, `Updated at ${formatTime(pageMeta.updatedAt, zh)}`)} · ${scopeText} · ${t(`已显示 ${entries.length} 条`, `Showing ${entries.length} entries`)}`
            : error
              ? t('尚未读取到日志', 'No logs loaded yet')
              : t('正在读取运行日志…', 'Loading runtime logs…')}
        </p>
      </div>

      {error && <p className="aaBridgeError" role="alert">{error}</p>}

      {pageMeta && !pageMeta.available && (
        <div className="aaBridgeLogUnavailable" role="status">
          <p>{t(
            '暂未检测到 Connector 运行日志。Connector 启动或生成日志文件后，日志会在此统一展示。',
            'Connector runtime logs are not available yet. Logs will appear here once Connector starts or writes log files.',
          )}</p>
          <Button size="sm" variant="outline" onClick={onOpenBootstrap}>
            {t('查看启动前诊断', 'View pre-startup diagnostics')}
          </Button>
        </div>
      )}

      {pageMeta?.available && entries.length === 0 && (
        <p className="aaBridgeLogEmpty">{t('暂无运行记录。连接启动或收到请求后，日志会显示在这里。', 'No runtime entries yet. Logs will appear when the connection starts or receives a request.')}</p>
      )}

      {pageMeta?.available && entries.length > 0 && (
        <>
          <ol className="aaBridgeLogEntries" aria-label={t('运行日志记录', 'Runtime log entries')} tabIndex={0}>
            {[...entries].reverse().map(entry => {
              const outcome = entry.outcome ?? (entry.level === 'error' ? 'failure' : 'info')
              const outcomeLabel = {
                success: t('成功', 'Success'),
                failure: t('失败', 'Failed'),
                pending: t('进行中', 'In progress'),
                info: entry.level === 'warn' ? t('提示', 'Notice') : t('记录', 'Info'),
              }[outcome]
              const srcLabel = sourceLabel(entry.source)
              const headline = entry.method
                ? (entry.message && entry.message !== entry.method ? `${entry.method} · ${entry.message}` : entry.method)
                : entry.message
              const hasStructuredDetails = Boolean(entry.details && entry.details !== '{}')
              const detailText = hasStructuredDetails
                ? (entry.message ? `${entry.message}\n${entry.details}` : entry.details)
                : entry.message
              return (
                <li key={entry.seq} className="aaBridgeLogEntry" data-outcome={outcome} data-source={entry.source} data-level={entry.level}>
                  <details>
                    <summary className="aaBridgeLogSummary">
                      <time dateTime={entry.time}>{formatTime(entry.time, zh)}</time>
                      <span className="aaBridgeLogSourceBadge" data-source={entry.source}>{srcLabel}</span>
                      <span className="aaBridgeLogLevelBadge" data-level={entry.level}>{entry.level.toUpperCase()}</span>
                      <code title={headline}>{headline}</code>
                      <span className="aaBridgeLogOutcome">{outcomeLabel}</span>
                    </summary>
                    <div className="aaBridgeLogDetail">
                      <p>#{entry.seq} · {srcLabel} · {entry.name} · {entry.level.toUpperCase()}</p>
                      {detailText && <pre>{detailText}</pre>}
                      {entry.exception && <pre className="aaBridgeLogException">{entry.exception}</pre>}
                    </div>
                  </details>
                </li>
              )
            })}
          </ol>
          {older && (
            <div className="aaBridgeLogLoadOlder">
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh('older')}>
                {t('加载更早的 200 条', 'Load 200 earlier entries')}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  )
}

function PreStartupDiagnosticsView({ zh, active }: { zh: boolean; active: boolean }) {
  const t = useCallback((chinese: string, english: string) => zh ? chinese : english, [zh])
  const [entries, setEntries] = useState<ConnectorLogEntry[]>([])
  const [older, setOlder] = useState(false)
  const [paused, setPaused] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [failures, setFailures] = useState<StartupFailureDiagnostic[]>([])
  const [diagnosticError, setDiagnosticError] = useState(false)

  const viewport = useRef<HTMLDivElement>(null)
  const current = useRef<ConnectorLogEntry[]>([])
  const loading = useRef(false)
  const generation = useRef(0)
  const initialized = useRef(false)
  const scroll = useRef<{ height: number; top: number } | 'bottom' | null>(null)

  const refresh = useCallback(async (mode: 'latest' | 'older' = 'latest') => {
    if (loading.current) return
    loading.current = true
    setBusy(true)
    const version = generation.current
    const diagnosticTask = readStartupDiagnostics().then(value => {
      if (version === generation.current) {
        setFailures(value)
        setDiagnosticError(false)
      }
    }, () => {
      if (version === generation.current) setDiagnosticError(true)
    })

    const previous = current.current
    const query = mode === 'older' && previous.length
      ? { before: previous[0]!.id }
      : initialized.current && previous.length
        ? { after: previous.at(-1)!.id }
        : {}

    try {
      let page = await readConnectorLogs(query)
      if (version !== generation.current) return
      const reset = initialized.current && (page.newestId === null || (previous.length > 0 && page.newestId < previous.at(-1)!.id))
      if (reset && page.newestId !== null) {
        page = await readConnectorLogs()
      }
      if (version !== generation.current) return
      const element = viewport.current
      if (mode === 'older' && element && !reset) {
        scroll.current = { height: element.scrollHeight, top: element.scrollTop }
      } else if (!initialized.current || reset || (element && element.scrollHeight - element.clientHeight - element.scrollTop < 48)) {
        scroll.current = 'bottom'
      }
      const merged = reset || !initialized.current
        ? page.entries
        : mode === 'older'
          ? [...page.entries, ...previous]
          : [...previous, ...page.entries]
      const next = [...new Map(merged.map(entry => [entry.id, entry])).values()]
        .filter(entry => page.oldestId !== null && entry.id >= page.oldestId)
        .slice(-MAX_UI_ENTRIES)
      current.current = next
      initialized.current = true
      setEntries(next)
      setOlder(page.oldestId !== null && next.length > 0 && next[0]!.id > page.oldestId)
      setError(null)
    } catch {
      if (version === generation.current) {
        setError(zh ? 'Connector 日志读取失败，请重试。' : 'Unable to read Connector logs. Try again.')
      }
    } finally {
      await diagnosticTask
      if (version === generation.current) {
        loading.current = false
        setBusy(false)
      }
    }
  }, [zh])

  useLayoutEffect(() => {
    const element = viewport.current
    if (element && scroll.current) {
      element.scrollTop = scroll.current === 'bottom'
        ? element.scrollHeight
        : scroll.current.top + element.scrollHeight - scroll.current.height
    }
    scroll.current = null
  }, [entries])

  useEffect(() => {
    generation.current += 1
    loading.current = false
    if (active) {
      void refresh('latest')
    }
    return () => { generation.current += 1 }
  }, [refresh, active])

  useEffect(() => {
    if (!active || paused) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void refresh('latest')
      }
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [active, paused, refresh])

  const copyTerminalText = useMemo(
    () => entries.map(entry => `${entry.time} ${entry.text}`).join('\n'),
    [entries],
  )

  return (
    <section className="aaBridgeLogPanel" aria-label={t('启动前诊断', 'Pre-startup diagnostics')}>
      <div className="aaBridgeLogToolbar">
        <div className="aaBridgeLogHeading">
          <h3>{t('启动前诊断', 'Pre-startup diagnostics')}</h3>
          <p>{t('当前启动失败与本地进程引导输出 · 独立于统一运行日志', 'Current startup failures and local bootstrap output · Separate from unified runtime logs')}</p>
        </div>
        <div className="aaBridgeActions">
          {entries.length > 0 && (
            <CopyActionButton text={copyTerminalText} label={t('复制输出', 'Copy')} copiedLabel={t('已复制', 'Copied')} />
          )}
          <Button size="sm" variant="ghost" onClick={() => setPaused(value => !value)}>
            {paused ? t('继续刷新', 'Resume updates') : t('暂停刷新', 'Pause updates')}
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh('latest')}>
            {t('刷新', 'Refresh')}
          </Button>
        </div>
      </div>

      {diagnosticError && (
        <p className="aaBridgeError" role="alert">
          {t('启动失败详情读取失败，请刷新重试。', 'Unable to read startup failure details. Refresh to try again.')}
        </p>
      )}

      {failures.length > 0 && (
        <div className="aaBridgeStartupSection" aria-label={t('当前启动失败', 'Current startup failures')}>
          <h4>{t('当前启动失败', 'Current startup failures')}</h4>
          <ul className="aaBridgeStartupFailures">
            {failures.map(failure => (
              <li key={`${failure.source}:${failure.time}`} className="aaBridgeLogEntry" data-outcome="failure">
                <details>
                  <summary className="aaBridgeLogSummary">
                    <time dateTime={failure.time}>{formatTime(failure.time, zh)}</time>
                    <span className="aaBridgeLogSourceBadge">{failure.source === 'plugin' ? t('插件', 'Plugin') : 'Bridge'}</span>
                    <span className="aaBridgeLogLevelBadge" data-level="error">ERROR</span>
                    <code>{failure.event}</code>
                    <span className="aaBridgeLogOutcome">{t('失败', 'Failed')}</span>
                  </summary>
                  <div className="aaBridgeLogDetail">
                    <p>{translateDiagnostic(failure.message, zh)}</p>
                    <pre>{failure.details}</pre>
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="aaBridgeLogStatus" role="status">
        {busy
          ? t('正在读取…', 'Loading…')
          : `${paused ? t('已暂停刷新', 'Updates paused') : t('每 2 秒刷新', 'Updates every 2 seconds')} · ${t(`已显示 ${entries.length} 行`, `Showing ${entries.length} lines`)}`}
      </p>

      {error && <p className="aaBridgeError" role="alert">{error}</p>}

      <div
        ref={viewport}
        className="aaBridgeLogTerminal"
        tabIndex={0}
        aria-label={t('Connector 终端输出', 'Connector terminal output')}
        onScroll={event => {
          if (event.currentTarget.scrollTop <= 24 && older) {
            void refresh('older')
          }
        }}
      >
        {older && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh('older')}>
            {t('加载更早的 200 行', 'Load 200 earlier lines')}
          </Button>
        )}
        {!entries.length && !busy && (
          <p className="aaBridgeLogEmpty">{t('暂无启动前诊断输出。Connector 进程拉起与错误输出会显示在这里。', 'No pre-startup diagnostic output yet. Connector launch and stderr output will appear here.')}</p>
        )}
        {entries.map(entry => (
          <div key={entry.id} className="aaBridgeLogTerminalLine">
            <time dateTime={entry.time}>{formatTime(entry.time, zh)}</time>
            {' '}
            {entry.text}
          </div>
        ))}
      </div>
    </section>
  )
}
