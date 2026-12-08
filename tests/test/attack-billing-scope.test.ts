// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { bootRecords, ok, rest, OWNER } from './attack-records.ts';

let h: Harness;
let invoice: string;

beforeAll(async () => {
  h = await bootRecords();
  ok(await rest(h, OWNER, null).call('billing.payment-methods.set', { token: 'fake_pm_visa_4242' }), "Harbor's card on file");
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `INSERT INTO billing.invoices (account_id, id, number, kind, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
     VALUES ($1, gen_random_uuid(), 'ATTACK-1', 'renewal', 'open', now(), now() + interval '1 month', now(), '[]', 'USD', 9700000, 0, 9700000, '{}') RETURNING id`,
    [h.world.account('Harbor').id],
  );
  invoice = rows[0]?.id ?? '';
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);

async function inTenant(who: string, place: string | null, text: string, values: unknown[] = []): Promise<number | 'refused'> {
  try {
    return (await h.db.withTenantClient(await h.tenant(who, place), (c: pg.PoolClient) => c.query(text, values))).rowCount ?? 0;
  } catch {
    return 'refused';
  }
}

describe("billing out of a Sub-account session's reach", () => {
  it("reads no card and pays no invoice through the API from a Sub-account, even as the Account's Owner", async () => {
    expect({
      'billing.get': say(await rest(h, OWNER, 'Acme').call('billing.get', {})),
      'billing.invoices.pay': say(await rest(h, OWNER, 'Acme').call('billing.invoices.pay', { id: invoice })),
    }).toEqual({ 'billing.get': 'forbidden', 'billing.invoices.pay': 'forbidden' });
  });

  it("lets no Sub-account transaction read the card, mark the invoice paid or change the Account's row", async () => {
    for (const who of [OWNER, 'Acme Admin', 'Sam']) {
      const tries = {
        'the card': await inTenant(who, 'Acme', 'SELECT card, card_ref FROM billing.accounts WHERE card IS NOT NULL'),
        'paying the invoice': await inTenant(who, 'Acme', `UPDATE billing.invoices SET status = 'paid', paid_at = now() WHERE id = $1`, [invoice]),
        "the Account's row": await inTenant(who, 'Acme', `UPDATE accounts SET suspended_at = NULL, kind = 'agency'`),
        'billing mail': await inTenant(who, 'Acme', 'SELECT * FROM billing.mail'),
      };
      const reached = Object.entries(tries).filter(([, outcome]) => outcome !== 0 && outcome !== 'refused').map(([what]) => what);
      expect(reached, `${who}: ${JSON.stringify(tries)}`).toEqual([]);
    }
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM billing.invoices WHERE id = $1', [invoice]);
    expect(rows[0]?.status).toBe('open');
    const account = await h.pools.admin.query<{ suspended: boolean; kind: string }>('SELECT suspended_at IS NOT NULL AS suspended, kind FROM accounts WHERE id = $1', [h.world.account('Harbor').id]);
    expect(account.rows[0], "Harbor's row is as it was").toEqual({ suspended: false, kind: 'agency' });
  });

  it('lets no tenant transaction read or set where the invoice-number prefixes stand', async () => {
    expect({
      reading: await inTenant('Sam', 'Acme', 'SELECT last_value FROM billing.invoice_prefix'),
      setting: await inTenant(OWNER, null, `SELECT setval('billing.invoice_prefix', 1000)`),
    }).toEqual({ reading: 'refused', setting: 'refused' });
  });

  it(
    "regression: an Account sets its own invoice prefix to the one the sequence gives next, and the next Account cannot get its billing row",
    async () => {
      const claimed = await inTenant(
        OWNER,
        null,
        `UPDATE billing.accounts SET invoice_prefix = lpad(upper(to_hex((SELECT nextval('billing.invoice_prefix')) + 1)), 6, '0')`,
      );
      const quarry = newId();
      await h.pools.admin.query("INSERT INTO accounts (id, name, kind) VALUES ($1, 'Quarry', 'agency')", [quarry]);
      const job: TenantContext = { accountId: quarry, subAccountId: null, principal: { kind: 'system', id: 'due-events' }, permissionVersion: 1 };
      let made = 'ok';
      try {
        await h.db.withTenantClient(job, (c: pg.PoolClient) =>
          c.query('INSERT INTO billing.accounts (account_id, subscription_id, created_at) VALUES ($1, $2, now()) ON CONFLICT (account_id) DO NOTHING', [quarry, newId()]),
        );
      } catch (error) {
        made = (error as Error).message;
      }
      expect(made, `Quarry's billing row, after Harbor set its prefix (${String(claimed)})`).toBe('ok');
    },
  );
});

describe("billing's definers and column grants (account 0007 and 0008, billing 0006, db 0034 and 0036)", () => {
  async function owing(): Promise<string> {
    const { rows } = await h.pools.admin.query<{ id: string }>(
      `INSERT INTO billing.invoices (account_id, id, number, kind, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
       VALUES ($1, gen_random_uuid(), $2, 'renewal', 'open', now(), now() + interval '1 month', now(), '[]', 'USD', 97000000, 0, 97000000, '{}') RETURNING id`,
      [h.world.account('Harbor').id, `OWED-${newId().slice(-6)}`],
    );
    await h.pools.admin.query(`UPDATE accounts SET suspended_at = now(), suspended_for = 'unpaid' WHERE id = $1`, [h.world.account('Harbor').id]);
    return rows[0]?.id ?? '';
  }
  async function settle(): Promise<void> {
    await h.pools.admin.query(`UPDATE accounts SET suspended_at = NULL, suspended_for = NULL WHERE id = $1`, [h.world.account('Harbor').id]);
    await h.pools.admin.query(`UPDATE billing.invoices SET status = 'void' WHERE account_id = $1 AND status = 'open'`, [h.world.account('Harbor').id]);
  }

  it("refuses another Account, a Sub-account session and anyone but the Owner the paying, lifting and closing definers, and lifts no suspension while an invoice is open", async () => {
    const harbor = h.world.account('Harbor').id;
    const invoice = await owing();
    try {
      const tries = {
        "Juniper paying Harbor's invoice": await inTenant('Owner of Juniper', null, `SELECT * FROM billing.invoice_paid($1, $2, now(), 'x', '{}', NULL)`, [harbor, invoice]),
        "Juniper lifting Harbor's suspension": await inTenant('Owner of Juniper', null, 'SELECT billing.lift_suspension($1)', [harbor]),
        'paying it from Acme': await inTenant(OWNER, 'Acme', `SELECT * FROM billing.invoice_paid($1, $2, now(), 'x', '{}', NULL)`, [harbor, invoice]),
        "Juniper closing Harbor": await inTenant('Owner of Juniper', null, 'UPDATE accounts SET closed_at = now() WHERE id = $1', [harbor]),
        "Harbor's Admin closing it": await inTenant('Admin of Harbor', null, 'SELECT account_set_closed(now())'),
        "Harbor's Admin lifting the suspension by hand": await inTenant('Admin of Harbor', null, 'UPDATE accounts SET suspended_at = NULL WHERE id = $1', [harbor]),
        'the Owner lifting it while the invoice is open': await inTenant(OWNER, null, 'SELECT billing.lift_suspension($1)', [harbor]),
      };
      expect(Object.entries(tries).filter(([, outcome]) => outcome !== 'refused').map(([what]) => what), JSON.stringify(tries)).toEqual([]);
      const { rows } = await h.pools.admin.query<{ suspended: string | null; closed: Date | null }>('SELECT suspended_for AS suspended, closed_at AS closed FROM accounts WHERE id = $1', [harbor]);
      expect(rows[0]).toEqual({ suspended: 'unpaid', closed: null });
    } finally {
      await settle();
    }
  });

  it('lets no tenant transaction write an invoice as paid or pick its invoice prefix, and reads Sub-account counts at Account scope only', async () => {
    const juniper = h.world.account('Juniper').id;
    expect({
      'an invoice written as paid': await inTenant(
        'Owner of Juniper',
        null,
        `INSERT INTO billing.invoices (account_id, id, number, kind, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
         VALUES ($1, gen_random_uuid(), 'J-9', 'renewal', 'paid', now(), now(), now(), '[]', 'USD', 0, 0, 0, '{}')`,
        [juniper],
      ),
      'its own prefix': await inTenant('Owner of Juniper', null, `UPDATE billing.accounts SET invoice_prefix = 'AAAAAA'`),
      'counts from a Sub-account': await inTenant('Sam', 'Acme', 'SELECT * FROM tenancy.sub_account_counts()'),
    }).toEqual({ 'an invoice written as paid': 'refused', 'its own prefix': 'refused', 'counts from a Sub-account': 'refused' });
    const own = await h.db.withTenantClient(await h.tenant('Owner of Juniper', null), (c: pg.PoolClient) => c.query<{ held: number }>('SELECT held FROM tenancy.sub_account_counts()'));
    expect(own.rows[0]?.held, "Juniper's own Sub-accounts").toBe(1);
  });

  it(
    "regression: a tenant's own transaction pays its invoice with a made-up payment, lifts its unpaid suspension and gives itself credit and a Plan: invoice_paid takes any payment id, and billing.accounts' money columns stay the app role's to write",
    async () => {
      const harbor = h.world.account('Harbor').id;
      const invoice = await owing();
      try {
        const tries = {
          'paying with a made-up payment': await inTenant('Admin of Harbor', null, `SELECT * FROM billing.invoice_paid($1, $2, now(), 'made-up-payment', '{}', NULL)`, [harbor, invoice]),
          'lifting the suspension': await inTenant('Admin of Harbor', null, 'SELECT billing.lift_suspension($1)', [harbor]),
          'giving itself credit and a Plan': await inTenant(
            'Admin of Harbor',
            null,
            `UPDATE billing.accounts SET credit_micros = 1000000000000, allowance = 9999, status = 'active', period_end = now() + interval '10 years' WHERE account_id = $1`,
            [harbor],
          ),
        };
        const { rows } = await h.pools.admin.query<{ invoice: string; suspended: string | null; credit: string }>(
          `SELECT (SELECT status FROM billing.invoices WHERE id = $2) AS invoice, a.suspended_for AS suspended, b.credit_micros::text AS credit
           FROM accounts a JOIN billing.accounts b ON b.account_id = a.id WHERE a.id = $1`,
          [harbor, invoice],
        );
        expect(rows[0], JSON.stringify(tries)).toEqual({ invoice: 'open', suspended: 'unpaid', credit: '0' });
      } finally {
        await settle();
        await h.pools.admin.query(`UPDATE billing.accounts SET credit_micros = 0 WHERE account_id = $1`, [harbor]);
      }
    },
  );

  it("regression: account_set_closed reopens an Account whose close is final: 40 days on and purged, its Owner's transaction reopens it", async () => {
    const juniper = h.world.account('Juniper').id;
    await h.pools.admin.query(`UPDATE accounts SET closed_at = now() - interval '40 days', purged_at = now() WHERE id = $1`, [juniper]);
    try {
      const reopened = await inTenant('Owner of Juniper', null, 'SELECT account_set_closed(NULL)');
      const { rows } = await h.pools.admin.query<{ closed: boolean }>('SELECT closed_at IS NOT NULL AS closed FROM accounts WHERE id = $1', [juniper]);
      expect({ reopening: reopened, 'still closed': rows[0]?.closed }).toEqual({ reopening: 'refused', 'still closed': true });
    } finally {
      await h.pools.admin.query('UPDATE accounts SET closed_at = NULL, purged_at = NULL WHERE id = $1', [juniper]);
    }
  });
});

describe('billing 0007: money only by definers, from provider-recorded payments', () => {
  async function juniperBilling(): Promise<{ status: string; plan: string | null; credit: string }> {
    const { rows } = await h.pools.admin.query<{ status: string; plan: string | null; credit: string }>(
      'SELECT status, plan_id AS plan, credit_micros::text AS credit FROM billing.accounts WHERE account_id = $1',
      [h.world.account('Juniper').id],
    );
    return rows[0] ?? { status: 'missing', plan: null, credit: '0' };
  }

  it('refuses a tenant transaction the money columns, the provider-recorded payments and the Plans', async () => {
    const juniper = h.world.account('Juniper').id;
    const tries = {
      credit: await inTenant('Owner of Juniper', null, 'UPDATE billing.accounts SET credit_micros = 1000000000 WHERE account_id = $1', [juniper]),
      status: await inTenant('Owner of Juniper', null, `UPDATE billing.accounts SET status = 'active', plan_id = 'agency' WHERE account_id = $1`, [juniper]),
      'a payment': await inTenant('Owner of Juniper', null, `INSERT INTO billing.payments (payment_id, account_id, invoice_id, amount_micros, currency, confirmed_at) VALUES ('pay_forged', $1, $2, 1, 'USD', now())`, [juniper, newId()]),
      'a Plan': await inTenant('Owner of Juniper', null, `UPDATE billing.plans SET price_micros = 0`),
      'paying with a made-up payment': await inTenant(OWNER, null, `SELECT * FROM billing.invoice_paid($1, $2, now(), 'made-up', '{}', NULL)`, [h.world.account('Harbor').id, invoice]),
      "recording a Client plan's payment": await inTenant(OWNER, null, `SELECT account_record_plan_payment($1, 'fake', 'evt_forged', 'paid', 'pay_forged', 1, 'USD')`, [newId()]),
    };
    const applied = await rest(h, OWNER, null).call('client-plans.provider-events.apply', { provider: 'fake', paymentAccountId: newId(), eventId: 'evt_forged', type: 'payment.succeeded', data: {} });
    expect(say(applied), "the Owner calling the provider events' tool").not.toBe('ok');
    expect(Object.entries(tries).filter(([, outcome]) => outcome !== 0 && outcome !== 'refused').map(([what]) => what), JSON.stringify(tries)).toEqual([]);
  });

  it(
    "regression: a tenant's own transaction writes an invoice of nothing whose lines bill a Plan, pays it with no payment, and so starts the agency Plan free and grows its credit without end: invoice_paid pays any total of nothing, and start_paid and change_plan read the lines it wrote",
    async () => {
      const juniper = h.world.account('Juniper').id;
      const start = newId();
      const insert = `INSERT INTO billing.invoices (account_id, id, number, kind, plan_id, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
                      VALUES ($1, $2, $3, $4, $5, date_trunc('second', now()), date_trunc('second', now()) + $6::interval, now(), $7::jsonb, 'USD', 0, 0, 0, '{}')`;
      const pay = `SELECT * FROM billing.invoice_paid($1, $2, now(), NULL, NULL, NULL)`;
      await inTenant('Owner of Juniper', null, insert, [juniper, start, `FREE-${newId().slice(-6)}`, 'start', 'agency', '1 month', JSON.stringify([{ kind: 'plan', amount: { amountMicros: 97_000_000, currency: 'USD' } }])]);
      await inTenant('Owner of Juniper', null, pay, [juniper, start]);
      await inTenant('Owner of Juniper', null, 'SELECT billing.start_paid($1, $2)', [juniper, start]);
      const started = await juniperBilling();
      for (let i = 0; i < 2; i++) {
        await inTenant('Owner of Juniper', null, 'SELECT billing.change_plan($1, $2, $3, NULL)', [juniper, 'business', 88_000_000]);
        const proration = newId();
        await inTenant('Owner of Juniper', null, insert, [juniper, proration, `FREE-P${i}-${newId().slice(-6)}`, 'proration', 'agency', '0 days', JSON.stringify([{ kind: 'proration', amount: { amountMicros: 1, currency: 'USD' } }])]);
        await inTenant('Owner of Juniper', null, pay, [juniper, proration]);
        await inTenant('Owner of Juniper', null, 'SELECT billing.change_plan($1, $2, 0, $3)', [juniper, 'agency', proration]);
      }
      const after = await juniperBilling();
      expect({ started: started.status === 'active' && started.plan === 'agency', credit: after.credit }).toEqual({ started: false, credit: '0' });
    },
  );
});
