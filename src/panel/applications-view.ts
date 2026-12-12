/** Pure browser-safe display and formatting helpers for registered startup applications. */
import type { Application } from '../applications.js'
import type { ApplicationDetectionSummary, ApplicationIssue, StartupSettings } from '../management-contract.js'
import { resolvePanelTranslator, type PanelTranslate } from './i18n.js'

export function applicationInstallPath(runtime: string): string {
  const match = /^(.*\.app)[/\\]Contents[/\\]MacOS[/\\][^/\\]+$/u.exec(runtime)
  return match ? match[1]! : runtime
}

export function applicationDisplay(app: Application, all: readonly Application[]): { title: string; disambiguator?: string } {
  const sameName = all.filter(other => other.name === app.name)
  const profile = (sameName.length > 1 || app.kind === 'cli') && app.profile ? ` · ${app.profile}` : ''
  const sameNameAndProfile = sameName.filter(other => other.id !== app.id && other.profile === app.profile)
  const directory = sameNameAndProfile.length > 0 ? ` · ${app.dshHome}` : ''
  const title = `${app.name}${profile}${directory}`

  const sameAll = sameNameAndProfile.filter(other => other.dshHome === app.dshHome)
  if (sameAll.length === 0) return { title }

  const installPath = applicationInstallPath(app.launcher.runtime)
  const installCollision = sameAll.some(other => applicationInstallPath(other.launcher.runtime) === installPath)
  if (!installCollision) return { title, disambiguator: installPath }

  const runtimeCollision = sameAll.some(other => other.launcher.runtime === app.launcher.runtime)
  if (!runtimeCollision) return { title, disambiguator: app.launcher.runtime }

  return { title, disambiguator: `${app.profileDirectory} (${app.id.slice(0, 8)})` }
}

export function applicationTooltip(app: Application, languageOrT: string | PanelTranslate): string {
  const t = resolvePanelTranslator(languageOrT)
  if (app.cliEntry) {
    return t('app.tooltipWithCli', {
      id: app.id,
      runtime: app.launcher.runtime,
      cliEntry: app.cliEntry,
      dshHome: app.dshHome,
      profileDirectory: app.profileDirectory,
    })
  }
  return t('app.tooltip', {
    id: app.id,
    runtime: app.launcher.runtime,
    dshHome: app.dshHome,
    profileDirectory: app.profileDirectory,
  })
}

export function formatApplicationIssue(issue: ApplicationIssue, languageOrT: string | PanelTranslate): string {
  const t = resolvePanelTranslator(languageOrT)
  switch (issue.code) {
    case 'missing-profile':
      return t('app.issue.missingProfile', { path: issue.path })
    case 'invalid-launch':
      return t('app.issue.invalidLaunch')
    case 'invalid-cli-profile':
      return t('app.issue.invalidCliProfile', { reason: issue.reason })
  }
}

export function formatDetectionSummary(summary: ApplicationDetectionSummary, languageOrT: string | PanelTranslate): { ok: boolean; text: string } {
  const t = resolvePanelTranslator(languageOrT)
  const total = summary.results.length
  const okCount = summary.results.filter(result => result.ok).length
  const issueCount = total - okCount
  const ok = issueCount === 0

  if (total === 0) {
    return {
      ok: true,
      text: summary.pruned > 0
        ? t('app.detect.emptyWithPruned', { pruned: summary.pruned })
        : t('app.detect.empty'),
    }
  }

  const parts = [t('app.detect.summaryBase', { total, okCount })]
  if (issueCount > 0) parts.push(t('app.detect.summaryIssues', { issueCount }))
  if (summary.pruned > 0) parts.push(t('app.detect.summaryPruned', { pruned: summary.pruned }))
  return { ok, text: parts.join(t('app.detect.joiner')) }
}

export function buildAutoStartPreferenceSettings(
  settings: StartupSettings,
  enabled: boolean,
  applications: readonly Pick<Application, 'id'>[],
  fallbackDefaultAppId?: string,
): StartupSettings {
  const next: StartupSettings = { ...settings, enabled }
  if (!enabled) return next
  if (next.defaultApp && !applications.some(app => app.id === next.defaultApp)) {
    delete next.defaultApp
  }
  if (!next.defaultApp && fallbackDefaultAppId && applications.some(app => app.id === fallbackDefaultAppId)) {
    next.defaultApp = fallbackDefaultAppId
  }
  return next
}
