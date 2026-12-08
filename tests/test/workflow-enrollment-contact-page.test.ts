// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { BrowserPage } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { asRole, live, manual, note, ok, OWNER, rest, role } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 180_000);
afterAll(async () => { await h?.close(); });

function contactReads(page: BrowserPage) {
  const batches: URL[] = [];
  const singles: string[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids')) batches.push(url);
    if (url.pathname.endsWith('/api/contacts/get')) singles.push(url.searchParams.get('id') ?? '');
  });
  return { batches, singles };
}

async function waitForNames(page: BrowserPage, count: number, open: () => Promise<unknown>) {
  const [response] = await Promise.all([
    page.waitForResponse(res => {
      const url = new URL(res.url());
      return url.pathname.endsWith('/api/contacts/list') && url.searchParams.getAll('ids').length === count;
    }),
    open(),
  ]);
  expect(response.status()).toBe(200);
  expect(await response.finished()).toBeNull();
}

it('labels twelve workflow enrollments in enrollment order with one Contact read, and opens the selected history', async () => {
  const owner = rest(h);
  const wf = await live(h, manual([note('Spring workshop follow-up')]));
  const ids = new Map<string, string>();
  for (const firstName of ['Mira','Zoe','Dalia','Nina','Arun','Tessa','Ines','Carlo','Will','Iona','Lin','Orla']) {
    const contact = ok<{ id: string }>(await owner.call('contacts.create', { firstName, lastName: 'Finch' }), 'create the workshop participant');
    ids.set(contact.id, firstName + ' Finch');
  }
  ok(await owner.call('workflows.enrol', { workflowId: wf.id, recordIds: [...ids.keys()] }), 'enroll all workshop participants');
  const current = ok<{ enrollments: { id: string; record: { id: string } }[] }>(await owner.call('workflows.enrollments.list', { workflowId: wf.id, limit: 50 }), 'read the actual enrollment order').enrollments;
  expect(current).toHaveLength(12);
  const selected = current[4]!;
  ok(await owner.call('workflows.enrollments.remove', { ids: [selected.id] }), 'end the selected enrollment');

  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const reads = contactReads(page);
  try {
    await waitForNames(page, ids.size, () => page.goto(browser.path('Acme', 'automation/workflows/' + wf.id + '?tab=history')));
    const labels = page.getByTestId('enrollment-row').locator('td:first-child button');
    await page.getByRole('button', { name: ids.get(selected.record.id)!, exact: true }).waitFor();
    expect(await labels.allTextContents()).toEqual(current.map(e => ids.get(e.record.id)));
    expect({ singles: reads.singles.length, batches: reads.batches.length }).toEqual({ singles: 0, batches: 1 });
    expect(reads.batches[0]!.searchParams.getAll('ids').sort()).toEqual([...ids.keys()].sort());
    expect(reads.batches[0]!.searchParams.get('count')).toBe('false');

    await page.getByTestId('history-status').click();
    await waitForNames(page, 1, () => page.getByRole('option', { name: 'Ended', exact: true }).click());
    await page.getByRole('button', { name: ids.get(selected.record.id)!, exact: true }).waitFor();
    expect(await labels.allTextContents()).toEqual([ids.get(selected.record.id)]);
    expect(reads.batches.map(url => url.searchParams.getAll('ids').length)).toEqual([12, 1]);
    expect(reads.batches[1]!.searchParams.getAll('ids')).toEqual([selected.record.id]);
    expect(reads.singles).toEqual([]);

    const details = page.waitForRequest(req => {
      const url = new URL(req.url());
      return url.pathname.endsWith('/api/workflows/enrollments/get') && url.searchParams.get('id') === selected.id;
    });
    await labels.first().click();
    await details;
    const sheet = page.getByTestId('enrollment-sheet');
    await sheet.getByText(ids.get(selected.record.id)!, { exact: true }).waitFor();
    expect(reads.singles).toEqual([selected.record.id]);
  } finally { await page.context().close(); }
}, 120_000);

it('names the assigned Contacts a staff member can see, including a redacted label and an assignment changed during loading', async () => {
  const owner = rest(h);
  const wf = await live(h, manual([note('Follow up the morning class')]));
  const kim = h.world.user('Kim').id;
  const create = async (input: Record<string, unknown>) => ok<{id: string}>(await owner.call('contacts.create', input), 'create a class participant').id;
  const retained = await create({ firstName: 'Asha', ownerId: kim });
  const nameless = await create({ email: 'morning-class@example.com', ownerId: kim });
  const moved = await create({ firstName: 'Leon', ownerId: kim });
  const other = await create({ firstName: 'Sylvia', ownerId: h.world.user('Sam').id });
  ok(await owner.call('workflows.enrol', { workflowId: wf.id, recordIds: [retained, nameless, moved, other] }), 'enroll the class');

  await asRole(h, 'Kim', { ...role(), onlyAssigned: true, hiddenFields: ['email'] }, async () => {
    const browser = await h.browser();
    const page = await browser.page({ as: 'Kim', subAccount: 'Acme' });
    const reads = contactReads(page);
    try {
      await page.route('**/api/contacts/list?**', async route => {
        const url = new URL(route.request().url());
        if (url.searchParams.getAll('ids').includes(moved)) {
          ok(await owner.call('records.owner.set', { recordId: moved, ownerId: h.world.user('Sam').id }), 'reassign the participant while names are loading');
        }
        await route.continue();
      });
      await page.goto(browser.path('Acme', 'automation/workflows/' + wf.id + '?tab=history'));
      const labels = page.getByTestId('enrollment-row').locator('td:first-child button');
      await page.getByRole('button', { name: 'Asha', exact: true }).waitFor();
      expect({ singles: reads.singles.length, batches: reads.batches.length }).toEqual({ singles: 0, batches: 1 });
      expect(reads.batches[0]!.searchParams.getAll('ids').sort()).toEqual([retained, moved, nameless].sort());
      await expect.poll(async () => (await labels.allTextContents()).sort()).toEqual(['A Contact', 'Asha', 'No name']);
    } finally { await page.context().close(); }
  });
}, 120_000);
