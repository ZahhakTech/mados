// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { OWNER, usd } from '../_support/money.ts';
import { P, oneTime, paymentAccount, product, visitor } from '../_support/payments.ts';
import { done, entries, rest, withRole } from '../_support/steps.ts';

let made = 0;
const stamp = () => `${Date.now().toString(36)}${++made}`;

async function issued(h: Harness, expect: Expect): Promise<{ id: string; code: string }> {
  const card = await done(expect, rest(h, OWNER), P.GiftCardIssue, { amount: usd(50), email: `gift.${stamp()}@example.com` }, 'the Owner issuing a 50 USD gift card');
  expect.ok(card.code.length > 4, 'the issue answers the full code');
  return card;
}

const masked = (code: string) => `•••• ${code.slice(-4)}`;

const checks: AttackChecks = {
  'a Role that may only view Payments lists each gift card by its last 4 characters, never its code': async ({ h, expect }) => {
    const card = await issued(h, expect);
    const listed = await withRole(h, 'Kim', { rights: { payments: ['view'] } }, async () => rest(h, 'Kim').call('payments.gift-cards.list', {}));
    const text = JSON.stringify(listed);
    expect.ok(!text.includes(card.code), `Kim's list holds no spendable code: ${text.slice(0, 300)}`);
    const row = listed.ok ? (listed.data as { giftCards: { id: string; last4?: string; code?: string }[] }).giftCards.find((g) => g.id === card.id) : undefined;
    expect.ok(row !== undefined, `the card is listed: ${text.slice(0, 300)}`);
    expect.equal(row?.last4, card.code.slice(-4), 'by its last 4 characters');
    expect.ok(row !== undefined && !('code' in row), 'with no code field');
  },

  'a redemption answers the code masked, and no Activity log line about the card holds its code': async ({ h, expect }) => {
    const card = await issued(h, expect);
    const redeemed = await rest(h, OWNER).call('payments.gift-cards.redeem', { code: card.code, amount: usd(5) });
    const text = JSON.stringify(redeemed);
    expect.ok(!text.includes(card.code), `the redemption's answer holds no code: ${text.slice(0, 300)}`);
    expect.equal(redeemed.ok ? (redeemed.data as { code: string }).code : text, masked(card.code), 'it answers the code masked');
    const lines = await entries(h, card.id);
    expect.ok(lines.length > 0, 'the issue and the redemption are logged');
    expect.ok(!JSON.stringify(lines).includes(card.code), `no Activity log line holds the code: ${JSON.stringify(lines).slice(0, 400)}`);
  },

  "a payment by gift card notes the card by its last 4 characters, in the checkout's answer and a refund's": async ({ h, expect }) => {
    const card = await issued(h, expect);
    await paymentAccount(h, expect);
    const p = await product(h, expect, { name: `Tote bag ${stamp()}`, oneTime: usd(40), monthly: null });
    const checkout = await done(expect, visitor(h), P.CheckoutCreate, { items: [{ priceId: oneTime(p).id, quantity: 1 }], customer: { email: `buyer.${stamp()}@example.com` } }, 'a checkout of 40 USD');
    const paid = await done(expect, visitor(h), P.CheckoutComplete, { id: checkout.id, giftCardCode: card.code }, 'paying it with the gift card');
    expect.ok(!JSON.stringify(paid).includes(card.code), 'the answer holds no code');
    expect.equal(paid.payment?.note, `Gift card ${masked(card.code)}`, 'the payment notes the card by its last 4');
    const refunded = await rest(h, OWNER).call('payments.refunds.create', { paymentId: paid.payment?.id ?? '', amount: usd(1) });
    const text = JSON.stringify(refunded);
    expect.ok(!text.includes(card.code), `a refund's answer holds no code: ${text.slice(0, 300)}`);
    if (refunded.ok) expect.equal((refunded.data as { payment: { note: string | null } }).payment.note, `Gift card ${masked(card.code)}`, "the refund's payment notes the card by its last 4");
  },
};

export default checks;
