// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';

let h: Harness;
let brand: { id: string; host: string };
beforeAll(async () => {
  h = await boot({ engine: true });
  brand = h.world.brand('Harbor Digital');
  const agency = rest(h);
  const seller = ok<{ account: { id: string } }>(await agency.call('payments.accounts.connect', { provider: 'fake' }), 'connect the synthetic seller').account.id;
  ok(await deliver(h, seller, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'confirm the seller');
  ok(await agency.call('brands.payment-account.set', { brandId: brand.id, paymentAccountId: seller }), 'select the branded merchant');
}, 180_000);
afterAll(async () => { await h?.close(); });

const offers = [
  { name: 'Pine Studio', dollars: 99, interval: 'month', seats: 1, trial: 0, setup: 0, due: 99, recurring: 99 },
  { name: 'Pine Academy', dollars: 180, interval: 'year', seats: 1, trial: 14, setup: 7, due: 7, recurring: 180 },
  { name: 'Pine team', dollars: 20, interval: 'month', seats: 3, trial: 0, setup: 4, due: 59, recurring: 55 },
] as const;

it.each(offers)('discloses the actual recurring terms for $name on the branded payment handoff', async offer => {
  const agency = rest(h);
  const plan = ok<{ id: string }>(await agency.call('client-plans.create', {
    brandId: brand.id, name: offer.name, interval: offer.interval, price: usd(offer.dollars),
    perSeat: offer.seats > 1, seats: offer.seats, trialDays: offer.trial, ...(offer.setup ? { setupFee: usd(offer.setup) } : {}),
  }), 'create the offer');
  if (offer.seats > 1) ok(await agency.call('client-plans.coupons.create', {
    clientPlanId: plan.id, code: 'PINE', amountOff: usd(5), months: 2,
  }), 'discount the first two periods');
  const page = await (await h.browser()).page({ host: brand.host });
  try {
    await page.goto('https://' + brand.host + '/plans/' + plan.id);
    await page.locator('#plan-business').fill('Pine Trail Studio');
    await page.locator('#plan-email').fill('buyer@pine-trail.example');
    if (offer.seats > 1) await page.locator('#plan-coupon').fill('PINE');
    const quoted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/client-plans/checkout' && response.request().method() === 'POST');
    await page.locator('form button[type=submit]').click();
    const { data } = await (await quoted).json() as { data: { checkoutId: string; checkoutUrl: string; amountDue: ReturnType<typeof usd> } };
    const handoff = page.getByTestId('plan-checkout');
    const pay = handoff.getByRole('link', { name: /pay/i });
    await pay.waitFor();
    expect(await pay.getAttribute('href')).toBe(data.checkoutUrl);
    const provider = [...h.fakes.payments.subscriptions.values()].find(r => r.reference.kind === 'checkout' && r.reference.id === data.checkoutId);
    expect(provider).toMatchObject({ price: usd(offer.dollars), quantity: offer.seats, interval: offer.interval });
    expect.soft(data.amountDue, 'the first invoice including one setup fee').toEqual(usd(offer.due));
    const text = await handoff.innerText();
    expect.soft(text).toContain(offer.name);
    expect.soft(text).toMatch(offer.interval === 'year' ? /annual|year/i : /month/i);
    expect.soft(text).toContain('$' + offer.recurring + '.00');
    if (offer.trial) expect.soft(text).toMatch(/14[- ]day|14\s+days/i);
    if (offer.setup) expect.soft(text).toMatch(/setup|set.up|one.time/i);
    if (offer.seats > 1) {
      expect.soft(text).toContain('$60.00');
      expect.soft(text).toMatch(/2\s+(month|period|bill)/i);
      expect.soft(text).toMatch(/3\s+(seat|user)|(?:seats|users)\s*[:×]?\s*3/i);
    }
  } finally { await page.context().close(); }
}, 120_000);
