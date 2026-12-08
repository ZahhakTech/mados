// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import { type AccountRow, type Deps, STAFF, accountOf, dbOf, invalid, notFound, num, one, payTool, placeOf, providerOf, salesAccount } from '../common.ts';
import { isWholeMinor } from '../money.ts';
import { IDEMPOTENCY_WINDOW_MS, askProvider } from '../providers.ts';
import { EXAMPLE_ID, Id, Instant, Money, MoneyInput, z } from '../schemas.ts';

const OWED_BY = ['affiliate-payouts.create'] as const;

interface PayoutRow {
  id: string;
  payment_account_id: string;
  recipient_name: string;
  recipient_email: string;
  amount_micros: string;
  currency: string;
  description: string;
  reference_module: string;
  reference_id: string;
  status: 'unknown' | 'pending' | 'paid' | 'failed';
  reason: string | null;
  provider_payout_id: string | null;
  created_at: Date;
  settled_at: Date | null;
  version: string;
}

const PayoutAnswer = z.object({
  id: Id,
  status: z.enum(['paid', 'failed', 'unknown']),
  reason: z.string().nullable(),
  providerPayoutId: z.string().nullable(),
});

const answerOf = (p: PayoutRow) => ({
  id: p.id,
  status: p.status === 'paid' || p.status === 'failed' ? p.status : ('unknown' as const),
  reason: p.reason,
  providerPayoutId: p.provider_payout_id,
});

const PayoutDetail = z.object({
  id: Id,
  status: z.enum(['pending', 'unknown', 'paid', 'failed']),
  reason: z.string().nullable(),
  reference: z.object({ module: z.string(), id: Id }),
  amount: Money,
  providerPayoutId: z.string().nullable(),
  paymentAccountId: Id,
  createdAt: Instant,
  settledAt: Instant.nullable(),
});

const snapshot = (p: PayoutRow) => ({
  paymentAccountId: p.payment_account_id,
  amount: { amountMicros: num(p.amount_micros), currency: p.currency },
  reference: { module: p.reference_module, id: p.reference_id },
  status: p.status,
  reason: p.reason,
  providerPayoutId: p.provider_payout_id,
});

const payoutKey = (referenceId: string): string => `payout:${referenceId}`;

async function payoutByReference(context: ToolContext, place: Place, module: string, id: string): Promise<PayoutRow | undefined> {
  return one<PayoutRow>(
    dbOf(context),
    'SELECT * FROM payments.payouts WHERE sub_account_id = $1 AND account_id = $2 AND reference_module = $3 AND reference_id = $4 FOR UPDATE',
    [place.subAccountId, place.accountId, module, id],
  );
}

export function payoutTools(deps: Deps): AnyTool[] {
  const create = payTool({
    name: 'payments.payouts.create',
    title: 'Pay money out',
    description:
      "Pays money out of a Payment account that can pay out (the one named, else the one new sales use) to someone by name and email, for the module that owes it (an affiliate's commissions). Asked again with the same reference, it answers the same payout and pays nothing more, even after a timeout. Answers paid, failed with the provider's reason, or unknown while the provider has not said (its signed event settles it).",
    input: z.object({
      paymentAccountId: Id.optional(),
      recipient: z.object({ name: z.string().trim().min(1).max(200), email: z.email() }),
      amount: MoneyInput,
      description: z.string().trim().min(1).max(500),
      reference: z.object({ module: z.enum(['affiliates']), id: Id }),
    }),
    output: PayoutAnswer,
    tables: ['payments.payouts'],
    actionClass: 'irreversible',
    action: 'refund',
    undo: { none: 'Money paid out cannot be taken back.' },
    nestedIn: OWED_BY,
    principals: STAFF,
    examples: [{ recipient: { name: 'Ada Lovelace', email: 'ada@example.com' }, amount: { amountMicros: 25_000_000, currency: 'USD' }, description: 'Affiliate commissions', reference: { module: 'affiliates', id: '00000000-0000-7000-8000-000000000001' } }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const now = new Date(context.now());
      let row = await payoutByReference(context, place, input.reference.module, input.reference.id);
      if (row && row.status !== 'unknown') return answerOf(row);
      if (row && now.getTime() - row.created_at.getTime() > IDEMPOTENCY_WINDOW_MS) return answerOf(row);
      const account: AccountRow | null = row
        ? await accountOf(db, place, row.payment_account_id)
        : input.paymentAccountId
          ? await accountOf(db, place, input.paymentAccountId)
          : await salesAccount(db, place);
      if (!account || account.status !== 'ready') throw invalid('paymentAccountId', 'There is no ready Payment account here to pay out from.');
      const provider = providerOf(deps, account.provider);
      const payout = provider.payout?.bind(provider);
      if (!payout) throw invalid('paymentAccountId', 'This Payment account cannot pay out: its provider does not make payouts.');
      const made = !row;
      if (!row) {
        if (input.amount.amountMicros <= 0 || !isWholeMinor(input.amount.amountMicros, input.amount.currency)) throw invalid('amount', 'Pay out a positive amount in whole minor units, such as cents.');
        const id = uuidv7();
        row = await one<PayoutRow>(
          db,
          `INSERT INTO payments.payouts (sub_account_id, account_id, id, payment_account_id, recipient_name, recipient_email, amount_micros, currency, description, reference_module, reference_id, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'unknown', $12) RETURNING *`,
          [place.subAccountId, place.accountId, id, account.id, input.recipient.name, input.recipient.email, input.amount.amountMicros, input.amount.currency, input.description, input.reference.module, input.reference.id, now],
        );
        if (!row) throw new Error('the payout vanished as it was made');
      }
      const before = row;
      const ask = row;
      const answer = await askProvider(() =>
        payout({
          providerAccountId: account.provider_account_id,
          recipient: { name: ask.recipient_name, email: ask.recipient_email },
          amountMicros: num(ask.amount_micros),
          currency: ask.currency,
          description: ask.description,
          idempotencyKey: payoutKey(ask.reference_id),
        }),
      );
      const next =
        answer.outcome === 'done'
          ? { status: answer.value.status, reason: null, ref: answer.value.id }
          : answer.outcome === 'declined'
            ? { status: 'failed' as const, reason: answer.refusal.message, ref: null }
            : { status: 'unknown' as const, reason: null, ref: null };
      const after = await one<PayoutRow>(
        db,
        `UPDATE payments.payouts SET status = $4, reason = $5, provider_payout_id = coalesce($6, provider_payout_id),
                settled_at = CASE WHEN $4 IN ('paid', 'failed') THEN $7::timestamptz ELSE settled_at END, version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
        [place.subAccountId, place.accountId, ask.id, next.status, next.reason, next.ref, now],
      );
      if (!after) throw new Error('the payout vanished as it was answered');
      context.activity.change({
        recordKind: 'payout',
        recordId: after.id,
        before: made ? null : snapshot(before),
        after: snapshot(after),
        versionBefore: made ? null : num(before.version),
        versionAfter: num(after.version),
      });
      return answerOf(after);
    },
  });
  const get = payTool({
    name: 'payments.payouts.get',
    title: 'Get a payout',
    description:
      "Reads one payout as it stands now: paid, failed with the provider's reason, pending (the provider is paying it, and its signed event settles it) or unknown (the provider has not answered yet), its amount, the Payment account it is paid from, the provider's payout id, and the module's own payout it pays (its reference).",
    input: z.object({ id: Id }),
    output: PayoutDetail,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const p = await one<PayoutRow>(dbOf(context), 'SELECT * FROM payments.payouts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, input.id]);
      if (!p) throw notFound();
      return {
        id: p.id,
        status: p.status,
        reason: p.reason,
        reference: { module: p.reference_module, id: p.reference_id },
        amount: { amountMicros: num(p.amount_micros), currency: p.currency },
        providerPayoutId: p.provider_payout_id,
        paymentAccountId: p.payment_account_id,
        createdAt: p.created_at.toISOString(),
        settledAt: p.settled_at?.toISOString() ?? null,
      };
    },
  });
  return [create, get];
}

export async function payoutSettled(context: ToolContext, place: Place, account: AccountRow, type: 'payout.paid' | 'payout.failed', data: Record<string, unknown>): Promise<boolean> {
  const providerId = typeof data['payoutId'] === 'string' ? data['payoutId'] : null;
  const key = typeof data['idempotencyKey'] === 'string' && data['idempotencyKey'].startsWith('payout:') ? data['idempotencyKey'].slice('payout:'.length) : null;
  if (providerId === null && key === null) return false;
  const paid = type === 'payout.paid';
  const reason = paid ? null : typeof data['reason'] === 'string' && data['reason'] !== '' ? data['reason'] : 'The payment provider could not make the payout.';
  const db = dbOf(context);
  const before = await one<PayoutRow>(
    db,
    `SELECT * FROM payments.payouts WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND status IN ('unknown', 'pending')
        AND (provider_payout_id = $4 OR ($5::text IS NOT NULL AND reference_id::text = $5)) FOR UPDATE`,
    [place.subAccountId, place.accountId, account.id, providerId, key],
  );
  if (!before) return false;
  const after = await one<PayoutRow>(
    db,
    `UPDATE payments.payouts SET status = $4, reason = $5, provider_payout_id = coalesce(provider_payout_id, $6), settled_at = statement_timestamp(), version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
    [place.subAccountId, place.accountId, before.id, paid ? 'paid' : 'failed', reason, providerId],
  );
  if (!after) return false;
  context.activity.change({ recordKind: 'payout', recordId: after.id, before: snapshot(before), after: snapshot(after), versionBefore: num(before.version), versionAfter: num(after.version) });
  context.activity.event({
    type: 'payments.payout.settled',
    schemaVersion: 1,
    subAccountId: place.subAccountId,
    recordKind: 'payout',
    recordId: after.id,
    data: { payoutId: after.id, reference: { module: after.reference_module, id: after.reference_id }, status: after.status, reason: after.reason },
  });
  return true;
}
