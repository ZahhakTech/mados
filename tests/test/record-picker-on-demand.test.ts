// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { openRequest, person, roleRow, template } from './attack-documents-request.ts';
import { draft, key, manual, ok, OWNER, rest } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 180_000);
afterAll(async () => { await h?.close(); });

function contactReads(page: BrowserPage) {
  const lists: string[] = [];
  const gets: string[] = [];
  page.on('request', req => {
    const { pathname, searchParams } = new URL(req.url());
    if (pathname.endsWith('/api/contacts/list')) lists.push(searchParams.get('filter') ?? '');
    if (pathname.endsWith('/api/contacts/get')) gets.push(searchParams.get('id') ?? '');
  });
  return { lists, gets };
}

it('an empty portal invite searches Contacts on the first arrow key, then lets the User select and remove a recipient', async () => {
  const ari = await person(h, 'Ari', 'Leyton');
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  try {
    await page.goto(browser.path('Acme', 'memberships/members'));
    await page.getByTestId('member-invite').waitFor();
    await page.waitForLoadState('networkidle');
    const { lists } = contactReads(page);
    await page.getByTestId('member-invite').click();
    const who = page.getByTestId('invite-contacts');
    const field = who.getByRole('combobox');
    await field.waitFor();
    await page.waitForLoadState('networkidle');
    expect(lists).toEqual([]);
    await field.press('ArrowDown');
    const search = page.getByRole('combobox', { name: 'Search by name, email or phone' });
    await expect.poll(() => lists.length).toBe(1);
    await search.fill('Leyton');
    await page.getByRole('option', { name: ari.name }).waitFor();
    await expect.poll(() => lists.some(input => input.includes('Leyton'))).toBe(true);
    await search.press('Enter');
    await who.getByText(ari.name, { exact: true }).waitFor();
    await who.getByRole('button', { name: 'Remove' }).click();
    expect(await who.getByText(ari.name, { exact: true }).count()).toBe(0);
    await field.click();
    await search.fill('Leyton');
    await page.getByRole('option', { name: ari.name }).click();
    await who.getByText(ari.name, { exact: true }).waitFor();
  } finally { await page.context().close(); }
}, 180_000);

it('a saved workflow Contact outside the default page is named from one point read without opening the picker', async () => {
  const people = [];
  for (let i = 0; i < 21; i++) people.push(await person(h, 'Morgan', `Carter${i}`));
  const { contacts } = ok<{ contacts: { id: string }[] }>(await rest(h).call('contacts.list', { limit: 20 }), 'reading the default page');
  const outside = people.find(p => !contacts.some(c => c.id === p.id));
  if (!outside) throw new Error('expected a saved Contact outside the default page');
  const step = { id: key(), kind: 'tool', tool: 'contacts.merge.apply', input: { keepId: '{{record.id}}', mergeId: outside.id } };
  const wf = await draft(h, manual([step]));
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  try {
    const { lists, gets } = contactReads(page);
    await page.goto(browser.path('Acme', `automation/workflows/${wf.id}?step=${step.id}`));
    await page.getByRole('combobox', { name: `Contact: ${outside.name}` }).waitFor();
    await page.waitForLoadState('networkidle');
    expect(lists).toEqual([]);
    expect(gets.filter(input => input.includes(outside.id))).toHaveLength(1);
  } finally { await page.context().close(); }
}, 180_000);

it('a document shows the known name of its newly created recipient before the email detail read answers', async () => {
  const tp = await template(h, 'Consultation booking confirmation');
  const { page, panel } = await openRequest(await h.browser(), { width: 1440, height: 900 }, tp.id);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const row = roleRow(panel, 'Client');
    await row.getByTestId('request-new-contact').click();
    const form = row.getByTestId('request-new-contact-form');
    await form.getByTestId('new-contact-first').fill('Eden');
    await form.getByTestId('new-contact-last').fill('Hartley');
    await form.getByTestId('new-contact-email').fill('eden.hartley@example.com');
    await page.waitForLoadState('networkidle');
    const { lists, gets } = contactReads(page);
    await page.route(url => url.pathname.endsWith('/api/contacts/get'), async route => { await gate; await route.continue(); });
    await form.getByTestId('new-contact-add').click();
    const chosen = row.getByRole('combobox', { name: /Eden Hartley/ });
    await chosen.waitFor();
    await expect.poll(() => gets.length).toBe(1);
    expect(await row.getByText('eden.hartley@example.com', { exact: true }).count()).toBe(0);
    expect(lists).toEqual([]);
    release();
    await row.getByText('eden.hartley@example.com', { exact: true }).waitFor();
  } finally { release(); await page.context().close(); }
}, 180_000);
