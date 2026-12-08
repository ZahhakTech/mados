// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { cloneTemplate, dropDatabase } from '../src/database.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { deliver } from './attack-payments.ts';

const price = { currency: 'USD', amountMicros: 99_000_000 };

async function attention(h: Harness) {
  const result = ok<{ items: { about?: { id: string }; detail?: string }[] }>(
    await rest(h).call('needs-attention.list', {}), 'read unresolved setup',
  );
  return result.items;
}

it('recovers a previously receipted Snapshot purchase on startup and keeps the ordinary role refusal for its Admin', async () => {
  const database = await cloneTemplate();
  let legacyPrincipal = '';
  const earlier = await boot({ database, engine: true, runtimeRegistry: registry => ({
    ...registry, get(name) {
      const tool = registry.get(name);
      if (!tool || name !== 'client-plans.signups.set-up') return tool;
      return { ...tool, async handler(input, context) {
        if (context.tenant.principal.id === legacyPrincipal) {
          await context.db!.query('SELECT account_create_signup_sub_account($1,$2)', [input['signupId'], randomUUID()]);
          throw new Error('The historical writer unexpectedly created a workspace');
        }
        return tool.handler(input, context);
      } };
    },
  }) });
  let active: Harness | undefined = earlier;
  try {
    const owner = rest(earlier);
    const brand = earlier.world.brand('Harbor Digital');
    const account = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), 'connect synthetic seller').account;
    ok(await deliver(earlier, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'ready the seller');
    ok(await owner.call('brands.payment-account.set', { brandId: brand.id, paymentAccountId: account.id }), 'select the selling account');
    const field = ok<{ id: string }>(await rest(earlier, OWNER, 'Acme').call('custom-values.create', { name: 'Onboarding greeting', value: 'Welcome from Harbor' }), 'write source material');
    const snapshot = ok<{ id: string }>(await owner.call('snapshots.create', {
      name: 'Buyer onboarding', fromSubAccountId: earlier.world.subAccount('Acme').id, items: [{ kind: 'custom-value', id: field.id }],
    }), 'save onboarding Snapshot');
    const received = [];
    for (const [label, restricted] of [['Studio', false], ['Limited', true]] as const) {
      const email = label.toLowerCase() + '@snapshot-buyer.example';
      const plan = ok<{ id: string }>(await owner.call('client-plans.create', {
        brandId: brand.id, name: label + ' subscription', price, interval: 'month', snapshotId: snapshot.id, perSeat: true, seats: 1,
      }), 'publish Snapshot subscription');
      const checkout = ok<{ checkoutId: string }>(await earlier.anonymous('Harbor Digital').driver('rest').call('client-plans.checkout', {
        clientPlanId: plan.id, businessName: label + ' onboarding', email,
      }), 'open buyer checkout');
      ok(await owner.call('client-plans.update', { id: plan.id, price: { ...price, amountMicros: 198_000_000 }, seats: 3 }), 'change future prices');
      if (restricted) {
        const role = ok<{ id: string }>(await owner.call('roles.create', { name: 'Client reader', rights: { contacts: ['view'] } }), 'create a genuine role without Client plans');
        await earlier.pools.migrator.query('UPDATE client_plans SET set_up_built_in=NULL, set_up_role_id=$2 WHERE id=$1', [plan.id, role.id]);
      } else legacyPrincipal = 'client-plan:' + plan.id;
      const payment = { id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { checkoutId: checkout.checkoutId, paymentId: 'pay_' + randomUUID(), ...price } };
      ok(await deliver(earlier, account.id, payment), 'accept verified payment');
      await earlier.engine?.settle();
      const signup = (await earlier.pools.migrator.query<{ id: string; paid: boolean; business: string | null }>(
        'SELECT id, paid_at IS NOT NULL AS paid, sub_account_id AS business FROM plan_signups WHERE checkout_id=$1', [checkout.checkoutId],
      )).rows[0]!;
      expect(signup).toMatchObject({ paid: true, business: null });
      await expect.poll(async () => (await attention(earlier)).find(i => i.about?.id === signup.id)?.detail).toMatch(restricted ? /permission|right|role|access/i : /changing the same things/i);
      const acknowledged = (await earlier.pools.migrator.query(
        "SELECT e.event_id FROM outbox_events e JOIN outbox_receipts r USING(event_id) WHERE e.event_type='client-plans.signup.paid' AND e.data->>'signupId'=$1 AND r.consumer='account.plan-setup'", [signup.id],
      )).rows;
      expect(acknowledged).toHaveLength(1);
      received.push({ signupId: signup.id, email, payment });
    }
    await earlier.pools.migrator.query("UPDATE outbox_events SET data=data-'reason' WHERE event_type='client-plans.signup.stuck' AND data->>'signupId'=ANY($1::text[])", [received.map(r => r.signupId)]);
    await earlier.close();
    active = undefined;
    const healed = received[0]!;
    const denied = received[1]!;
    for (let run = 0; run < 2; run++) {
      const current = await boot({ database, engine: true });
      active = current;
      const state = async () => (await current.pools.migrator.query<{ business: string | null; invitation: string | null }>(
        'SELECT sub_account_id AS business, purchaser_invitation_id AS invitation FROM plan_signups WHERE id=$1 AND set_up_at IS NOT NULL', [healed.signupId],
      )).rows;
      await expect.poll(async () => (await state()).length, { timeout: 12_000 }).toBe(1);
      const { business, invitation } = (await state())[0]!;
      expect(business).toBeTruthy();
      expect(invitation).toBeTruthy();
      const staff = (await current.signedIn(current.world.user(OWNER).email, { subAccountId: business! })).driver('rest');
      const values = async () => ok<{ customValues: { name: string; value: string }[] }>(await staff.call('custom-values.list', {}), 'check applied Snapshot content').customValues;
      await expect.poll(values, { timeout: 12_000 }).toContainEqual(expect.objectContaining({ name: 'Onboarding greeting', value: 'Welcome from Harbor' }));
      const invitations = ok<{ invitations: { id: string; email: string }[] }>(await staff.call('users.invitations.list', {}), 'read the original buyer invitation').invitations;
      expect(invitations).toMatchObject([{ id: invitation, email: healed.email }]);
      const plan = ok<{ subscription: unknown }>(await rest(current).call('client-plans.seats.get', { subAccountId: business }), 'read the recovered terms');
      expect(plan.subscription).toMatchObject({ price, seats: 1, status: 'active' });
      ok(await deliver(current, account.id, healed.payment), 'redeliver the same verified payment');
      const counts = await current.pools.migrator.query(
        "SELECT (SELECT count(*)::int FROM plan_payments WHERE provider_payment_id=$1 AND kind='paid') AS payments, (SELECT count(*)::int FROM outbox_events WHERE event_type='client-plans.signup.paid' AND data->>'signupId'=$2) AS paid_events, (SELECT count(*)::int FROM outbox_events WHERE event_type='client-plans.signup.set-up' AND data->>'signupId'=$2) AS completed", [healed.payment.data.paymentId, healed.signupId],
      );
      expect(counts.rows).toEqual([{ payments: 1, paid_events: 1, completed: 1 }]);
      const remaining = await attention(current);
      expect(remaining.some(i => i.about?.id === denied.signupId)).toBe(true);
      expect(remaining.some(i => i.about?.id === healed.signupId)).toBe(false);
      const deniedWorkspace = await current.pools.migrator.query('SELECT sub_account_id FROM plan_signups WHERE id=$1', [denied.signupId]);
      expect(deniedWorkspace.rows).toEqual([{ sub_account_id: null }]);
      await current.close();
      active = undefined;
    }
  } finally {
    await active?.close();
    await dropDatabase(database);
  }
}, 150_000);
