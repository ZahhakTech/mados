// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findProviderConnection } from '@mados/db';
import { fixPage, hmacIngress, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { JsonObject } from '@mados/outbox';
import type { Place } from '@mados/record-core';
import type { ClientBase, Pool } from 'pg';
import { type AccountRow, type Deps, dbOf, logRow, notFound, num, one, payTool, recordsNamed, rows, snap } from '../common.ts';
import { applyToInvoice, keyedPayment, lockProviderKey, providerUnknown, record, recordRefund, refund, settleRefund } from '../ledger.ts';
import { feeInRefund } from '../processing-fees.ts';
import { format } from '../money.ts';
import { cardSaved } from './card-links.ts';
import { settlePayment, takeForSettle } from './checks.ts';
import { payoutSettled } from './payouts.ts';
import { providerSubscriptionEvent } from './subscriptions.ts';
import { askProvider, parseEvent, requirementWords, type ProviderEvent } from '../providers.ts';
import { Id, z } from '../schemas.ts';
import { type InvoiceRow, type PaymentRow, type RefundRow, dueOf, invoiceRow } from '../store.ts';

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) ? v : 0);

const Input = z.object({
  provider: z.string().min(1),
  paymentAccountId: z.union([Id, z.literal('platform')]),
  payload: z.string().min(2),
  signature: z.string().min(1),
});

export function connectionRef(input: { paymentAccountId: string; payload: string }): string | null {
  if (input.paymentAccountId !== 'platform') return input.paymentAccountId;
  const event = parseEvent(input.payload);
  const accountId = event ? str(event.data['accountId']) : null;
  return accountId ? `platform:${accountId}` : null;
}

export async function eventPaymentAccount(migrator: Pool, provider: string, providerAccountId: string): Promise<string | null> {
  const { rows } = await migrator.query<{ id: string }>(
    'SELECT id::text FROM payments.accounts WHERE provider = $1 AND provider_account_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1',
    [provider, providerAccountId],
  );
  return rows[0]?.id ?? null;
}

function providerAccountOf(payload: string, event: ProviderEvent): string | null {
  let top: unknown;
  try {
    top = (JSON.parse(payload) as Record<string, unknown>)['account'];
  } catch {
    top = null;
  }
  return str(top) ?? str(event.data['account']);
}

export function eventTools(deps: Deps, pools: { app: Pool }): AnyTool[] {
  const receive = payTool({
    name: 'payments.events.receive',
    title: 'Receive a payment provider event',
    description:
      'Takes an event the payment provider posts (an account ready, a payment or refund settled or failed, a dispute, a renewal, a card saved through a link), trusted only through its signature over the raw body with the secret of the Payment account it names. Each event applies once; a second delivery changes nothing. paymentAccountId is the Payment account the event is signed for, or "platform" for our own payment account.',
    input: Input,
    output: z.object({ eventId: z.string(), type: z.string(), applied: z.boolean() }),
    scope: 'either',
    tables: ['payments.events', 'payments.accounts', 'payments.payments', 'payments.refunds', 'payments.invoices', 'payments.subscriptions', 'payments.checkouts', 'payments.orders', 'payments.variants', 'payments.coupons', 'payments.gift_cards', 'payments.cards', 'payments.card_links', 'plan_subscriptions', 'plan_payments'],
    actionClass: 'compensatable',
    action: 'create',
    principals: ['provider'],
    ingress: hmacIngress<z.output<typeof Input>, { eventId: string; type: string; applied: boolean }>({
      find: (provider, ref) => findProviderConnection(pools.app, provider, ref),
      connection: (input) => {
        const ref = connectionRef(input);
        return ref === null ? null : { provider: input.provider, ref };
      },
      accepts: (provider) => deps.providers.has(provider),
      signed: (input) => input.payload,
      signature: (input) => input.signature,
      eventId: (signed) => parseEvent(signed)?.id ?? null,
      replayed: (saved) => ({ ...saved, applied: false }),
      afterRegionLoss: () => 'refetch',
    }),
    examples: [{ provider: 'fake', paymentAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', payload: '{"id":"evt_1","type":"account.updated","data":{"ready":true}}', signature: '00' }],
    async handler(input, context) {
      const db = dbOf(context);
      const tenant = context.tenant;
      const provider = deps.providers.get(input.provider);
      const event = parseEvent(input.payload);
      if (!provider || !event) throw notFound();
      let account: AccountRow | null = null;
      if (input.paymentAccountId !== 'platform') {
        account =
          (await one<AccountRow>(db, 'SELECT * FROM payments.accounts WHERE account_id = $1 AND id = $2 AND provider = $3 AND deleted_at IS NULL FOR UPDATE', [
            tenant.accountId,
            input.paymentAccountId,
            provider.id,
          ])) ?? null;
        if (!account) throw notFound();
        const own = providerAccountOf(input.payload, event);
        if (own !== null && own !== account.provider_account_id) {
          throw new ToolError({ code: 'unauthenticated', message: 'This event is for another account at the provider, not the Payment account it names.' });
        }
      }
      const claimed = await one<{ event_id: string }>(
        db,
        `INSERT INTO payments.events (account_id, payment_account, event_id, sub_account_id, provider, type, applied, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, false, clock_timestamp()) ON CONFLICT DO NOTHING RETURNING event_id`,
        [tenant.accountId, input.paymentAccountId, event.id, account?.sub_account_id ?? null, provider.id, event.type],
      );
      let applied = false;
      const failed: string[] = [];
      const handOff = async (part: string, work: () => Promise<boolean>): Promise<boolean> => {
        try {
          return await work();
        } catch (error) {
          if (!(error instanceof ToolError) || PASSES.has(error.body.code)) throw error;
          failed.push(`${part}: ${error.body.message}`);
          return false;
        }
      };
      if (claimed) {
        const walletCharge = event.type === 'payment.succeeded' && event.data['walletTopUp'] === true;
        applied = account && !walletCharge ? await apply(context, deps, account, event) : false;
        if (input.paymentAccountId === 'platform' || walletCharge || event.type.startsWith('dispute.') || event.type.startsWith('refund.')) {
          applied = (await handOff('the Wallet', () => toWallet(context, provider.id, input.paymentAccountId, event))) || applied;
        }
        if (input.paymentAccountId === 'platform' && event.type === 'refund.succeeded') {
          applied = (await handOff('billing', () => toBilling(context, provider.id, event))) || applied;
        }
        if (applied) {
          await db.query('UPDATE payments.events SET applied = true WHERE account_id = $1 AND payment_account = $2 AND event_id = $3', [tenant.accountId, input.paymentAccountId, event.id]);
        }
      }
      context.activity.event({
        type: 'payments.provider-event',
        schemaVersion: 1,
        ...(account?.sub_account_id ? { subAccountId: account.sub_account_id } : {}),
        data: {
          provider: provider.id,
          paymentAccountId: input.paymentAccountId,
          eventId: event.id,
          eventType: event.type,
          applied,
          replay: !claimed,
          event: JSON.parse(input.payload) as never,
          ...(failed.length === 0
            ? {}
            : {
                attention: {
                  key: `payments-event:${provider.id}:${event.id}`,
                  kind: 'payments-event',
                  title: `A ${event.type} event from your payment provider could not be applied`,
                  detail: `It was received once and kept; nothing more was done with it. ${failed.join(' ')} Its id at the provider is ${event.id}.`,
                  about: input.paymentAccountId === 'platform' ? null : { kind: 'payment-account', id: input.paymentAccountId },
                  fix: {
                    label: 'Open payment settings',
                    tool: null,
                    input: null,
                    url: input.paymentAccountId === 'platform' ? fixPage(null, 'settings/billing') : fixPage(account?.sub_account_id ?? null, 'settings/payment-accounts'),
                  },
                  right: { module: 'payments', action: 'manage-settings' },
                  forAccount: true,
                },
              }),
        },
      });
      return { eventId: event.id, type: event.type, applied };
    },
  });
  return [receive];
}

const PASSES: ReadonlySet<string> = new Set(['operation_in_progress', 'quota_exceeded']);

async function toWallet(context: ToolContext, provider: string, paymentAccountId: string, event: ProviderEvent): Promise<boolean> {
  const result = await context.tools.call('wallet.provider-events.apply', { provider, paymentAccountId, eventId: event.id, type: event.type, data: event.data });
  if (result.ok) return (result.data as { applied: boolean }).applied;
  if (result.error.code === 'unknown_tool') return false;
  throw new ToolError(result.error);
}

async function toBilling(context: ToolContext, provider: string, event: ProviderEvent): Promise<boolean> {
  const result = await context.tools.call('billing.provider-events.apply', { provider, eventId: event.id, type: event.type, data: event.data });
  if (result.ok) return (result.data as { applied: boolean }).applied;
  if (result.error.code === 'unknown_tool') return false;
  throw new ToolError(result.error);
}

async function toClientPlans(context: ToolContext, deps: Deps, account: AccountRow, event: ProviderEvent): Promise<boolean> {
  const result = await context.tools.call('client-plans.provider-events.apply', { provider: account.provider, paymentAccountId: account.id, eventId: event.id, type: event.type, data: event.data });
  if (!result.ok) {
    if (result.error.code === 'unknown_tool') return false;
    throw new ToolError(result.error);
  }
  const answer = result.data as { applied: boolean; refund?: { reason: string } | null };
  if (event.type !== 'payment.succeeded' || !answer.refund) return answer.applied;
  await returnPayment(context, deps, account, event, answer.refund.reason);
  return true;
}

async function returnPayment(context: ToolContext, deps: Deps, account: AccountRow, event: ProviderEvent, reason: string, sale = false): Promise<void> {
  const provider = deps.providers.get(account.provider);
  if (!provider) return;
  const data = event.data;
  const subscriptionId = str(data['subscriptionId']);
  const checkoutId = str(data['checkoutId']);
  const reference = subscriptionId !== null ? { kind: 'subscription' as const, id: subscriptionId } : checkoutId !== null ? { kind: 'checkout' as const, id: checkoutId } : null;
  const paymentId = str(data['paymentId']);
  const amountMicros = int(data['amountMicros']);
  const currency = str(data['currency']) ?? 'USD';
  const refused: string[] = [];
  if (reference !== null && provider.subscriptions) {
    const providerSubscriptionId = str(data['providerSubscriptionId']);
    const ended = await askProvider(() => provider.subscriptions?.end({ providerAccountId: account.provider_account_id, reference, atPeriodEnd: false, providerSubscriptionId }) ?? Promise.resolve());
    if (ended.outcome === 'unknown') throw providerUnknown(ended.error);
    if (ended.outcome === 'declined') refused.push(`The provider did not stop the subscription: ${ended.refusal.message}`);
  }
  if (paymentId !== null && amountMicros > 0) {
    const refunded = await askProvider(() => provider.refund({ providerAccountId: account.provider_account_id, paymentId, amountMicros, idempotencyKey: `returned:${paymentId}` }));
    if (refunded.outcome === 'unknown') throw providerUnknown(refunded.error);
    if (refunded.outcome === 'declined') refused.push(`The provider refused the refund: ${refunded.refusal.message}`);
  }
  if (refused.length === 0) return;
  context.activity.event({
    type: 'payments.refund-failed',
    schemaVersion: 1,
    data: {
      paymentAccountId: account.id,
      providerPaymentId: paymentId,
      attention: {
        key: `refund-failed:${account.id}:${paymentId ?? event.id}`,
        kind: 'refund-failed',
        title: `A payment of ${format(amountMicros, currency)} was taken for ${sale ? 'a sale that had already failed' : 'a subscription that has ended'}`,
        detail: `${reason} ${refused.join(' ')} ${sale ? 'Refund' : 'Stop it and refund'} the payment in the payment provider's own dashboard.`,
        about: { kind: 'payment-account', id: account.id },
        deadline: null,
        right: { module: 'payments', action: 'refund' },
      },
    },
  });
}

async function apply(context: ToolContext, deps: Deps, account: AccountRow, event: ProviderEvent): Promise<boolean> {
  const db = dbOf(context);
  const data = event.data;
  const accountPlace = { subAccountId: account.sub_account_id, accountId: account.account_id };
  if (event.type === 'account.updated') {
    const ready = data['ready'] === true;
    const requirements = Array.isArray(data['requirements']) ? data['requirements'].filter((r): r is string => typeof r === 'string') : [];
    const losses = data['lossesCarriedBy'] === 'provider' || data['lossesCarriedBy'] === 'platform' ? data['lossesCarriedBy'] : null;
    const why = typeof data['disabledReason'] === 'string' ? data['disabledReason'] : '';
    const stopped = !ready && requirements.length === 0 && why !== '' && !why.startsWith('requirements.') && !why.startsWith('action_required.');
    if (account.status === 'disconnected') return false;
    const before = await snap(db, 'payment-account', accountPlace, account.id);
    await db.query('SELECT payments.account_status_set($1, $2, $3, $4)', [account.id, ready, requirements, losses]);
    await logRow(context, 'payment-account', accountPlace, account.id, before);
    if (!ready && requirements.length) {
      context.activity.event({
        type: 'payments.needs-attention',
        schemaVersion: 1,
        ...(account.sub_account_id ? { subAccountId: account.sub_account_id } : {}),
        data: { paymentAccountId: account.id, message: `The payment provider still needs: ${requirementWords(requirements)}. Finish its setup from Payments.` },
      });
    } else if (stopped) {
      context.activity.event({
        type: 'payments.needs-attention',
        schemaVersion: 1,
        ...(account.sub_account_id ? { subAccountId: account.sub_account_id } : {}),
        data: { paymentAccountId: account.id, message: `The payment provider stopped card payments on this account (${why}). Its own dashboard says what it needs; payments start again once it allows them.` },
      });
    } else {
      context.activity.event({
        type: 'payments.account.updated',
        schemaVersion: 1,
        ...(account.sub_account_id ? { subAccountId: account.sub_account_id } : {}),
        data: { paymentAccountId: account.id, ready, attentionResolved: `payments:payment-account:${account.id}` },
      });
    }
    return true;
  }
  if (account.sub_account_id === null && event.type === 'payment.succeeded') {
    const paymentId = str(data['paymentId']);
    const sale = paymentId
      ? ((
          await one<{ s: { id: string; before: JsonObject & { counterparty_account_id: string; reference: string }; version: number } | null }>(db, 'SELECT payments.account_sale_paid($1, $2, $3, $4, $5) AS s', [
            account.id,
            account.provider,
            paymentId,
            String(int(data['amountMicros'])),
            str(data['currency']),
          ])
        )?.s ?? null)
      : null;
    if (sale) {
      await logRow(context, 'account-sale', accountPlace, sale.id, { value: sale.before, version: Number(sale.version) });
      context.activity.event({
        type: 'payments.account-sale.paid',
        schemaVersion: 1,
        data: { saleId: sale.id, buyerAccountId: sale.before.counterparty_account_id, reference: sale.before.reference, providerPaymentId: paymentId },
      });
      return true;
    }
    if (paymentId && (await deps.saleChargeFailed({ sellerAccountId: account.account_id, paymentAccountId: account.id, providerPaymentId: paymentId }))) {
      await returnPayment(context, deps, account, event, 'The payment for a sale to another Account went through after it had failed, so nothing was sold for it.', true);
      return true;
    }
  }
  if (account.sub_account_id === null && event.type === 'payment.failed') {
    const paymentId = str(data['paymentId']);
    const sale = paymentId
      ? ((await one<{ s: { id: string; before: JsonObject; version: number } | null }>(db, 'SELECT payments.account_sale_failed($1, $2, $3) AS s', [account.id, account.provider, paymentId]))?.s ?? null)
      : null;
    if (sale) {
      await logRow(context, 'account-sale', accountPlace, sale.id, { value: sale.before, version: Number(sale.version) });
      return true;
    }
  }
  if (account.sub_account_id === null) return toClientPlans(context, deps, account, event);
  const place: Place = { subAccountId: account.sub_account_id, accountId: account.account_id };
  const paymentId = str(data['paymentId']);
  const key = str(data['idempotencyKey']);
  const settles = /^(payment|refund|card|dispute|subscription)\./.test(event.type);
  if (settles) await takeForSettle(context, place, () => eventNames(db, place, account, event, paymentId, key));
  if (key !== null && (event.type.startsWith('payment.') || event.type.startsWith('refund.'))) {
    await lockProviderKey(db, account.id, key);
    if (settles) await takeForSettle(context, place, () => eventNames(db, place, account, event, paymentId, key));
  }
  const payment = paymentId
    ? ((await one<PaymentRow>(
        db,
        'SELECT * FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND provider_payment_id = $4 AND deleted_at IS NULL FOR UPDATE',
        [place.subAccountId, place.accountId, account.id, paymentId],
      )) ?? null)
    : null;

  switch (event.type) {
    case 'card.saved':
      return cardSaved(context, deps, account, place, event);
    case 'payment.succeeded':
    case 'payment.failed': {
      const kept = event.type === 'payment.succeeded' && data['savedCard'] !== null && typeof data['savedCard'] === 'object' && !Array.isArray(data['savedCard']) ? (data['savedCard'] as Record<string, unknown>) : null;
      const cardKept = kept === null ? false : await cardSaved(context, deps, account, place, { ...event, data: kept });
      return (await paymentSettled(context, deps, account, place, payment ?? (key === null ? null : await keyedPayment(db, place, account.id, key)), paymentId, key, event.type === 'payment.succeeded', data)) || cardKept;
    }
    case 'refund.succeeded':
    case 'refund.failed':
      return refundSettled(context, deps, place, account, payment, event.type === 'refund.succeeded', data);
    case 'dispute.created':
    case 'dispute.won':
    case 'dispute.lost':
      if (!payment) return false;
      await db.query('SELECT payments.payment_dispute_set($1, $2, $3, $4)', [payment.id, event.type.slice('dispute.'.length), typeof data['amountMicros'] === 'number' ? int(data['amountMicros']) : null, str(data['disputeId']) ?? '']);
      context.activity.event({
        type: 'payments.dispute',
        schemaVersion: 1,
        subAccountId: place.subAccountId,
        recordKind: 'payment',
        recordId: payment.id,
        data: { paymentId: payment.id, providerPaymentId: payment.provider_payment_id, stage: event.type, amountMicros: int(data['amountMicros']), feeMicros: int(data['feeMicros']) },
      });
      return true;
    case 'payout.paid':
    case 'payout.failed':
      return payoutSettled(context, place, account, event.type, data);
    case 'subscription.renewed':
    case 'subscription.updated':
      return subscriptionEvent(context, place, account, event.type, data);
    default:
      return false;
  }
}

async function eventNames(
  db: ClientBase,
  place: Place,
  account: AccountRow,
  event: ProviderEvent,
  paymentId: string | null,
  key: string | null,
): Promise<{ paymentIds: string[]; also: string[] }> {
  const data = event.data;
  const args = [place.subAccountId, place.accountId, account.id];
  const byId = paymentId === null ? undefined : await one<{ id: string }>(db, 'SELECT id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND provider_payment_id = $4 AND deleted_at IS NULL', [...args, paymentId]);
  const byKey = byId !== undefined || key === null ? undefined : await one<{ id: string }>(db, 'SELECT id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND provider_key = $4 AND deleted_at IS NULL', [...args, key]);
  const kept = data['savedCard'] !== null && typeof data['savedCard'] === 'object' && !Array.isArray(data['savedCard']) ? (data['savedCard'] as Record<string, unknown>) : null;
  const setupId = event.type === 'card.saved' ? str(data['setupId']) : kept === null ? null : str(kept['setupId']);
  const link = setupId === null ? undefined : await one<{ contact_id: string; subscription_id: string | null }>(db, 'SELECT contact_id, subscription_id FROM payments.card_links WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND provider_setup_id = $4 AND deleted_at IS NULL', [...args, setupId]);
  const subscriptions = [link?.subscription_id ?? null, event.type.startsWith('subscription.') ? str(data['subscriptionId']) : null].filter((id): id is string => id !== null && UUID.test(id));
  return {
    paymentIds: [byId?.id, byKey?.id].filter((id): id is string => id !== undefined),
    also: [...(link === undefined ? [] : [link.contact_id]), ...(await recordsNamed(db, place, 'subscription', subscriptions))],
  };
}

async function paymentSettled(
  context: ToolContext,
  deps: Deps,
  account: AccountRow,
  place: Place,
  payment: PaymentRow | null,
  paymentId: string | null,
  key: string | null,
  succeeded: boolean,
  data: Record<string, unknown>,
): Promise<boolean> {
  const db = dbOf(context);
  const reason = succeeded ? null : (str(data['reason']) ?? 'The payment failed.');
  const givenUp = payment !== null && payment.status === 'failed' && succeeded;
  if (payment && !givenUp) return (await settlePayment(context, deps, place, payment, paymentId, succeeded, reason)) !== null;
  if (!succeeded) return false;
  const invoiceId = str(data['invoiceId']);
  const amount = int(data['amountMicros']);
  const currency = str(data['currency']) ?? 'USD';
  if (!paymentId || amount <= 0 || (!givenUp && invoiceId === null && key === null)) return false;
  if (givenUp) {
    const recorded = await one<{ id: string }>(db, 'SELECT id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND provider_payment_id = $4 AND id <> $5', [
      place.subAccountId,
      place.accountId,
      account.id,
      paymentId,
      payment.id,
    ]);
    if (recorded) return false;
    if (payment.provider_payment_id === paymentId) {
      const before = await snap(db, 'payment', place, payment.id);
      await db.query('UPDATE payments.payments SET provider_payment_id = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, payment.id]);
      await logRow(context, 'payment', place, payment.id, before);
    }
  }
  const invoice: InvoiceRow | null = invoiceId === null ? null : await invoiceRow(db, place, invoiceId, { lock: true });
  if (invoiceId !== null && (!invoice || invoice.payment_account_id !== account.id)) return false;
  const owes = invoice !== null && invoice.state !== 'void' && dueOf(invoice) >= amount;
  const row = await record(context, {
    place,
    providerPaymentId: paymentId,
    providerKey: givenUp ? null : key,
    paymentAccountId: account.id,
    amountMicros: amount,
    currency,
    method: 'card',
    status: 'succeeded',
    contactId: invoice?.contact_id ?? (givenUp ? payment.contact_id : null),
    invoiceId: owes ? invoice.id : null,
    orderId: null,
    subscriptionId: null,
    checkoutId: null,
    note: owes
      ? null
      : invoice
        ? `A second charge for invoice ${invoice.number}, already paid; refunded at once.`
        : givenUp
          ? 'A charge the provider took after it was given up (never received, or called off); refunded at once.'
          : 'A charge the provider took for a call that ended before it was recorded; refunded at once.',
    duplicate: !owes,
  });
  if (owes) {
    await applyToInvoice(context, place, invoice.id, { paid: amount });
    return true;
  }
  await refund(context, deps, place, row, amount, invoice ? 'A second charge for an invoice already paid.' : givenUp ? 'A charge taken after it was given up.' : 'A charge nothing here recorded.');
  return true;
}

const notYet = (why: string): ToolError => new ToolError({ code: 'operation_in_progress', message: `${why} Send the event again later.`, retryAfterSeconds: 300 });

async function answerLost(context: ToolContext, place: Place, account: AccountRow, amount: number): Promise<boolean> {
  const found = await one<{ id: string }>(
    dbOf(context),
    `SELECT id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND status = 'processing' AND provider_payment_id IS NULL
        AND provider_key IS NOT NULL AND amount_micros >= $4 AND created_at > $5 AND deleted_at IS NULL LIMIT 1`,
    [place.subAccountId, place.accountId, account.id, Math.max(amount, 0), new Date(context.now() - 24 * 3_600_000)],
  );
  return found !== undefined;
}

async function refundSettled(
  context: ToolContext,
  deps: Deps,
  place: Place,
  account: AccountRow,
  payment: PaymentRow | null,
  succeeded: boolean,
  data: Record<string, unknown>,
): Promise<boolean> {
  const db = dbOf(context);
  const refundId = str(data['refundId']);
  const amount = int(data['amountMicros']);
  const key = str(data['idempotencyKey']);
  if (!payment) {
    if (await answerLost(context, place, account, amount)) throw notYet('The payment this refund is for is not known by its provider id yet.');
    return false;
  }
  const where = 'sub_account_id = $1 AND account_id = $2 AND payment_id = $3 AND deleted_at IS NULL';
  const args = [place.subAccountId, place.accountId, payment.id];
  const known =
    (refundId === null ? null : await one<RefundRow>(db, `SELECT * FROM payments.refunds WHERE ${where} AND (provider_refund_id = $4 OR id::text = $4) FOR UPDATE`, [...args, refundId])) ??
    (key === null ? null : await one<RefundRow>(db, `SELECT * FROM payments.refunds WHERE ${where} AND payment_account_id = $4 AND provider_key = $5 FOR UPDATE`, [...args, account.id, key])) ??
    (amount <= 0 || refundId !== null || key !== null
      ? null
      : await one<RefundRow>(
          db,
          `SELECT * FROM payments.refunds WHERE ${where} AND status = 'pending' AND provider_refund_id IS NULL AND provider_key IS NOT NULL AND amount_micros = $4 ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
          [...args, amount],
        )) ??
    (refundId === null || key !== null ? null : await pendingRefundMadeAs(db, deps, place, account, payment, refundId)) ??
    null;
  if (known) return settleRefund(context, place, payment, known, succeeded ? 'succeeded' : 'failed', refundId, str(data['reason']));
  if (!succeeded || amount <= 0) return false;
  if (num(payment.refunded_micros) + amount > num(payment.amount_micros)) {
    const pending = await one<{ id: string }>(db, `SELECT id FROM payments.refunds WHERE ${where} AND status = 'pending' LIMIT 1`, args);
    if (pending) throw notYet('A refund of this payment is still waiting for the provider\'s word.');
    return false;
  }
  await recordRefund(context, place, payment, { providerRefundId: refundId, paymentAccountId: account.id, amountMicros: amount, feeMicros: feeInRefund(payment, amount), status: 'succeeded', reason: 'Refunded at the provider.', providerKey: null });
  return true;
}

async function pendingRefundMadeAs(db: ClientBase, deps: Deps, place: Place, account: AccountRow, payment: PaymentRow, refundId: string): Promise<RefundRow | null> {
  const provider = deps.providers.get(account.provider);
  if (!provider?.findRefund || payment.provider_payment_id === null) return null;
  const pending = await rows<RefundRow>(
    db,
    `SELECT * FROM payments.refunds WHERE sub_account_id = $1 AND account_id = $2 AND payment_id = $3 AND payment_account_id = $4 AND deleted_at IS NULL
        AND status = 'pending' AND provider_refund_id IS NULL AND provider_key IS NOT NULL ORDER BY created_at, id LIMIT 20`,
    [place.subAccountId, place.accountId, payment.id, account.id],
  );
  for (const row of pending) {
    if (row.provider_key === null) continue;
    const found = await provider.findRefund({ providerAccountId: account.provider_account_id, paymentId: payment.provider_payment_id, idempotencyKey: row.provider_key });
    if (found?.id !== refundId) continue;
    return (await one<RefundRow>(db, `SELECT * FROM payments.refunds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'pending' AND provider_refund_id IS NULL FOR UPDATE`, [place.subAccountId, place.accountId, row.id])) ?? null;
  }
  return null;
}

async function subscriptionEvent(context: ToolContext, place: Place, account: AccountRow, type: string, data: Record<string, unknown>): Promise<boolean> {
  return providerSubscriptionEvent(context, place, account.id, type, data);
}
