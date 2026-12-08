// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { DueEvent } from '@mados/engine';
import { ToolError, fixPage, kept, uuidv7, type AnyTool } from '@mados/tools';
import { type Deps, accountOf, canTakePayments, dbOf, invalid, lockUnder, logRow, maskedGiftCode, notFound, num, one, payTool, placeOf, providerOf, rows, salesAccount, SEND_MESSAGE, snap, takeReferenced } from '../common.ts';
import { charge, disputesOf, lostToDispute, receipt, refund, refundableMicros } from '../ledger.ts';
import { format, isWholeMinor } from '../money.ts';
import { ProviderRefusal } from '../providers.ts';
import { EXAMPLE_ID, GiftCard, Id, Instant, Money, MoneyInput, Payment, Refund, SavedCard, usd, z } from '../schemas.ts';
import { type CardRow, type RefundRow, cardOut, cardRow, contactCardRow, paymentOut, paymentRow, refundOut } from '../store.ts';
import { visibleContactOrMissing } from './invoices.ts';

export const DETACH_TOOL = 'payments.cards.detach-erased';
const DETACH_BATCH = 50;
const DETACH_GIVEN_UP = "The payment provider did not answer for 7 days when asked to remove a saved card of an erased Contact. Remove that customer's card in the Payment account.";

export interface GiftCardRow {
  id: string;
  code: string;
  initial_micros: string;
  balance_micros: string;
  currency: string;
  contact_id: string | null;
}

const giftOut = (g: GiftCardRow) => ({
  id: g.id,
  code: g.code,
  initial: { amountMicros: num(g.initial_micros), currency: g.currency },
  balance: { amountMicros: num(g.balance_micros), currency: g.currency },
  contactId: g.contact_id,
});

export const giftListed = (g: GiftCardRow) => {
  const { code, ...rest } = giftOut(g);
  return { ...rest, last4: code.slice(-4) };
};

const giftMasked = (g: GiftCardRow) => ({ ...giftOut(g), code: maskedGiftCode(g.code) });

const PaymentDetail = z.object({
  id: Id,
  contactId: Id.nullable(),
  amount: Money,
  fee: Money,
  refunded: Money,
  refundable: Money,
  tip: Money,
  feeRefunded: Money,
  status: z.enum(['processing', 'succeeded', 'failed']),
  productIds: z.array(Id),
  subscriptionId: Id.nullable(),
  invoiceId: Id.nullable(),
  orderId: Id.nullable(),
  couponCode: z.string().nullable(),
  paidAt: Instant.nullable(),
  paymentAccountId: Id.nullable(),
  dispute: z.object({ stage: z.enum(['created', 'won', 'lost']), lost: z.boolean() }).nullable(),
});

const CARD_CHARGE = 'Card charge';

const capped = (amount: { amountMicros: number; currency: string } | undefined, description: string) => ({
  amountMicros: amount?.amountMicros ?? 0,
  currency: amount?.currency ?? 'USD',
  description,
});

export function moneyTools(deps: Deps): AnyTool[] {
  const refundCreate = payTool({
    name: 'payments.refunds.create',
    title: 'Refund a payment',
    description:
      "Refunds a payment in full or in part on the Payment account that took it, whatever the default is now. With no amount, everything left. A payment that carried a processing fee gives back the fee's share of the amount on top (the fee times the amount over what it paid besides the fee, rounded half up; the refund that leaves nothing gives back the rest), so the amount is of what it paid besides the fee. A refund cannot be undone; the customer gets a receipt.",
    input: z.object({ paymentId: Id, amount: MoneyInput.optional(), reason: z.string().optional() }),
    output: z.object({ refund: Refund, payment: Payment }),
    tables: ['payments.refunds', 'payments.payments', 'payments.invoices', 'payments.gift_cards'],
    actionClass: 'compensatable',
    action: 'refund',
    includes: [SEND_MESSAGE],
    spends: { estimate: (input) => capped(input.amount, 'Money refunded'), named: (input) => input.amount !== undefined },
    examples: [{ paymentId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const payment = await lockUnder(context, place, 'payment', input.paymentId, () => paymentRow(db, place, input.paymentId, { lock: true }));
      if (!payment) throw notFound();
      if (payment.contact_id) await visibleContactOrMissing(context, place, payment.contact_id, 'contact', { erased: true });
      if (payment.status !== 'succeeded') throw invalid('paymentId', `This payment is ${payment.status}, so there is nothing to refund yet.`);
      const lost = await lostToDispute(db, place, payment.id);
      const left = refundableMicros(payment, lost);
      const amount = input.amount?.amountMicros ?? left;
      if (input.amount && input.amount.currency !== payment.currency) throw invalid('amount', `This payment is in ${payment.currency}.`);
      if (amount <= 0 || !isWholeMinor(amount, payment.currency)) {
        throw invalid('amount', left === 0 ? (lost > 0 ? 'This payment was disputed and lost: the bank already returned it to the payer, so nothing is left to refund.' : 'This payment is refunded in full already.') : 'Refund a positive amount in whole minor units, such as cents.');
      }
      if (amount > left) throw invalid('amount', `That is more than is left to refund: ${format(left, payment.currency)}.`);
      const done = await refund(context, deps, place, payment, amount, input.reason ?? null);
      await receipt(context, db, place, { kind: 'refund', id: done.refundId }, payment.contact_id, 'your refund', done.amountMicros, payment.currency);
      const row = await one<RefundRow>(db, 'SELECT * FROM payments.refunds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, done.refundId]);
      if (!row) throw notFound();
      return { refund: refundOut(row), payment: paymentOut(done.payment) };
    },
  });

  const cardSave = payTool({
    name: 'payments.cards.save',
    title: 'Save a card',
    description: "Saves a Contact's card from a token of the provider's hosted fields, never a card number, with the wording of their agreement to future charges and its time.",
    input: z.object({ contactId: Id, card: z.string().min(1), agreement: z.string().min(1) }),
    output: SavedCard,
    tables: ['payments.cards'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ contactId: EXAMPLE_ID, card: 'tok_fake_visa', agreement: 'I agree to future charges.' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await takeReferenced(context, place, [input.contactId]);
      await visibleContactOrMissing(context, place, input.contactId, 'contact');
      const account = await salesAccount(db, place);
      if (!account) throw invalid('card', 'No Payment account of this Sub-account can take payments yet, so no card can be saved.');
      let details;
      try {
        details = await providerOf(deps, account.provider).saveCard({ providerAccountId: account.provider_account_id, card: input.card });
      } catch (error) {
        if (error instanceof ProviderRefusal) throw invalid('card', `The provider refused the card: ${error.message}`);
        throw error;
      }
      if (details.status !== 'saved') throw invalid('card', "The card's bank asks its holder to confirm it with them first, which cannot be done here: send them a link to save it (payments.card-links.create), which shows their bank's check.");
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.cards (sub_account_id, account_id, id, contact_id, payment_account_id, provider_token, brand, last4, exp_month, exp_year, agreement_text, agreement_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, clock_timestamp(), clock_timestamp())`,
        [place.subAccountId, place.accountId, id, input.contactId, account.id, details.token, details.brand, details.last4, details.expMonth, details.expYear, input.agreement],
      );
      await logRow(context, 'saved-card', place, id, null);
      const row = await cardRow(db, place, id);
      if (!row) throw notFound();
      return cardOut(row);
    },
  });

  const cardCharge = payTool({
    name: 'payments.cards.charge',
    title: 'Charge a saved card',
    description: "Charges a Contact's saved card an amount they agreed to, on the Payment account that holds the card: the card named (paymentMethodId), or the Contact's newest saved card (contactId), as a workflow's charge step does. The description is optional (\"Card charge\" when left out). An agent above its Grant's money cap waits for a person.",
    input: z.object({ paymentMethodId: Id.optional(), contactId: Id.optional(), amount: MoneyInput, description: z.string().trim().min(1).optional() }),
    output: Payment,
    tables: ['payments.payments'],
    actionClass: 'compensatable',
    action: 'edit',
    includes: [SEND_MESSAGE],
    spends: { estimate: (input) => capped(input.amount, input.description ?? CARD_CHARGE), named: () => true },
    examples: [{ paymentMethodId: EXAMPLE_ID, amount: usd(25), description: 'Agreed monthly service' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.paymentMethodId === undefined && input.contactId === undefined) throw invalid('paymentMethodId', 'Name the saved card, or the Contact whose saved card to charge.');
      const cardId = input.paymentMethodId;
      if (cardId === undefined) await takeReferenced(context, place, [input.contactId]);
      if (input.paymentMethodId === undefined && input.contactId !== undefined) await visibleContactOrMissing(context, place, input.contactId, 'contact');
      const card = cardId !== undefined ? await lockUnder(context, place, 'saved-card', cardId, () => cardRow(db, place, cardId)) : await contactCardRow(db, place, input.contactId ?? '');
      if (!card && input.paymentMethodId === undefined) throw invalid('contactId', 'The Contact has no saved payment method.');
      if (!card) throw notFound();
      await visibleContactOrMissing(context, place, card.contact_id, 'contact');
      if (card.removed_at !== null) throw invalid('paymentMethodId', 'That card was removed.');
      if (input.amount.amountMicros <= 0 || !isWholeMinor(input.amount.amountMicros, input.amount.currency)) throw invalid('amount', 'Charge a positive amount in whole minor units, such as cents.');
      const account = await accountOf(db, context.tenant, card.payment_account_id);
      if (!account || !canTakePayments(account)) throw invalid('paymentMethodId', 'The Payment account holding that card cannot take payments.');
      const payment = await charge(context, deps, {
        place,
        account,
        amountMicros: input.amount.amountMicros,
        currency: input.amount.currency,
        method: 'card',
        savedToken: card.provider_token,
        contactId: card.contact_id,
        customer: card.contact_id,
        description: input.description ?? CARD_CHARGE,
        path: 'paymentMethodId',
      });
      if (payment.status === 'succeeded') await receipt(context, db, place, { kind: 'payment', id: payment.id }, card.contact_id, input.description ?? CARD_CHARGE, input.amount.amountMicros, input.amount.currency);
      return paymentOut(payment);
    },
  });

  const cardRemove = payTool({
    name: 'payments.cards.remove',
    title: 'Remove a saved card',
    description: 'Removes a saved card, so nothing more is charged on it.',
    input: z.object({ id: Id }),
    output: SavedCard,
    tables: ['payments.cards'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const card = await lockUnder(context, place, 'saved-card', input.id, () =>
        one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [place.subAccountId, place.accountId, input.id]),
      );
      if (!card) throw notFound();
      await visibleContactOrMissing(context, place, card.contact_id, 'contact');
      if (card.removed_at !== null) return kept(context, cardOut(card));
      const before = await snap(db, 'saved-card', place, card.id);
      await db.query('UPDATE payments.cards SET removed_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        card.id,
      ]);
      await logRow(context, 'saved-card', place, card.id, before);
      const row = await cardRow(db, place, card.id);
      if (!row) throw notFound();
      return cardOut(row);
    },
  });

  const giftIssue = payTool({
    name: 'payments.gift-cards.issue',
    title: 'Issue a gift card',
    description: 'Issues a gift card for an amount, to a Contact or an email address, with a code to pay with at checkout or at the counter.',
    input: z.object({ amount: MoneyInput, contactId: Id.optional(), email: z.string().optional() }),
    output: GiftCard,
    tables: ['payments.gift_cards'],
    actionClass: 'compensatable',
    action: 'create',
    shownOnce: ['code'],
    examples: [{ amount: usd(50) }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.amount.amountMicros <= 0) throw invalid('amount', 'A gift card holds more than nothing.');
      if (!isWholeMinor(input.amount.amountMicros, input.amount.currency)) throw invalid('amount', 'A gift card holds whole minor units, such as cents.');
      await takeReferenced(context, place, [input.contactId]);
      if (input.contactId) await visibleContactOrMissing(context, place, input.contactId, 'contact');
      const id = uuidv7();
      const code = `GIFT-${randomBytes(6).toString('hex').toUpperCase().match(/.{4}/g)?.join('-') ?? ''}`;
      await db.query(
        `INSERT INTO payments.gift_cards (sub_account_id, account_id, id, code, initial_micros, balance_micros, currency, contact_id, email, created_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, clock_timestamp())`,
        [place.subAccountId, place.accountId, id, code, input.amount.amountMicros, input.amount.currency, input.contactId ?? null, input.email ?? null],
      );
      await logRow(context, 'gift-card', place, id, null);
      const row = await one<GiftCardRow>(db, 'SELECT * FROM payments.gift_cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      if (!row) throw notFound();
      return giftOut(row);
    },
  });

  const giftRedeem = payTool({
    name: 'payments.gift-cards.redeem',
    title: 'Redeem a gift card',
    description: 'Takes an amount off a gift card at the counter. The balance never goes below zero.',
    input: z.object({ code: z.string(), amount: MoneyInput, orderId: Id.optional() }),
    output: GiftCard,
    tables: ['payments.gift_cards'],
    actionClass: 'compensatable',
    action: 'edit',
    examples: [{ code: 'GIFT-0000-0000-0000', amount: usd(10) }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const byCode = (lock: string) =>
        one<GiftCardRow>(db, `SELECT * FROM payments.gift_cards WHERE sub_account_id = $1 AND account_id = $2 AND code = $3 AND deleted_at IS NULL${lock}`, [place.subAccountId, place.accountId, input.code]);
      const seen = await byCode('');
      if (!seen) throw notFound();
      const card = await lockUnder(context, place, 'gift-card', seen.id, () => byCode(' FOR UPDATE'));
      if (!card) throw notFound();
      if (card.contact_id !== null) await visibleContactOrMissing(context, place, card.contact_id, 'contact', { erased: true });
      const balance = num(card.balance_micros);
      if (input.amount.currency !== card.currency) throw invalid('amount', `This gift card is in ${card.currency}.`);
      if (input.amount.amountMicros <= 0 || !isWholeMinor(input.amount.amountMicros, card.currency)) throw invalid('amount', 'Redeem a positive amount in whole minor units, such as cents.');
      if (input.amount.amountMicros > balance) throw invalid('amount', `That is more than is left on the card: ${format(balance, card.currency)}.`);
      const before = await snap(db, 'gift-card', place, card.id);
      await db.query('UPDATE payments.gift_cards SET balance_micros = balance_micros - $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        card.id,
        input.amount.amountMicros,
      ]);
      await logRow(context, 'gift-card', place, card.id, before);
      const row = await one<GiftCardRow>(db, 'SELECT * FROM payments.gift_cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, card.id]);
      if (!row) throw notFound();
      return giftMasked(row);
    },
  });

  const paymentGet = payTool({
    name: 'payments.payments.get',
    title: 'Get a payment',
    description:
      'Reads one payment from the payments ledger as it stands now: its Contact, amount and what is refunded, its status, the products it paid for, its subscription, invoice and order, the coupon used, when it was paid, its Payment account, and its dispute as the provider last said. id is the payment\'s, or a refund\'s (then it answers the payment that refund was made on). A Role limited to assigned Records reads only its Contacts\' payments.',
    input: z.object({ id: Id }),
    output: PaymentDetail,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const refunded = await one<{ payment_id: string }>(
        db,
        'SELECT payment_id FROM payments.refunds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
        [place.subAccountId, place.accountId, input.id],
      );
      const payment = await paymentRow(db, place, refunded?.payment_id ?? input.id);
      if (!payment) throw notFound();
      if (payment.contact_id) await visibleContactOrMissing(context, place, payment.contact_id, 'contact', { erased: true });
      const about = await one<{ product_ids: string[]; coupon_code: string | null; stage: 'created' | 'won' | 'lost' | null }>(
        db,
        `SELECT coalesce((SELECT array_agg(DISTINCT x.pid ORDER BY x.pid) FROM (
                    SELECT nullif(l->>'productId', '')::uuid AS pid FROM payments.orders o, jsonb_array_elements(o.lines) l
                     WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.id = $3
                    UNION ALL
                    SELECT nullif(l->>'productId', '')::uuid FROM payments.invoices i, jsonb_array_elements(i.lines) l
                     WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.id = $4
                    UNION ALL
                    SELECT pr.product_id FROM payments.subscriptions s
                      JOIN payments.prices pr ON pr.sub_account_id = s.sub_account_id AND pr.account_id = s.account_id AND pr.id = s.price_id
                     WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.id = $5) x WHERE x.pid IS NOT NULL), '{}') AS product_ids,
                coalesce((SELECT o.coupon_code FROM payments.orders o WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.id = $3),
                         (SELECT c.coupon_code FROM payments.checkouts c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.id = $6),
                         (SELECT s.coupon_code FROM payments.subscriptions s WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.id = $5)) AS coupon_code,
                (SELECT x.stage FROM (${disputesOf('$1', '$2', '$7')}) x) AS stage`,
        [place.subAccountId, place.accountId, payment.order_id, payment.invoice_id, payment.subscription_id, payment.checkout_id, payment.id],
      );
      const out = paymentOut(payment);
      return {
        id: out.id,
        contactId: out.contactId,
        amount: out.amount,
        fee: { amountMicros: num(payment.fee_micros), currency: payment.currency },
        refunded: { amountMicros: num(payment.refunded_micros), currency: payment.currency },
        refundable: { amountMicros: refundableMicros(payment, await lostToDispute(db, place, payment.id)), currency: payment.currency },
        tip: { amountMicros: num(payment.tip_micros), currency: payment.currency },
        feeRefunded: { amountMicros: num(payment.fee_refunded_micros), currency: payment.currency },
        status: out.status,
        productIds: about?.product_ids ?? [],
        subscriptionId: out.subscriptionId,
        invoiceId: out.invoiceId,
        orderId: out.orderId,
        couponCode: about?.coupon_code ?? null,
        paidAt: payment.status === 'succeeded' ? out.createdAt : null,
        paymentAccountId: out.paymentAccountId,
        dispute: about?.stage ? { stage: about.stage, lost: about.stage === 'lost' } : null,
      };
    },
  });

  const cardDetach = payTool({
    name: DETACH_TOOL,
    title: "Remove erased Contacts' cards at the provider",
    description: `For the platform's timers only: asks the payment provider to remove each saved card of an erased Contact of this Sub-account (${DETACH_BATCH} a run), so the provider keeps no card for it, and clears the card's token held for that. A provider that no longer knows the card has nothing left to remove. One with no answer is asked again later; after 7 days of none its token is cleared all the same and Needs attention says to remove the card in the Payment account.`,
    input: DueEvent,
    output: z.object({ removed: z.number().int().nonnegative(), waiting: z.number().int().nonnegative() }),
    tables: ['payments.cards'],
    actionClass: 'irreversible',
    undo: { none: 'A card removed at the provider cannot be put back; the Contact it was saved for is erased.' },
    action: 'edit',
    principals: ['system'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: 'payments.cards-detach', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(_input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const due = await rows<{ id: string; payment_account_id: string; detach_token: string; given_up: boolean }>(
        db,
        `SELECT id, payment_account_id, detach_token, detach_queued_at < now() - interval '7 days' AS given_up FROM payments.cards
          WHERE sub_account_id = $1 AND account_id = $2 AND detach_token IS NOT NULL AND detach_next_at <= now()
          ORDER BY detach_next_at, id LIMIT ${DETACH_BATCH} FOR UPDATE SKIP LOCKED`,
        [place.subAccountId, place.accountId],
      );
      if (due.length === 0) return kept(context, { removed: 0, waiting: 0 });
      const clear = (id: string) =>
        db.query('UPDATE payments.cards SET detach_token = NULL, detach_queued_at = NULL, detach_next_at = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      let removed = 0;
      let waiting = 0;
      let gaveUp = false;
      for (const card of due) {
        const account = await one<{ provider: string; provider_account_id: string }>(db, 'SELECT provider, provider_account_id FROM payments.accounts WHERE account_id = $1 AND id = $2', [place.accountId, card.payment_account_id]);
        const provider = account ? deps.providers.get(account.provider) : undefined;
        if (!account || !provider?.detachCard) {
          await clear(card.id);
          removed++;
          continue;
        }
        try {
          await provider.detachCard({ providerAccountId: account.provider_account_id, card: card.detach_token });
          await clear(card.id);
          removed++;
        } catch (error) {
          if (error instanceof ProviderRefusal) {
            await clear(card.id);
            removed++;
          } else if (card.given_up) {
            await clear(card.id);
            gaveUp = true;
            context.activity.event({
              type: 'payments.needs-attention',
              schemaVersion: 1,
              subAccountId: place.subAccountId,
              data: {
                cardId: card.id,
                message: DETACH_GIVEN_UP,
                attention: {
                  key: `card-not-removed:${card.id}`,
                  kind: 'card-not-removed',
                  title: "An erased Contact's saved card is still at the payment provider",
                  detail: DETACH_GIVEN_UP,
                  about: { kind: 'payment-account', id: card.payment_account_id },
                  fix: { label: 'Open payment settings', tool: null, input: null, url: fixPage(place.subAccountId, 'settings/payment-accounts') },
                  deadline: null,
                  right: { module: 'payments', action: 'manage-settings' },
                },
              },
            });
          } else {
            await db.query(
              'UPDATE payments.cards SET detach_tries = detach_tries + 1, detach_next_at = now() + payments.charge_look_gap(now() - detach_queued_at) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
              [place.subAccountId, place.accountId, card.id],
            );
            waiting++;
          }
        }
      }
      const out = { removed, waiting };
      return gaveUp ? out : kept(context, out);
    },
  });

  return [refundCreate, cardSave, cardCharge, cardRemove, cardDetach, giftIssue, giftRedeem, paymentGet];
}

export { ToolError };
