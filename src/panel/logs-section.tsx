/**
 * Unified Runtime Logs (`plugin`, `bridge`, `connector`) & Pre-startup Diagnostics panel,
 * modeled after `Agents-Anywhere/dsh-bridge-next`'s BridgeLogsPanel & ConnectorLogsPanel
 * using `@deepseek-ai/dsh-client-ui-primitives` and DSH `--dsw-*` design tokens.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Button, IconFolderOpenOutlineRegular, SegmentedTabs, type SegmentedTab,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ConnectorLogEntry, LogDirectoryTarget, RuntimeLogEntry, RuntimeLogLevel, RuntimeLogPage, RuntimeLogSource,
  StartupFailureDiagnostic,
} from '../management-contract.js'
import { CopyActionButton } from './controls.js'
import { usePanelI18n } from './i18n-context.js'
import {
  openLogsDirectory, readConnectorLogs, readRuntimeLogs, readStartupDiagnostics,
} from './logs-client.js'

export type LogViewMode = 'all' | RuntimeLogSource | 'bootstrap'
type RuntimeSourceFilter = 'all' | RuntimeLogSource
type FilterKey = `${RuntimeSourceFilter}:${RuntimeLogLevel}`
type RuntimePageMeta = Pick<RuntimeLogPage, 'available' | 'updatedAt' | 'logsPath'>

interface ViewCache {
  entries: RuntimeLogEntry[]
  older: boolean
  lastSeq: number
  pageMeta: RuntimePageMeta
  initialized: boolean
}

interface UnifiedViewState {
  entries: RuntimeLogEntry[]
  older: boolean
  pageMeta: RuntimePageMeta | null
  error: string | null
  loadingInitial: boolean
}

const LEVELS: readonly RuntimeLogLevel[] = ['debug', 'info', 'warn', 'error']
const LEVEL_RANK: Record<RuntimeLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}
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

function filterKeyOf(source: RuntimeSourceFilter, minLevel: RuntimeLogLevel): FilterKey {
  return `${source}:${minLevel}`
}

/** Synchronously preview matching rows from a broader cached slice while fetching the authoritative page. */
function previewFromCache(
  cache: ReadonlyMap<FilterKey, ViewCache>,
  source: RuntimeSourceFilter,
  minLevel: RuntimeLogLevel,
): ViewCache | undefined {
  const exact = cache.get(filterKeyOf(source, minLevel))
  if (exact) return exact
  const minRank = LEVEL_RANK[minLevel]
  const candidates: FilterKey[] = [
    filterKeyOf(source, 'debug'),
    filterKeyOf('all', minLevel),
    filterKeyOf('all', 'debug'),
  ]
  for (const key of candidates) {
    const base = cache.get(key)
    if (!base) continue
    const items = base.entries.filter(entry =>
      (source === 'all' || entry.source === source)
      && LEVEL_RANK[entry.level] >= minRank)
    // Only use a broader cache as an optimistic preview when it has matching rows or covers an empty source.
    if (items.length === 0 && source === 'connector' && !base.pageMeta.available) continue
    return {
      entries: items,
      older: false,
      lastSeq: items.at(-1)?.seq ?? 0,
      pageMeta: { ...base.pageMeta },
      initialized: false,
    }
  }
  return undefined
}

export function LogSourceTabs({
  view,
  onChange,
}: {
  view: LogViewMode
  onChange: (next: LogViewMode) => void
}) {
  const { t } = usePanelI18n()
  const tabsId = useId()
  const tabItem = (value: LogViewMode, label: string): SegmentedTab<LogViewMode> => ({
    value,
    label,
    id: `${tabsId}-${value}`,
    panelId: `${tabsId}-${value}-panel`,
  })
  const items: [SegmentedTab<LogViewMode>, ...SegmentedTab<LogViewMode>[]] = [
    tabItem('all', t('logs.tab.all')),
    tabItem('plugin', t('logs.tab.plugin')),
    tabItem('bridge', 'Bridge'),
    tabItem('connector', 'Connector'),
    tabItem('bootstrap', t('logs.tab.bootstrap')),
  ]

  return (
    <SegmentedTabs
      className="aaBridgeLogTabs"
      label={t('logs.sourceNavLabel')}
      value={view}
      items={items}
      onChange={onChange}
    />
  )
}

export function LogsSection({
  active,
  view,
  onViewChange,
}: {
  active: boolean
  view: LogViewMode
  onViewChange: (next: LogViewMode) => void
}) {
  const lastRuntimeSourceRef = useRef<RuntimeSourceFilter>('all')
  if (view !== 'bootstrap') {
    lastRuntimeSourceRef.current = view
  }
  const runtimeSource = view === 'bootstrap' ? lastRuntimeSourceRef.current : view

  return (
    <div className="aaBridgeLogsWrap">
      <div hidden={view === 'bootstrap'}>
        <UnifiedRuntimeLogView
          active={active && view !== 'bootstrap'}
          source={runtimeSource}
          onOpenBootstrap={() => onViewChange('bootstrap')}
        />
      </div>
      <div hidden={view !== 'bootstrap'}>
        <PreStartupDiagnosticsView active={active && view === 'bootstrap'} />
      </div>
    </div>
  )
}

function OpenLogsDirButton({
  target,
  pathHint,
  onError,
}: {
  target: LogDirectoryTarget
  pathHint?: string | undefined
  onError: (message: string | null) => void
}) {
  const { t } = usePanelI18n()
  const [opening, setOpening] = useState(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const handleOpen = async () => {
    onError(null)
    setOpening(true)
    try {
      await openLogsDirectory(target)
    } catch (error) {
      if (mountedRef.current) {
        onError(error instanceof Error && error.message ? error.message : t('logs.openFolderError'))
      }
    } finally {
      if (mountedRef.current) setOpening(false)
    }
  }

  return (
    <Button
      size="sm"
      variant="outline"
      icon={<IconFolderOpenOutlineRegular size={13} />}
      disabled={opening}
      {...(pathHint ? { title: pathHint } : {})}
      onClick={() => { void handleOpen() }}
    >
      {t('logs.openFolder')}
    </Button>
  )
}

function UnifiedRuntimeLogView({
  active,
  source,
  onOpenBootstrap,
}: {
  active: boolean
  source: RuntimeSourceFilter
  onOpenBootstrap: () => void
}) {
  const { t } = usePanelI18n()
  const zh = t('language') === 'zh'
  const [minLevel, setMinLevel] = useState<RuntimeLogLevel>('debug')
  const [paused, setPaused] = useState(false)
  const [manualBusy, setManualBusy] = useState(false)
  const [openDirError, setOpenDirError] = useState<string | null>(null)
  const [viewState, setViewState] = useState<UnifiedViewState>({
    entries: [],
    older: false,
    pageMeta: null,
    error: null,
    loadingInitial: false,
  })

  const cacheRef = useRef(new Map<FilterKey, ViewCache>())
  const abortRef = useRef<AbortController | undefined>(undefined)
  const requestIdRef = useRef(0)
  const pollInFlightRef = useRef(false)
  const activeKeyRef = useRef<FilterKey>(filterKeyOf(source, minLevel))

  const activeKey = filterKeyOf(source, minLevel)
  activeKeyRef.current = activeKey

  const runFetch = useCallback(async (
    mode: 'initial' | 'poll' | 'manual' | 'older',
    targetSource: RuntimeSourceFilter,
    targetLevel: RuntimeLogLevel,
  ) => {
    const key = filterKeyOf(targetSource, targetLevel)
    if (mode === 'poll' && pollInFlightRef.current) return
    const cached = cacheRef.current.get(key)
    if (mode === 'older' && (!cached?.initialized || cached.entries.length === 0 || !cached.older)) return

    const isPoll = mode === 'poll'
    if (isPoll) {
      pollInFlightRef.current = true
    } else {
      abortRef.current?.abort()
    }

    const controller = isPoll ? undefined : new AbortController()
    if (controller) abortRef.current = controller
    const reqId = isPoll ? requestIdRef.current : ++requestIdRef.current
    if (mode === 'manual' || mode === 'older') setManualBusy(true)

    const filterSource: RuntimeLogSource | null = targetSource === 'all' ? null : targetSource
    const filterMinLevel: RuntimeLogLevel | null = targetLevel === 'debug' ? null : targetLevel
    const previous = cached?.entries ?? []
    const canIncremental = Boolean(cached?.initialized && previous.length > 0 && (mode === 'poll' || mode === 'manual'))

    const query = mode === 'older' && previous.length > 0
      ? { source: filterSource, minLevel: filterMinLevel, beforeSeq: previous[0]!.seq, limit: PAGE_LIMIT }
      : canIncremental
        ? { source: filterSource, minLevel: filterMinLevel, afterSeq: previous.at(-1)!.seq, limit: PAGE_LIMIT }
        : { source: filterSource, minLevel: filterMinLevel, limit: PAGE_LIMIT }

    try {
      let page = await readRuntimeLogs(query, controller?.signal)
      if (controller?.signal.aborted || reqId !== requestIdRef.current || activeKeyRef.current !== key) return

      if (!page.available) {
        const nextCache: ViewCache = {
          entries: [],
          older: false,
          lastSeq: 0,
          pageMeta: { available: false, updatedAt: page.updatedAt, logsPath: page.logsPath },
          initialized: false,
        }
        cacheRef.current.set(key, nextCache)
        setViewState({
          entries: [],
          older: false,
          pageMeta: nextCache.pageMeta,
          error: null,
          loadingInitial: false,
        })
        return
      }

      // Silent background poll with no new logs: preserve array reference and just refresh timestamp.
      if (canIncremental && page.items.length === 0 && page.total > 0 && cached) {
        const nextMeta: RuntimePageMeta = { available: true, updatedAt: page.updatedAt, logsPath: page.logsPath }
        cacheRef.current.set(key, { ...cached, pageMeta: nextMeta })
        setViewState(prev => ({
          ...prev,
          pageMeta: nextMeta,
          error: null,
          loadingInitial: false,
        }))
        return
      }

      const seqRegressed = Boolean(cached?.initialized) && (
        (page.total === 0 && previous.length > 0)
        || (page.items.length > 0 && page.lastSeq !== null && page.lastSeq < (cached?.lastSeq ?? 0))
        || (page.items.length > 0 && page.lastSeq !== null && previous.length > 0 && !mode.startsWith('old') && page.lastSeq < previous.at(-1)!.seq)
      )
      if (seqRegressed) {
        page = await readRuntimeLogs({ source: filterSource, minLevel: filterMinLevel, limit: PAGE_LIMIT }, controller?.signal)
        if (controller?.signal.aborted || reqId !== requestIdRef.current || activeKeyRef.current !== key) return
      }

      const isInitialOrReset = !cached?.initialized || mode === 'initial' || seqRegressed || previous.length === 0
      const merged = isInitialOrReset
        ? mergeBySeq(page.items)
        : mode === 'older'
          ? mergeBySeq([...page.items, ...previous])
          : mergeBySeq([...previous, ...page.items])

      const nextOlder = isInitialOrReset || mode === 'older'
        ? page.hasMoreBefore
        : Boolean(cached?.older) || (merged.length > 0 && previous.length > 0 && merged[0]!.seq > previous[0]!.seq)

      const nextMeta: RuntimePageMeta = { available: true, updatedAt: page.updatedAt, logsPath: page.logsPath }
      const nextLastSeq = page.lastSeq ?? (isInitialOrReset ? 0 : (cached?.lastSeq ?? 0))
      cacheRef.current.set(key, {
        entries: merged,
        older: nextOlder,
        lastSeq: nextLastSeq,
        pageMeta: nextMeta,
        initialized: true,
      })

      setViewState({
        entries: merged,
        older: nextOlder,
        pageMeta: nextMeta,
        error: null,
        loadingInitial: false,
      })
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'AbortError') return
      if (reqId === requestIdRef.current && activeKeyRef.current === key) {
        setViewState(prev => ({
          ...prev,
          error: t('logs.runtimeReadError'),
          loadingInitial: false,
        }))
      }
    } finally {
      if (isPoll) {
        pollInFlightRef.current = false
      } else if (reqId === requestIdRef.current) {
        setManualBusy(false)
      }
    }
  }, [t])

  // Switch filter or regain active visibility without clearing existing entries or collapsing card height.
  useEffect(() => {
    const preview = previewFromCache(cacheRef.current, source, minLevel)
    if (preview) {
      setViewState({
        entries: preview.entries,
        older: preview.older,
        pageMeta: preview.pageMeta,
        error: null,
        loadingInitial: false,
      })
    } else {
      setViewState(prev => ({
        ...prev,
        error: null,
        loadingInitial: prev.pageMeta === null && prev.entries.length === 0,
      }))
    }

    if (!active) {
      abortRef.current?.abort()
      return
    }

    const mode = cacheRef.current.get(filterKeyOf(source, minLevel))?.initialized ? 'poll' : 'initial'
    void runFetch(mode, source, minLevel)
    return () => {
      abortRef.current?.abort()
    }
  }, [active, source, minLevel, runFetch])

  // Silent background polling strictly while this view is visible and not paused.
  useEffect(() => {
    if (!active || paused) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void runFetch('poll', source, minLevel)
      }
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [active, paused, source, minLevel, runFetch])

  useEffect(() => {
    setOpenDirError(null)
  }, [source])

  const sourceLabel = (entrySource: RuntimeLogSource) =>
    entrySource === 'plugin' ? t('logs.tab.plugin') : entrySource === 'bridge' ? 'Bridge' : 'Connector'

  const levelButtonLabel = (lvl: RuntimeLogLevel) =>
    lvl === 'debug' ? 'ALL' : lvl === 'error' ? 'ERROR' : `${lvl.toUpperCase()}+`

  const copyText = useMemo(() => formatEntriesForCopy(viewState.entries), [viewState.entries])
  const scopeText = source === 'all' ? t('logs.tab.all') : sourceLabel(source)
  const refreshText = paused ? t('logs.paused') : t('logs.updatingInterval')

  return (
    <section className="aaBridgeLogPanel" aria-label={t('logs.runtimeTitle')}>
      <div className="aaBridgeLogToolbar">
        <div className="aaBridgeLogHeading">
          <h3>{t('logs.runtimeTitle')}</h3>
          <p>{t('logs.runtimeSubtitle')}</p>
        </div>
        <p className="aaBridgeLogStatus" role="status">
          {viewState.pageMeta
            ? `${refreshText} · ${t('logs.updatedAt', { time: formatTime(viewState.pageMeta.updatedAt, zh) })} · ${scopeText} · ${t('logs.showingEntries', { count: viewState.entries.length })}`
            : viewState.error
              ? t('logs.noneLoaded')
              : t('logs.loadingRuntime')}
        </p>
      </div>

      <div className="aaBridgeLogFilters">
        <div className="aaBridgeLogLevels" role="group" aria-label={t('logs.levelFilterLabel')}>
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
        <div className="aaBridgeActions">
          <OpenLogsDirButton
            target={source === 'connector' ? 'connector' : 'bridge'}
            pathHint={viewState.pageMeta?.logsPath ?? undefined}
            onError={setOpenDirError}
          />
          <CopyActionButton
            text={copyText}
            disabled={viewState.entries.length === 0}
            label={t('logs.copyLogs')}
            copiedLabel={t('common.copied')}
          />
          <Button size="sm" variant="outline" aria-pressed={paused} onClick={() => setPaused(value => !value)}>
            {paused ? t('logs.resume') : t('logs.pause')}
          </Button>
          <Button size="sm" variant="outline" disabled={manualBusy} onClick={() => void runFetch('manual', source, minLevel)}>
            {t('logs.refresh')}
          </Button>
        </div>
      </div>

      {openDirError && <p className="aaBridgeError" role="alert">{openDirError}</p>}
      {viewState.error && <p className="aaBridgeError" role="alert">{viewState.error}</p>}

      <div className="aaBridgeLogBox">
        <div className="aaBridgeLogViewport" tabIndex={0} aria-label={t('logs.viewportLabel')}>
          {viewState.loadingInitial && viewState.entries.length === 0 ? (
            <p className="aaBridgeLogEmpty" role="status">{t('logs.loadingRuntime')}</p>
          ) : viewState.pageMeta && !viewState.pageMeta.available ? (
            <div className="aaBridgeLogUnavailable" role="status">
              <p>{t('logs.connectorUnavailable')}</p>
              <Button size="sm" variant="outline" onClick={onOpenBootstrap}>
                {t('logs.viewBootstrap')}
              </Button>
            </div>
          ) : viewState.entries.length === 0 ? (
            <p className="aaBridgeLogEmpty">{t('logs.emptyRuntime')}</p>
          ) : (
            <ol className="aaBridgeLogEntries" aria-label={t('logs.entriesLabel')}>
              {[...viewState.entries].reverse().map(entry => {
                const outcome = entry.outcome ?? (entry.level === 'error' ? 'failure' : 'info')
                const outcomeLabel = {
                  success: t('logs.outcome.success'),
                  failure: t('logs.outcome.failure'),
                  pending: t('logs.outcome.pending'),
                  info: entry.level === 'warn' ? t('logs.outcome.notice') : t('logs.outcome.info'),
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
                        <div className="aaBridgeLogDetailHead">
                          <p>#{entry.seq} · {srcLabel} · {entry.name} · {entry.level.toUpperCase()}</p>
                          <CopyActionButton text={formatEntriesForCopy([entry])} label={t('logs.copy')} copiedLabel={t('common.copied')} />
                        </div>
                        {(detailText || entry.exception) && (
                          <div className="aaBridgeLogDetailBox">
                            {detailText && <pre>{detailText}</pre>}
                            {entry.exception && <pre className="aaBridgeLogException">{entry.exception}</pre>}
                          </div>
                        )}
                      </div>
                    </details>
                  </li>
                )
              })}
            </ol>
          )}
        </div>
        {viewState.pageMeta?.available && viewState.older && (
          <div className="aaBridgeLogLoadOlder">
            <Button size="sm" variant="ghost" disabled={manualBusy} onClick={() => void runFetch('older', source, minLevel)}>
              {t('logs.loadOlderEntries')}
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}

function PreStartupDiagnosticsView({ active }: { active: boolean }) {
  const { t } = usePanelI18n()
  const zh = t('language') === 'zh'
  const [entries, setEntries] = useState<ConnectorLogEntry[]>([])
  const [older, setOlder] = useState(false)
  const [paused, setPaused] = useState(false)
  const [manualBusy, setManualBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [failures, setFailures] = useState<StartupFailureDiagnostic[]>([])
  const [diagnosticError, setDiagnosticError] = useState(false)
  const [openDirError, setOpenDirError] = useState<string | null>(null)

  const viewport = useRef<HTMLDivElement>(null)
  const current = useRef<ConnectorLogEntry[]>([])
  const inFlight = useRef(false)
  const abortRef = useRef<AbortController | undefined>(undefined)
  const generation = useRef(0)
  const initialized = useRef(false)
  const scroll = useRef<{ height: number; top: number } | 'bottom' | null>(null)

  const refresh = useCallback(async (mode: 'latest' | 'manual' | 'older' = 'latest') => {
    if (inFlight.current) return
    inFlight.current = true
    if (mode === 'manual' || mode === 'older') setManualBusy(true)
    const version = generation.current
    const controller = new AbortController()
    abortRef.current = controller

    const diagnosticTask = readStartupDiagnostics(controller.signal).then(value => {
      if (version === generation.current) {
        setFailures(value)
        setDiagnosticError(false)
      }
    }, cause => {
      if (cause instanceof Error && cause.name === 'AbortError') return
      if (version === generation.current) setDiagnosticError(true)
    })

    const previous = current.current
    const query = mode === 'older' && previous.length
      ? { before: previous[0]!.id }
      : initialized.current && previous.length
        ? { after: previous.at(-1)!.id }
        : {}

    try {
      let page = await readConnectorLogs(query, controller.signal)
      if (controller.signal.aborted || version !== generation.current) return
      const reset = initialized.current && (page.newestId === null || (previous.length > 0 && page.newestId < previous.at(-1)!.id))
      if (reset && page.newestId !== null) {
        page = await readConnectorLogs(undefined, controller.signal)
      }
      if (controller.signal.aborted || version !== generation.current) return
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
      if (page.entries.length > 0 || next.length !== previous.length || reset || mode === 'older') {
        setEntries(next)
      }
      setOlder(page.oldestId !== null && next.length > 0 && next[0]!.id > page.oldestId)
      setError(null)
    } catch (cause) {
      if (!(cause instanceof Error && cause.name === 'AbortError') && version === generation.current) {
        setError(t('logs.connectorLogsReadError'))
      }
    } finally {
      await diagnosticTask
      if (version === generation.current) {
        inFlight.current = false
        setManualBusy(false)
      }
    }
  }, [t])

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
    if (!active) {
      abortRef.current?.abort()
      return
    }
    inFlight.current = false
    void refresh('latest')
    return () => {
      generation.current += 1
      abortRef.current?.abort()
    }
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
    <section className="aaBridgeLogPanel" aria-label={t('logs.bootstrapTitle')}>
      <div className="aaBridgeLogToolbar">
        <div className="aaBridgeLogHeading">
          <h3>{t('logs.bootstrapTitle')}</h3>
          <p>{t('logs.bootstrapSubtitle')}</p>
        </div>
        <p className="aaBridgeLogStatus" role="status">
          {manualBusy
            ? t('common.loading')
            : `${paused ? t('logs.pausedUpdates') : t('logs.updatingInterval')} · ${t('logs.showingLines', { count: entries.length })}`}
        </p>
      </div>

      <div className="aaBridgeLogFilters aaBridgeLogFiltersEnd">
        <div className="aaBridgeActions">
          <OpenLogsDirButton target="bootstrap" onError={setOpenDirError} />
          <CopyActionButton
            text={copyTerminalText}
            disabled={entries.length === 0}
            label={t('logs.copyOutput')}
            copiedLabel={t('common.copied')}
          />
          <Button size="sm" variant="outline" aria-pressed={paused} onClick={() => setPaused(value => !value)}>
            {paused ? t('logs.resume') : t('logs.pause')}
          </Button>
          <Button size="sm" variant="outline" disabled={manualBusy} onClick={() => void refresh('manual')}>
            {t('logs.refresh')}
          </Button>
        </div>
      </div>

      {openDirError && <p className="aaBridgeError" role="alert">{openDirError}</p>}

      {diagnosticError && (
        <p className="aaBridgeError" role="alert">
          {t('logs.startupFailureReadError')}
        </p>
      )}

      {failures.length > 0 && (
        <div className="aaBridgeStartupSection" aria-label={t('logs.currentFailures')}>
          <h4>{t('logs.currentFailures')}</h4>
          <div className="aaBridgeLogBox">
            <ul className="aaBridgeStartupFailures">
              {failures.map(failure => (
                <li key={`${failure.source}:${failure.time}`} className="aaBridgeLogEntry" data-outcome="failure">
                  <details>
                    <summary className="aaBridgeLogSummary">
                      <time dateTime={failure.time}>{formatTime(failure.time, zh)}</time>
                      <span className="aaBridgeLogSourceBadge">{failure.source === 'plugin' ? t('logs.tab.plugin') : 'Bridge'}</span>
                      <span className="aaBridgeLogLevelBadge" data-level="error">ERROR</span>
                      <code>{failure.event}</code>
                      <span className="aaBridgeLogOutcome">{t('logs.outcome.failure')}</span>
                    </summary>
                    <div className="aaBridgeLogDetail">
                      <div className="aaBridgeLogDetailHead">
                        <p>{translateDiagnostic(failure.message, zh)}</p>
                        <CopyActionButton
                          text={`${failure.time} [${failure.source.toUpperCase()}] [ERROR] ${failure.event}\n${failure.message}\n${failure.details}`}
                          label={t('logs.copy')}
                          copiedLabel={t('common.copied')}
                        />
                      </div>
                      <div className="aaBridgeLogDetailBox">
                        <pre>{failure.details}</pre>
                      </div>
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {error && <p className="aaBridgeError" role="alert">{error}</p>}

      <div
        ref={viewport}
        className="aaBridgeLogTerminal"
        tabIndex={0}
        aria-label={t('logs.terminalLabel')}
        onScroll={event => {
          if (event.currentTarget.scrollTop <= 24 && older) {
            void refresh('older')
          }
        }}
      >
        {older && (
          <Button size="sm" variant="ghost" disabled={manualBusy} onClick={() => void refresh('older')}>
            {t('logs.loadOlderLines')}
          </Button>
        )}
        {!entries.length && !manualBusy && (
          <p className="aaBridgeLogEmpty">{t('logs.emptyBootstrap')}</p>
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
