// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-account.ts';
import { deliver } from './attack-payments.ts';

const original = { currency: 'USD', amountMicros: 99_000_000 };
const edited = { currency: 'USD', amountMicros: 198_000_000 };
let h: Harness;
let seller: string;
beforeAll(async () => {
  h = await boot({ engine: true });
  const agency = rest(h, OWNER);
  seller = ok<{ account: { id: string } }>(await agency.call('payments.accounts.connect', { provider: 'fake' }), 'connect the synthetic seller').account.id;
  ok(await deliver(h, seller, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'ready the payment account');
  ok(await agency.call('brands.payment-account.set', { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: seller }), 'select the selling account');
}, 150_000);
afterAll(async () => { await h?.close(); });

async function plan(name: string) {
  return ok<{ id: string }>(await rest(h, OWNER).call('client-plans.create', {
    brandId: h.world.brand('Harbor Digital').id, name, price: original, interval: 'month', seats: 1, perSeat: true, trialDays: 0, approveSignups: true,
  }), 'publish the original monthly offer').id;
}

async function changePrice(id: string) {
  return ok(await rest(h, OWNER).call('client-plans.update', { id, price: edited, seats: 3 }), 'change price and seats');
}

async function paidCheckout(id: string, company: string) {
  const guest = h.anonymous('Harbor Digital').driver('rest');
  const email = 'billing@' + company.toLowerCase().replaceAll(' ', '-') + '.example';
  const checkout = ok<{ signupId: string; checkoutId: string; amountDue: typeof original }>(
    await guest.call('client-plans.checkout', { clientPlanId: id, businessName: company, email }), 'buyer opens the hosted offer');
  expect(checkout.amountDue).toEqual(original);
  expect([...h.fakes.payments.subscriptions.values()].find(s => s.reference.id === checkout.checkoutId)).toMatchObject({ price: original, quantity: 1 });
  const event = { id: randomUUID(), type: 'payment.succeeded', data: { checkoutId: checkout.checkoutId, paymentId: randomUUID(), ...original } };
  ok(await deliver(h, seller, event), 'confirm the original payment');
  return checkout;
}

it('refuses the earlier checkout INSERT when the plan is edited between its price read and its signup write', async () => {
  const id = await plan('Rolling price');
  const canEdit = Promise.withResolvers<void>();
  const editedPlan = Promise.withResolvers<void>();
  const signup = randomUUID();
  const write = h.db.withTenantClient(await h.tenant(OWNER, null), async db => {
    const initial = await db.query('SELECT price, seats FROM client_plans WHERE id=$1', [id]);
    expect(initial.rows).toEqual([{ price: original, seats: 1 }]);
    canEdit.resolve();
    await editedPlan.promise;
    return db.query(`INSERT INTO plan_signups (account_id,id,client_plan_id,business_name,email,coupon_code,checkout_id,payment_account_id,opened_from)
      VALUES (tenancy.account_id(),$1,$2,$3,$4,NULL,$5,$6,NULL)`, [signup, id, 'Rolling Price', 'buyer@rolling-price.example', randomUUID(), seller]);
  });
  const result = write.then(() => 'committed', (error: { code?: string }) => error.code);
  try {
    await Promise.race([canEdit.promise, write]);
    await changePrice(id);
  } finally {
    editedPlan.resolve();
  }
  expect(await result).toBe('40001');
  expect((await h.pools.migrator.query('SELECT id FROM plan_signups WHERE id=$1', [signup])).rows).toEqual([]);
});

for (const scenario of ['unchanged', 'edited', 'historical'] as const) {
  it(`applies the earlier fulfillment contract to a paid signup with ${scenario} terms`, async () => {
    const id = await plan('Original ' + scenario);
    const company = 'Studio ' + scenario;
    const sale = await paidCheckout(id, company);
    if (scenario === 'historical') {
      await h.pools.migrator.query('UPDATE plan_signups SET checkout_terms=NULL, checkout_plan_version=NULL WHERE id=$1', [sale.signupId]);
    }
    if (scenario !== 'unchanged') await changePrice(id);
    const businessId = randomUUID();
    const tenant = await h.tenant(OWNER, null);
    const inspected = new Error('the old worker admitted the paid workspace');
    const earlier = await h.db.withTenantClient(tenant, async db => {
      await db.query('SELECT account_create_signup_sub_account($1,$2)', [sale.signupId, businessId]);
      const saved = await db.query('SELECT sub_account_id FROM plan_signups WHERE id=$1', [sale.signupId]);
      expect(saved.rows).toEqual([{ sub_account_id: businessId }]);
      throw inspected;
    }).then(() => undefined, (error: unknown) => error);
    if (scenario === 'edited') expect(earlier).toMatchObject({ code: '40001' });
    else expect(earlier).toBe(inspected);
    expect((await h.pools.migrator.query('SELECT sub_account_id FROM plan_signups WHERE id=$1', [sale.signupId])).rows).toEqual([{ sub_account_id: null }]);
    ok(await rest(h, OWNER).call('client-plans.signups.approve', { signupId: sale.signupId }), 'a current worker completes the paid signup');
    const clients = ok<{ clients: { id: string; name: string }[] }>(await rest(h, OWNER).call('clients.list', { q: company }), 'one buyer workspace').clients;
    expect(clients.map(c => c.name)).toEqual([company]);
    const subscription = ok<{ subscription: unknown }>(await rest(h, OWNER).call('client-plans.seats.get', { subAccountId: clients[0]!.id }), 'read the persisted actual terms').subscription;
    expect(subscription).toMatchObject({ status: 'active', price: scenario === 'historical' ? edited : original, seats: scenario === 'historical' ? 3 : 1 });
  }, 120_000);
}

it('allows the current writer to supply only the revision on insert and keeps the underlying fulfillment function private', async () => {
  const result = await h.pools.migrator.query(`SELECT
    has_column_privilege('mados_app','public.plan_signups','checkout_plan_version','INSERT') AS write_revision,
    has_column_privilege('mados_app','public.plan_signups','checkout_plan_version','UPDATE') AS change_revision,
    has_column_privilege('mados_app','public.plan_signups','checkout_terms','INSERT') AS supply_snapshot,
    has_column_privilege('mados_app','public.plan_signups','checkout_terms','UPDATE') AS change_snapshot,
    has_function_privilege('mados_app','public.account_fulfill_signup_workspace(uuid,uuid)','EXECUTE') AS inner_call`);
  expect(result.rows).toEqual([{ write_revision: true, change_revision: false, supply_snapshot: false, change_snapshot: false, inner_call: false }]);
});
