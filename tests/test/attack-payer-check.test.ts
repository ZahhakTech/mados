// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { CARD, OWNER, checkout, contact, deliver, monthly, ok, oneTime, payAccount, product, rest, said, usd, visitor } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const CHECK_CARD = 'tok_fake_3ds';
const HOUR_MS = 3_600_000;
const taken = (amountMicros: number) => h.fakes.payments.sent.filter((c) => c.amountMicros === amountMicros).length;

interface Sub {
  id: string;
  status: string;
  currentPeriodEnd: string;
}

async function subscription(id: string): Promise<Sub> {
  const list = ok<{ subscriptions: Sub[] }>(await rest(h, OWNER).call('payments.subscriptions.list', { limit: 200 }), 'listing subscriptions');
  const found = list.subscriptions.find((s) => s.id === id);
  if (!found) throw new Error(`the subscription ${id} is not listed`);
  return found;
}

async function until<T>(read: () => Promise<T | null>, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await read();
    if (got !== null) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe("the payer's bank check", () => {
  it('regression: a checkout paid with a card its bank checks is held, not taken, shows the check on its page, and is paid and taken once after the check', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(42) });
    const co = await checkout(h, [{ priceId: oneTime(p).id }], { customer: { email: `buyer-${randomUUID().slice(0, 8)}@example.com` } });
    const done = ok<{ checkout: { status: string }; payment: { status: string }; checks: { url: string }[] }>(
      await visitor(h).call('payments.checkouts.complete', { id: co.id, card: CHECK_CARD }, { operationId: randomUUID() }),
      'paying with the check card',
    );
    expect([done.payment.status, done.checks.length], `held for the check: ${JSON.stringify(done).slice(0, 400)}`).toEqual(['processing', 1]);
    const page = ok<{ check: { url: string } | null }>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: co.id }), 'the pay page');
    expect(page.check, 'the pay page shows the check again').not.toBeNull();
    expect(taken(42_000_000), 'nothing is taken while the check waits').toBe(0);
    const checked = ok<{ checkout: { status: string }; payment: { status: string }; check: unknown }>(await visitor(h).call('payments.checkout-pages.checked', { checkoutId: co.id }, { operationId: randomUUID() }), 'the page after the check');
    expect([checked.payment.status, checked.checkout.status, checked.check], 'paid once the check is over').toEqual(['succeeded', 'paid', null]);
    const again = ok<{ payment: { status: string } }>(await visitor(h).call('payments.checkout-pages.checked', { checkoutId: co.id }, { operationId: randomUUID() }), 'the page asking again');
    expect(again.payment.status).toBe('succeeded');
    expect(taken(42_000_000), 'taken exactly once').toBe(1);
  }, 5 * 60_000);

  it('regression: a held payment the provider calls off fails the checkout, whose page takes another card', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(17) });
    const co = await checkout(h, [{ priceId: oneTime(p).id }], { customer: { email: `buyer-${randomUUID().slice(0, 8)}@example.com` } });
    const done = ok<{ payment: { id: string; status: string; providerPaymentId: string } }>(await visitor(h).call('payments.checkouts.complete', { id: co.id, card: CHECK_CARD }, { operationId: randomUUID() }), 'paying with the check card');
    expect(done.payment.status, 'held for the check').toBe('processing');
    const account = (await h.pools.admin.query<{ id: string }>('SELECT a.id FROM payments.accounts a JOIN payments.payments p ON p.payment_account_id = a.id WHERE p.id = $1', [done.payment.id])).rows[0];
    const out = await deliver(h, account?.id ?? '', { type: 'payment.failed', data: { paymentId: done.payment.providerPaymentId, reason: 'The payment was cancelled.', code: 'canceled' } });
    expect(out.ok, `the provider's signed event is taken: ${said(out)}`).toBe(true);
    const page = ok<{ fieldsUrl: string | null; checkout: { status: string } }>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: co.id }), 'the pay page');
    expect([page.checkout.status, page.fieldsUrl !== null], 'failed, with the card fields again').toEqual(['failed', true]);
    const paid = await visitor(h).call('payments.checkouts.complete', { id: co.id, card: CARD }, { operationId: randomUUID() });
    expect(paid.ok, `another card pays it: ${said(paid)}`).toBe(true);
  }, 5 * 60_000);

  it('regression: a card link whose card its bank checks answers the check, and the card is saved after it', async () => {
    await payAccount(h);
    const c = await contact(h);
    const link = ok<{ url: string }>(await rest(h).call('payments.card-links.create', { contactId: c.id }), 'making the link');
    const token = decodeURIComponent(link.url.split('/').at(-1) ?? '');
    const confirmed = ok<{ check: { url: string } | null; status: string }>(await visitor(h).call('payments.card-links.confirm', { token, card: CHECK_CARD }, { operationId: randomUUID() }), 'confirming with the check card');
    expect(confirmed.check, 'the link answers the check').not.toBeNull();
    const status = await until(async () => {
      const page = ok<{ status: string }>(await visitor(h).call('payments.card-links.page', { token }), 'the link page');
      return page.status === 'saved' ? page.status : null;
    }, 'the card saved');
    expect(status).toBe('saved');
  }, 5 * 60_000);

  it('regression: staff saving a card its bank checks is refused, as only the payer can pass the check (a card link)', async () => {
    await payAccount(h);
    const c = await contact(h);
    const out = await rest(h).call('payments.cards.save', { contactId: c.id, card: CHECK_CARD, agreement: 'I agree.' });
    expect(out.ok, `saving it by hand is refused: ${said(out)}`).toBe(false);
    expect(JSON.stringify(out.ok ? {} : out.error), 'the refusal points to a card link').toMatch(/link/i);
  }, 5 * 60_000);

  it('regression: a renewal on a saved card its bank now checks waits, emails the Contact the check, and renews after it, taken once', async () => {
    await payAccount(h);
    ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: usd(100) }), 'topping up the Wallet');
    const c = await contact(h);
    const card = ok<{ id: string }>(await rest(h).call('payments.cards.save', { contactId: c.id, card: CARD, agreement: 'I agree.' }), 'saving a card');
    const p = await product(h, { monthly: usd(9) });
    const s = ok<{ subscription: { id: string } }>(await rest(h).call('payments.subscriptions.create', { contactId: c.id, priceId: monthly(p).id, paymentMethodId: card.id }), 'starting a monthly subscription');
    await h.pools.admin.query("UPDATE payments.cards SET provider_token = 'saved_tok_fake_3ds' WHERE id = $1", [card.id]);
    const mark = h.fakes.email.sent.length;
    const before = await subscription(s.subscription.id);
    await h.clock.advance(Math.max(Date.parse(before.currentPeriodEnd) - h.clock.now(), 0) + HOUR_MS);
    const held = await until(async () => {
      const row = (await h.pools.admin.query<{ status: string }>('SELECT status FROM payments.payments WHERE subscription_id = $1 ORDER BY created_at DESC LIMIT 1', [s.subscription.id])).rows[0];
      return row?.status === 'processing' ? row : null;
    }, 'the renewal held for the check');
    expect(held.status).toBe('processing');
    expect((await subscription(s.subscription.id)).currentPeriodEnd, 'the period does not move while the check waits').toBe(before.currentPeriodEnd);
    await h.clock.advance(16 * 60_000);
    const renewed = await until(async () => {
      const now = await subscription(s.subscription.id);
      return now.currentPeriodEnd !== before.currentPeriodEnd ? now : null;
    }, 'the renewal after the check');
    expect(renewed.status, 'renewed after the check').toBe('active');
    const mails = h.fakes.email.sent.slice(mark).filter((m) => JSON.stringify(m).includes(c.email) && /Confirm your payment/i.test(JSON.stringify(m)));
    expect(mails.length, 'the Contact is emailed the check once').toBe(1);
    expect(taken(9_000_000), 'the renewal is taken once, with the first month').toBe(2);
  }, 5 * 60_000);

  it("regression: our own billing's card its bank checks answers the check with nothing changed, and saves on the same token asked again", async () => {
    const owner = rest(h, OWNER, null);
    const first = await owner.call('billing.payment-methods.set', { token: CHECK_CARD }, { operationId: randomUUID() });
    expect(first.ok && JSON.stringify(first.data).includes('"check":{"url"'), `the first ask answers the check: ${said(first)}`).toBe(true);
    const again = await owner.call('billing.payment-methods.set', { token: CHECK_CARD }, { operationId: randomUUID() });
    expect(again.ok && !JSON.stringify(again.data).includes('"check":{'), `asked again after the check, it saves: ${said(again)}`).toBe(true);
  }, 5 * 60_000);
});
