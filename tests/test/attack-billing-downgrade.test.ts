// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it, describe } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { AGENCY, CARD_1881, DAY, OWNER, STUDIO, billing, call, declineNext, invoices, ok, onPlan, passTo, withHarness } from './attack-billing.ts';

const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);

type Name = 'Acme' | 'Birch' | 'Cedar' | 'Delta' | 'Echo' | 'Fern';

interface Six {
  keep: string[];
  ids: Record<Name, string>;
}

async function sixOpen(h: Harness): Promise<Six> {
  const add = async (name: string) => ok<{ id: string }>(await call(h, OWNER, null, 'clients.create', { name, timeZone: 'America/New_York' }), `adding ${name}`).id;
  const ids: Record<Name, string> = {
    Acme: h.world.subAccount('Acme').id,
    Birch: h.world.subAccount('Birch').id,
    Cedar: h.world.subAccount('Cedar').id,
    Delta: await add('Delta'),
    Echo: await add('Echo'),
    Fern: await add('Fern'),
  };
  const open = await openNames(h);
  if (open.length !== 6) throw new Error(`Harbor should have 6 open, has ${open.join(', ')}`);
  return { ids, keep: [ids.Acme, ids.Birch, ids.Delta, ids.Fern] };
}

async function openNames(h: Harness): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ name: string }>('SELECT name FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL AND paused_at IS NULL ORDER BY name', [h.world.account('Harbor').id]);
  return rows.map((r) => r.name);
}
async function pausedNames(h: Harness): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ name: string }>('SELECT name FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL AND paused_at IS NOT NULL ORDER BY name', [h.world.account('Harbor').id]);
  return rows.map((r) => r.name);
}

async function suspendedAfterTrial(h: Harness): Promise<{ six: Six; invoiceId: string; totalMicros: number }> {
  ok(await call(h, OWNER, null, 'billing.subscription.start', { planId: AGENCY }), 'Harbor starts the Agency trial');
  const trial = await billing(h);
  if (trial.status !== 'trialing' || trial.trialEndsAt === null) throw new Error(`Harbor is not on a trial: ${JSON.stringify(trial)}`);
  const six = await sixOpen(h);
  declineNext(h);
  await passTo(h, Date.parse(trial.trialEndsAt) + 1_000);
  const due = await billing(h);
  const pastDue = due.pastDueSince;
  if (due.openInvoiceId === null || pastDue === null) throw new Error(`the trial's end left no open invoice: ${JSON.stringify(due)}`);
  for (const days of [1, 3, 5]) {
    declineNext(h);
    await passTo(h, Date.parse(pastDue) + days * DAY + 60_000);
  }
  await passTo(h, Date.parse(pastDue) + 7 * DAY + 60_000);
  const after = await billing(h);
  if (!after.suspended || after.plan?.id !== AGENCY) throw new Error(`Harbor is not suspended on Agency: ${JSON.stringify(after)}`);
  const invoice = (await invoices(h)).find((i) => i.id === due.openInvoiceId);
  if (!invoice || invoice.status !== 'open') throw new Error(`the Agency invoice is not open: ${JSON.stringify(invoice)}`);
  return { six, invoiceId: invoice.id, totalMicros: invoice.total.amountMicros };
}

describe('moving down to a Plan that holds fewer Sub-accounts than are open', () => {
  it("regression: a suspended Account whose Agency trial ended unpaid cannot move to Studio with 6 open, and cannot pause any: the move says to pause 2 first, and pausing is refused while suspended", async () => {
    await withHarness(async (h) => {
      const { six } = await suspendedAfterTrial(h);
      const started = await call(h, OWNER, null, 'billing.subscription.start', { planId: STUDIO });
      const changed = await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO });
      const paused = await call(h, OWNER, null, 'clients.pause', { id: six.ids.Cedar });
      const saying = (outcome: Outcome, words: string, as: string) => (said(outcome).startsWith('invalid_input') && said(outcome).includes(words) ? as : said(outcome));
      expect({
        start: saying(started, 'already on the Agency Plan: change it with billing.plan.change instead', 'refused: change the Plan instead'),
        change: saying(changed, 'there are 6: pause or delete 2 Sub-accounts first', 'refused: pause or delete 2 first'),
        pause: paused.ok ? 'ok' : { code: paused.error.code, standing: paused.error.standing },
        open: await openNames(h),
      }).toEqual({
        start: 'refused: change the Plan instead',
        change: 'refused: pause or delete 2 first',
        pause: { code: 'forbidden', standing: { kind: 'account-suspended', why: 'unpaid' } },
        open: ['Acme', 'Birch', 'Cedar', 'Delta', 'Echo', 'Fern'],
      });
    });
  });

  it('regression: a suspended Account whose Agency trial ended unpaid moves to Studio in one call naming the 4 to keep open: the other 2 are paused, Studio starts, the suspension lifts, and the unpaid Agency invoice is voided, not charged', async () => {
    await withHarness(async (h) => {
      const { six, invoiceId, totalMicros } = await suspendedAfterTrial(h);
      const mark = h.fakes.payments.sent.length;
      const moved = await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO, keepActive: six.keep });
      const now = await billing(h);
      const agency = (await invoices(h)).find((i) => i.id === invoiceId);
      const charged = h.fakes.payments.sent.slice(mark).filter((c) => c.customer === h.world.account('Harbor').id);
      expect({
        move: said(moved),
        plan: now.plan?.id,
        suspended: now.suspended,
        agencyInvoice: agency?.status,
        agencyCharged: charged.some((c) => c.amountMicros === totalMicros),
        open: await openNames(h),
        paused: await pausedNames(h),
      }).toEqual({
        move: 'ok',
        plan: STUDIO,
        suspended: false,
        agencyInvoice: 'void',
        agencyCharged: false,
        open: ['Acme', 'Birch', 'Delta', 'Fern'],
        paused: ['Cedar', 'Echo'],
      });
    });
  });

  it('regression: an Account in good standing on Agency moves to Studio with 6 open in one call naming the 4 to keep open: the other 2 are paused, and the rest of the period is credited as now', async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      const six = await sixOpen(h);
      const mark = h.fakes.payments.sent.length;
      const moved = await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO, keepActive: six.keep });
      const proration = moved.ok ? (moved.data as { proration: { charged: unknown; credited: { amountMicros: number } | null } }).proration : null;
      expect({
        move: said(moved),
        plan: (await billing(h)).plan?.id,
        charged: proration === null ? 'no answer' : proration.charged,
        credited: (proration?.credited?.amountMicros ?? 0) > 0,
        chargesToCard: h.fakes.payments.sent.slice(mark).filter((c) => c.customer === h.world.account('Harbor').id).length,
        open: await openNames(h),
        paused: await pausedNames(h),
      }).toEqual({
        move: 'ok',
        plan: STUDIO,
        charged: null,
        credited: true,
        chargesToCard: 0,
        open: ['Acme', 'Birch', 'Delta', 'Fern'],
        paused: ['Cedar', 'Echo'],
      });
    });
  });

  it('regression: Sub-accounts paused by a move down keep their data, and resume once the Plan has room again after moving back up to Agency', async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      const six = await sixOpen(h);
      const cedar = six.ids.Cedar;
      const contact = ok<{ id: string }>(await call(h, OWNER, 'Cedar', 'contacts.create', { firstName: 'Kept', lastName: 'Through the pause' }), 'a Contact in Cedar');
      const down = await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO, keepActive: six.keep });
      expect(said(down), 'moving down to Studio, keeping Acme, Birch, Delta and Fern').toBe('ok');
      expect(await pausedNames(h), 'paused by the move').toEqual(['Cedar', 'Echo']);
      const whilePaused = await call(h, OWNER, 'Cedar', 'contacts.get', { id: contact.id });
      expect(whilePaused.ok ? (whilePaused.data as { firstName: string }).firstName : said(whilePaused), "Cedar's Contact, read by Account staff while paused").toBe('Kept');
      expect(said(await call(h, OWNER, null, 'clients.resume', { id: cedar })), 'resuming Cedar on Studio, with no room').toMatch(/^invalid_input/);
      ok(await call(h, OWNER, null, 'billing.plan.change', { planId: AGENCY }), 'Harbor moves back up to Agency');
      expect({
        cedar: said(await call(h, OWNER, null, 'clients.resume', { id: cedar })),
        echo: said(await call(h, OWNER, null, 'clients.resume', { id: six.ids.Echo })),
      }).toEqual({ cedar: 'ok', echo: 'ok' });
      const kept = await call(h, OWNER, 'Cedar', 'contacts.get', { id: contact.id });
      expect({ contact: kept.ok ? (kept.data as { firstName: string }).firstName : said(kept), open: await openNames(h) }).toEqual({
        contact: 'Kept',
        open: ['Acme', 'Birch', 'Cedar', 'Delta', 'Echo', 'Fern'],
      });
    });
  });
});

describe('a move down with a new card, and the Sub-accounts named to keep', () => {
  const state = async (h: Harness, invoiceId: string) => ({
    plan: (await billing(h)).plan?.id,
    suspended: (await billing(h)).suspended,
    agencyInvoice: (await invoices(h)).find((i) => i.id === invoiceId)?.status,
    open: await openNames(h),
    paused: await pausedNames(h),
  });

  it('regression: a suspended Account moving to Studio with a new card that is declined changes nothing: still suspended on Agency, its invoice open, all 6 open', async () => {
    await withHarness(async (h) => {
      const { six, invoiceId } = await suspendedAfterTrial(h);
      const before = await state(h, invoiceId);
      declineNext(h);
      const moved = await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO, keepActive: six.keep, paymentMethodToken: CARD_1881 });
      expect({ refused: !moved.ok, now: await state(h, invoiceId) }, said(moved)).toEqual({ refused: true, now: before });
      expect(before).toEqual({ plan: AGENCY, suspended: true, agencyInvoice: 'open', open: ['Acme', 'Birch', 'Cedar', 'Delta', 'Echo', 'Fern'], paused: [] });
    });
  });

  it("regression: a suspended Account moving to Studio with a good new card is charged once, for Studio alone at the launch price its Agency trial's place keeps; the Agency invoice is voided and the suspension lifts", async () => {
    await withHarness(async (h) => {
      const { six, invoiceId, totalMicros } = await suspendedAfterTrial(h);
      const mark = h.fakes.payments.sent.length;
      const moved = await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO, keepActive: six.keep, paymentMethodToken: CARD_1881 });
      const charges = h.fakes.payments.sent.slice(mark).filter((c) => c.customer === h.world.account('Harbor').id).map((c) => c.amountMicros);
      expect({ move: said(moved), charges, agencyCharged: charges.includes(totalMicros), now: await state(h, invoiceId) }).toEqual({
        move: 'ok',
        charges: [19_000_000],
        agencyCharged: false,
        now: { plan: STUDIO, suspended: false, agencyInvoice: 'void', open: ['Acme', 'Birch', 'Delta', 'Fern'], paused: ['Cedar', 'Echo'] },
      });
    });
  });

  it("regression: keepActive names what stays open: none pauses all 6; five (past Studio's 4), an unknown id or another Account's Sub-account is refused and changes nothing", async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      const six = await sixOpen(h);
      const juniper = h.world.subAccount('Juniper');
      const refusals: [string, string[]][] = [
        ['five, past the 4 Studio holds', [...six.keep, six.ids.Cedar]],
        ['an unknown id', [six.ids.Acme, '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b']],
        ["another Account's Sub-account", [six.ids.Acme, juniper.id]],
      ];
      for (const [what, keepActive] of refusals) {
        const out = await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO, keepActive });
        expect({ refused: !out.ok, plan: (await billing(h)).plan?.id, open: (await openNames(h)).length }, `${what}: ${said(out)}`).toEqual({ refused: true, plan: AGENCY, open: 6 });
      }
      const none = await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO, keepActive: [] });
      expect({ move: said(none), plan: (await billing(h)).plan?.id, open: await openNames(h), paused: await pausedNames(h) }).toEqual({
        move: 'ok',
        plan: STUDIO,
        open: [],
        paused: ['Acme', 'Birch', 'Cedar', 'Delta', 'Echo', 'Fern'],
      });
    });
  });
});
