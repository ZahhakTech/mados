// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export type ActionClass = 'reversible' | 'compensatable' | 'irreversible';

export interface ChangeLine {
  recordKind: string;
  recordId: string;
  subAccountId?: string | null;
  before: JsonObject | null;
  after: JsonObject | null;
  versionBefore: number | null;
  versionAfter: number;
}

export interface BusinessEventInput {
  type: string;
  schemaVersion: number;
  subAccountId?: string | null;
  recordKind?: string;
  recordId?: string;
  data: JsonObject;
}

export interface ActionInput {
  action: string;
  actionClass: ActionClass;
  lines: ChangeLine[];
  events?: BusinessEventInput[];
  reason?: string;
  entryId?: string;
  undoOf?: string;
  needs?: readonly NeededRight[];
}

export interface NeededRight {
  module: string;
  action: string;
  subAccountId: string | null;
}

export interface RecordedAction {
  entryId: string;
  eventIds: string[];
}

interface OutboxEventBase {
  eventId: string;
  accountId: string;
  subAccountId: string | null;
  orderingKey: string;
  activityId: string | null;
  createdAt: Date;
}

export interface ChangeNotice extends OutboxEventBase {
  kind: 'change';
  recordKind: string;
  recordId: string;
  version: number;
  tombstone: boolean;
}

export interface BusinessEvent extends OutboxEventBase {
  kind: 'business';
  type: string;
  schemaVersion: number;
  recordKind: string | null;
  recordId: string | null;
  data: JsonObject;
}

export type OutboxEvent = ChangeNotice | BusinessEvent;
