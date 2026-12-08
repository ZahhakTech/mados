// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export { ActionError, WORK_REFERENCE, appendAction, appendRead, runAction, transactionTenant, type AppendOptions } from './actions.ts';
export { applyOnce, OUTBOX_RETENTION_MS, pruneOutbox, pruneReceipts, RECEIPT_RETENTION_MS, RETENTION_KEYS, recordReceipt, withinRetention } from './receipts.ts';
export { readEvents, SnapshotRelay, settleRelays, type PollResult, type Publish, type RelayOptions } from './relay.ts';
export type { Principal, TenantContext } from './shared-shapes.ts';
export { inTransaction, OutcomeUnknownError } from './transaction.ts';
export type {
  ActionClass,
  ActionInput,
  BusinessEvent,
  BusinessEventInput,
  ChangeLine,
  ChangeNotice,
  Json,
  JsonObject,
  NeededRight,
  OutboxEvent,
  RecordedAction,
} from './types.ts';
export { UNDO_ACTION, undoAction, unchangedSince, type RecordRef, type UndoResult, type UndoTarget, type VersionConflict } from './undo.ts';
export { isUuidV7, uuidv7, uuidv7Time } from './uuidv7.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
