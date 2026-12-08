// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const code = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const entryOf = (o: Outcome): string | undefined => (o.ok ? o.operation?.entryId : undefined);

async function listing(id: string): Promise<{ id: string; hash: string | null } | null> {
  const { rows } = await h.pools.admin.query<{ id: string; hash: string | null }>('SELECT id::text, private_link_hash AS hash FROM marketplace_listings WHERE id = $1', [id]);
  return rows[0] ?? null;
}

it("regression: a listing's first submit, undone and that undone again, comes back with its private link: the link installs nothing while undone and installs again after", async () => {
  const owner = h.as('Owner of Harbor', { subAccount: null }).driver('rest');
  const app = await owner.call('developer-apps.create', { name: 'Bookings sync', redirectUris: ['https://apps.example/callback'], scopes: ['calendars.view'] });
  expect(app.ok, said(app)).toBe(true);
  const appId = app.ok ? (app.data as { id: string }).id : '';
  const submitted = await owner.call('marketplace.listings.submit', { developerAppId: appId, description: 'Keeps bookings in step with a shared calendar.', supportContact: { email: 'support@harbor.example' } });
  expect(submitted.ok, said(submitted)).toBe(true);
  const link = submitted.ok ? (submitted.data as { privateLinkToken: string | null }).privateLinkToken : null;
  const made = await listing(appId);
  expect({ link: link !== null, hash: made?.hash ?? null }, 'guard: the submit answered its private link and kept its hash').toMatchObject({ link: true });
  const throughLink = async () => code(await h.as('Owner of Juniper', { subAccount: null }).driver('rest').call('apps.install', { developerAppId: appId, link: link ?? '', preview: true }));
  const before = await throughLink();
  const undone = await owner.call('activity-log.undo', { entryId: entryOf(submitted) });
  const whileUndone = await throughLink();
  const redone = await owner.call('activity-log.undo', { entryId: entryOf(undone) });
  expect({ before, undone: said(undone), whileUndone, redone: said(redone), after: await listing(appId), afterRedo: await throughLink() }).toEqual({
    before: 'ok',
    undone: 'ok',
    whileUndone: 'not_found',
    redone: 'ok',
    after: made,
    afterRedo: 'ok',
  });
});
