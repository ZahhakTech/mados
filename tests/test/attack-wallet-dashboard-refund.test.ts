// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, deliver, ok, platformEvent, rest, topUp, usd, wallet } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function settled(): Promise<void> {
  for (let i = 0; i < 3; i++) await h.engine?.settle();
}

describe("Harbor's own top-up refunded in the provider's dashboard", () => {
  it("regression: 40 USD of a 100 USD top-up refunded in the dashboard leaves the Wallet, and the rest stays", async () => {
    const start = (await wallet(h)).balance.amountMicros;
    const top = ok<{ topUp: { paymentId: string } }>(await topUp(h, usd(100), randomUUID()), 'topping up 100 USD');
    expect((await wallet(h)).balance.amountMicros - start).toBe(100_000_000);
    const event = { type: 'refund.succeeded', data: { paymentId: top.topUp.paymentId, refundId: `re_dashboard_${randomUUID()}`, amountMicros: 40_000_000, currency: 'USD' } };
    const taken = await platformEvent(h, event);
    expect(taken.ok, `the provider's event is taken: ${JSON.stringify(taken)}`).toBe(true);
    await settled();
    expect((await wallet(h)).balance.amountMicros - start, 'the Wallet holds what was not refunded').toBe(60_000_000);
  });

  it('regression: the same refund delivered twice, and reported again under another event id, is taken from the Wallet once', async () => {
    const start = (await wallet(h)).balance.amountMicros;
    const top = ok<{ topUp: { paymentId: string } }>(await topUp(h, usd(100), randomUUID()), 'topping up 100 USD');
    const event = { id: `evt_${randomUUID()}`, type: 'refund.succeeded', data: { paymentId: top.topUp.paymentId, refundId: `re_dashboard_${randomUUID()}`, amountMicros: 40_000_000, currency: 'USD' } };
    await platformEvent(h, event);
    await settled();
    const once = (await wallet(h)).balance.amountMicros - start;
    expect(once, 'the first delivery takes the 40 USD').toBe(60_000_000);
    await platformEvent(h, event);
    await settled();
    expect((await wallet(h)).balance.amountMicros - start, 'a second delivery changes nothing').toBe(60_000_000);
    await platformEvent(h, { ...event, id: `evt_${randomUUID()}` });
    await settled();
    expect((await wallet(h)).balance.amountMicros - start, 'the same refund under another event id changes nothing').toBe(60_000_000);
  });

  it('regression: refunds in the dashboard never take more from the Wallet than the top-up they refund', async () => {
    const start = (await wallet(h)).balance.amountMicros;
    const top = ok<{ topUp: { paymentId: string } }>(await topUp(h, usd(50), randomUUID()), 'topping up 50 USD');
    const refund = (amountMicros: number) => platformEvent(h, { type: 'refund.succeeded', data: { paymentId: top.topUp.paymentId, refundId: `re_dashboard_${randomUUID()}`, amountMicros, currency: 'USD' } });
    await refund(30_000_000);
    await settled();
    expect((await wallet(h)).balance.amountMicros - start, 'the first refund of 30 USD').toBe(20_000_000);
    await refund(30_000_000);
    await settled();
    expect((await wallet(h)).balance.amountMicros - start, 'never past what is left of the 50 USD').toBeGreaterThanOrEqual(0);
  });
});

describe("a client's top-up refunded in the agency's provider dashboard", () => {
  it("regression: a client top-up of 20 USD refunded in full in the agency's dashboard leaves the client's Sub-account Wallet", async () => {
    const owner = rest(h, OWNER, null);
    const { account } = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account");
    ok(await deliver(h, account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } }), 'the account ready');
    ok(await owner.call('brands.payment-account.set', { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: account.id }), 'Harbor Digital sells through it');
    const client = ok<{ id: string }>(await owner.call('clients.create', { name: `Dune ${randomUUID().slice(0, 6)}`, timeZone: 'Europe/London' }), 'a new client of Harbor').id;
    ok(await owner.call('rebilling.set', { target: { subAccountId: client }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }), 'Harbor rebills it');
    ok(await owner.call('wallet.billing-card.set', { subAccountId: client, token: 'tok_fake_visa' }), "saving the client's card");
    const balance = async (): Promise<number> => {
      const { rows } = await h.pools.admin.query<{ available: string }>("SELECT available::text FROM wallet.balance_row WHERE kind = 'sub_wallet' AND sub_account_id = $1", [client]);
      return Number(rows[0]?.available ?? '0');
    };
    const start = await balance();
    const top = ok<{ topUp: { paymentId: string } }>(await owner.call('wallet.client-topups.create', { subAccountId: client, amount: usd(20) }, { operationId: randomUUID() }), "the client's top-up of 20 USD");
    await settled();
    expect((await balance()) - start, 'the top-up is in the Sub-account Wallet').toBe(20_000_000);
    const taken = await deliver(h, account.id, { type: 'refund.succeeded', data: { paymentId: top.topUp.paymentId, refundId: `re_dashboard_${randomUUID()}`, amountMicros: 20_000_000, currency: 'USD' } });
    expect(taken.ok, `the provider's event is taken: ${JSON.stringify(taken)}`).toBe(true);
    await settled();
    expect((await balance()) - start, 'the refunded top-up has left the Sub-account Wallet').toBe(0);
  });
});
