// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { BrowserPage as Page } from '../src/browser.ts';
import { deliver } from './attack-payments.ts';
import { bootBulk } from './attack-bulk-send.ts';
import { asRole, ok, OWNER, rest } from './attack-records.ts';

const quoteUrl = /\/api\/client-plans\/seats\/(?:get|quote)(?:\?|$)/;
let h: Awaited<ReturnType<typeof bootBulk>>;

beforeAll(async () => {
  h = await bootBulk();
  const owner = rest(h, OWNER, null);
  const brandId = h.world.brand('Harbor Digital').id;
  const { account } = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), 'connect the simulated payment account');
  ok(await deliver(h, account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } }), 'mark the fake account ready');
  ok(await owner.call('brands.payment-account.set', { brandId, paymentAccountId: account.id }), 'select the simulated account');
  const price = { amountMicros: 25_000_000, currency: 'USD' };
  const team = ok<{ id: string }>(await owner.call('client-plans.create', { brandId, name: 'Office staff', perSeat: true, price, interval: 'month' }), 'price each seat at 25 a month');
  const { subscription } = ok<{ subscription: { id: string; price: typeof price } }>(await owner.call('client-plans.assign', {
    subAccountId: h.world.subAccount('Acme').id, clientPlanId: team.id,
  }), 'assign the priced plan to Acme');
  ok(await deliver(h, account.id, { type: 'payment.succeeded', data: {
    paymentId: 'pay_fixture_staff_plan', ...subscription.price, subscriptionId: subscription.id,
  } }), 'activate the plan with a simulated receipt');
}, 180_000);

afterAll(async () => { await h?.close(); });

async function openInvite(page: Page, path: string) {
  await page.goto(path);
  await page.getByTestId('invite-open').click();
  await page.getByTestId('invite').waitFor();
}

function countWrites(page: Page) {
  const recipients: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/users/invite') {
      recipients.push((request.postDataJSON() as { email: string }).email);
    }
  });
  return recipients;
}

async function cannotSubmit(page: Page, email: string) {
  const address = page.locator('#invite-email');
  const editable = await address.isVisible();
  if (editable) await address.fill(email);
  expect(await page.getByTestId('invite').locator('button[type=submit]:enabled').count()).toBe(0);
  if (editable) await address.press('Enter');
}

async function send(page: Page, email: string) {
  await page.locator('#invite-email').fill(email);
  const sent = page.waitForResponse(response => new URL(response.url()).pathname === '/api/users/invite' && response.request().method() === 'POST');
  await page.getByTestId('invite-submit').click();
  const reply = await sent;
  expect(reply.ok(), await reply.text()).toBe(true);
  await vi.waitFor(() => expect(h.fakes.email.sent.filter(mail => mail.to.includes(email))).toHaveLength(1), { timeout: 15_000 });
}

it.each([false, true])('requires the current seat quote before confirming a priced invitation (first lookup fails: %s)', async failFirst => {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const email = failFirst ? 'staff-retry@example.com' : 'staff-priced@example.com';
  let lookups = 0;
  const writes = countWrites(page);
  try {
    await page.route(quoteUrl, async route => {
      lookups++;
      if (lookups === 1) {
        entered.resolve();
        await gate.promise;
        if (failFirst) {
          await route.fulfill({ status: 503, json: { error: { code: 'internal', message: 'Seat pricing temporarily unavailable.' } } });
          return;
        }
      }
      await route.continue();
    });
    await openInvite(page, browser.path('Acme', 'settings/staff'));
    await entered.promise;
    await cannotSubmit(page, email);
    expect(writes).toEqual([]);
    gate.resolve();
    if (failFirst) {
      const retry = page.getByTestId('invite').getByRole('button', { name: /retry|try again/i });
      await retry.waitFor();
      await cannotSubmit(page, email);
      expect(writes).toEqual([]);
      await retry.click();
    }
    const fee = page.getByTestId('invite-seat');
    await fee.waitFor();
    expect(await fee.textContent()).toMatch(/25(?:\.00)?\b.*month/i);
    expect(writes).toEqual([]);
    await send(page, email);
    expect(writes).toEqual([email]);
    expect(lookups).toBe(failFirst ? 2 : 1);
  } finally { gate.resolve(); await page.context().close(); }
}, 180_000);

it.each(['Birch', null])('permits a staff invitation without a per-seat charge in %s scope', async sub => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: sub });
  const email = sub ? 'office-flat@example.com' : 'head-office@example.com';
  const quotes: string[] = [];
  page.on('request', request => { if (quoteUrl.test(request.url())) quotes.push(request.url()); });
  try {
    await openInvite(page, sub ? browser.path(sub, 'settings/staff') : '/agency/settings/staff');
    await page.locator('#invite-email').fill(email);
    if (sub === null) {
      expect(await page.getByTestId('invite-submit').isDisabled()).toBe(true);
      await page.getByTestId('invite-reach-list').getByRole('checkbox', { name: 'Birch', exact: true }).click();
    }
    await vi.waitFor(async () => expect(await page.getByTestId('invite-submit').isEnabled()).toBe(true), { timeout: 10_000 });
    expect(await page.getByTestId('invite-seat').count()).toBe(0);
    await send(page, email);
    expect(quotes).toHaveLength(sub ? 1 : 0);
    if (sub === null) {
      const { invitations } = ok<{ invitations: { email: string; reach: { subAccountIds: string[] } | null }[] }>(
        await rest(h, OWNER, null).call('users.invitations.list', {}), 'read the approved agency invitation',
      );
      expect(invitations.find(invite => invite.email === email)?.reach).toEqual({ subAccountIds: [h.world.subAccount('Birch').id] });
    }
  } finally { await page.context().close(); }
}, 180_000);

it('quotes only the marginal fee to a staff manager who cannot read a client plan', async () => {
  await asRole(h, 'Sam', { rights: { users: ['view', 'manage-settings'], settings: ['view'] } }, async () => {
    const staff = rest(h, 'Sam', 'Acme');
    expect((await staff.call('client-plans.seats.get', {})).ok).toBe(false);
    const fee = await staff.call('client-plans.seats.quote', {});
    expect(fee.ok, JSON.stringify(fee)).toBe(true);
    if (fee.ok) expect(fee.data).toEqual({ seatPrice: { price: { amountMicros: 25_000_000, currency: 'USD' }, interval: 'month' } });
  });
}, 90_000);

it('asks the staff member to confirm the new seat price after an agency changes a displayed fee', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  const owner = rest(h, OWNER, null);
  const subAccountId = h.world.subAccount('Acme').id;
  const email = 'front-desk-requote@example.com';
  const prices = () => [...h.fakes.payments.subscriptions.values()].map(subscription => structuredClone(subscription));
  const seats = async () => ok<{ subscription: { seats: number | null }; users: { used: number } }>(
    await owner.call('client-plans.seats.get', { subAccountId }), 'read the simulated subscription',
  );
  try {
    await openInvite(page, browser.path('Acme', 'settings/staff'));
    const fee = page.getByTestId('invite-seat');
    await fee.waitFor();
    expect(await fee.textContent()).toMatch(/25(?:\.00)?\b/);
    await page.locator('#invite-email').fill(email);
    ok(await owner.call('client-plans.price-override.set', { subAccountId, price: { currency: 'USD', amountMicros: 40_000_000 } }), 'change the agency seat price');
    const before = await seats();
    const providerBefore = prices();
    const original = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/users/invite');
    await page.getByTestId('invite-submit').click();
    expect((await original).ok()).toBe(false);
    expect((await seats()).subscription).toEqual(before.subscription);
    expect(prices()).toEqual(providerBefore);
    expect(h.fakes.email.sent.filter(mail => mail.to.includes(email))).toEqual([]);
    await vi.waitFor(async () => expect(await fee.textContent()).toMatch(/40(?:\.00)?\b/), { timeout: 15_000 });
    expect(await page.locator('#invite-email').inputValue()).toBe(email);
    await send(page, email);
    expect((await seats()).subscription.seats).toBe((before.subscription.seats ?? before.users.used) + 1);
    expect(prices()).not.toEqual(providerBefore);
  } finally {
    await page.context().close();
    ok(await owner.call('client-plans.price-override.set', { subAccountId, price: null }), 'restore the original fixture price');
  }
}, 180_000);

it('lets one included seat be used at no charge and requotes the next manager before adding a paid seat', async () => {
  const browser = await h.browser();
  const first = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  const second = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const owner = rest(h, OWNER, null);
  const manager = rest(h, 'Acme Admin', 'Acme');
  const subAccountId = h.world.subAccount('Acme').id;
  const seats = async () => ok<{ users: { used: number }; subscription: { seats: number | null } }>(
    await owner.call('client-plans.seats.get', { subAccountId }), 'read the paid seats',
  );
  const price = { amountMicros: 25_000_000, currency: 'USD' };
  const email = 'additional-scheduler@example.com';
  try {
    await openInvite(first, browser.path('Acme', 'settings/staff'));
    await first.getByTestId('invite-seat').waitFor();
    const held = ok<{ invitations: unknown[] }>(await manager.call('users.invitations.list', {}), 'count open invitations');
    const prepaid = (await seats()).users.used + held.invitations.length + 1;
    const plan = ok<{ id: string }>(await owner.call('client-plans.create', {
      brandId: h.world.brand('Harbor Digital').id, name: 'Office staff with an open seat', interval: 'month', perSeat: true, seats: prepaid, price,
    }), 'include one additional seat');
    ok(await owner.call('client-plans.change', { subAccountId, clientPlanId: plan.id }), 'switch to the plan with the included seat');
    expect(ok(await manager.call('client-plans.seats.quote', {}), 'the next seat is included')).toEqual({ seatPrice: null });

    await openInvite(second, browser.path('Acme', 'settings/staff'));
    await second.locator('#invite-email').fill(email);
    expect(await second.getByTestId('invite-seat').count()).toBe(0);
    const before = structuredClone([...h.fakes.payments.subscriptions.values()]);
    await send(first, 'included-scheduler@example.com');
    expect((await seats()).subscription.seats).toBe(prepaid);
    expect([...h.fakes.payments.subscriptions.values()]).toEqual(before);
    const response = second.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/users/invite');
    await second.getByTestId('invite-submit').click();
    expect((await response).ok()).toBe(false);
    expect((await seats()).subscription.seats).toBe(prepaid);
    expect(h.fakes.email.sent.filter(mail => mail.to.includes(email))).toHaveLength(0);
    expect([...h.fakes.payments.subscriptions.values()]).toEqual(before);
    const newPrice = second.getByTestId('invite-seat');
    await newPrice.waitFor();
    expect(await newPrice.textContent()).toMatch(/25(?:\.00)?\b.*month/i);
    expect(await second.locator('#invite-email').inputValue()).toBe(email);
    await send(second, email);
    expect((await seats()).subscription.seats).toBe(prepaid + 1);
  } finally {
    await first.context().close();
    await second.context().close();
  }
}, 180_000);
