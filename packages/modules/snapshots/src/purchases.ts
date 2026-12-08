// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { databaseNow } from '@mados/db';

const CONSUMER = 'snapshots.purchase-imports';
const COMPLETE_TOOL = 'snapshots.purchases.complete';
const STUCK_TOOL = 'snapshots.purchases.stuck';

export interface PurchaseImportsOptions {
  migrator: Pool;
  runtime: () => Runtime;
  pollMs?: number;
  onError?: (error: unknown) => void;
}

export interface PurchaseImports {
  stop(): Promise<void>;
  settle(): Promise<void>;
}

async function runOnce(options: PurchaseImportsOptions, startedAt: Date): Promise<void> {
  const { rows } = await options.migrator.query<{ event_id: string; seller: string; buyer: string; payment_id: string }>(
    `SELECT e.event_id, e.account_id::text AS seller, e.data->>'buyerAccountId' AS buyer, e.data->>'providerPaymentId' AS payment_id
       FROM outbox_events e
      WHERE e.kind = 'business' AND e.event_type = 'payments.account-sale.paid' AND starts_with(e.data->>'reference', 'snapshot:') AND e.created_at >= $1
        AND NOT EXISTS (SELECT 1 FROM outbox_receipts r WHERE r.consumer = $2 AND r.event_id = e.event_id)
      ORDER BY e.created_at, e.seq LIMIT 50`,
    [startedAt, CONSUMER],
  );
  for (const event of rows) {
    const input = { sellerAccountId: event.seller, paymentId: event.payment_id };
    const tenant = { accountId: event.buyer, subAccountId: null, principal: { kind: 'system' as const, id: 'due-events' }, permissionVersion: 1 };
    const result = await options.runtime().run(COMPLETE_TOOL, input, { tenant, surface: 'workflow', operationId: `snapshot-purchase-${event.event_id}` });
    if (!result.ok) {
      const reported = await options
        .runtime()
        .run(STUCK_TOOL, { ...input, reason: result.error.message.slice(0, 500) }, { tenant, surface: 'workflow', operationId: `snapshot-purchase-stuck-${event.event_id}` });
      if (!reported.ok) options.onError?.(new Error(`${STUCK_TOOL} for payment ${event.payment_id}: ${reported.error.code}: ${reported.error.message}`));
    }
    await options.migrator.query('INSERT INTO outbox_receipts (consumer, event_id, account_id, sub_account_id) VALUES ($1, $2, $3, NULL) ON CONFLICT DO NOTHING', [
      CONSUMER,
      event.event_id,
      event.seller,
    ]);
  }
}

export function startPurchaseImports(options: PurchaseImportsOptions): PurchaseImports {
  let started: Promise<Date> | null = null;
  const startedAt = (): Promise<Date> =>
    (started ??= databaseNow(options.migrator)
      .then((now) => new Date(now.getTime() - 10 * 60_000))
      .catch((error: unknown) => {
        started = null;
        throw error;
      }));
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  const pass = (): Promise<void> =>
    startedAt().then((at) => runOnce(options, at)).catch((error: unknown) => {
      if (!stopped) options.onError?.(error);
    });
  const tick = (): void => {
    if (stopped) return;
    if (running) {
      timer = setTimeout(tick, options.pollMs ?? 250);
      return;
    }
    running = pass().finally(() => {
      running = null;
      if (!stopped) timer = setTimeout(tick, options.pollMs ?? 250);
    });
  };
  timer = setTimeout(tick, options.pollMs ?? 250);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
    async settle() {
      while (running) await running;
      running = pass();
      await running;
      running = null;
    },
  };
}
