/** Hide managed-only account and local-Connector controls inside AA while attached to an external Connector. */

export const DELEGATED_HIDDEN_ATTR = 'data-aa-delegated-hidden'

export const delegatedUiStyles = [
  'html[data-aa-ownership="attached"] [data-sidebar-signin],',
  'html[data-aa-ownership="attached"] [data-sidebar-continue-mobile],',
  'html[data-aa-ownership="attached"] [data-sidebar-device-settings] ~ *,',
  `html[data-aa-ownership="attached"] [${DELEGATED_HIDDEN_ATTR}] { display:none!important }`,
].join('\n')

// Uniquely match local-Connector account/remote-control sections in AA dialogs and inline device settings
// without touching remote-device actions or unrelated settings.
const DELEGATED_SECTION_MARKERS = [
  // Settings -> Account -> Sign out (settings.account.signOutHintDesktop)
  '退出此电脑上的云端账号',
  'Signs out of your cloud account on this computer.',
  // Local Device Settings -> General -> Unbind (desktop.unbindConfirmDesc; distinct from remote devices.deleteConfirmDesc)
  '将退出这台电脑上的云端账号并回到离线模式',
  'Signs out of your cloud account on this computer and switches back to offline mode.',
  // Local Device Settings -> Remote Access -> toggle & offline sign-in (desktop.remoteControlToggle)
  '允许远程控制这台电脑',
  'Allow remote control of this computer',
]

const SIGN_IN_LABELS = new Set(['登录', 'Sign in'])

export function isDelegatedHiddenSectionText(text: string): boolean {
  return DELEGATED_SECTION_MARKERS.some(marker => text.includes(marker))
}

export function isDelegatedSignInOptionLabel(text: string): boolean {
  return SIGN_IN_LABELS.has(text.trim())
}

export function syncDelegatedUi(doc: Document, attached: boolean): void {
  const root = doc.documentElement
  if (attached) root.dataset.aaOwnership = 'attached'
  else if (root.dataset.aaOwnership === 'attached') delete root.dataset.aaOwnership

  if (!attached) {
    for (const el of Array.from(doc.querySelectorAll(`[${DELEGATED_HIDDEN_ATTR}]`))) {
      el.removeAttribute(DELEGATED_HIDDEN_ATTR)
    }
    return
  }

  for (const section of Array.from(doc.querySelectorAll('section'))) {
    const hasControl = !!section.querySelector('button, [role="switch"]')
    const hide = hasControl && isDelegatedHiddenSectionText(section.textContent ?? '')
    if (hide) section.setAttribute(DELEGATED_HIDDEN_ATTR, '')
    else if (section.hasAttribute(DELEGATED_HIDDEN_ATTR)) section.removeAttribute(DELEGATED_HIDDEN_ATTR)
  }

  for (const option of Array.from(doc.querySelectorAll('#command-palette-listbox [role="option"]'))) {
    const label = option.querySelector('span')?.textContent ?? option.textContent ?? ''
    if (isDelegatedSignInOptionLabel(label)) option.setAttribute(DELEGATED_HIDDEN_ATTR, '')
    else if (option.hasAttribute(DELEGATED_HIDDEN_ATTR)) option.removeAttribute(DELEGATED_HIDDEN_ATTR)
  }
}
