// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-records.ts';

it('reads the names of distinct registration Contacts together, leaves anonymous rows empty and opens the selected submission', async () => {
  const h = await boot();
  try {
    const owner = rest(h);
    const form = ok<{ id: string; projectId: string }>(await owner.call('sites.forms.create', {
      name: 'Workshop registration', fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }],
    }), 'create registration');
    ok(await owner.call('sites.forms.update', { id: form.id, publish: true }), 'publish registration');
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const submit = async (email: string) => ok<{ status: string; contactId: string | null; submissionId: string }>(await visitor.call('sites.forms.submit', {
      formId: form.id, answers: { email },
    }), 'submit registration');
    const people = [];
    for (const firstName of ['Arden', 'Lina', 'Jude', 'Mara', 'Wyatt', 'Noor']) {
      const email = firstName.toLowerCase() + '@workshop.example';
      const { id } = ok<{ id: string }>(await owner.call('contacts.create', { firstName, lastName: 'Taylor', email }), 'create attendee');
      const sent = await submit(email);
      expect(sent).toMatchObject({ status: 'saved', contactId: null });
      people.push({ id, name: firstName + ' Taylor', email, submissionId: sent.submissionId });
    }
    const first = people[0]!;
    expect(await submit(first.email)).toMatchObject({ status: 'saved', contactId: null });
    ok(await owner.call('sites.forms.update', { id: form.id, contactless: true, publish: true }), 'accept anonymous registrations');
    const anonymousEmail = 'walkin@workshop.example';
    expect(await submit(anonymousEmail)).toMatchObject({ status: 'saved', contactId: null });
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
      const [contactPage] = await Promise.all([
        page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname.endsWith('/api/contacts/list') && url.searchParams.getAll('ids').length === people.length;
        }),
        page.goto(browser.path('Acme', `sites/${form.projectId}?type=form&view=submissions`)),
      ]);
      expect(contactPage.status()).toBe(200);
      expect(await contactPage.finished()).toBeNull();
      const rows = page.getByTestId('submission-row');
      const labels = rows.locator('td:nth-child(3)');
      await labels.getByText(people[1]!.name, { exact: true }).waitFor();
      expect((await labels.allTextContents()).sort()).toEqual([...people.map(p => p.name), first.name, '—'].sort());
      const anon = rows.filter({ hasText: anonymousEmail });
      expect(await anon.locator('td:nth-child(3)').innerText()).toBe('—');
      expect(gets).toEqual([]);
      expect(lists).toHaveLength(1);
      expect(lists[0]!.searchParams.get('count')).toBe('false');
      expect(lists[0]!.searchParams.getAll('ids').sort()).toEqual(people.map(p => p.id).sort());
      const selected = people[3]!;
      await rows.filter({ hasText: selected.email }).getByTestId('submission-open').click();
      const sheet = page.getByTestId('submission-sheet');
      await sheet.getByText(selected.name, { exact: true }).waitFor();
      expect(await sheet.getByText(selected.email, { exact: true }).isVisible()).toBe(true);
      expect(gets).toEqual([selected.id]);
    } finally { await page.context().close(); }
  } finally { await h.close(); }
}, 180_000);
