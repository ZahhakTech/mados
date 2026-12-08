// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type {
  ActivityRecorder,
  ActionClass,
  AnyTool,
  CheckedFor,
  CheckFor,
  CopyRule,
  CostEstimate,
  GuidePrice,
  Exposure,
  IngressQuota,
  IngressRequest,
  NestedCallOptions,
  OutsideAgain,
  OutsideNever,
  OutsideOptions,
  PerformedAction,
  PublicToken,
  SignedIngress,
  ToolCaller,
  HeldReservation,
  ReserveRequest,
  RunsAs,
  VerifiedEvent,
  RoleAction,
  SensitiveKind,
  Sensitivity,
  Spends,
  Surface,
  ToolContext,
  ToolDefinition,
  ToolNeed,
  ToolScope,
  UndoRule,
  ClientPlace,
  VisitorEntry,
} from './define-tool.ts';
export { bearerText, credentialOf, credentialText, withoutSecretsOf } from './bearer.ts';
export { namedIds, namesId, type NamedBy, type NamedId } from './named-ids.ts';
export { CostKnown, NeedsPerson, atAccountPrice, estimateAt, ROLE_ACTIONS, SURFACES, changes, defineTool, isSensitive, kept, mayCall, needsOf, notByAPerson, OPERATOR_OWN_MODULES } from './define-tool.ts';
export { EventJobInput, takesEventIds } from './event-jobs.ts';
export { lacksRight, moduleInWords, rightInWords } from './right-words.ts';
export type { AttemptLimit, AttemptRule, Attempts, Counted } from './attempts.ts';
export { attemptKeyHash, defineAttemptLimit } from './attempts.ts';
export { VISITOR_SENDS, countVisitorSends } from './visitor-sends.ts';
export { notAGuess, proofSecret } from './typed-secrets.ts';
export { NO_SUCH_TOOL, answersAsMissing, hiddenFrom, internalTool, isUnknownTool, noSuchTool, offeredTo, unknownTool } from './hidden.ts';
export type { AccountStanding, ErrorCode, FieldProblem, KeyEnded, ToolErrorBody } from './errors.ts';
export { createTurnstile, requireTurnstile, visitorPrompt, TurnstilePrompt, type Turnstile } from './turnstile.ts';
export { ERROR_STATUS, ToolError, UNAUTHENTICATED, fieldsInWords, httpStatus, keyEnded, setupProblem } from './errors.ts';
export type { HmacIngressOptions } from './ingress.ts';
export { SIGNED_TIMESTAMP_TOLERANCE_MS, hmacIngress, signDelivery, signatureMatches, twilioSignatureMatches } from './ingress.ts';
export { uuidv7 } from './ids.ts';
export { claimsPart, readClaims, signClaims } from './signed.ts';
export { TOOL_LINK_PATH, readToolLink, toolLinkExpired, toolLinkPath, type ToolLink } from './links.ts';
export { searchTools } from './search.ts';
export { becauseOf, untrustedIn, untrustedReason, untrustedWrite } from './untrusted.ts';
export { APPROVAL_LOOK_MS, approvalLookAt } from './approval-looks.ts';
export { ATTENTION_RAISED, AttentionData, appLink, attentionProblem, fixPage, fixProblem, isAppPage, maskAppLinks, walletTopUpPage, type FixTool } from './attention.ts';
export { ORIGIN_REFUSED, originHost, refusedForOrigin } from './origins.ts';
export { USAGE_RECORDED, USAGE_SCHEMA_VERSION, UsageRecord, recordUsage } from './usage.ts';
export type { LinkedChange, LinkedCopy } from './linked-copies.ts';
export { COPIES_LIST, COPIES_LIST_MOST, COPY_DRIFT, COPY_OVERRIDE, LINKED_COPY_CHECK, PLACING_TOOLS, linkedCopy, linkedObjects, overrideCopyEdited, personsEdit } from './linked-copies.ts';
export { PORTAL_PARTS_READ } from './portal-parts.ts';
export { BIG_INTEGER_FORMAT, INTEGER_MAX, INTEGER_MIN, bigWholeNumber, internalField, internalFieldsOf, modelCall, nulCharacters, queryBoolean, wholeNumber, withBooleansRead, type InternalField } from './input-rules.ts';
export type { Registry } from './registry.ts';
export { createRegistry } from './registry.ts';
export type { Principal, PrincipalKind, TenantContext } from './shared-shapes.ts';
export { PRINCIPAL_KINDS } from './shared-shapes.ts';
export type { RecordAssignment, RecordVisibility } from './visibility.ts';
export { SEES_EVERYTHING, SEES_NOTHING, isRecordVisible, readerAs, seesNothing } from './visibility.ts';

export * from '../runtime/index.ts';

export type { ApiOptions } from './generators/api.ts';
export { createApiApp } from './generators/api.ts';
export type { CliCommand, CliFlag, CliManifest } from './generators/cli.ts';
export { cliManifest } from './generators/cli.ts';
export type { ClientSourceOptions } from './generators/client.ts';
export { generateClientSource, typeText, type TypeTextOptions } from './generators/client.ts';
export type { JsonSchema } from './generators/json-schema.ts';
export { inputJsonSchema, outputJsonSchema } from './generators/json-schema.ts';
export type { McpOptions, McpSurface, McpToolDefinition } from './generators/mcp.ts';
export type { CatalogueEntry, ScriptCallAnswer, ScriptRun, ScriptRunResult, ScriptRunner } from './generators/code-mode.ts';
export { CODE_MODE_INSTRUCTIONS, CODE_MODE_LIMITS, catalogueEntry, codeModeTools, declarationOf, scriptPath } from './generators/code-mode.ts';
export {
  DEFAULT_MCP_SURFACE,
  DISCOVERY_TOOLS,
  MCP_INSTRUCTIONS,
  MCP_META_NAMES,
  MCP_PROTOCOL_VERSION,
  SAID_ONCE,
  OPERATION_ID_ADVICE,
  createMcpHandler,
  describeTool,
  mcpName,
  mcpToolDefinition,
  mcpSurfaceOf,
  mcpToolList,
  modelNote,
  platformField,
  toolName,
  toolNameFromMcp,
} from './generators/mcp.ts';
export type { Authenticate, Authenticated, RestOptions, RestRoute, TokenRefused } from './generators/rest.ts';
export { APPROVAL_ID_HEADER, OPERATION_ID_HEADER, SUB_ACCOUNT_HEADER, VISITOR_SESSION_HEADER, createRestRoutes, restRoute } from './generators/rest.ts';
export { asVisitor, recipientLinks, type LinkOutcome, type RecipientLink, type RecipientLinks } from './recipient-links.ts';

export { NoteStore, createNotesTools, createSampleRegistry } from './sample/notes.ts';
