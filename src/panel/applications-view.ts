/** Pure browser-safe display and formatting helpers for registered startup applications. */
import type { Application } from '../applications.js'
import type { ApplicationDetectionSummary, ApplicationIssue } from '../management-contract.js'

export function applicationInstallPath(runtime: string): string {
  const match = /^(.*\.app)[/\\]Contents[/\\]MacOS[/\\][^/\\]+$/u.exec(runtime)
  return match ? match[1]! : runtime
}

export function applicationDisplay(app: Application, all: readonly Application[]): { title: string; disambiguator?: string } {
  const sameName = all.filter(other => other.name === app.name)
  const profile = sameName.length > 1 ? ` · ${app.profile}` : ''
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

export function applicationTooltip(app: Application, language: string): string {
  const zh = language.startsWith('zh')
  return zh
    ? `ID：${app.id}\n程序：${app.launcher.runtime}\n数据目录：${app.dshHome}\nProfile 目录：${app.profileDirectory}`
    : `ID: ${app.id}\nExecutable: ${app.launcher.runtime}\nData dir: ${app.dshHome}\nProfile dir: ${app.profileDirectory}`
}

export function formatApplicationIssue(issue: ApplicationIssue, language: string): string {
  const zh = language.startsWith('zh')
  switch (issue.code) {
    case 'missing-profile':
      return zh ? `Profile 目录不存在：${issue.path}` : `Profile directory missing: ${issue.path}`
    case 'invalid-launch':
      return zh ? '无法确定该应用的启动方式' : 'Cannot determine how to launch this application'
    case 'invalid-cli-profile':
      return zh ? `CLI Profile 不可用：${issue.reason}` : `CLI Profile unavailable: ${issue.reason}`
  }
}

export function formatDetectionSummary(summary: ApplicationDetectionSummary, language: string): { ok: boolean; text: string } {
  const zh = language.startsWith('zh')
  const total = summary.results.length
  const okCount = summary.results.filter(result => result.ok).length
  const issueCount = total - okCount
  const ok = issueCount === 0

  if (total === 0) {
    return {
      ok: true,
      text: zh
        ? summary.pruned > 0
          ? `已清理 ${summary.pruned} 条失效配置；当前暂无可用配置。`
          : '当前暂无可用配置。'
        : summary.pruned > 0
          ? `Removed ${summary.pruned} stale configuration(s); no configurations available.`
          : 'No configurations available.',
    }
  }

  if (zh) {
    const parts = [`共检测 ${total} 项：${okCount} 项可用`]
    if (issueCount > 0) parts.push(`${issueCount} 项异常`)
    if (summary.pruned > 0) parts.push(`已清理 ${summary.pruned} 条失效残留`)
    return { ok, text: parts.join('，') }
  }

  const parts = [`Checked ${total}: ${okCount} available`]
  if (issueCount > 0) parts.push(`${issueCount} with issues`)
  if (summary.pruned > 0) parts.push(`removed ${summary.pruned} stale`)
  return { ok, text: parts.join(', ') }
}
