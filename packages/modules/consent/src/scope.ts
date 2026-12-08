// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid, json } from '@mados/record-core';
import type { TenantContext, ToolContext } from '@mados/tools';
import type { ClientBase, QueryResultRow } from 'pg';

export interface Scope {
  accountId: string;
  subAccountId: string | null;
}

export interface SubPlace {
  accountId: string;
  subAccountId: string;
}

export function scopeOf(tenant: TenantContext): Scope {
  return { accountId: tenant.accountId, subAccountId: tenant.subAccountId };
}

export function subOf(tenant: TenantContext): SubPlace {
  if (tenant.subAccountId === null) throw invalid('subAccountId', 'Choose a Sub-account: this runs in one.');
  return { accountId: tenant.accountId, subAccountId: tenant.subAccountId };
}

export function dbOf(context: ToolContext): ClientBase {
  if (!context.db) throw new Error('Consent runs on the database; give the runtime one.');
  return context.db;
}

export async function rows<R extends QueryResultRow>(db: ClientBase, text: string, values: unknown[] = []): Promise<R[]> {
  return (await db.query<R>(text, values)).rows;
}

export async function one<R extends QueryResultRow>(db: ClientBase, text: string, values: unknown[] = []): Promise<R | undefined> {
  return (await db.query<R>(text, values)).rows[0];
}

export function logObject(
  context: ToolContext,
  kind: string,
  id: string,
  before: { value: unknown; version: number } | null,
  after: { value: unknown; version: number },
  subAccountId?: string | null,
): void {
  context.activity.change({
    recordKind: kind,
    recordId: id,
    ...(subAccountId === undefined ? {} : { subAccountId }),
    before: before === null ? null : json(before.value),
    after: json(after.value),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function principalOf(context: ToolContext): { kind: string; id: string } {
  return { kind: context.tenant.principal.kind, id: context.tenant.principal.id };
}
