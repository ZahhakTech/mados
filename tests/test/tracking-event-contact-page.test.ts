// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { freshToken, identify, ok, outsideSite, OWNER, secretOf, signOf, staff, track, visitorOf } from './attack-outside-tracking.ts';

it('names recent visitors from one scoped page and opens the Contact associated with a return visit', async () => {
  const h = await boot({ template: await acceptanceTemplate() });
  try {
    const site = await outsideSite(h);
    const visitor = visitorOf(h, site);
    const secret = await secretOf(h);
    const people = [];
    for (const firstName of ['Lucy', 'Alex', 'Kenji', 'Nora', 'Sana', 'Nico']) {
      const email = firstName.toLowerCase() + '@printshop.example';
      const token = freshToken();
      const { id } = ok<{ id: string }>(await staff(h).call('contacts.create', { firstName, lastName: 'Hale', email }), 'open the customer record');
      ok(await identify(visitor, site, { email, signature: signOf(secret, email), visitorToken: token }), 'identify the customer');
      const event = 'Requested samples for ' + firstName;
      ok(await track(visitor, site, { name: event, visitorToken: token }), 'request samples');
      people.push({ id, name: firstName + ' Hale', email, token, event });
    }
    const returning = people[2]!;
    ok(await track(visitor, site, { name: 'Collected samples', visitorToken: returning.token }), 'record the return visit');
    ok(await track(visitor, site, { name: 'Opened the catalogue', visitorToken: freshToken() }), 'record an anonymous visit');

    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    try {
      const lists: URL[] = [];
      const gets: string[] = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids')) lists.push(url);
        if (url.pathname.endsWith('/api/contacts/get')) gets.push(url.searchParams.get('id') ?? '');
      });
      await page.goto(browser.path('Acme', 'settings/external-tracking'));
      const rows = page.getByTestId('tracking-event');
      for (const person of people) {
        const link = rows.filter({ hasText: person.event }).getByRole('link', { name: person.name, exact: true });
        await link.waitFor();
        expect(await link.getAttribute('href')).toContain(person.id);
      }
      const again = rows.filter({ hasText: 'Collected samples' }).getByRole('link', { name: returning.name });
      await again.waitFor();
      const anonymous = rows.filter({ hasText: 'Opened the catalogue' });
      await anonymous.getByText('Visitor not known', { exact: true }).waitFor();
      expect(await anonymous.getByRole('link').count()).toBe(0);
      expect(await rows.count()).toBe(8);
      const listing = { pointReads: [...gets], groups: lists.map(url => ({
        ids: url.searchParams.getAll('ids').sort(), count: url.searchParams.get('count'),
      })) };
      await again.click();
      await page.getByTestId('record-name').filter({ hasText: returning.name, visible: true }).waitFor();
      expect(new URL(page.url()).pathname).toContain(returning.id);
      expect(listing).toEqual({ pointReads: [], groups: [{ ids: people.map(person => person.id).sort(), count: 'false' }] });
    } finally { await page.context().close(); }
  } finally { await h.close(); }
}, 180_000);
