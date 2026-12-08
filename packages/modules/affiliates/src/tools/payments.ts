// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { MOVED_SINCE, dbOf, kept, placeOf, recordTool, rows, takeAgain, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { earn, reverse, takeCredited, type Sale } from '../earn.ts';
import { MODULE, takeReferenced } from '../store.ts';
import { commissionReversed, commissionSaved, loadCommissions } from './commissions.ts';

const SUCCEEDED = 'payments.payment.succeeded';
const REFUNDED = 'payments.refund.made';
const DISPUTED = 'payments.dispute';
const PAYMENT_GET = 'payments.payments.get';

const MOVING = "This payment's customer or the affiliate it credits kept changing (a Contact merge); nothing was earned or taken back. The job is tried again.";

const Payment = z.object({
  id: z.string(),
  contactId: z.string().nullable(),
  amount: z.object({ amountMicros: z.number().int(), currency: z.string() }),
  refunded: z.object({ amountMicros: z.number().int(), currency: z.string() }),
  productIds: z.array(z.string()),
  couponCode: z.string().nullable(),
  paidAt: z.string().nullable(),
  dispute: z.object({ stage: z.enum(['created', 'won', 'lost']), lost: z.boolean() }).nullable(),
});
type Payment = z.output<typeof Payment>;

async function readPayment(context: ToolContext, id: string): Promise<Payment | null> {
  const read = await context.tools.call(PAYMENT_GET, { id });
  if (read.ok) return Payment.parse(read.data);
  if (read.error.code === 'not_found') return null;
  throw new ToolError(read.error);
}

async function hasCommissions(db: ClientBase, place: Place, paymentId: string): Promise<boolean> {
  const found = await rows<{ id: string }>(db, 'SELECT id FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND payment_id = $3 LIMIT 1', [place.subAccountId, place.accountId, paymentId]);
  return found.length > 0;
}

function saleOf(payment: Payment): Sale | null {
  if (payment.paidAt === null || payment.amount.amountMicros <= 0) return null;
  return {
    key: `payment:${payment.id}`,
    kind: 'sale',
    paymentId: payment.id,
    customerContactId: payment.contactId,
    saleMicros: payment.amount.amountMicros,
    currency: payment.amount.currency,
    productIds: payment.productIds,
    couponCode: payment.couponCode,
    at: new Date(payment.paidAt),
    description: null,
  };
}

export function paymentTools(): AnyTool[] {
  const apply = recordTool({
    name: 'affiliates.payments.apply',
    title: 'Apply a payment to affiliate commissions',
    description:
      "The platform's own job on each payment that succeeded, refund and dispute: credits the affiliate who referred the customer (or whose coupon they used) with their commission once, and takes back each commission's share of what the payment lost to refunds or a lost dispute.",
    input: EventJobInput,
    output: z.object({ earned: z.number().int(), reversed: z.number().int() }),
    tables: ['affiliate_commissions', 'affiliate_referrals'],
    actionClass: 'irreversible',
    undo: { none: 'A commission is money owed; a refund or a lost dispute corrects it, never undo.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'edit' },
    onEvents: [SUCCEEDED, REFUNDED, DISPUTED],
    platformCalls: [PAYMENT_GET],
    examples: [{ eventId: '00000000-0000-7000-8000-000000000000', type: SUCCEEDED, recordKind: 'payment', recordId: '00000000-0000-7000-8000-000000000000' }],
    handler: async (input, context) => {
      const recordId = input.recordId;
      if (recordId === null) return kept(context, { earned: 0, reversed: 0 });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const firstCredit = input.type === SUCCEEDED;
      const taken = await takeAgain(db, MOVING, async () => {
        const seen = await readPayment(context, recordId);
        if (seen === null) return null;
        await takeReferenced(db, place, { contacts: seen.contactId === null ? [] : [seen.contactId] });
        const payment = await readPayment(context, recordId);
        if (payment === null || payment.contactId !== seen.contactId) return MOVED_SINCE;
        if (!firstCredit || (await hasCommissions(db, place, payment.id))) return { payment, sale: null, credited: null };
        const sale = saleOf(payment);
        const credited = sale === null ? null : await takeCredited(db, place, sale);
        if (credited === MOVED_SINCE) return MOVED_SINCE;
        if (credited !== null && (await hasCommissions(db, place, payment.id))) return MOVED_SINCE;
        return { payment, sale, credited };
      });
      if (taken === null) return kept(context, { earned: 0, reversed: 0 });
      const { payment, sale, credited } = taken;
      let earned = 0;
      if (sale !== null && credited !== null) {
        const made = await earn(db, place, sale, credited);
        const saved = await loadCommissions(db, place, made.filter((e) => e.made).map((e) => e.id));
        for (const c of saved) commissionSaved(context, c, null);
        earned = saved.length;
      }
      const lost = Math.min(payment.amount.amountMicros, payment.refunded.amountMicros + (payment.dispute?.lost === true ? payment.amount.amountMicros : 0));
      let reversed = 0;
      if (lost > 0) {
        const ofPayment = await rows<{ id: string }>(db, 'SELECT id FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND payment_id = $3 ORDER BY id FOR UPDATE', [place.subAccountId, place.accountId, payment.id]);
        const before = new Map((await loadCommissions(db, place, ofPayment.map((r) => r.id))).map((c) => [c.id, c]));
        const changedOnes = await reverse(db, place, payment.id, lost, new Date(context.now()));
        const after = await loadCommissions(db, place, changedOnes.map((c) => c.id));
        const at = new Date(context.now());
        for (const c of after) {
          const was = before.get(c.id) ?? null;
          commissionSaved(context, c, was);
          if (was !== null) commissionReversed(context, c, was, at);
        }
        reversed = after.length;
      }
      const answer = { earned, reversed };
      return earned === 0 && reversed === 0 ? kept(context, answer) : answer;
    },
  });
  return [apply];
}
