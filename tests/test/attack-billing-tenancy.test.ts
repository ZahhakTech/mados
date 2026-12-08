// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import type { Outcome } from '../src/index.ts';
import {
  ACME_ADMIN,
  ACME_USER,
  ADMIN,
  AGENCY,
  DAY,
  JUNIPER,
  NOTHING,
  OWNER,
  STUDIO,
  asApp,
  billing,
  call,
  chargesSince,
  code,
  invoices,
  lastEntryOf,
  ok,
  onPlan,
  passPeriod,
  passTo,
  suspend,
  touch,
  withHarness,
} from './attack-billing.ts';
import { connectNumber } from './attack-conversations.ts';

const TABLES = ['billing.accounts', 'billing.invoices', 'billing.mail', 'billing.activity'] as const;
const why = (outcome: Outcome) => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);

describe("one Account's billing against another's", () => {
  it("keeps each Account's billing rows, invoices, mail and activity to itself in the database", async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      await touch(h, 'Acme');
      await onPlan(h, STUDIO, 'Juniper');
      const harbor = h.world.account('Harbor').id;
      const juniper = h.world.account('Juniper').id;
      for (const table of TABLES) {
        const own = await asApp(h, OWNER, null, `SELECT count(*)::int AS n FROM ${table} WHERE account_id = $1`, [harbor]);
        expect('rows' in own && Number(own.rows[0]?.['n']) > 0, `Harbor reads its own ${table}: ${JSON.stringify(own)}`).toBe(true);
        expect(await asApp(h, JUNIPER, null, `SELECT account_id FROM ${table} WHERE account_id = $1`, [harbor]), `Juniper reads Harbor's ${table}`).toEqual({ rows: [], count: 0 });
        const seen = await asApp(h, JUNIPER, null, `SELECT DISTINCT account_id::text AS a FROM ${table}`);
        expect('rows' in seen ? seen.rows.map((r) => r['a']) : seen, `all Juniper reads of ${table} is its own`).toEqual(expect.not.arrayContaining([harbor]));
      }
      const changes: Record<string, [string, unknown[]]> = {
        'giving Harbor credit': ['UPDATE billing.accounts SET credit_micros = credit_micros + 1000000 WHERE account_id = $1', [harbor]],
        "voiding Harbor's invoices": ["UPDATE billing.invoices SET status = 'void' WHERE account_id = $1", [harbor]],
        'suspending Harbor': ["UPDATE public.accounts SET suspended_at = now(), suspended_for = 'unpaid' WHERE id = $1", [harbor]],
      };
      for (const [what, [sql, params]] of Object.entries(changes)) {
        const outcome = await asApp(h, JUNIPER, null, sql, params);
        expect('error' in outcome || (outcome.count === 0 && outcome.rows.length === 0), `${what}: ${JSON.stringify(outcome)}`).toBe(true);
      }
      const refused: Record<string, [string, unknown[]]> = {
        'an invoice for Harbor': [
          `INSERT INTO billing.invoices (account_id, id, number, kind, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
           VALUES ($1, gen_random_uuid(), 'FORGED', 'start', 'paid', now(), now(), now(), '[]', 'USD', 0, 0, 0, '{}')`,
          [harbor],
        ],
        'a billing row for Harbor': ['INSERT INTO billing.accounts (account_id, subscription_id, created_at) VALUES ($1, gen_random_uuid(), now())', [harbor]],
        'mail to Harbor': ["INSERT INTO billing.mail (account_id, id, recipients, subject, body) VALUES ($1, gen_random_uuid(), '{x@example.com}', 's', 'b')", [harbor]],
        'activity of its own': ["INSERT INTO billing.activity VALUES ($1, now(), $2, now(), 'x')", [juniper, h.world.subAccount('Juniper').id]],
        'deleting its own invoices': ['DELETE FROM billing.invoices WHERE account_id = $1', [juniper]],
        "reading the billing job's cursor": ['SELECT * FROM billing.cursor', []],
      };
      for (const [what, [sql, params]] of Object.entries(refused)) expect(await asApp(h, JUNIPER, null, sql, params), what).toHaveProperty('error');
      const after = await billing(h);
      expect([after.credit.amountMicros, after.suspended, (await invoices(h)).map((i) => i.status)], 'Harbor is as it was').toEqual([0, false, ['paid']]);
    });
  });

  it("answers another Account's invoice, its payment and its cancel's undo exactly as ids that name nothing, and changes nothing", async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      const [inv] = await invoices(h);
      if (!inv) throw new Error('Harbor has no invoice');
      ok(await call(h, OWNER, null, 'billing.subscription.cancel', {}), 'Harbor cancels');
      const entry = await lastEntryOf(h, 'Harbor', 'billing.subscription.cancel');
      const mark = h.fakes.payments.sent.length;
      for (const [tool, theirs, none] of [
        ['billing.invoices.get', { id: inv.id }, { id: NOTHING }],
        ['billing.invoices.pay', { id: inv.id }, { id: NOTHING }],
        ['activity-log.undo', { entryId: entry }, { entryId: NOTHING }],
      ] as const) {
        const answer = why(await call(h, JUNIPER, null, tool, theirs));
        expect(answer, `${tool} on Harbor's`).toBe(why(await call(h, JUNIPER, null, tool, none)));
        expect(answer, tool).toMatch(/^not_found/);
      }
      const b = await billing(h);
      expect([b.cancelAt !== null, chargesSince(h, mark).length], "Harbor's cancel stands and nothing was charged").toEqual([true, 0]);
    });
  });

  it("regression: a Sub-account's session reads its Account's card, invoices and billing mail, and marks its invoice paid and lifts its suspension, in the database", async () => {
    await withHarness(async (h) => {
      const open = await suspend(h);
      for (const table of ['billing.accounts', 'billing.invoices', 'billing.mail']) {
        expect(await asApp(h, ACME_ADMIN, 'Acme', `SELECT * FROM ${table}`), `Acme Admin reads ${table}`).toMatchObject({ count: 0 });
      }
      await asApp(h, ACME_ADMIN, 'Acme', "UPDATE billing.invoices SET status = 'paid' WHERE status = 'open'");
      await asApp(h, ACME_ADMIN, 'Acme', 'UPDATE public.accounts SET suspended_at = NULL, suspended_for = NULL WHERE id = tenancy.account_id()');
      const b = await billing(h);
      expect([b.suspended, b.openInvoiceId], 'Harbor stays suspended with its invoice open').toEqual([true, open]);
    });
  });
});

describe('a suspended or closed Account', () => {
  it('leaves its staff, agents, routines and Apps only billing, telling Account staff why and anyone else only that the service is unavailable', async () => {
    await withHarness(async (h) => {
      const key = ok<{ key: { id: string }; secret: string }>(
        await call(h, ACME_ADMIN, 'Acme', 'keys.create', { name: 'Acme key', kind: 'scoped', rights: { contacts: ['view', 'create'] } }),
        'Acme Admin makes a key',
      );
      const app = h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest');
      ok(await app.call('contacts.list', { limit: 1 }), "Acme's key works before");
      await suspend(h);
      expect(why(await call(h, OWNER, null, 'clients.list', {})), "the Owner's client list").toMatch(/^forbidden: .*suspended until its open invoice is paid/);
      ok(await call(h, ADMIN, null, 'billing.get', {}), 'billing still answers its Admin');
      const unavailable = 'forbidden: This service is unavailable right now.';
      expect(why(await call(h, ACME_USER, 'Acme', 'contacts.list', { limit: 1 })), "Acme's User").toBe(unavailable);
      expect(why(await app.call('contacts.list', { limit: 1 })), "Acme's key").toBe(unavailable);
      expect(why(await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('contacts.list', { limit: 1 })), "the Owner's assistant in Acme").toMatch(/^forbidden: .*suspended/);
      ok(await h.assistant(OWNER, { subAccount: null }).driver('mcp').call('billing.get', {}), "the Owner's assistant reads billing");
      for (const d of h.routine(OWNER, { subAccount: 'Acme' }).drivers) expect(why(await d.call('contacts.list', { limit: 1 })), `the Owner's routine over ${d.surface}`).toMatch(/^forbidden: /);
      const others: [string, unknown][] = [
        ['activity-log.undo', { entryId: NOTHING }],
        ['approvals.list', {}],
      ];
      for (const [tool, input] of others) expect(code(await call(h, OWNER, null, tool, input)), tool).toBe('forbidden');
    });
  });

  it('regression: a message scheduled before a suspension is sent while the Account is suspended', async () => {
    await withHarness(async (h) => {
      const b = await onPlan(h, AGENCY);
      const number = await connectNumber(h, 'Acme');
      const contact = ok<{ id: string }>(await call(h, 'Sam', 'Acme', 'contacts.create', { firstName: 'Ada', phone: '+15555550199' }), 'a Contact');
      const at = Date.parse(b.currentPeriodEnd ?? '') + 8 * DAY + 3_600_000;
      const body = `Scheduled ${h.clock.now()}`;
      ok(await call(h, 'Sam', 'Acme', 'conversations.send', { contactId: contact.id, channel: 'sms', channelAccountId: number.id, body, scheduledAt: new Date(at).toISOString() }), 'Sam schedules an SMS');
      await suspend(h);
      const mark = h.fakes.sms.sent.length;
      await passTo(h, at + 120_000);
      expect((await billing(h)).suspended, 'Harbor is suspended when the time comes').toBe(true);
      expect(h.fakes.sms.sent.slice(mark).filter((m) => m.body.startsWith(body)), 'nothing is sent while suspended').toEqual([]);
    });
  });

  it('regression: an Account reopened after its Plan ended while it was closed works with no Plan, never billed or suspended', async () => {
    await withHarness(async (h) => {
      const b = await onPlan(h, STUDIO, 'Juniper');
      const end = Date.parse(b.currentPeriodEnd ?? '');
      await passTo(h, end - DAY);
      ok(await call(h, JUNIPER, null, 'accounts.close', { confirmName: 'Juniper' }), 'the Owner closes Juniper');
      await passTo(h, end + 60_000);
      ok(await call(h, JUNIPER, null, 'accounts.reopen', {}), 'the Owner reopens Juniper');
      ok(await call(h, JUNIPER, null, 'clients.resume', { id: h.world.subAccount('Juniper').id }), 'and resumes its Sub-account');
      const mark = h.fakes.payments.sent.length;
      await passTo(h, h.clock.now() + 70 * DAY);
      const works = (await call(h, JUNIPER, 'Juniper', 'contacts.list', { limit: 1 })).ok;
      const charged = chargesSince(h, mark, 'Juniper').length > 0;
      expect({ works, charged }, "Juniper's staff work only on a Plan that is billed").not.toEqual({ works: true, charged: false });
    });
  });
});

describe("billing's counts against the caller's reach", () => {
  it('regression: an Admin who reaches only some Sub-accounts sees an estimate of those alone, and moves the Account to a Plan whose limit its Sub-accounts exceed', async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      await passPeriod(h);
      for (const name of ['Acme', 'Birch', 'Cedar']) await touch(h, name);
      ok(await call(h, OWNER, null, 'users.reach.set', { userId: h.world.user(ADMIN).id, reach: { subAccountIds: [h.world.subAccount('Acme').id] } }), "the Admin's reach is Acme");
      const active = async (who: string) => ok<{ active: number }>(await call(h, who, null, 'billing.estimate.get', {}), `${who}'s estimate`).active;
      expect(await active(ADMIN), "the Admin's estimate counts what the invoice bills").toBe(await active(OWNER));
      ok(await call(h, OWNER, null, 'clients.create', { name: 'Delta', timeZone: 'America/New_York' }), 'a fourth Sub-account');
      ok(await call(h, OWNER, null, 'clients.create', { name: 'Echo', timeZone: 'America/New_York' }), 'a fifth Sub-account');
      expect(code(await call(h, ADMIN, null, 'billing.plan.change', { planId: STUDIO })), 'moving 5 open Sub-accounts to a Plan of 4').toBe('invalid_input');
    });
  });
});
