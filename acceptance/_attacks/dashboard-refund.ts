// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { deliver, usd } from '../_support/money.ts';
import { P, oneTime, paymentAccount, product, visitor } from '../_support/payments.ts';
import { ADMIN, rest } from '../_support/steps.ts';
import { buyOffer, course, entitlementsOf, home, member, monthly as plan, named, offer, settle } from '../_support/memberships.ts';
import { affiliate, commissionsOf, oneTime as once, pays, person, program, referred } from '../marketing/affiliates-support.ts';

interface Refunds {
  rows: string[];
  ledger: number;
}

async function settled(h: Harness): Promise<void> {
  for (let i = 0; i < 3; i++) await h.engine?.settle();
}

async function refundedInDashboard(h: Harness, paymentId: string): Promise<{ delivered: string }> {
  const { rows } = await h.pools.admin.query<{ provider_payment_id: string; payment_account_id: string; amount: string }>(
    'SELECT provider_payment_id, payment_account_id, amount_micros::text AS amount FROM payments.payments WHERE id = $1',
    [paymentId],
  );
  const row = rows[0];
  if (!row) throw new Error(`no payment ${paymentId}`);
  const amountMicros = Number(row.amount);
  const refundId = (await h.fakes.payments.refund(row.provider_payment_id, amountMicros)).id;
  const out = await deliver(h, row.payment_account_id, { type: 'refund.succeeded', data: { paymentId: row.provider_payment_id, refundId, amountMicros } });
  await settled(h);
  return { delivered: out.ok ? 'ok' : JSON.stringify(out.error) };
}

const checks: AttackChecks = {
  async "a refund made in the provider's dashboard while one of ours is pending"({ h, expect }): Promise<{ afterDashboard: Refunds; afterOurs: Refunds; afterRetry: Refunds; atProvider: number }> {
    const account = await paymentAccount(h, expect);
    const p = await product(h, expect, { name: `Refunded twice ${randomUUID().slice(0, 6)}`, oneTime: usd(100), monthly: null });
    const co = expect.done<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(p).id }], customer: { email: `buyer-${randomUUID()}@example.com` } }), 'a checkout');
    const paid = expect.done<{ payment: { id: string } }>(await visitor(h).call('payments.checkouts.complete', { id: co.id, card: P.FAKE_CARD }), 'paying it');
    const paymentId = paid.payment.id;
    const { rows: charged } = await h.pools.admin.query<{ provider_payment_id: string }>('SELECT provider_payment_id FROM payments.payments WHERE id = $1', [paymentId]);
    const chargeId = charged[0]?.provider_payment_id ?? '';
    const made = () => h.fakes.payments.refunds.filter((r) => r.chargeId === chargeId);

    const operationId = randomUUID();
    const refund = { paymentId, amount: usd(40), reason: 'requested_by_customer' };
    const fake = h.fakes.payments as unknown as { refund: (id: string, amount: number, key?: string) => Promise<{ id: string }> };
    const real = fake.refund.bind(fake);
    fake.refund = async (id, amount, key) => {
      await real(id, amount, key);
      throw new Error('socket hang up');
    };
    try {
      await rest(h, ADMIN).call('payments.refunds.create', refund, { operationId });
    } finally {
      fake.refund = real;
    }
    const ours = made()[0]?.id ?? '';
    expect.ok(ours !== '', 'the provider made our refund');

    const names = (id: string | null) => (id === null ? 'none' : id === ours ? 'ours' : id === dashboard ? 'dashboard' : id);
    const now = async (): Promise<Refunds> => {
      const { rows } = await h.pools.admin.query<{ status: string; provider_refund_id: string | null }>('SELECT status, provider_refund_id FROM payments.refunds WHERE payment_id = $1 ORDER BY created_at, id', [paymentId]);
      const { rows: payment } = await h.pools.admin.query<{ refunded: string }>('SELECT refunded_micros::text AS refunded FROM payments.payments WHERE id = $1', [paymentId]);
      return { rows: rows.map((r) => `${r.status} ${names(r.provider_refund_id)}`), ledger: Number(payment[0]?.refunded) };
    };

    const dashboard = (await h.fakes.payments.refund(chargeId, 40_000_000)).id;
    const dash = await deliver(h, account.id, { type: 'refund.succeeded', data: { paymentId: chargeId, refundId: dashboard, amountMicros: 40_000_000 } });
    expect.ok(dash.ok, `the dashboard refund's event is taken: ${JSON.stringify(dash)}`);
    await settled(h);
    const afterDashboard = await now();

    const own = await deliver(h, account.id, { type: 'refund.succeeded', data: { paymentId: chargeId, refundId: ours, amountMicros: 40_000_000 } });
    expect.ok(own.ok, `our refund's event is taken: ${JSON.stringify(own)}`);
    await settled(h);
    const afterOurs = await now();

    await rest(h, ADMIN).call('payments.refunds.create', refund, { operationId });
    await settled(h);
    const afterRetry = await now();

    return { afterDashboard, afterOurs, afterRetry, atProvider: made().reduce((sum, r) => sum + r.amountMicros, 0) };
  },

  async "an Offer bought at checkout and refunded in full in the provider's dashboard"({ h, expect }): Promise<{ delivered: string; before: boolean; opens: boolean; status: string | null }> {
    const yoga = await course(h, expect, 'Yoga basics');
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }], plan(49));
    const bob = await member(h, expect, 'Bob');
    const { paid } = await buyOffer(h, expect, bob, gold.id);
    const before = (await home(expect, bob, 'Bob after buying')).courses.some((c) => c.id === yoga.id);
    const { delivered } = await refundedInDashboard(h, paid.payment?.id ?? '');
    await settle(h);
    const opens = (await home(expect, bob, 'Bob reloading after the refund')).courses.some((c) => c.id === yoga.id);
    const held = (await entitlementsOf(h, expect, bob.contact.id, true)).find((e) => e.offerId === gold.id);
    return { delivered, before, opens, status: held?.status ?? null };
  },

  async "an affiliate's sale refunded in full in the provider's dashboard"({ h, expect }): Promise<{ delivered: string; statuses: string[]; owed: number }> {
    const { program: p, product } = await program(h, expect, 20);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const bob = await person(h, expect, 'Bob');
    await referred(h, expect, ada, bob.id);
    const payment = await pays(h, expect, bob.id, once(product).id);
    const sam = rest(h, 'Sam');
    const until = async (done: (statuses: string[]) => boolean) => {
      const end = Date.now() + 30_000;
      for (;;) {
        await h.engine?.settle();
        const list = await commissionsOf(expect, sam, ada.id);
        if (done(list.map((c) => c.status)) || Date.now() > end) return list;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    };
    const made = await until((s) => s.length === 1);
    expect.equal(made.length, 1, 'the sale made one commission');
    const { delivered } = await refundedInDashboard(h, payment.id);
    const after = await until((s) => s.length > 0 && s.every((x) => x === 'reversed'));
    return { delivered, statuses: after.map((c) => c.status), owed: after.filter((c) => c.status !== 'reversed').reduce((sum, c) => sum + c.commission.amountMicros, 0) };
  },
};

export default checks;
