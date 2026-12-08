// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Page } from '@playwright/test';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { asRole } from './attack-records.ts';

let h: Harness;
let contact: string;
let birchContact: string;

beforeAll(async () => {
  h = await boot();
  const acme = rest(h, OWNER, 'Acme');
  const birch = rest(h, OWNER, 'Birch');
  contact = ok<{ id: string }>(await acme.call('contacts.create', { firstName: 'Solene', lastName: 'Auditor' }), 'create the synthetic Acme contact').id;
  for (let i = 0; i < 205; i++) {
    ok(await acme.call('contacts.update', { id: contact, firstName: 'Solene ' + i }), 'change the synthetic Acme contact');
  }
  birchContact = ok<{ id: string }>(await birch.call('contacts.create', { firstName: 'Birch', lastName: 'Private' }), 'create another business’s synthetic contact').id;
}, 240_000);
afterAll(async () => { await h?.close(); });

type Entry = { id: string; action: string; lines: { recordId: string }[] };
type LogPage = { entries: Entry[]; cursor: string | null };

async function activityRead(page: Page, action: () => Promise<unknown>, accepts: (query: URLSearchParams) => boolean) {
  const response = page.waitForResponse(result => {
    const url = new URL(result.url());
    return url.pathname === '/api/activity-log/list' && accepts(url.searchParams);
  }, { timeout: 12_000 });
  const [result] = await Promise.all([response, action()]);
  expect(result.status()).toBe(200);
  const input = new URL(result.url()).searchParams;
  expect(input.get('limit')).toBe('50');
  return { input, data: (await result.json() as { data: LogPage }).data };
}

it.each(['Account', 'business'] as const)('opens the original contact creation beyond two hundred real changes in the %s settings log and resets both filters', async scope => {
  const account = scope === 'Account';
  const audience = account ? null : 'Acme';
  const at = account ? '/agency/settings/activity' : '/s/' + h.world.subAccount('Acme').id + '/settings/activity';
  const page = await (await h.browser()).page({ as: OWNER, subAccount: audience });
  try {
    await page.setViewportSize({ width: account ? 1440 : 390, height: 844 });
    const record = (query: URLSearchParams) => query.get('recordId') === contact;
    let batch = await activityRead(page, () => page.goto(at + '?record=' + contact), q => record(q) && !q.has('cursor'));
    expect(batch.input.get('wholeAccount')).toBe(account ? 'true' : null);
    const seen = new Set<string>();
    const next = page.getByTestId('activity-pages-next');
    for (let n = 0; n < 5; n++) {
      expect(batch.data.entries).toHaveLength(n < 4 ? 50 : 6);
      for (const entry of batch.data.entries) {
        expect(entry.lines.some(line => line.recordId === contact)).toBe(true);
        expect(seen.has(entry.id)).toBe(false);
        seen.add(entry.id);
      }
      if (n < 4) {
        const cursor = batch.data.cursor;
        expect(cursor).toBeTruthy();
        batch = await activityRead(page, () => next.click({ timeout: 8_000 }), q => record(q) && q.get('cursor') === cursor);
      }
    }
    expect(seen.size).toBe(206);
    expect(batch.data.cursor).toBeNull();
    expect(batch.data.entries.at(-1)?.action).toBe('contacts.create');
    await page.getByTestId('activity-table').getByText('Add a Contact', { exact: true }).waitFor();

    const filtered = await activityRead(page, () => page.getByRole('searchbox', { name: 'Filter by module' }).fill('contacts'),
      q => record(q) && q.get('module') === 'contacts' && !q.has('cursor'));
    expect(filtered.data.entries[0]?.action).toBe('contacts.update');
    await activityRead(page, () => next.click(), q => record(q) && q.get('cursor') === filtered.data.cursor);
    const all = await activityRead(page, () => page.getByRole('button', { name: 'Show all changes' }).click(),
      q => !q.has('recordId') && !q.has('cursor') && q.get('module') === 'contacts');
    expect(all.data.entries[0]?.lines.some(line => line.recordId === (account ? birchContact : contact))).toBe(true);
  } finally { await page.close(); }
}, 100_000);

it('keeps a named staff user’s account activity inside their assigned business across every page', async () => {
  await asRole(h, 'Sam', { rights: { settings: ['manage-settings'], contacts: ['view'] } }, async () => {
    const user = rest(h, 'Sam');
    let cursor: string | null = null;
    const ids = new Set<string>();
    do {
      const result: LogPage = ok(await user.call('activity-log.list', { wholeAccount: true, module: 'contacts', limit: 50, ...(cursor ? { cursor } : {}) }), 'read named staff activity');
      for (const entry of result.entries) {
        for (const line of entry.lines) ids.add(line.recordId);
      }
      cursor = result.cursor;
    } while (cursor);
    expect(ids.has(contact)).toBe(true);
    expect(ids.has(birchContact)).toBe(false);
    expect(await user.call('activity-log.list', { wholeAccount: true, recordId: birchContact })).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
}, 90_000);
