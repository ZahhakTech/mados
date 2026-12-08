// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { callReach, dbOf, forbidden, mayDo, notFound, rows } from '@mados/record-core';
import type { RoleAction, ToolContext } from '@mados/tools';

export async function reachOf(context: ToolContext): Promise<Set<string>> {
  const found = await rows<{ id: string }>(
    dbOf(context),
    'SELECT r.id::text AS id FROM (SELECT unnest(tenancy.sub_account_ids()) AS id) r WHERE tenancy.sub_account_live((SELECT tenancy.account_id()), r.id)',
  );
  return new Set(found.map((r) => r.id));
}

export async function requireReach(context: ToolContext, subAccountIds: readonly string[]): Promise<void> {
  const inReach = await reachOf(context);
  if (subAccountIds.some((id) => !inReach.has(id))) throw notFound();
}

export async function originsReached(context: ToolContext, versions: readonly { fromSubAccountId: string | null }[]): Promise<boolean> {
  const from = versions.flatMap((v) => (v.fromSubAccountId === null ? [] : [v.fromSubAccountId]));
  if (from.length === 0) return true;
  const reach = await callReach(dbOf(context));
  return from.every((id) => reach.has(id));
}

export async function requireOrigin(context: ToolContext, name: string, versions: readonly { fromSubAccountId: string | null }[], doing: string): Promise<void> {
  if (await originsReached(context, versions)) return;
  throw forbidden(`${name} was made from a Sub-account outside your reach, so you cannot ${doing}.`, "Ask someone who reaches that Sub-account, such as the Account's Owner.");
}

const NO_SUB_ACCOUNT = '00000000-0000-0000-0000-000000000000';

export async function accountMay(context: ToolContext, module: string, action: RoleAction): Promise<boolean> {
  return mayDo(context, { subAccountId: NO_SUB_ACCOUNT, accountId: context.tenant.accountId }, module, action);
}
