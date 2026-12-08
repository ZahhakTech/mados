// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { MOVED_SINCE, takeAgain, type Place } from '@mados/record-core';
import { DueEvent } from '@mados/engine';
import { fixPage, kept, type AnyTool, type ToolContext } from '@mados/tools';
import { type Deps, GAVE_WAY, STAFF_AND_VISITORS, SEND_MESSAGE, accountOf, dbOf, retakeUnder, notFound, num, one, pageLinks, payTool, placeOf, providerOf, recordsNamed, rows, takeReferenced, toPayer } from '../common.ts';
import { askRefundAgain, lockProviderKey, providerWord, receipt, refundWord, settleCharge, settleRefund, tookPayment } from '../ledger.ts';
import { format } from '../money.ts';
import { IDEMPOTENCY_WINDOW_MS } from '../providers.ts';
import { type ModuleCharge, type Reported, REPORT_TOOLS, reportPaid, reportTakes } from '../references.ts';
import { BankCheck, Checkout, EXAMPLE_ID, Id, Payment, z } from '../schemas.ts';
import { type PaymentRow, type RefundRow, paymentOut, paymentRow, subscriptionCharge, unanswered } from '../store.ts';
import { checkoutOut, checkoutRow, checkoutSettled, reportedCheckout, seen } from './sales.ts';
import { subscriptionPaymentSettled, tryRunner } from './subscriptions.ts';

async function settleRecords(context: ToolContext, place: Place, paymentIds: readonly string[], also: readonly (string | null | undefined)[]): Promise<{ records: Set<string>; changes: Set<string> }> {
  const db = dbOf(context);
  const found = await rows<{ checkout_id: string | null; subscription_id: string | null; invoice_id: string | null }>(
    db,
    'SELECT checkout_id, subscription_id, invoice_id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])',
    [place.subAccountId, place.accountId, [...new Set(paymentIds)]],
  );
  const ids = (pick: (r: (typeof found)[number]) => string | null) => [...new Set(found.flatMap((r) => (pick(r) === null ? [] : [pick(r) as string])))];
  const checkouts = ids((r) => r.checkout_id);
  const records = new Set<string>([
    ...(await recordsNamed(db, place, 'payment', paymentIds)),
    ...(await recordsNamed(db, place, 'checkout', checkouts)),
    ...(await recordsNamed(db, place, 'subscription', ids((r) => r.subscription_id))),
    ...(await recordsNamed(db, place, 'invoice', ids((r) => r.invoice_id))),
    ...also.filter((id): id is string => typeof id === 'string' && id !== ''),
  ]);
  const reported: Reported[] = [];
  for (const checkoutId of checkouts) {
    const checkout = await reportedCheckout(db, place, { checkoutId });
    if (checkout) reported.push(checkout);
  }
  const named = await reportTakes(context, reported);
  for (const id of named.records) records.add(id);
  return { records, changes: new Set(named.changes) };
}

export async function takeForSettle(context: ToolContext, place: Place, read: () => Promise<{ paymentIds: readonly string[]; also?: readonly (string | null | undefined)[] }>): Promise<void> {
  const db = dbOf(context);
  await takeAgain(db, GAVE_WAY, async () => {
    const asked = await read();
    const first = await settleRecords(context, place, asked.paymentIds, asked.also ?? []);
    await takeReferenced(context, place, [...first.records], [...first.changes]);
    const again = await read();
    const now = await settleRecords(context, place, again.paymentIds, again.also ?? []);
    return [...now.records].every((id) => first.records.has(id)) && [...now.changes].every((id) => first.changes.has(id)) ? true : MOVED_SINCE;
  });
}

export async function settlePayment(
  context: ToolContext,
  deps: Deps,
  place: Place,
  payment: PaymentRow,
  providerPaymentId: string | null,
  succeeded: boolean,
  reason: string | null,
): Promise<PaymentRow | null> {
  const db = dbOf(context);
  if (payment.status !== 'processing') return null;
  const settled = await settleCharge(context, place, payment, providerPaymentId, succeeded ? 'succeeded' : 'failed', succeeded ? null : (reason ?? 'The payment failed.'));
  if (settled.checkout_id) {
    if (succeeded) {
      const checkout = await one<{ id: string; items: { quantity: number; charge?: ModuleCharge }[]; reference: { kind: string; id: string } | null; orderId: string | null }>(
        db,
        'SELECT id, items, reference, order_id AS "orderId" FROM payments.checkouts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND payment_id = $4',
        [place.subAccountId, place.accountId, settled.checkout_id, settled.id],
      );
      if (checkout) await reportPaid(context, deps, place, checkout, settled);
    }
    await checkoutSettled(context, deps, place, settled, succeeded ? 'succeeded' : 'failed', reason);
  }
  await subscriptionPaymentSettled(context, deps, place, settled, succeeded ? 'succeeded' : 'failed');
  if (succeeded && settled.checkout_id === null && !subscriptionCharge(settled) && !settled.duplicate) {
    await receipt(context, db, place, { kind: 'payment', id: settled.id }, settled.contact_id, 'your payment', num(settled.amount_micros), settled.currency);
  }
  return settled;
}

export async function settleFromProvider(context: ToolContext, deps: Deps, place: Place, payment: PaymentRow): Promise<{ payment: PaymentRow; check: { url: string } | null }> {
  const db = dbOf(context);
  if (payment.status !== 'processing' || payment.payment_account_id === null || payment.provider_key === null) return { payment, check: null };
  const account = await accountOf(db, context.tenant, payment.payment_account_id);
  if (!account) return { payment, check: null };
  await lockProviderKey(db, account.id, payment.provider_key);
  const now = await paymentRow(db, place, payment.id, { lock: true });
  if (!now || now.status !== 'processing') return { payment: now ?? payment, check: null };
  const found = await providerWord(providerOf(deps, account.provider), account, now).catch(() => null);
  if (found === null || found.status === 'processing') return { payment: now, check: null };
  if (found.status === 'action_required') return { payment: now, check: found.check };
  const settled = await settlePayment(context, deps, place, now, found.id, found.status === 'succeeded', found.status === 'failed' ? found.reason : null);
  return { payment: settled ?? now, check: null };
}

export const LOOK_TOOL = 'payments.charges.look';
const LOOK_BATCH = 50;
const NEVER_RECEIVED_MS = 60 * 60_000;
const CHECK_WAIT_MS = 24 * 3_600_000;
const ON_ITS_WAY_MS = 14 * 24 * 3_600_000;

function attention(context: ToolContext, place: Place, payment: PaymentRow, message: string): void {
  context.activity.event({ type: 'payments.needs-attention', schemaVersion: 1, subAccountId: place.subAccountId, data: { paymentId: payment.id, message } });
}

async function lookAt(context: ToolContext, deps: Deps, place: Place, seen: PaymentRow, pendingMs: number, gapMs: number): Promise<void> {
  const db = dbOf(context);
  if (seen.payment_account_id === null || seen.provider_key === null) return;
  const account = await accountOf(db, context.tenant, seen.payment_account_id);
  if (!account) return;
  await lockProviderKey(db, account.id, seen.provider_key);
  const payment = await paymentRow(db, place, seen.id, { lock: true });
  if (!payment || payment.status !== 'processing') return;
  const provider = providerOf(deps, account.provider);
  const crossed = (limit: number) => pendingMs >= limit && pendingMs < limit + gapMs;
  const amount = format(num(payment.amount_micros), payment.currency);
  const runner = await tryRunner(db, place, payment);
  if (!provider.findCharge) {
    if (runner !== 'timers' && unanswered(payment) && crossed(IDEMPOTENCY_WINDOW_MS)) attention(context, place, payment, `The payment provider never said whether a payment of ${amount} went through, and it cannot be asked: check it in the Payment account.`);
    return;
  }
  const found = await providerWord(provider, account, payment, 'key').catch(() => undefined);
  if (found === undefined) return;
  if (found === null) {
    if (runner !== 'timers' && pendingMs >= NEVER_RECEIVED_MS) await settlePayment(context, deps, place, payment, null, false, 'The payment provider never received this payment, so nothing was taken.');
    return;
  }
  if (found.status === 'succeeded' || found.status === 'failed') {
    await settlePayment(context, deps, place, payment, found.id, found.status === 'succeeded', found.status === 'failed' ? found.reason : null);
    return;
  }
  const now = payment.provider_payment_id === null ? await settleCharge(context, place, payment, found.id, 'processing', null) : payment;
  if (found.status === 'action_required') {
    if (runner === 'timers' || (runner !== 'none' && pendingMs < CHECK_WAIT_MS) || !provider.cancelCharge) return;
    const off = await provider.cancelCharge({ providerAccountId: account.provider_account_id, paymentId: found.id }).catch(() => null);
    if (off?.status === 'succeeded' || off?.status === 'failed') {
      await settlePayment(context, deps, place, now, off.id, off.status === 'succeeded', off.status === 'failed' ? 'Your bank asked you to confirm this payment, and it was not confirmed in time.' : null);
    }
    return;
  }
  if (crossed(ON_ITS_WAY_MS)) attention(context, place, now, `A payment of ${amount} is still on its way at the payment provider after two weeks: check it in the Payment account.`);
}

export const REFUND_LOOK_TOOL = 'payments.refunds.look';

function refundAttention(context: ToolContext, place: Place, payment: PaymentRow, refunded: RefundRow, title: string, detail: string): void {
  context.activity.event({
    type: 'payments.needs-attention',
    schemaVersion: 1,
    subAccountId: place.subAccountId,
    data: {
      paymentId: payment.id,
      refundId: refunded.id,
      message: detail,
      attention: {
        key: `refund-unknown:${refunded.id}`,
        kind: 'refund-unknown',
        title,
        detail,
        about: { kind: 'payment', id: payment.id },
        fix: { label: 'Open payment settings', tool: null, input: null, url: fixPage(place.subAccountId, 'settings/payment-accounts') },
        deadline: null,
        right: { module: 'payments', action: 'refund' },
      },
    },
  });
}

async function lookAtRefund(context: ToolContext, deps: Deps, place: Place, seen: RefundRow, pendingMs: number, beforeMs: number | null): Promise<void> {
  const db = dbOf(context);
  if (seen.payment_account_id === null || seen.provider_key === null) return;
  const account = await tookPayment(db, place, seen.payment_account_id);
  if (!account) return;
  await lockProviderKey(db, account.id, seen.provider_key);
  const payment = await paymentRow(db, place, seen.payment_id, { lock: true });
  if (!payment) return;
  const refunded = await one<RefundRow>(
    db,
    "SELECT * FROM payments.refunds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'pending' AND deleted_at IS NULL FOR UPDATE",
    [place.subAccountId, place.accountId, seen.id],
  );
  if (!refunded) return;
  const provider = deps.providers.get(account.provider);
  const age = Math.max(pendingMs, context.now() - refunded.created_at.getTime());
  const before = beforeMs === null ? null : age - (pendingMs - beforeMs);
  const firstPast = (limit: number) => age >= limit && (before === null || before < limit);
  const amount = format(num(refunded.amount_micros), refunded.currency);
  const found = provider === undefined ? null : await refundWord(provider, account, payment, refunded).catch(() => null);
  if (found !== null && found.status !== 'pending') {
    await settleRefund(context, place, payment, refunded, found.status, found.id, found.status === 'failed' ? 'The payment provider could not make the refund.' : null);
    return;
  }
  if (found !== null) {
    await settleRefund(context, place, payment, refunded, 'pending', found.id, null);
    if (firstPast(ON_ITS_WAY_MS)) {
      refundAttention(context, place, payment, refunded, `A refund of ${amount} is still on its way`, `A refund of ${amount} is still on its way at the payment provider after two weeks: check it in the Payment account.`);
    }
    return;
  }
  if (provider !== undefined && age < IDEMPOTENCY_WINDOW_MS) {
    await askRefundAgain(context, provider, place, account, payment, refunded);
    return;
  }
  if (firstPast(IDEMPOTENCY_WINDOW_MS)) {
    refundAttention(
      context,
      place,
      payment,
      refunded,
      `A refund of ${amount} has no answer from the payment provider`,
      `The payment provider never said whether it made a refund of ${amount}, and it cannot be asked again now without the risk of refunding twice: check in the Payment account whether it was made. Until the provider says, the amount stays held off the payment.`,
    );
  }
}

export function checkTools(deps: Deps): AnyTool[] {
  const look = payTool({
    name: LOOK_TOOL,
    title: 'Look again at pending charges',
    description: `For the platform's timers only: looks again, ${LOOK_BATCH} a run, at this Sub-account's charges kept pending whose provider has not said how they ended: settles each on the provider's word as its signed event would (what it paid for following once), marks one the provider never received failed (its checkout's order lets go of what it took), calls off a payment whose payer never passed their bank's check in a day, and shows staff in Needs attention one still unknown when the provider's key window ends.`,
    input: DueEvent,
    output: z.object({ looked: z.number().int().nonnegative() }),
    tables: ['payments.payments', 'payments.checkouts', 'payments.orders', 'payments.invoices', 'payments.variants', 'payments.coupons', 'payments.gift_cards', 'payments.subscriptions', 'payments.refunds', 'payments.card_links'],
    actionClass: 'compensatable',
    action: 'edit',
    principals: ['system'],
    settles: true,
    platformCalls: [SEND_MESSAGE],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: 'payments.charges-look', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(_input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const due = await rows<PaymentRow & { pending_ms: string; gap_ms: string }>(
        db,
        `SELECT p.*, (extract(epoch FROM now() - l.first_seen) * 1000)::bigint::text AS pending_ms, (extract(epoch FROM l.next_at - now()) * 1000)::bigint::text AS gap_ms
           FROM payments.payments p JOIN payments.charge_looks l ON l.sub_account_id = p.sub_account_id AND l.account_id = p.account_id AND l.payment_id = p.id
          WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.status = 'processing' AND p.provider_key IS NOT NULL AND p.deleted_at IS NULL
            AND l.raised_at > now() - interval '10 minutes'
          ORDER BY l.first_seen LIMIT ${LOOK_BATCH}`,
        [place.subAccountId, place.accountId],
      );
      if (due.length > 0) await takeForSettle(context, place, () => Promise.resolve({ paymentIds: due.map((p) => p.id) }));
      for (const payment of due) await lookAt(context, deps, place, payment, Number(payment.pending_ms), Math.max(Number(payment.gap_ms), 60_000));
      const out = { looked: due.length };
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const refundLook = payTool({
    name: REFUND_LOOK_TOOL,
    title: 'Look again at pending refunds',
    description: `For the platform's timers only: looks again, ${LOOK_BATCH} a run, at this Sub-account's refunds kept pending whose provider has not said how they ended: reads each by the key it was asked under and settles it on the provider's word as its signed event would (a failed one gives its amount back to the payment); one the provider holds none of is asked again under the same key with the same request while the provider keeps that key, so it answers the refund it made or makes it once; past that, staff see it in Needs attention once.`,
    input: DueEvent,
    output: z.object({ looked: z.number().int().nonnegative() }),
    tables: ['payments.refunds', 'payments.payments', 'payments.invoices'],
    actionClass: 'compensatable',
    action: 'edit',
    principals: ['system'],
    settles: true,
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c', type: 'payments.refunds-look', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(_input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const due = await rows<RefundRow & { pending_ms: string; before_ms: string | null }>(
        db,
        `SELECT r.*, (extract(epoch FROM now() - l.first_seen) * 1000)::bigint::text AS pending_ms, (extract(epoch FROM l.pending_before) * 1000)::bigint::text AS before_ms
           FROM payments.refunds r JOIN payments.refund_looks l ON l.sub_account_id = r.sub_account_id AND l.account_id = r.account_id AND l.refund_id = r.id
          WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.status = 'pending' AND r.provider_key IS NOT NULL AND r.deleted_at IS NULL
            AND l.raised_at > now() - interval '10 minutes'
          ORDER BY l.first_seen LIMIT ${LOOK_BATCH}`,
        [place.subAccountId, place.accountId],
      );
      if (due.length > 0) await takeForSettle(context, place, () => Promise.resolve({ paymentIds: due.map((r) => r.payment_id) }));
      for (const refunded of due) await lookAtRefund(context, deps, place, refunded, Number(refunded.pending_ms), refunded.before_ms === null ? null : Number(refunded.before_ms));
      const out = { looked: due.length };
      return context.activity.recorded ? out : kept(context, out);
    },
  });


  const checked = payTool({
    name: 'payments.checkout-pages.checked',
    visitor: { token: (input) => ({ kind: 'payments.checkout', value: input.checkoutId }), mayCall: [...REPORT_TOOLS] },
    title: "Finish a checkout's bank check",
    description:
      "After the payer's own bank check (3D Secure) on a checkout's pay page, which payments.checkouts.complete answered (checks), or that an upsell bought there answered (payments.upsells.accept's payment check; paymentId names that payment): asks the payment provider how the payment stands now and settles it as the provider's signed event would. Paid, its order is paid and its receipt goes; failed, the checkout fails, its order gives back what it took, and it can be paid again with another card (a failed upsell ends its own order and subscription, the checkout stands); still waiting, it answers the check again. The page's own word never settles it, only the provider's.",
    input: z.object({ checkoutId: Id, paymentId: Id.optional() }),
    output: z.object({ checkout: Checkout, payment: Payment.nullable(), check: BankCheck.nullable() }),
    tables: ['payments.checkouts', 'payments.orders', 'payments.payments', 'payments.variants', 'payments.gift_cards', 'payments.coupons', 'payments.subscriptions', 'payments.refunds', 'payments.card_links'],
    actionClass: 'compensatable',
    action: 'create',
    includes: [SEND_MESSAGE, ...REPORT_TOOLS],
    principals: STAFF_AND_VISITORS,
    examples: [{ checkoutId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const peek = await checkoutRow(db, place, input.checkoutId);
      if (!peek) throw notFound();
      const row = await retakeUnder(
        context,
        place,
        'checkout',
        input.checkoutId,
        () => checkoutRow(db, place, input.checkoutId, true),
        async () => {
          const named = await reportTakes(context, [peek]);
          return { also: named.records, changes: named.changes };
        },
      );
      if (!row) throw notFound();
      if (context.tenant.principal.kind !== 'visitor' && row.contact_id !== null && !(await seen(context, place, [row.contact_id])).has(row.contact_id)) throw notFound();
      const paymentId = input.paymentId ?? row.payment_id;
      const payment = paymentId === null ? null : await paymentRow(db, place, paymentId);
      if (input.paymentId !== undefined && payment?.checkout_id !== row.id) throw notFound();
      const now = payment === null ? null : await settleFromProvider(context, deps, place, payment);
      const after = await checkoutRow(db, place, row.id);
      if (!after) throw notFound();
      const out = {
        checkout: await checkoutOut(db, deps, place, after, context.now(), await pageLinks(deps, place)),
        payment: now === null ? null : paymentOut(now.payment),
        check: now?.check ?? null,
      };
      return context.activity.recorded ? out : kept(context, out);
    },
  });
  return [toPayer(checked), look, refundLook];
}
