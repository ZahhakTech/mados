// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-payments.ts';
import { person } from './attack-payments-lifecycle.ts';

it('reads the people in the manual queue together and keeps the runner on its original ordered actions', async () => {
  const h = await boot();
  try {
    const staff = rest(h);
    const people = [];
    for (const firstName of ['Mila', 'Erin', 'Juno', 'Cora', 'Tina', 'Lars']) people.push(await person(h, firstName, 'Finch'));
    const actions = [];
    for (const index of [0, 1, 2, 3, 4, 5, 0]) {
      const contact = people[index]!;
      const fromText = index === 1;
      const input = fromText ? { kind: 'sms', message: 'Confirm the Tuesday pickup.' } : { kind: 'call' };
      const queued = ok<{ id: string }>(await staff.call('conversations.manual-actions.create', { contactId: contact.id, ...input }), 'queue the manual action');
      actions.push({ id: queued.id, name: contact.firstName + ' Finch', contactId: contact.id });
    }
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    const reads: URL[] = [];
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.pathname === '/api/contacts/get' || url.pathname === '/api/contacts/list') reads.push(url);
    });
    await page.goto(browser.path('Acme', 'conversations/manual-actions'));
    const rows = page.getByTestId('manual-row');
    for (const [index, action] of actions.entries()) {
      const name = rows.nth(index).getByRole('link', { name: action.name, exact: true });
      await name.waitFor();
      expect(await name.getAttribute('href')).toBe(browser.path('Acme', 'contacts/' + action.contactId));
    }
    expect(await rows.count()).toBe(actions.length);
    await page.getByTestId('manual-start').click();
    const runner = page.getByTestId('manual-runner');
    await runner.getByText(actions[0]!.name, { exact: true }).waitFor();
    expect(reads.map(url => [url.pathname, url.searchParams.get('count'), url.searchParams.getAll('ids').sort()])).toEqual([
      ['/api/contacts/list', 'false', people.map(row => row.id).sort()],
    ]);
    await runner.getByTestId('manual-runner-done').click();
    await runner.getByText(actions[1]!.name, { exact: true }).waitFor();
    expect(await runner.getByTestId('manual-text').inputValue()).toBe('Confirm the Tuesday pickup.');
    await runner.getByTestId('manual-runner-skip').click();
    await runner.getByText(actions[2]!.name, { exact: true }).waitFor();
    expect(await runner.getByRole('link').getAttribute('href')).toBe(browser.path('Acme', 'contacts/' + actions[2]!.contactId));
    const list = async (status: string) => ok<{ actions: { id: string }[] }>(await staff.call('conversations.manual-actions.list', { status }), 'read ' + status + ' actions').actions.map(row => row.id);
    expect(await list('done')).toEqual([actions[0]!.id]);
    expect(await list('skipped')).toEqual([actions[1]!.id]);
    expect(await list('pending')).toEqual(actions.slice(2).map(row => row.id));
    expect(reads.filter(url => url.pathname.endsWith('/get'))).toHaveLength(0);
    expect(h.fakes.sms.sent).toHaveLength(0);
    expect(h.fakes.voice.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 120_000);
