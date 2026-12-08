// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest, usd } from './attack-payments.ts';

let h: Harness;
const members: { contactId: string; label: string; affiliate: string; commission: string; payout: string }[] = [];

beforeAll(async () => {
  h = await boot();
  const owner = rest(h);
  const programs: string[] = [];
  for (const name of ['Studio referrals', 'Summer referrals']) {
    programs.push(ok<{ id: string }>(await owner.call('affiliate-programs.create', {
      name, commission: { type: 'percent', percent: 10, per: 'sale' }, waitingDays: 0, referralWindowDays: 90,
    }), 'create the referral program').id);
  }
  const people: { contactId: string; label: string }[] = [];
  for (const [position, label] of ['Vera Moss', 'Francis North', 'Iris Dean', 'Dylan Ray', 'morgan@example.com', 'Otto Reed'].entries()) {
    const contact = ok<{ id: string }>(await owner.call('contacts.create', position === 4 ? { email: label } : { firstName: label, email: 'partner-' + position + '@example.com' }), 'create the partner Contact');
    people.push({ contactId: contact.id, label });
  }
  const customer = ok<{ id: string }>(await owner.call('contacts.create', { firstName: 'Studio customer' }), 'create a separate referred buyer');
  for (const [index, person] of [...people, people[1]!].entries()) {
    const programId = programs[index === people.length ? 1 : 0]!;
    const affiliate = ok<{ id: string }>(await owner.call('affiliates.create', { programId, contactId: person.contactId }), 'join the program');
    const commission = ok<{ id: string }>(await owner.call('affiliates.sales.add', { affiliateId: affiliate.id, contactId: customer.id, amount: usd(20 + index) }), 'enter the synthetic referred sale');
    const payout = ok<{ id: string }>(await owner.call('affiliate-payouts.record', { affiliateId: affiliate.id, note: 'Already settled outside the app' }), 'record the existing settlement');
    members.push({ ...person, affiliate: affiliate.id, commission: commission.id, payout: payout.id });
  }
  ok(await owner.call('affiliates.update', { id: members[2]!.affiliate, status: 'paused' }), 'pause one partner');
}, 150_000);
afterAll(async () => { await h?.close(); });

it.each(['affiliates', 'commissions', 'payouts'] as const)('shows the correct Contact of each %s row with one scoped read', async list => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const reads: URL[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/contacts/get') || (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids'))) reads.push(url);
  });
  try {
    await page.goto(browser.path('Acme', 'marketing?type=affiliates&list=' + list));
    const singular = list === 'commissions' ? 'commission' : list === 'payouts' ? 'payout' : 'affiliate';
    const table = page.getByTestId(list + '-table');
    for (const member of members) {
      await table.getByTestId(singular + '-row-' + member[singular]).getByText(member.label, { exact: true }).waitFor();
    }
    const ids = [...new Set(members.map(member => member.contactId))].sort();
    expect(reads.map(url => [url.pathname, url.searchParams.get('count'), url.searchParams.getAll('ids').sort()])).toEqual([['/api/contacts/list', 'false', ids]]);

    if (list === 'affiliates') {
      const paused = members[2]!;
      const asked = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === '/api/contacts/list' && url.searchParams.getAll('ids').join() === paused.contactId;
      });
      await page.getByTestId('affiliate-state-filter').click();
      await page.getByRole('option', { name: 'Paused', exact: true }).click();
      expect((await asked).status()).toBe(200);
      const row = table.getByTestId('affiliate-row-' + paused.affiliate);
      await row.getByText(paused.label, { exact: true }).waitFor();
      expect(await table.locator('tbody tr').count()).toBe(1);
      await row.click();
      await page.getByTestId('affiliate-sheet').getByText(paused.label, { exact: true }).first().waitFor();
    }
  } finally { await page.context().close(); }
}, 100_000);
