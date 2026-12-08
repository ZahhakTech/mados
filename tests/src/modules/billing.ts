// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createBilling, plansFromSettings } from '@mados/billing';
import { fakeProvider } from '@mados/payments';
import { newId } from '@mados/shared';
import { ownBusinessOf } from './payments.ts';
import { defineHarnessModule, type ObjectMakerContext } from './define.ts';

export const EARLY_PLAN_CODE = 'harness-early-plan';

const CARD = 'fake_pm_visa_4242';

interface Shown {
  status: string;
  cancelAt: string | null;
  card: unknown;
}

export default defineHarnessModule({
  name: 'billing',
  after: ['records', 'account'],
  compose({ pools, now, fakes, options, onError }) {
    const billing = createBilling({
      pools,
      provider: options.relay?.ownPayments ? ownBusinessOf(fakes, pools.migrator) : fakeProvider(fakes.payments),
      plans: plansFromSettings({ MADOS_EARLY_AGENCY_CODE: EARLY_PLAN_CODE }),
      off: options.billing?.off === true,
      now,
      sendEmail: (email) => fakes.email.send(email),
      from: 'Billing <billing@billing.mados.example>',
      onError,
    });
    const { migrator } = pools;

    let queue: Promise<unknown> = Promise.resolve();
    const oneAtATime = <T>(make: () => Promise<T>): Promise<T> => {
      const next = queue.then(make, make);
      queue = next.catch(() => undefined);
      return next;
    };

    const harbor = async (): Promise<string> => {
      const { rows } = await migrator.query<{ id: string }>("SELECT id::text FROM accounts WHERE name = 'Harbor'");
      const id = rows[0]?.id;
      if (!id) throw new Error('the seed has no Harbor Account');
      return id;
    };

    const onAPlan = async ({ call }: ObjectMakerContext): Promise<Shown> => {
      const shown = (await call('billing.get', {})) as unknown as Shown;
      if (shown.status !== 'none' && shown.status !== 'ended') return shown;
      await call('billing.subscription.start', { planId: 'agency', paymentMethodToken: CARD });
      return (await call('billing.get', {})) as unknown as Shown;
    };

    const ended = async (accountId: string): Promise<void> => {
      const { rowCount } = await migrator.query(
        `UPDATE billing.accounts SET status = 'ended', cancel_at = NULL, past_due_since = NULL, suspends_at = NULL, due_at = NULL, version = version + 1
          WHERE account_id = $1 AND status IN ('trialing', 'active', 'past_due')`,
        [accountId],
      );
      if (rowCount) await migrator.query("UPDATE accounts SET suspended_at = $2, suspended_for = 'ended' WHERE id = $1", [accountId, new Date(now())]);
    };

    const openInvoice = async (context: ObjectMakerContext): Promise<string> => {
      const shown = (await context.call('billing.get', {})) as unknown as Shown;
      if (shown.card === null) await context.call('billing.payment-methods.set', { token: CARD });
      const accountId = await harbor();
      const { rows } = await migrator.query<{ n: number; details: unknown; prefix: string }>(
        'UPDATE billing.accounts SET next_number = next_number + 1 WHERE account_id = $1 RETURNING next_number - 1 AS n, details, invoice_prefix AS prefix',
        [accountId],
      );
      const row = rows[0];
      if (!row) throw new Error('Harbor has no billing row');
      const at = new Date(now());
      const id = newId();
      const amount = { amountMicros: 5_000_000, currency: 'USD' };
      await migrator.query(
        `INSERT INTO billing.invoices (account_id, id, number, kind, status, period_start, period_end, issued_at, lines, currency,
                                       subtotal_micros, tax_micros, total_micros, billed_to, attempts, first_failed_at)
         VALUES ($1, $2, $3, 'last', 'open', $4, $5, $5, $6, 'USD', $7, 0, $7, $8, $9, $5)`,
        [
          accountId,
          id,
          `${row.prefix}-${String(row.n).padStart(4, '0')}`,
          new Date(at.getTime() - 30 * 86_400_000),
          at,
          JSON.stringify([{ kind: 'extra', description: 'An extra active Sub-account', amount, subAccountId: null, usage: null }]),
          amount.amountMicros,
          JSON.stringify(row.details),
          JSON.stringify([{ at: at.toISOString(), outcome: 'declined', reason: 'Your card was declined.' }]),
        ],
      );
      return id;
    };

    return {
      tools: billing.tools,
      undoTargets: billing.undoTargets,
      settle: () => billing.settle(),
      advance: (ms) => billing.run(ms),
      close: () => billing.close(),
      makers: {
        'billing.subscription:setup': (context) =>
          oneAtATime(async () => {
            const accountId = await harbor();
            if (context.tool === 'billing.subscription.start') {
              await ended(accountId);
              return accountId;
            }
            const shown = await onAPlan(context);
            if (shown.cancelAt !== null) await migrator.query('UPDATE billing.accounts SET cancel_at = NULL, version = version + 1 WHERE account_id = $1', [accountId]);
            return accountId;
          }),
        'billing.plan:setup': (context) =>
          oneAtATime(async () => {
            const accountId = await harbor();
            await onAPlan(context);
            await migrator.query("UPDATE billing.accounts SET plan_id = 'studio', version = version + 1 WHERE account_id = $1 AND plan_id <> 'studio'", [accountId]);
            return accountId;
          }),
        'billing.invoices:invoice': (context) => oneAtATime(() => openInvoice(context)),
      },
    };
  },
});
