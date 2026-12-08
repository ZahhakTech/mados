// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-account.ts';

let h: Harness;
let business: string;
beforeAll(async () => {
  h = await boot();
  business = h.world.subAccount('Acme').id;
}, 150_000);
afterAll(async () => { await h?.close(); });

function contact(id: string) {
  return rest(h, 'Acme Owner', 'Acme').call('contacts.get', { id }).then(result =>
    ok<{ ownerId: string | null; followerIds: string[] }>(result, 'read the saved Contact’s owner and followers'));
}

async function openContact(id: string) {
  const page = await (await h.browser()).page({ as: 'Acme Owner', subAccount: 'Acme' });
  const staffReads: { removed: boolean; scope: string | undefined }[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/users/list') {
      staffReads.push({ removed: url.searchParams.get('removed') === 'true', scope: request.headers()['sub-account-id'] });
    }
  });
  await page.goto('/s/' + business + '/contacts/' + id);
  await page.getByTestId('people-card').waitFor();
  return { page, staffReads };
}

it('opens a saved, unassigned Contact without reading staff and uses the chosen staff names when assigning and following', async () => {
  const owner = rest(h, 'Acme Owner', 'Acme');
  const { id } = ok<{ id: string }>(await owner.call('contacts.create', { firstName: 'April', lastName: 'Gardner' }), 'create the first Contact');
  expect(await contact(id)).toMatchObject({ ownerId: null, followerIds: [] });
  const { page, staffReads } = await openContact(id);
  try {
    const ownerControl = page.getByTestId('owner').getByRole('combobox');
    const followers = page.getByTestId('followers');
    expect(await ownerControl.innerText()).toContain('Unassigned');
    expect(await followers.innerText()).toBe('No followers');
    await page.waitForLoadState('networkidle');
    expect(staffReads, 'closed controls for a Contact with no people').toEqual([]);

    await ownerControl.click();
    await page.getByRole('option').filter({ has: page.getByText('Kim', { exact: true }) }).click();
    await page.getByText('Kim owns this record now', { exact: true }).waitFor();
    await expect.poll(() => contact(id)).toMatchObject({ ownerId: h.world.user('Kim').id });
    expect(staffReads.some(read => !read.removed && read.scope === business)).toBe(true);

    await followers.click();
    await page.getByRole('combobox', { name: 'Add a follower' }).click();
    await page.getByRole('option').filter({ has: page.getByText('Sam', { exact: true }) }).click();
    await expect.poll(() => contact(id)).toMatchObject({ ownerId: h.world.user('Kim').id, followerIds: [h.world.user('Sam').id] });
    await page.reload();
    await expect.poll(() => ownerControl.innerText()).toContain('Kim');
    await followers.getByRole('img', { name: 'Sam', exact: true }).waitFor();
    await followers.click();
    await page.getByText('Sam', { exact: true }).filter({ visible: true }).first().waitFor();
  } finally { await page.context().close(); }
}, 120_000);

for (const field of ['owner', 'follower'] as const) {
  it(`resolves the saved ${field} of a Contact after that person leaves, with its picker closed`, async () => {
    const owner = rest(h, 'Acme Owner', 'Acme');
    const departed = h.world.user('Kim').id;
    const { id } = ok<{ id: string }>(await owner.call('contacts.create', {
      firstName: 'Winter', lastName: 'Parker', ...(field === 'owner' ? { ownerId: departed } : {}),
    }), 'create the Contact');
    if (field === 'follower') {
      ok(await owner.call('records.followers.add', { recordId: id, userIds: [departed] }), 'save the follower');
    }
    ok(await rest(h).call('users.remove', { userId: departed }), 'the staff member leaves the agency');
    try {
      expect(await contact(id)).toMatchObject({
        ownerId: field === 'owner' ? departed : null, followerIds: field === 'follower' ? [departed] : [],
      });
      const { page, staffReads } = await openContact(id);
      try {
        if (field === 'owner') {
          await expect.poll(() => page.getByTestId('owner').getByRole('combobox').innerText()).toContain('Kim');
        } else {
          const followers = page.getByTestId('followers');
          await followers.getByRole('img', { name: 'Kim', exact: true }).waitFor();
          await followers.click();
          await page.getByText('Kim (removed)', { exact: true }).waitFor();
        }
        expect(staffReads.some(read => read.removed && read.scope === business)).toBe(true);
      } finally { await page.context().close(); }
    } finally {
      ok(await rest(h).call('users.restore', { userId: departed }), 'restore the fixture staff member');
    }
  }, 90_000);
}
