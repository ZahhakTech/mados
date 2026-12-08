// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, defaultTools, NEUTRAL_HOST, restDriver, type Harness } from '../src/index.ts';
import { signUpWithCard } from '../src/sign-up.ts';
import { ok } from './attack-account.ts';
import { signed, type FakeEvent } from './attack-payments.ts';

let h: Harness;
let workerGate: Promise<void> | null = null;
const price = { amountMicros: 99_000_000, currency: 'USD' };
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, tools(deps) {
    return defaultTools(deps).map(tool => tool.name === 'client-plans.signups.set-up' ? {
      ...tool, async handler(input, context) {
        if (workerGate) await workerGate;
        return tool.handler(input, context);
      },
    } : tool);
  } });
}, 240_000);
afterAll(async () => { await h?.close(); });

function visitor(host: string) {
  return restDriver({ registry: h.registry, client: h.client, host, subAccountId: null, token: () => Promise.resolve(null),
    fetch: (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': '198.18.77.23' } }),
  });
}

async function invitationToken(email: string) {
  const token = async () => {
    await h.clock.advance(0);
    const mail = h.fakes.email.sent.find(m => m.to.includes(email));
    const url = (mail?.text ?? mail?.html ?? '').match(/https?:\/\/[^\s"'<>]+/)?.[0];
    return url ? new URL(url.replaceAll('&amp;', '&')).searchParams.get('token') : null;
  };
  await expect.poll(token, { timeout: 30_000 }).toBeTruthy();
  return token();
}

async function agency(label: string, legacy = false, fulfillment: 'immediate' | 'approval' | 'snapshot' = 'immediate') {
  const email = label + '@capacity-owner.example';
  const password = randomBytes(24).toString('base64url') + 'a3!';
  let id: string;
  let host: string;
  if (legacy) {
    const created = ok<{ id: string; brand: { host: string } }>(await h.staffOperator().driver('internal').call('accounts.create', {
      name: label, kind: 'agency', ownerEmail: email,
    }), 'prepare an existing agency without a workspace');
    id = created.id;
    host = created.brand.host;
    ok(await visitor(host).call('auth.invitations.accept', { token: await invitationToken(email), password }), 'accept the prior agency Owner invitation');
  } else {
    const created = await signUpWithCard(h, visitor(NEUTRAL_HOST), { name: 'Robin', accountName: label, email, kind: 'agency' });
    id = created.id;
    host = created.host;
  }
  const owner = (await h.signedIn(email)).driver('rest');
  if (legacy) ok(await owner.call('billing.subscription.start', { planId: 'free' }), 'start existing agency on Free');
  const guest = visitor(host);
  const { brands } = ok<{ brands: { id: string }[] }>(await owner.call('brands.list', {}), 'read seller Brand');
  expect(brands).toHaveLength(1);
  const seller = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), 'connect simulated seller').account.id;
  const deliver = (event: FakeEvent) => {
    const { payload, signature } = signed(event);
    return guest.call('payments.events.receive', { provider: 'fake', paymentAccountId: seller, payload, signature });
  };
  ok(await deliver({ type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'make local provider ready');
  ok(await owner.call('brands.payment-account.set', { brandId: brands[0]!.id, paymentAccountId: seller }), 'save verified selling account');
  let snapshotId: string | undefined;
  if (fulfillment === 'snapshot') {
    const operating = ok<{ clients: { id: string }[] }>(await owner.call('clients.list', {}), 'read the operating workspace').clients[0]!;
    const scoped = (await h.signedIn(email, { subAccountId: operating.id })).driver('rest');
    const welcome = ok<{ id: string }>(await scoped.call('custom-values.create', { name: 'Welcome note', value: 'Welcome to Studio CRM' }), 'prepare onboarding content');
    snapshotId = ok<{ id: string }>(await owner.call('snapshots.create', {
      name: 'Studio starter', fromSubAccountId: operating.id, items: [{ kind: 'custom-value', id: welcome.id }],
    }), 'save a real onboarding Snapshot').id;
  }
  const plan = ok<{ id: string }>(await owner.call('client-plans.create', {
    brandId: brands[0]!.id, name: 'Studio CRM', price, interval: 'month', trialDays: 0, approveSignups: fulfillment === 'approval', ...(snapshotId ? { snapshotId } : {}),
  }), 'publish $99 reseller plan');
  const businesses = async () => ok<{ clients: { id: string; name: string; operatingBusiness?: true }[] }>(await owner.call('clients.list', {}), 'list seller businesses').clients;
  const checkout = (customer: string) => guest.call('client-plans.checkout', { clientPlanId: plan.id, businessName: customer, email: customer + '@capacity-buyer.example' });
  const upgrade = () => owner.call('billing.plan.change', { planId: 'studio', paymentMethodToken: 'fake_pm_visa_4242' });
  const openBusiness = (name: string) => owner.call('clients.create', { name, timeZone: 'Europe/London' });
  return { id, host, email, seller, owner, plan, deliver, businesses, checkout, openBusiness, upgrade };
}

async function unavailable(seller: Awaited<ReturnType<typeof agency>>, customer: string) {
  const before = await seller.businesses();
  const readSignups = async () => (await h.pools.migrator.query<{ id: string }>('SELECT id FROM plan_signups WHERE account_id=$1 ORDER BY id', [seller.id])).rows;
  const signups = await readSignups();
  const result = await seller.checkout(customer);
  expect(result.ok, 'a full seller must not issue a payable checkout').toBe(false);
  expect(await readSignups()).toEqual(signups);
  expect(await seller.businesses()).toEqual(before);
  const page = await (await h.browser()).page({ host: seller.host });
  try {
    await page.goto('https://' + seller.host + '/plans/' + seller.plan.id);
    await page.locator('main').waitFor();
    const form = page.locator('#plan-business');
    await page.locator('#plan-business,[data-testid="plan-link-gone"],[role=alert]').first().waitFor();
    if (await form.isVisible()) {
      await form.fill(customer);
      await page.locator('#plan-email').fill(customer + '@capacity-buyer.example');
      const denied = page.waitForResponse(r => new URL(r.url()).pathname === '/api/client-plans/checkout' && r.request().method() === 'POST');
      await page.locator('form button[type=submit]').click();
      const reply = await (await denied).json() as { data?: { checkoutUrl?: string } };
      expect(reply.data?.checkoutUrl).toBeFalsy();
    }
    expect(await page.getByRole('link', { name: /pay now/i }).count()).toBe(0);
    expect(await readSignups()).toEqual(signups);
  } finally { await page.close(); }
}

async function paid(seller: Awaited<ReturnType<typeof agency>>, customer: string, checkoutId: string) {
  const charge = await h.fakes.payments.charge({ ...price, customer, description: 'Studio CRM monthly checkout', idempotencyKey: checkoutId });
  expect(h.fakes.payments.sent.filter(s => s.id === charge.id)).toHaveLength(1);
  const event = { id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { ...price, checkoutId, paymentId: charge.id } };
  const delivered = await seller.deliver(event);
  const replay = await seller.deliver(event);
  await h.engine?.settle();
  return { id: charge.id, delivered, replay };
}

it('refuses the first client sale on Free when the agency has its operating workspace', async () => {
  const seller = await agency('capped-free');
  expect(await seller.businesses()).toMatchObject([{ operatingBusiness: true }]);
  await unavailable(seller, 'blocked-free');
}, 120_000);

it('reserves the only Free workspace for an existing empty agency at checkout', async () => {
  const seller = await agency('empty-legacy-free', true);
  expect(await seller.businesses()).toEqual([]);
  await unavailable(seller, 'blocked-legacy');
}, 120_000);

it('provisions one normal Studio purchase, then refunds a genuine captured payment once if another workspace fills the final slot', async () => {
  const seller = await agency('paid-studio');
  ok(await seller.upgrade(), 'start a synthetic Studio subscription with four spaces');
  const normal = ok<{ checkoutId: string; checkoutUrl: string; amountDue: typeof price }>(await seller.checkout('paid-client'), 'buy an available workspace');
  expect(normal.amountDue).toEqual(price);
  expect(normal.checkoutUrl).toBeTruthy();
  const accepted = await paid(seller, 'paid-client', normal.checkoutId);
  ok(accepted.delivered, 'settle an available sale');
  ok(accepted.replay, 'redeliver the available sale once');
  expect(h.fakes.payments.refunds.filter(r => r.chargeId === accepted.id)).toHaveLength(0);
  expect((await seller.businesses()).map(b => b.name).sort()).toEqual(['paid-client', 'paid-studio']);
  expect(h.fakes.email.sent.filter(m => m.to.includes('paid-client@capacity-buyer.example'))).toHaveLength(1);
  ok(await seller.openBusiness('Third workspace'), 'occupy the third space');
  const pending = ok<{ checkoutId: string; amountDue: typeof price }>(await seller.checkout('race-client'), 'open checkout while the last space is still available');
  expect(pending.amountDue).toEqual(price);
  ok(await seller.openBusiness('Fourth workspace'), 'another normal creation uses the available space before the buyer pays');
  const four = await seller.businesses();
  expect(four).toHaveLength(4);
  const rejected = await paid(seller, 'race-client', pending.checkoutId);
  const outcome = (r: typeof rejected.delivered) => r.ok ? 'acknowledged' : r.error.code + ': ' + r.error.message;
  const acknowledgements = 'first delivery ' + outcome(rejected.delivered) + ', duplicate ' + outcome(rejected.replay);
  await expect.poll(() => h.fakes.payments.refunds.filter(r => r.chargeId === rejected.id).map(r => r.amountMicros), { timeout: 15_000, message: acknowledgements }).toEqual([price.amountMicros]);
  ok(rejected.delivered, 'acknowledge the returned payment');
  ok(rejected.replay, 'acknowledge the duplicate without refunding twice');
  expect(await seller.businesses()).toEqual(four);
  expect(h.fakes.email.sent.filter(m => m.to.includes('race-client@capacity-buyer.example'))).toHaveLength(0);
  await unavailable(seller, 'blocked-full-studio');
}, 150_000);

type Seller = Awaited<ReturnType<typeof agency>>;

async function lastSlot(kind: 'approval' | 'snapshot', label: string) {
  const seller = await agency(label, false, kind);
  ok(await seller.upgrade(), 'start Studio');
  for (const name of ['Second workspace', 'Third workspace']) ok(await seller.openBusiness(name), 'use a Studio workspace');
  expect(await seller.businesses()).toHaveLength(3);
  return seller;
}

async function captured(seller: Seller, customer: string) {
  const signup = ok<{ signupId: string; checkoutId: string; amountDue: typeof price }>(await seller.checkout(customer), 'obtain a payable last-space checkout');
  expect(signup.amountDue).toEqual(price);
  const charge = await h.fakes.payments.charge({ ...price, customer, description: 'Studio CRM monthly checkout', idempotencyKey: signup.checkoutId });
  const event = { id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { ...price, checkoutId: signup.checkoutId, paymentId: charge.id } };
  return { signupId: signup.signupId, customer, paymentId: charge.id, event };
}

async function buyerWorkspace(seller: Seller, customer: string) {
  const businesses = await seller.businesses();
  const buyer = businesses.filter(b => b.name === customer);
  expect(buyer).toHaveLength(1);
  const email = customer + '@capacity-buyer.example';
  const invites = () => h.fakes.email.sent.filter(m => m.to.includes(email));
  await expect.poll(() => invites().length, { timeout: 20_000 }).toBe(1);
  const password = randomBytes(24).toString('base64url') + 'a3!';
  ok(await visitor(seller.host).call('auth.invitations.accept', { token: await invitationToken(email), password }), 'accept the original buyer invitation');
  const scoped = (await h.signedIn(email, { subAccountId: buyer[0]!.id })).driver('rest');
  ok(await scoped.call('contacts.list', {}), 'sign into the business and open Contacts');
  return scoped;
}

function immediateHttp(host: string, token: string | null) {
  return restDriver({ registry: h.registry, client: h.client, host, subAccountId: null, token: () => Promise.resolve(token),
    fetch: async (url, init) => h.api.fetch(new Request(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': '198.18.77.23' } })),
  });
}

for (const kind of ['approval', 'snapshot'] as const) {
  it('reserves the paid last space across delayed ' + kind + ' fulfillment', async () => {
    const seller = await lastSlot(kind, 'held-studio-' + kind);
    const sale = await captured(seller, 'held-buyer-' + kind);
    const owner = immediateHttp(seller.host, await (await h.signedIn(seller.email)).token('rest'));
    const guest = immediateHttp(seller.host, null);
    const signal = Promise.withResolvers<void>();
    if (kind === 'snapshot') workerGate = signal.promise;
    try {
      const { payload, signature } = signed(sale.event);
      ok(await guest.call('payments.events.receive', { provider: 'fake', paymentAccountId: seller.seller, payload, signature }), 'acknowledge the signed purchase before setup begins');
      const row = await h.pools.migrator.query('SELECT paid_at IS NOT NULL AS paid, sub_account_id AS business FROM plan_signups WHERE account_id=$1 AND id=$2', [seller.id, sale.signupId]);
      expect(row.rows).toEqual([{ paid: true, business: null }]);
      const fourth = await owner.call('clients.create', { name: 'Competing fourth workspace', timeZone: 'Europe/London' });
      expect(fourth.ok ? 'created' : fourth.error.code).toBe('invalid_input');
      expect(fourth.ok ? '' : fourth.error.message).toMatch(/plan|capacity|reserved|space/i);
    } finally {
      workerGate = null;
      signal.resolve();
    }
    if (kind === 'approval') ok(await seller.owner.call('client-plans.signups.approve', { signupId: sale.signupId }), 'approve the original reserved purchase');
    ok(await seller.deliver(sale.event), 'acknowledge repeated original capture');
    await h.clock.advance(0);
    const scoped = await buyerWorkspace(seller, sale.customer);
    if (kind === 'snapshot') {
      const values = async () => ok<{ customValues: { name: string; value: string }[] }>(await scoped.call('custom-values.list', {}), 'read the applied onboarding Snapshot').customValues;
      await expect.poll(values, { timeout: 20_000 }).toContainEqual(expect.objectContaining({ name: 'Welcome note', value: 'Welcome to Studio CRM' }));
    }
    expect(await seller.businesses()).toHaveLength(4);
    expect(h.fakes.payments.refunds.filter(r => r.chargeId === sale.paymentId)).toHaveLength(0);
  }, 150_000);
}

it('reserves one last paid approval across two signed purchases, refunds the other once, and provisions only the winning buyer', async () => {
  const seller = await lastSlot('approval', 'held-studio-race');
  const first = await captured(seller, 'race-ada');
  const second = await captured(seller, 'race-luca');
  for (const answer of await Promise.all([seller.deliver(first.event), seller.deliver(second.event)])) ok(answer, 'acknowledge signed last-slot payment');
  for (const sale of [first, second]) ok(await seller.deliver(sale.event), 'acknowledge duplicate last-slot payment');
  const refunds = () => h.fakes.payments.refunds.filter(r => [first.paymentId, second.paymentId].includes(r.chargeId));
  await expect.poll(() => refunds().map(r => r.amountMicros), { timeout: 10_000 }).toEqual([price.amountMicros]);
  const lost = refunds()[0]!.chargeId === first.paymentId ? first : second;
  const won = lost === first ? second : first;
  ok(await seller.owner.call('client-plans.signups.approve', { signupId: won.signupId }), 'approve the winning paid sale');
  const rejected = await seller.owner.call('client-plans.signups.approve', { signupId: lost.signupId });
  expect(rejected.ok).toBe(false);
  await buyerWorkspace(seller, won.customer);
  expect((await seller.businesses()).map(b => b.name).sort()).toEqual(['held-studio-race', 'Second workspace', 'Third workspace', won.customer].sort());
  expect(h.fakes.email.sent.filter(m => m.to.includes(lost.customer + '@capacity-buyer.example'))).toHaveLength(0);
  expect(refunds()).toHaveLength(1);
}, 150_000);

it('honors an already-paid pre-rollout signup when a fully occupied Studio agency later frees a business', async () => {
  await h.clock.advance(61 * 60_000);
  const seller = await lastSlot('approval', 'historical-full-studio');
  const sale = await captured(seller, 'historically-paid-client');
  ok(await seller.deliver(sale.event), 'pay the last available seat before the reservation rollout');
  const definition = await h.pools.migrator.query<{ definition: string | null }>(
    "SELECT pg_get_functiondef(to_regprocedure('public.account_reserved_signup_count(uuid)')) AS definition",
  );
  const current = definition.rows[0]!.definition;
  if (current) await h.pools.migrator.query(`CREATE OR REPLACE FUNCTION public.account_reserved_signup_count(p_account uuid)
      RETURNS integer LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS 'SELECT 0'`);
  let competitor: { id: string };
  try {
    competitor = ok<{ id: string }>(await seller.openBusiness('Historical competing workspace'), 'a competing business occupied the last slot before rollout');
  } finally {
    if (current) await h.pools.migrator.query(current);
  }
  const historical = await h.pools.migrator.query(
    'SELECT paid_at IS NOT NULL AS paid, sub_account_id IS NOT NULL AS workspace FROM plan_signups WHERE account_id=$1 AND id=$2',
    [seller.id, sale.signupId],
  );
  expect(historical.rows).toEqual([{ paid: true, workspace: false }]);
  expect(await seller.businesses()).toHaveLength(4);
  const waiting = await seller.owner.call('client-plans.signups.approve', { signupId: sale.signupId });
  expect(waiting.ok ? 'created' : waiting.error.code).toBe('invalid_input');
  if (!waiting.ok) {
    expect(waiting.error.fields?.map(f => f.path)).toContain('signupId');
    expect(waiting.error.message).toMatch(/free a space|change.*plan/i);
    expect(waiting.error.message).toMatch(/retry/i);
  }
  ok(await seller.owner.call('clients.pause', { id: competitor.id }), 'the agency later pauses a real existing business');
  const denied = await seller.openBusiness('Later unrelated workspace');
  expect(denied.ok ? 'created' : denied.error.code).toBe('invalid_input');
  ok(await seller.owner.call('client-plans.signups.approve', { signupId: sale.signupId }), 'fulfill the historical buyer when capacity becomes available');
  await buyerWorkspace(seller, sale.customer);
  ok(await seller.deliver(sale.event), 'redeliver the original payment after fulfillment');
  expect(h.fakes.payments.sent.filter(c => c.customer === sale.customer).map(c => c.id)).toEqual([sale.paymentId]);
  expect(h.fakes.payments.refunds.filter(c => c.chargeId === sale.paymentId)).toHaveLength(0);
}, 150_000);
