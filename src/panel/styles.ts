/**
 * Thin layout & official AccountSection-style card stylesheet layered on top of DSH's compiled CSS modules
 * (`official-styles.ts`). All interactive controls reuse `@deepseek-ai/dsh-client-ui-primitives`.
 */
import { styles as officialStyles } from './official-styles.js'

const STYLE_ID = 'agent-bridge-styles'

const CSS = `
.aaBridgeStandalone {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  isolation: isolate;
}

.aaBridgeStandaloneScroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  scrollbar-gutter: stable;
  --dsh-scrollbar-width: 9px;
  --dsh-scrollbar-thumb-border: 2px;
}

.aaBridgePage {
  display: flex;
  flex-direction: column;
  gap: 24px;
  width: min(100%, 880px);
  padding: 2px 0 36px;
  color: var(--dsw-alias-label-primary);
}

.aaBridgePage[data-frame="page"],
.aaBridgePage[data-frame="view"] {
  box-sizing: content-box;
  width: auto;
  max-width: 960px;
  margin: 0 auto;
  padding: 0 clamp(24px, 4vw, 48px) 48px;
}

.aaBridgePage[data-frame="view"] {
  padding-top: 20px;
}

.aaBridgePage[data-frame="page"] > .aaBridgeHeader {
  padding-top: 28px;
}

[data-platform='darwin'] .aaBridgePage[data-frame="page"] > .aaBridgeHeader {
  padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px));
}

.aaBridgeHeader {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.aaBridgePage[data-frame="page"] h1 {
  min-width: 0;
  max-width: 100%;
  margin: 0;
  font-size: 20px;
  font-weight: 500;
  line-height: 28px;
}

.aaBridgeHeader h2 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  line-height: 1.35;
}

.aaBridgeStatusTag {
  height: 18px;
  padding: 0 7px;
  font-size: 10px;
  line-height: 1;
}

.aaBridgeSection {
  display: flex;
  flex-direction: column;
  gap: 16px;
  font-size: 13px;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
}

.aaBridgeSection p {
  margin: 0;
}

.aaBridgeCard,
.aaBridgeHeroCard {
  border: .5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
  padding: 12px 16px;
}

.aaBridgeCard {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.aaBridgeHeroCard {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.aaBridgeRow {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 40px;
  padding: 6px 0;
}

.aaBridgeDivider {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeIdentity {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  min-height: 44px;
}

.aaBridgeAvatar {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  color: var(--dsw-alias-label-tertiary);
  background: var(--dsw-alias-bg-skeleton);
}

.aaBridgeIdentityCopy,
.aaBridgeRowCopy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.aaBridgeName {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 500;
  overflow-wrap: anywhere;
}

.aaBridgeSecondary {
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

.aaBridgeAccountInfo {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 2px;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  text-decoration: none;
  white-space: nowrap;
}

.aaBridgeAccountInfo:hover {
  text-decoration: underline;
}

.aaBridgeInlineLink {
  color: inherit;
  text-decoration: underline;
  text-underline-offset: 3px;
  text-decoration-color: color-mix(in srgb, currentColor 45%, transparent);
}

.aaBridgeInlineLink:hover {
  color: var(--dsw-alias-label-primary);
  text-decoration-color: currentColor;
}

.aaBridgeActions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.aaBridgeSignedOut {
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  padding: 28px 16px;
  text-align: center;
}

.aaBridgeSignedOut .aaBridgeActions {
  justify-content: center;
  margin-top: 8px;
}

.aaBridgeSignedOutTitle {
  font-size: 14px;
  font-weight: 500;
}

.aaBridgeSignedOutDescription {
  max-width: 520px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 18px;
}

.aaBridgeServerForm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: min(100%, 440px);
  margin-top: 8px;
}

.aaBridgeServerInput {
  flex: 1 1 240px;
  min-width: 0;
}

.aaBridgeCodeChip {
  display: inline-block;
  padding: 2px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-size: 12px;
}

.aaBridgeError {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  overflow-wrap: anywhere;
}

.aaBridgeNotice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--dsw-radius-lg, 10px);
  border: .5px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}

.aaBridgeNotice > span {
  min-width: 0;
  flex: 1;
}

.aaBridgeTabs {
  width: fit-content;
  min-width: 240px;
  margin-top: 8px;
}

.aaBridgeTabPanel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.aaBridgeTabPanel[hidden] {
  display: none;
}

.aaBridgeRows {
  display: flex;
  flex-direction: column;
}

.aaBridgeIconBtn {
  width: 28px;
  min-width: 28px;
  padding: 0;
}

@keyframes aaBridgeSpin {
  to { transform: rotate(360deg); }
}

.aaBridgeIconBtn[data-spinning] svg {
  animation: aaBridgeSpin .9s linear infinite;
}

.aaBridgeStatusInline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  white-space: nowrap;
}

.aaBridgeDisclosureSummary {
  margin-left: 8px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}

.aaBridgeDisclosureBody {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 10px;
}

.aaBridgeDimmed {
  opacity: .55;
  filter: grayscale(1);
}

.aaBridgeCode {
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.aaBridgeCommandRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.aaBridgeCommandRow > code {
  flex: 1;
  min-width: 0;
}

.aaBridgeCommandRow > button {
  flex: none;
}

.aaBridgeAppGrid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content max-content;
  column-gap: 12px;
  align-items: center;
}

.aaBridgeAppGrid[data-managing] {
  grid-template-columns: minmax(0, 1fr) max-content max-content max-content;
}

.aaBridgeAppRow {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: subgrid;
  align-items: center;
  padding: 12px 0;
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeAppRow > button:not([role="switch"]) {
  width: 100%;
}

.aaBridgeAppHeaderCheck {
  grid-column: -3 / -2;
}

.aaBridgeAppHeaderManage {
  grid-column: -2 / -1;
}

.aaBridgeAppDefault {
  justify-self: end;
}

.aaBridgeAppDefault[aria-checked="true"] {
  cursor: default;
}

.aaBridgeAppCopy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.aaBridgeAppTitleRow {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.aaBridgeDangerFill {
  --dsw-alias-button-primary-fill: var(--dsw-alias-state-error-primary);
  --dsw-alias-button-primary-hover: color-mix(in srgb, var(--dsw-alias-state-error-primary) 88%, #000);
  background: var(--dsw-alias-state-error-primary);
  color: #fff;
}

.aaBridgeDangerFill:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 88%, #000);
}

.aaBridgeLogsWrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.aaBridgeLogSources {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.aaBridgeLogPanel {
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
}

.aaBridgeLogToolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.aaBridgeLogHeading h3 {
  margin: 0 0 2px;
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
}

.aaBridgeLogHeading p,
.aaBridgeLogPanel .aaBridgeLogStatus {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeLogFilters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin: 10px 0;
}

.aaBridgeLogLevels {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
}

.aaBridgeLogBox {
  border: .5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
  overflow: hidden;
}

.aaBridgeLogViewport {
  height: clamp(260px, 48dvh, 520px);
  overflow: auto;
  overscroll-behavior: contain;
}

.aaBridgeLogEntries {
  padding: 0 12px;
  margin: 0;
  list-style: none;
  user-select: text;
}

.aaBridgeLogViewport:focus-visible,
.aaBridgeLogTerminal:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}

.aaBridgeLogEntry {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeLogEntry:first-child {
  border-top: none;
}

.aaBridgeLogSummary {
  display: grid;
  grid-template-columns: 12px 68px 74px 44px minmax(0, 1fr) 48px;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  cursor: pointer;
  list-style: none;
  white-space: nowrap;
}

.aaBridgeLogSummary::-webkit-details-marker {
  display: none;
}

.aaBridgeLogSummary::before {
  content: '›';
  color: var(--dsw-alias-label-secondary);
  text-align: center;
  transition: transform .15s ease;
}

.aaBridgeLogEntry details[open] > .aaBridgeLogSummary::before {
  transform: rotate(90deg);
}

.aaBridgeLogSummary:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
  border-radius: 4px;
}

.aaBridgeLogSummary time {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
}

.aaBridgeLogSourceBadge {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  border: .5px solid var(--dsw-alias-border-l2);
  font-size: 11px;
  line-height: 16px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
}

.aaBridgeLogLevelBadge {
  font: 11px var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
  color: var(--dsw-alias-label-secondary);
  text-align: center;
}

.aaBridgeLogLevelBadge[data-level='warn'] {
  color: var(--dsw-alias-state-warning-primary, #d97706);
  font-weight: 500;
}

.aaBridgeLogLevelBadge[data-level='error'] {
  color: var(--dsw-alias-state-error-primary);
  font-weight: 600;
}

.aaBridgeLogSummary code {
  overflow: hidden;
  text-overflow: ellipsis;
  font: 12px var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
}

.aaBridgeLogOutcome {
  text-align: right;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeLogEntry[data-outcome='failure'] .aaBridgeLogOutcome {
  color: var(--dsw-alias-state-error-primary);
}

.aaBridgeLogEntry[data-outcome='success'] .aaBridgeLogOutcome {
  color: var(--dsw-alias-label-primary);
}

.aaBridgeLogDetail {
  padding: 0 10px 12px 20px;
}

.aaBridgeLogDetailHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.aaBridgeLogDetail p {
  margin: 0;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.aaBridgeLogDetailBox {
  margin-top: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: .5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
}

.aaBridgeLogEntry pre {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary);
  font: 11px/1.6 var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
}

.aaBridgeLogDetailBox > pre + pre {
  margin-top: 8px;
  padding-top: 8px;
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeLogException {
  color: var(--dsw-alias-state-error-primary) !important;
}

.aaBridgeLogPanel .aaBridgeLogEmpty {
  padding: 20px 16px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 1.7;
}

.aaBridgeLogUnavailable {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
  padding: 20px 16px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 1.7;
}

.aaBridgeLogLoadOlder {
  display: flex;
  justify-content: center;
  padding: 8px 12px;
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeStartupSection {
  margin-bottom: 14px;
}

.aaBridgeStartupSection h4 {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.aaBridgeStartupFailures {
  padding: 0 12px;
  margin: 0;
  list-style: none;
  user-select: text;
}

.aaBridgeLogTerminal {
  height: clamp(260px, 48dvh, 520px);
  margin-top: 8px;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 12px 14px;
  border: .5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
  user-select: text;
}

.aaBridgeLogTerminalLine {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 12px/1.65 var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
}

.aaBridgeLogTerminalLine time {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
`

/** Install official compiled styles + thin Agent Bridge card/frame layout once; safe in headless tests. */
export function installBridgePanelStyles(): () => void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return () => {}
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.dataset.plugin = '@agents-anywhere/dsh-agent-bridge'
  style.dataset.pluginCss = '@agents-anywhere/dsh-agent-bridge/panel'
  style.textContent = `${officialStyles}\n${CSS}`
  document.head.append(style)
  return () => { style.remove() }
}
