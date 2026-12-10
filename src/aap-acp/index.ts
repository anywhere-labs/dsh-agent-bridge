/**
 * Public facade for the standalone, DSH-free AAP v0.1 ⇄ ACP v1 bridge component.
 * External callers inside this repo (such as `src/stdio.ts`) import exclusively from here.
 */

export {
  AapAcpConnection,
  createStdioAcpStream,
  type AapAcpConnectionOptions,
} from './connection.js'
export {
  AapAcpSession,
  type AapAcpClient,
} from './session.js'
export {
  SET_SESSION_TITLE,
  parseSessionTitle,
} from './title.js'
export {
  aapChecklistToAcpPlan,
  aapCommandsToAcp,
  aapErrorToRequestError,
  aapPartsToText,
  aapSelectionsToAcpConfig,
  aapToolCallUpdate,
  aapToolFingerprint,
  aapToolKindToAcp,
  acpValueToAapSelectionValue,
  inferPermissionKind,
  interactionToElicitation,
  interactionToPermissionParams,
  materializeAcpPrompt,
  turnStopResult,
  usageSummaryToAcp,
  type ElicitationPromptPlan,
  type MaterializePromptOptions,
  type PermissionOptionKind,
  type TurnStopResult,
} from './convert.js'
