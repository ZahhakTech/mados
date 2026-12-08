// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { company } from './attack-companies.ts';
import { opportunity, pipeline } from './attack-opportunities.ts';
import { OWNER, bootPayments, ok, rest, usd } from './attack-payments.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';

let h: Harness;
let n = 0;

beforeAll(async () => {
  h = await bootPayments();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Entry {
  id: string;
  type: string;
  refId: string | null;
  summary: string;
}

const userId = (name: string) => h.world.user(name).id;

async function contact(ownerId?: string): Promise<string> {
  n += 1;
  return ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: `Timeline${n}`, email: `timeline-${n}-${Date.now()}@example.com`, ...(ownerId ? { ownerId } : {}) }), 'adding a Contact').id;
}

async function invoice(contactId: string, links: { companyId?: string; opportunityId?: string } = {}) {
  return ok<{ id: string; number: string; status: string }>(
    await rest(h).call('payments.invoices.create', { contactId, lines: [{ description: 'Setup', unitAmount: usd(123.45), quantity: 1 }], ...links }),
    'drafting an invoice',
  );
}

async function timeline(who: string, recordId: string, types?: string[]): Promise<Entry[]> {
  return ok<{ entries: Entry[] }>(await rest(h, who).call('records.timeline.list', { recordId, limit: 200, ...(types ? { types } : {}) }), `${who} reading a timeline`).entries;
}

const invoicesIn = (entries: Entry[], id: string) => entries.filter((e) => e.refId === id || e.id.includes(id));

describe('an invoice on a timeline', () => {
  it('shows on the Contact, Company and Opportunity it is for, with its number, status and total, and on no other Record', async () => {
    const ada = await contact();
    const bob = await contact();
    const firm = await company(h);
    const deal = await opportunity(h, await pipeline(h), { contactId: ada });
    const made = await invoice(ada, { companyId: firm.id, opportunityId: deal.id });
    for (const [what, id] of [['Contact', ada], ['Company', firm.id], ['Opportunity', deal.id]] as const) {
      const found = invoicesIn(await timeline(OWNER, id), made.id);
      expect(found, `the ${what}'s timeline`).toHaveLength(1);
      expect(found[0]?.type).toBe('payment');
      expect(found[0]?.summary, `the ${what}'s entry`).toContain(made.number);
      expect(found[0]?.summary, `the ${what}'s entry`).toMatch(/123\.45/);
    }
    expect(invoicesIn(await timeline(OWNER, bob), made.id), "another Contact's timeline").toHaveLength(0);
    expect(invoicesIn(await timeline(OWNER, ada, ['note']), made.id), 'a timeline filtered to notes').toHaveLength(0);
  });

  it('stays off the timeline of a User whose Role has no view in Payments', async () => {
    const ada = await contact();
    const made = await invoice(ada);
    await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS } }, async () => {
      expect(invoicesIn(await timeline('Kim', ada), made.id), 'all types').toHaveLength(0);
      expect(invoicesIn(await timeline('Kim', ada, ['payment']), made.id), 'payments only').toHaveLength(0);
    });
  });

  it("stays off a Company's and an Opportunity's timeline for a User who may view Payments but not the invoice's Contact", async () => {
    const kim = userId('Kim');
    const bob = await contact(userId('Sam'));
    const firm = await company(h, { ownerId: kim });
    const deal = await opportunity(h, await pipeline(h), { contactId: bob, ownerId: kim });
    const made = await invoice(bob, { companyId: firm.id, opportunityId: deal.id });
    const rights = { contacts: STAFF_ACTIONS, companies: STAFF_ACTIONS, opportunities: STAFF_ACTIONS, payments: ['view'] as const };
    await asRole(h, 'Kim', { rights, onlyAssigned: true }, async () => {
      expect(ok(await rest(h, 'Kim').call('companies.get', { id: firm.id }), 'Kim opening her Company')).toBeTruthy();
      expect(invoicesIn(await timeline('Kim', firm.id), made.id), "her Company's timeline").toHaveLength(0);
      const dealTimeline = await rest(h, 'Kim').call('records.timeline.list', { recordId: deal.id, limit: 200 });
      if (dealTimeline.ok) expect(invoicesIn((dealTimeline.data as { entries: Entry[] }).entries, made.id), "her Opportunity's timeline").toHaveLength(0);
    });
    expect(invoicesIn(await timeline(OWNER, firm.id), made.id), 'the Owner sees it there').toHaveLength(1);
  });

  it('shows to a User who may view Payments and sees the Contact, under an assigned-only Role', async () => {
    const ada = await contact(userId('Kim'));
    const made = await invoice(ada);
    await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS, payments: ['view'] }, onlyAssigned: true }, async () => {
      expect(invoicesIn(await timeline('Kim', ada), made.id)).toHaveLength(1);
    });
  });
});
