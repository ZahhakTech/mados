// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Page } from '@playwright/test';
import { expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-records.ts';

async function participants(h: Harness) {
  const people = [];
  for (const firstName of ['Arden', 'Mina', 'Jules', 'Lina', 'Nora', 'Kai', 'Tess', 'Finn']) {
    const email = firstName.toLowerCase() + '@workshop.example';
    const person = ok<{id: string}>(await rest(h).call('contacts.create', { firstName, lastName: 'Rowan', email }), 'enroll a local workshop participant');
    people.push({ id: person.id, name: firstName + ' Rowan' });
  }
  return people;
}

function observeNames(page: Page) {
  const lists: URL[] = [];
  const gets: URL[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids')) lists.push(url);
    if (url.pathname.endsWith('/api/contacts/get')) gets.push(url);
  });
  return (ids: string[], visit: number) => {
    expect(gets.map(r => r.searchParams.get('id'))).toEqual([]);
    expect(lists).toHaveLength(visit + 1);
    expect(lists[visit]!.searchParams.get('count')).toBe('false');
    expect(lists[visit]!.searchParams.getAll('ids').sort()).toEqual([...ids].sort());
  };
}

it('reads all Offer-holder names on one page and revokes access for exactly the selected participant', async () => {
  const h = await boot();
  try {
    const owner = rest(h);
    const people = await participants(h);
    const ids = people.map(p => p.id);
    const group = ok<{id: string}>(await owner.call('memberships.communities.create', { name: 'Evening workshop' }), 'create the workshop community');
    const offer = ok<{id: string}>(await owner.call('memberships.offers.create', { name: 'Workshop access', items: [{ kind: 'community', id: group.id }] }), 'create the access Offer');
    ok(await owner.call('memberships.offers.publish', { id: offer.id }), 'publish access');
    ok(await owner.call('memberships.entitlements.grant', { offerId: offer.id, contactIds: ids }), 'grant the workshop places');
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    try {
      const checkReads = observeNames(page);
      await page.goto(browser.path('Acme', 'memberships/offers/' + offer.id));
      const rows = page.getByTestId('holder-row');
      for (const person of people) await rows.filter({ hasText: person.name }).getByText('Active', { exact: true }).waitFor();
      checkReads(ids, 0);
      const selected = people[3]!;
      await rows.filter({ hasText: selected.name }).getByTestId('holder-revoke').click();
      await rows.filter({ hasText: selected.name }).waitFor({ state: 'detached' });
      for (const person of people.filter(p => p.id !== selected.id)) await rows.filter({ hasText: person.name }).getByText('Active', { exact: true }).waitFor();
      const current = ok<{entitlements: {contactId: string; status: string}[]}>(await owner.call('memberships.entitlements.list', { offerId: offer.id, includeEnded: true }), 'read back the grant change');
      expect(current.entitlements.filter(e => e.status === 'revoked').map(e => e.contactId)).toEqual([selected.id]);
      expect(current.entitlements.filter(e => e.status === 'active')).toHaveLength(people.length - 1);
    } finally { await page.context().close(); }
  } finally { await h.close(); }
}, 150000);

it('reads distinct issued Certificate holders once and updates the names and statuses for a filtered template', async () => {
  const h = await boot();
  try {
    const owner = rest(h);
    const people = await participants(h);
    const first = people[0]!;
    const ids = people.map(p => p.id);
    ok(await owner.call('memberships.members.invite', { contactIds: ids }), 'invite the participants as Members');
    const template = async (name: string) => ok<{id: string}>(await owner.call('memberships.certificates.templates.update', { name, title: name, body: 'Completed the workshop.' }), 'save ' + name);
    const attendance = await template('Workshop attendance');
    const advanced = await template('Advanced workshop');
    const issue = async (templateId: string, contactIds: string[]) => ok<{certificates: {id: string; number: string; contactId: string}[]}>(await owner.call('memberships.certificates.issue', { templateId, contactIds }), 'issue the certificates').certificates;
    const all = await issue(attendance.id, ids);
    const [extra] = await issue(advanced.id, [first.id]);
    expect(extra).toBeDefined();
    ok(await owner.call('memberships.certificates.revoke', { id: extra!.id }), 'revoke the extra certificate');
    ok(await owner.call('contacts.update', { id: first.id, firstName: 'Ari' }), 'update the holder name');
    first.name = 'Ari Rowan';
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    try {
      const checkReads = observeNames(page);
      await page.goto(browser.path('Acme', 'memberships/certificates'));
      const rows = page.getByTestId('certificate-row');
      const currentNames = new Map(people.map(p => [p.id, p.name]));
      for (const c of [...all, extra!]) {
        const row = rows.filter({ hasText: c.number });
        await row.getByText(currentNames.get(c.contactId)!, { exact: true }).waitFor();
        expect(await row.locator('td').nth(4).innerText()).toBe(c.id === extra!.id ? 'Revoked' : 'Valid');
      }
      checkReads(ids, 0);
      await page.getByRole('combobox', { name: 'Template' }).click();
      await page.getByRole('option', { name: 'Advanced workshop' }).click();
      await expect.poll(() => rows.count()).toBe(1);
      await rows.getByText(first.name, { exact: true }).waitFor();
      expect(await rows.getByText(extra!.number, { exact: true }).isVisible()).toBe(true);
      expect(await rows.getByText('Revoked', { exact: true }).isVisible()).toBe(true);
      checkReads([first.id], 1);
    } finally { await page.context().close(); }
  } finally { await h.close(); }
}, 150000);
