// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { accountRoleAllows, one } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { isSubAccountOwner, mayDo } from './store.ts';

export async function canManageClientSubscription(context: ToolContext, db: ClientBase, subscriptionId: string | null): Promise<boolean> {
  const tenant = context.tenant;
  if (tenant.subAccountId === null) return mayDo(context, db, 'client-plans', 'edit');
  if (await isSubAccountOwner(db, tenant) || await accountRoleAllows(db, tenant, 'client-plans', 'edit')) return true;
  if (subscriptionId === null || tenant.principal.kind !== 'user') return false;
  const purchaser = await one(db, `SELECT 1 FROM plan_subscriptions held
    JOIN plan_subscriptions p ON p.account_id = held.account_id AND p.sub_account_id = held.sub_account_id AND p.id = coalesce(held.restart_origin_id, held.id)
    JOIN plan_signups s ON s.account_id = p.account_id AND s.sub_account_id = p.sub_account_id AND s.checkout_id = p.signup_checkout_id
    JOIN platform_objects i ON i.account_id = s.account_id AND i.sub_account_id = s.sub_account_id AND i.id = s.purchaser_invitation_id
    WHERE p.account_id = tenancy.account_id() AND p.sub_account_id = tenancy.sub_account_id() AND held.id = $1
      AND s.paid_at IS NOT NULL AND i.kind = 'invitation' AND i.deleted_at IS NULL
      AND i.data ->> 'status' = 'accepted' AND i.data ->> 'userId' = $2`, [subscriptionId, tenant.principal.id]);
  return purchaser !== undefined;
}
