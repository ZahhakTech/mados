// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one } from '@mados/record-core';
import type { ClientBase, Pool } from 'pg';
import type { Money } from './shapes.ts';
import { subscriptionById, type SubscriptionRow } from './plan-store.ts';
import type { ClientRow } from './store.ts';

export async function restartableEndedSubscription(db: ClientBase, client: Pick<ClientRow, 'id' | 'pausedAt' | 'deletedAt'>): Promise<SubscriptionRow | null> {
  if (client.pausedAt === null || client.deletedAt !== null) return null;
  const cause = await one<{ id: string }>(db, `SELECT p.id FROM client_settings c JOIN plan_subscriptions p
    ON p.account_id = c.account_id AND p.sub_account_id = c.sub_account_id AND p.id = c.plan_pause_subscription_id
    WHERE c.account_id = tenancy.account_id() AND c.sub_account_id = $1 AND c.paused_at = $2
      AND c.deleted_at IS NULL AND p.status = 'ended'`, [client.id, client.pausedAt]);
  return cause ? subscriptionById(db, client.id, cause.id) : null;
}

export async function isPendingRestart(db: ClientBase, subscriptionId: string, predecessorId: string): Promise<boolean> {
  return (await one(db, `SELECT 1 FROM plan_subscriptions WHERE account_id = tenancy.account_id()
    AND sub_account_id = tenancy.sub_account_id() AND id = $1 AND restart_pause_id = $2 AND status = 'awaiting-payment'`, [subscriptionId, predecessorId])) !== undefined;
}

export async function restartHistory(db: ClientBase, businessId: string, id: string) {
  return one<{ restart_from_id: string | null; restart_origin_id: string | null; restart_pause_id: string | null; restart_checkout_url: string | null; restart_page_id: string | null; restart_page_check_at: Date | null; restart_quote: RestartQuote | null }>(db,
    `SELECT restart_from_id, restart_origin_id, restart_pause_id, restart_checkout_url, restart_page_id, restart_page_check_at, restart_quote FROM plan_subscriptions
      WHERE account_id = tenancy.account_id() AND sub_account_id = $1 AND id = $2`, [businessId, id]);
}

export interface RestartQuote {
  name: string;
  price: Money;
  quantity: number;
  interval: 'month' | 'year';
  seats: number | null;
  paymentAccountId: string;
  returnUrl: string;
}

export async function keepRestartQuote(pool: Pool | undefined, accountId: string, businessId: string, id: string, offer: RestartQuote): Promise<RestartQuote> {
  if (!pool) throw new Error('The durable Client plan restart quote store is unavailable.');
  const { rows } = await pool.query<{ quote: RestartQuote }>(`INSERT INTO client_plan_restart_quotes (account_id,sub_account_id,subscription_id,quote)
    VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (account_id,sub_account_id,subscription_id)
    DO UPDATE SET subscription_id = excluded.subscription_id RETURNING quote`, [accountId, businessId, id, JSON.stringify(offer)]);
  return rows[0]!.quote;
}
