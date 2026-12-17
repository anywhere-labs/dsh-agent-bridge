/**
 * Thin layout & official AccountSection-style card stylesheet layered on top of DSH's compiled CSS modules
 * (`official-styles.ts`). All interactive controls reuse `@deepseek-ai/dsh-client-ui-primitives`.
 */
import { styles as officialStyles } from './official-styles.js'
import { WORDMARK_FONT_FACE } from './wordmark-font.js'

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
  corner-shape: round;
  overflow: hidden;
  color: var(--dsw-alias-label-tertiary);
  background: var(--dsw-alias-bg-skeleton);
}

.aaBridgeAvatarImg {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  corner-shape: round;
  object-fit: cover;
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

.aaBridgeSelectTrigger {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 10px 0 12px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  white-space: nowrap;
}

.aaBridgeSelectTrigger:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

@media (hover: hover) {
  .aaBridgeSelectTrigger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.aaBridgeSelectTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.aaBridgeSelectChevron {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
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
  padding: 24px 16px;
  text-align: center;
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

.aaBridgeLoginInlineBody {
  width: min(100%, 380px);
  margin-top: 10px;
  text-align: left;
}

.aaBridgeError {
  margin: 0;
  padding: 10px 12px;
  border: .5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent);
  border-radius: var(--dsw-radius-md, 12px);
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
  border-radius: var(--dsw-radius-lg, 16px);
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

.aaBridgeTabsBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
  margin-top: 8px;
}

.aaBridgeTabs {
  width: fit-content;
  min-width: 240px;
}

.aaBridgeTabPanel {
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.aaBridgeTabPanel[hidden] {
  display: none;
}

.aaBridgeGroup {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.aaBridgeGroupHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.aaBridgeGroupHeadLeft {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.aaBridgeGroupTitle {
  margin: 0;
  font-size: 13px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.aaBridgeGroupHeadActions {
  display: inline-flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.aaBridgeGroupCard {
  min-width: 0;
  padding: 0 16px;
  border: .5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
}

.aaBridgeGroupCardFlush {
  padding: 0;
  overflow: hidden;
}

.aaBridgeGroupCard > * + * {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeGroupCard > :first-child {
  border-top: none;
}

.aaBridgeGroupCardFlush > * + * {
  border-top: none;
}

.aaBridgeControlRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px 24px;
  padding: 16px 0;
  min-width: 0;
}

.aaBridgeRowTitle {
  font-size: 14px;
  font-weight: 400;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
}

.aaBridgeControlCopy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

.aaBridgeControlTitleRow {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.aaBridgeControlTitleRow > * {
  flex: 0 1 auto;
}

.aaBridgeControlEnd {
  flex: none;
  display: inline-flex;
  align-items: center;
}

.aaBridgeCommandCode {
  color: var(--dsw-alias-label-primary);
}

.aaBridgeFormCardBody {
  padding: 2px 0 14px;
}

.aaBridgeCardEmpty {
  padding: 14px 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  line-height: 20px;
}

.aaBridgeGroupFeedback {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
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

.aaBridgeUpdateDesc {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 6px;
}

.aaBridgeUpdateDetail {
  overflow-wrap: anywhere;
}

.aaBridgeUpdateDetail_warning {
  color: var(--dsw-alias-state-warning-primary, #d97706);
}

.aaBridgeUpdateDetail_error {
  color: var(--dsw-alias-state-error-primary);
}

.aaBridgeExpandRow {
  min-width: 0;
}

.aaBridgeExpandHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 0;
}

.aaBridgeExpandTrigger {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  text-align: left;
  background: none;
  border: 0;
  padding: 0;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.aaBridgeExpandTrigger:focus-visible,
.aaBridgeExpanderBtn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
  border-radius: var(--dsw-radius-xs, 4px);
}

.aaBridgeExpandTitleRow {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.aaBridgeExpandTitleRow > * {
  flex: 0 1 auto;
}

.aaBridgeExpandRight {
  display: inline-flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.aaBridgeExpandSummary {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
}

.aaBridgeExpanderBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}

@media (hover: hover) {
  .aaBridgeExpanderBtn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.aaBridgeExpanderBtn svg {
  transition: transform var(--ds-transition-duration-fast, .14s) var(--ds-ease-in-out, ease);
}

.aaBridgeExpanderBtn[aria-expanded='true'] svg {
  transform: rotate(180deg);
}

.aaBridgeExpandBody {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeExpandBody > * + * {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeFactRow {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  padding: 11px 0;
}

.aaBridgeFactRow + .aaBridgeFactRow {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeFactRow[data-stacked] {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
}

.aaBridgeFactLabel {
  flex: none;
  font-size: 13px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeFactValue {
  min-width: 0;
  text-align: right;
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.aaBridgeFactCommandRow {
  align-items: center;
}

.aaBridgeFactCommandCopy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

@media (max-width: 560px) {
  .aaBridgeControlRow {
    flex-wrap: wrap;
  }

  .aaBridgeControlCopy {
    flex: 1 1 220px;
  }

  .aaBridgeFactRow {
    flex-direction: column;
    align-items: stretch;
    gap: 4px;
  }

  .aaBridgeFactValue {
    text-align: left;
  }
}

.aaBridgeExpandCard {
  min-width: 0;
  border: .5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
  overflow: hidden;
}

.aaBridgeExpandCardHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px;
  transition: background-color var(--ds-transition-duration-fast, .14s) ease;
}

@media (hover: hover) {
  .aaBridgeExpandCardHeader:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.aaBridgeExpandCardBody {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeExpandCardRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px 12px 24px;
}

.aaBridgeExpandCardRow + .aaBridgeExpandCardRow {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeExpandCardRowCopy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.aaBridgeExpandCardFooter {
  padding: 10px 16px 12px 24px;
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeSubsetHead {
  padding: 16px;
}

.aaBridgeSubsetHead > .aaBridgeControlRow {
  padding: 0;
}

.aaBridgeSubsetSubHead {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px 12px 24px;
}

.aaBridgeSubsetAppGrid .aaBridgeAppRow {
  padding: 12px 16px 12px 24px;
}

.aaBridgeSubsetFormRow {
  padding: 4px 16px 14px 24px;
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeSubsetFormRow:first-child {
  border-top: none;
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

.aaBridgeAppGrid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(100px, max-content) max-content;
  column-gap: 8px;
  align-items: center;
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

.aaBridgeAppDefault {
  justify-self: end;
}

.aaBridgeAppControls {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  justify-self: end;
}

.aaBridgeAppDetail {
  grid-column: 1 / -1;
  padding: 4px 16px 14px 36px;
  border-top: .5px solid var(--dsw-alias-border-l2);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 2.5%, transparent);
}

.aaBridgeAppDetail .aaBridgeFactRow {
  padding: 8px 0;
}

.aaBridgeAppDetailForm {
  margin-top: 4px;
  padding-top: 8px;
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeAppDetailActions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 8px;
  padding-top: 10px;
  border-top: .5px solid var(--dsw-alias-border-l2);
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

.aaBridgeLogTabs {
  width: fit-content;
  max-width: 100%;
  margin-left: auto;
}

.aaBridgePage [role="tablist"] [role="tab"],
.aaBridgePage [role="tablist"] [role="tab"][aria-selected='true'],
.aaBridgeLogLevels button {
  font-weight: 500;
  white-space: nowrap;
}

.aaBridgeLogPanel {
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
}

.aaBridgeLogToolbar {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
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

.aaBridgeLogFiltersEnd {
  justify-content: flex-end;
}

.aaBridgeLogLevels {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--dsw-radius-sm, 8px);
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
  border-radius: var(--dsw-radius-sm, 8px);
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

.aaBridgeSpin {
  flex: none;
  animation: aaBridgeSpin .9s linear infinite;
}

.aaBridgeLoginStack {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

button.aaBridgeLoginPillBtn {
  width: 100%;
  height: 40px;
  padding: 0 16px;
  border-radius: 9999px;
  font-size: 14px;
  font-weight: 500;
  gap: 8px;
}

button.aaBridgeLoginOutlineBtn {
  --dsh-button-outline-color: var(--dsw-alias-border-l2);
}

button.aaBridgeLoginTextBtn {
  width: 100%;
  height: 34px;
  border-radius: 9999px;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
}

@media (hover: hover) {
  button.aaBridgeLoginTextBtn:hover:not(:disabled) {
    color: var(--dsw-alias-label-primary);
  }
}

.aaBridgeLoginDivider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 2px 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}

.aaBridgeLoginDivider span:first-child,
.aaBridgeLoginDivider span:last-child {
  flex: 1;
  height: 0.5px;
  background: var(--dsw-alias-border-l2);
}

.aaBridgeLoginFieldLabel {
  display: block;
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}

span.aaBridgeLoginServerInput {
  width: 100%;
  box-sizing: border-box;
  height: 40px;
  padding: 0 14px;
  border-radius: 9999px;
  gap: 8px;
}

span.aaBridgeLoginServerInput input {
  font-size: 13px;
}

.aaBridgeLoginServerBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeLoginServerInfo {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.aaBridgeLoginServerInfo svg {
  flex: none;
}

.aaBridgeLoginServerUrl {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
}

button.aaBridgeLoginBackBtn {
  flex: none;
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeLoginCodeBox {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--dsw-radius-lg, 14px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}

.aaBridgeLoginCodeValue {
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-size: 18px;
  font-weight: 600;
  letter-spacing: 0.1em;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.aaBridgeLoginWaitingActions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.aaBridgeLoginLegal {
  margin: 4px 0 0;
  text-align: center;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.aaBridgeLoginLegal a {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  text-decoration: none;
}

.aaBridgeLoginLegal a:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.aaBridgeOrchesToolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.aaBridgeOrchesSummary {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 20px;
}

.aaBridgeAccordionList {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.aaBridgeAccordionGroup {
  border: .5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
  overflow: hidden;
}

.aaBridgeAccordionHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
}

.aaBridgeAccordionHeader:hover {
  background: color-mix(in srgb, var(--dsw-alias-bg-hover, #ffffff) 4%, transparent);
}

.aaBridgeAccordionTrigger {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
  text-align: left;
  background: none;
  border: 0;
  padding: 0;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.aaBridgeAccordionTrigger:focus-visible,
.aaBridgeAccordionChevronBtn:focus-visible {
  outline: 2px solid var(--dsw-alias-border-focus, var(--dsw-alias-brand-primary));
  outline-offset: 2px;
  border-radius: var(--dsw-radius-s, 6px);
}

.aaBridgeAccordionCopy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.aaBridgeAccordionTitle {
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.aaBridgeAccordionMeta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.aaBridgeAccordionAgentId {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeAccordionRight {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
}

.aaBridgeAccordionChevronBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--dsw-radius-s, 6px);
  background: none;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: transform 0.16s ease, color 0.16s ease;
}

.aaBridgeAccordionChevronBtn:hover {
  color: var(--dsw-alias-label-primary);
}

.aaBridgeAccordionChevronBtn[data-open] {
  transform: rotate(180deg);
}

.aaBridgeAccordionBody {
  border-top: .5px solid var(--dsw-alias-border-l2);
  background: color-mix(in srgb, var(--dsw-alias-border-l2) 18%, transparent);
}

.aaBridgeAccordionSubRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px 12px 24px;
}

.aaBridgeAccordionSubRow + .aaBridgeAccordionSubRow {
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgeAccordionSubCopy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.aaBridgeAccordionSubTitle {
  font-size: 13px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.aaBridgeAccordionSubCode {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 13px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.aaBridgeAccordionSubHint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.aaBridgePolicySection {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px 14px 24px;
  border-top: .5px solid var(--dsw-alias-border-l2);
}

.aaBridgePolicyHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.aaBridgePolicyHeading {
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}

.aaBridgePolicyRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.aaBridgePolicyCopy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.aaBridgePolicyTitle {
  font-size: 13px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}

.aaBridgePolicyHint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.aaBridgeSelect {
  min-width: 196px;
  max-width: 280px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-s, 8px);
  background: var(--dsw-alias-surface-primary, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  outline: none;
}

.aaBridgeSelect:focus {
  border-color: var(--dsw-alias-border-focus, var(--dsw-alias-label-secondary));
}

.aaBridgeSelect:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.aaBridgeChecklistWrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-m, 10px);
  background: color-mix(in srgb, var(--dsw-alias-surface-primary, transparent) 70%, transparent);
}

.aaBridgeChecklistTop {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.aaBridgeChecklistLabel {
  font-size: 12px;
  font-weight: 500;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeChecklistShortcuts {
  display: flex;
  align-items: center;
  gap: 8px;
}

.aaBridgeTextLinkBtn {
  padding: 0;
  border: 0;
  background: none;
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

.aaBridgeTextLinkBtn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  text-decoration: underline;
}

.aaBridgeTextLinkBtn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.aaBridgeChecklistScroll {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 200px;
  overflow-y: auto;
  padding-right: 4px;
}

.aaBridgeChecklistItem {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.aaBridgeChecklistItemId {
  padding-left: 24px;
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

.aaBridgePolicyValidation {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-text-danger, #e5484d);
}

.aaBridgePolicyFooter {
  display: flex;
  align-items: center;
  gap: 8px;
}

.aaBridgeSidebarTrigger {
  display: flex;
  width: calc(100% + 4px);
  min-width: 0;
  margin: 4px -2px;
}

.aaBridgeSidebarTriggerRail {
  width: 36px;
  margin: 8px 0 10px;
  justify-content: center;
}

.aaBridgeSidebarTrigger .aaBridgeSidebarButton {
  width: 100%;
  height: 42px;
  font: var(--dsw-font-s-14);
  border-radius: 12px;
  justify-content: flex-start;
  gap: 8px;
  padding: 0 10px 0 8px;
}

.aaBridgeSidebarTriggerRail .aaBridgeSidebarButton {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  justify-content: center;
  padding: 0;
}

.aaBridgeSidebarIconWrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.aaBridgeSidebarDot {
  position: absolute;
  top: -3px;
  right: -4px;
  transform: scale(0.75);
  pointer-events: none;
}

.aaBridgeSidebarLabel {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.aaBridgeSidebarLabel > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.aaBridgeSidebarBadge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9999px;
  background: var(--dsw-alias-text-danger, #e5484d);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
}

/* v2-faithful Agents Anywhere modal layout */
.aaBridgeV2Dialog.aaBridgeV2AccountDialog {
  width: min(480px, 100%);
  max-height: calc(100dvh - 48px);
}

.aaBridgeV2Dialog.aaBridgeV2LogsDialog {
  width: min(820px, 100%);
  max-height: calc(100dvh - 48px);
}

.aaBridgeV2Dialog .aaBridgeV2DialogContent {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  overscroll-behavior: contain;
  min-height: 0;
  padding: 16px 16px 12px;
  overflow-y: auto;
}

.aaBridgeV2DialogHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 22px 24px 12px;
}

.aaBridgeV2DialogTitleGroup {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.aaBridgeV2WordmarkDialog h2 {
  margin: 0;
  min-width: 0;
  letter-spacing: 0;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
  font-family: "AA Caveat", "Snell Roundhand", cursive !important;
  font-size: 20px;
  font-weight: 500;
  line-height: 1;
}

.aaBridgeV2VersionBadge {
  display: inline-flex;
  align-items: center;
  flex: none;
  height: 20px;
  padding: 0 7px;
  border-radius: 9999px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0;
  white-space: nowrap;
}

.aaBridgeV2DialogClose {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}

@media (hover: hover) {
  .aaBridgeV2DialogClose:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.aaBridgeV2DialogClose:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.aaBridgeV2DialogBody {
  display: flex;
  flex-direction: column;
  min-width: 0;
  margin-top: 8px;
  padding: 0 24px;
}

.aaBridgeV2Body {
  min-width: 0;
}

.aaBridgeV2Tabs {
  display: flex;
  gap: 8px;
  padding-bottom: 16px;
  margin-bottom: 24px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}

.aaBridgeV2Tabs > button {
  flex: 1;
  border-radius: 8px;
}

.aaBridgeV2Panel {
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-14);
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.aaBridgeV2Profile {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 16px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 16px;
}

.aaBridgeV2Avatar {
  display: grid;
  place-items: center;
  width: 52px;
  height: 52px;
  flex: 0 0 52px;
  border-radius: 50%;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeV2Avatar img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.aaBridgeV2Identity {
  min-width: 0;
}

.aaBridgeV2Name {
  margin: 0;
  font: var(--dsw-font-l-20);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.aaBridgeV2Secondary,
.aaBridgeV2Server {
  margin: 4px 0 0;
  font: var(--dsw-font-xs-13);
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.aaBridgeV2Server {
  color: var(--dsw-alias-label-tertiary);
}

.aaBridgeV2ConnectorRow {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px 16px;
}

.aaBridgeV2Indicator {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeV2Actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.aaBridgeV2Panel .aaBridgeV2FullButton,
.aaBridgeV2Section .aaBridgeV2FullButton,
.aaBridgeV2MobileWrap .aaBridgeV2FullButton {
  width: 100%;
  height: 40px;
  gap: 8px;
  border-radius: 8px;
}

.aaBridgeV2Section {
  box-sizing: border-box;
  width: 100%;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-14);
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.aaBridgeV2LoginDesc {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-s-14);
}

.aaBridgeV2Placeholder {
  margin: 0;
  padding: 12px 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-s-14);
}

.aaBridgeV2SecondaryBtn {
  color: var(--dsw-alias-label-secondary);
}

.aaBridgeV2Form {
  display: flex;
  flex-direction: column;
  gap: 24px;
  min-width: 0;
  padding-top: 8px;
}

.aaBridgeV2Separator {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-s-14);
}

.aaBridgeV2Separator::before,
.aaBridgeV2Separator::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--dsw-alias-border-l2);
}

.aaBridgeV2Fields {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.aaBridgeV2FieldLabel {
  font: var(--dsw-font-s-14);
  font-weight: 500;
}

.aaBridgeV2Section .aaBridgeV2Input {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  height: 44px;
  padding: 0 12px;
  gap: 8px;
  border-radius: 12px;
}

.aaBridgeV2PendingBlock {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.aaBridgeV2StatusLine {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-s-14);
  overflow-wrap: anywhere;
}

.aaBridgeV2Code {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.aaBridgeV2Hint {
  margin: 0;
  text-align: center;
  color: var(--dsw-alias-label-tertiary);
  font: var(--dsw-font-xs-13);
}

.aaBridgeV2Link {
  color: var(--dsw-alias-label-primary);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.aaBridgeV2Error {
  margin: 0;
  color: var(--dsw-alias-state-error-primary);
  font: var(--dsw-font-s-14);
  overflow-wrap: anywhere;
}

.aaBridgeV2MobileWrap {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.aaBridgeV2MobileContent {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 16px 0;
  border-top: 1px solid var(--dsw-alias-border-l2);
}

.aaBridgeV2PairingBox {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}

.aaBridgeV2PairingRow {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.aaBridgeV2PairingCopy {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.aaBridgeV2HomeLinks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 24px;
  padding-top: 16px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}

.aaBridgeV2HomeLinks > button {
  flex: auto;
  font: var(--dsw-font-s-14);
}

.aaBridgeV2HomeLinks > button:first-child {
  flex-basis: 100%;
}

.aaBridgeRemoteModalLogs {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.aaBridgeRemoteModalLogBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.aaBridgeMobileQrWrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.aaBridgeMobileQrBody {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 14px 12px;
  border-radius: var(--dsw-radius-lg, 14px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}

.aaBridgeMobileQrFrame {
  display: inline-flex;
  padding: 10px;
  border-radius: 12px;
  background: #ffffff;
  border: 0.5px solid rgba(0, 0, 0, 0.08);
}

.aaBridgeMobileQrStatus {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 13px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  text-align: center;
}

.aaBridgeMobileQrHint {
  margin: 0;
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}

.aaBridgeMobileQrActions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.aaBridgePairingDialog[role="dialog"] {
  width: min(460px, calc(100vw - 40px));
}

.aaBridgePairingDialogBody {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.aaBridgePairingItem {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: var(--dsw-radius-lg, 14px);
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  background: var(--dsw-alias-settings-card-fill);
}

.aaBridgePairingItemHead {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.aaBridgePairingShield {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  flex: none;
}

.aaBridgePairingSas {
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
}

.aaBridgePairingSas code {
  display: inline-block;
  margin-left: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0.12em;
  color: var(--dsw-alias-label-primary);
}

/* Omit top-of-page preview/README document box on Remote Desktop & Connect detail view so live controls lead immediately. */
[data-plugin-detail="@agents-anywhere/dsh-agent-bridge"] [data-detail-document] {
  display: none;
}
`

/** Install official compiled styles + thin Agent Bridge card/frame layout once; safe in headless tests. */
export function installBridgePanelStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  const content = `${WORDMARK_FONT_FACE}\n${officialStyles}\n${CSS}`
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) {
    existing.textContent = content
    return () => {}
  }
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.dataset.plugin = '@agents-anywhere/dsh-agent-bridge'
  style.dataset.pluginCss = '@agents-anywhere/dsh-agent-bridge/panel'
  style.textContent = content
  document.head.append(style)
  return () => { style.remove() }
}
