/**
 * Inline card styling for the Agents Anywhere Connector login & account experience
 * inside the plugin detail page, built exclusively on official `--dsw-*` tokens.
 */
import caveatFont from './assets/caveat-latin.woff2'

export const remoteModalStyles = `
@font-face {
  font-family: "AA Caveat";
  src: url("${caveatFont}") format("woff2");
  font-style: normal;
  font-weight: 400 700;
  font-display: swap;
}

.aa-bridge-card {
  box-sizing: border-box;
  width: 100%;
  padding: 20px 24px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-1);
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.aa-bridge-wordmark {
  font-family: "AA Caveat", "Snell Roundhand", cursive;
  font-size: 24px;
  font-weight: 500;
  line-height: 1.1;
  text-align: center;
  color: var(--dsw-alias-label-primary);
  user-select: none;
}

.aa-bridge-section {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  max-width: 440px;
  margin: 0 auto;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-14);
}

.aa-bridge-login-desc {
  margin: 0;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-s-14);
}

.aa-bridge-section .aa-bridge-btn,
.aa-bridge-section .aa-bridge-secondary-btn,
.aa-bridge-profile-panel .aa-bridge-btn,
.aa-bridge-actions .aa-bridge-btn {
  width: 100%;
  height: 40px;
  gap: 8px;
  border-radius: 8px;
  white-space: normal;
}

.aa-bridge-section .aa-bridge-secondary-btn {
  color: var(--dsw-alias-label-secondary);
}

.aa-bridge-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.aa-bridge-separator {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-s-14);
}

.aa-bridge-separator::before,
.aa-bridge-separator::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--dsw-alias-border-l2);
}

.aa-bridge-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.aa-bridge-field-label {
  font: var(--dsw-font-s-14);
  font-weight: 500;
}

.aa-bridge-section .aa-bridge-input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  height: 44px;
  padding: 0 12px;
  border-radius: 12px;
  gap: 8px;
}

.aa-bridge-input:has(input[aria-invalid='true']) {
  border-color: var(--dsw-alias-state-error-primary);
}

.aa-bridge-status {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  gap: 8px;
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-s-14);
  overflow-wrap: anywhere;
}

.aa-bridge-status-dot {
  flex-shrink: 0;
  margin-top: 6px;
}

.aa-bridge-error {
  margin: 0;
  color: var(--dsw-alias-state-error-primary);
  font: var(--dsw-font-s-14);
  overflow-wrap: anywhere;
}

.aa-bridge-hint {
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
  font: var(--dsw-font-xs-13);
  text-align: center;
}

.aa-bridge-link {
  color: var(--dsw-alias-label-primary);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.aa-bridge-profile-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-14);
}

.aa-bridge-profile {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 14px;
}

.aa-bridge-avatar {
  display: grid;
  place-items: center;
  flex: 0 0 48px;
  width: 48px;
  height: 48px;
  overflow: hidden;
  border-radius: 50%;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}

.aa-bridge-identity {
  min-width: 0;
}

.aa-bridge-name {
  margin: 0;
  font: var(--dsw-font-l-20);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.aa-bridge-secondary,
.aa-bridge-server {
  margin: 4px 0 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-xs-13);
  overflow-wrap: anywhere;
}

.aa-bridge-server {
  color: var(--dsw-alias-label-tertiary);
}

.aa-bridge-connector-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}

.aa-bridge-indicator {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--dsw-alias-label-secondary);
}

.aa-bridge-detail {
  width: 100%;
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-xs-13);
  overflow-wrap: anywhere;
}

.aa-bridge-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.aa-bridge-actions-inline {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.aa-bridge-home-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 16px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}

.aa-bridge-home-links > button {
  flex: 1 1 0;
  font: var(--dsw-font-s-14);
}

.aa-bridge-home-links > button:first-child {
  flex-basis: 100%;
}

.aa-bridge-placeholder {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-s-14);
  overflow-wrap: anywhere;
}
`
