// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ADMIN, OWNER, ok, rest } from './attack-account.ts';

it('counts every live client the viewer can reach on a Brand card and transfers at most one client to count them', async () => {
  const h = await boot();
  try {
    const owner = rest(h, OWNER, null);
    const brand = h.world.brand('Harbor Digital');
    const original = h.world.subAccounts.filter(sub => sub.brandId === brand.id);
    const other = ok<{ id: string }>(
      await owner.call('brands.create', { name: 'Copper Coast', colours: { primary: '#225588' } }), 'make a separate Brand');
    await h.pools.migrator.query(
      `INSERT INTO sub_accounts (id, account_id, brand_id, name)
       SELECT gen_random_uuid(), $1, CASE WHEN n = 206 THEN $2::uuid ELSE $3::uuid END, 'Coast ' || n
         FROM generate_series(1, 206) n`, [brand.accountId, other.id, brand.id]);
    const discarded = ok<{ id: string; name: string }>(
      await owner.call('clients.create', { name: 'Coast discarded', brandId: brand.id }), 'create the client to put in Trash');
    ok(await owner.call('clients.delete', { id: discarded.id, confirmName: discarded.name }), 'put the client in Trash');
    const trash = ok<{ clients: { id: string }[] }>(await owner.call('clients.list', { brandId: brand.id, trash: true }), 'read the Brand’s Trash');
    expect(trash.clients.map(client => client.id)).toContain(discarded.id);
    const chosen = ['Acme', 'Birch'].map(name => h.world.subAccount(name));
    expect(chosen.every(client => client.brandId === brand.id)).toBe(true);
    ok(await owner.call('users.reach.set', {
      userId: h.world.user(ADMIN).id, reach: { subAccountIds: chosen.map(client => client.id) },
    }), 'grant agency staff two clients on this Brand');
    const reachable = ok<{ clients: { id: string }[] }>(
      await rest(h, ADMIN, null).call('clients.list', { brandId: brand.id }), 'confirm the restricted staff’s live clients');
    expect(reachable.clients.map(client => client.id).sort()).toEqual(chosen.map(client => client.id).sort());
    const browser = await h.browser();
    const inspect = async (as: string) => {
      const page = await browser.page({ as, subAccount: null });
      const reads: Promise<number>[] = [];
      page.on('response', response => {
        const url = new URL(response.url());
        if (url.pathname === '/api/clients/list' && url.searchParams.get('brandId') === brand.id) {
          reads.push(response.json().then(body => (body as { data: { clients: unknown[] } }).data.clients.length));
        }
      });
      try {
        await page.goto('/agency/settings/brands');
        const count = page.getByTestId('brand-' + brand.name).getByText(/^\d+ Sub-accounts?$/);
        await count.waitFor();
        const label = await count.textContent();
        const sizes = await Promise.all(reads);
        return { label, transferred: sizes.reduce((total, size) => total + size, 0) };
      } finally {
        await page.close();
      }
    };
    const all = await inspect(OWNER);
    const scoped = await inspect(ADMIN);
    expect({ owner: all.label, scoped: scoped.label }).toEqual({ owner: `${205 + original.length} Sub-accounts`, scoped: '2 Sub-accounts' });
    expect(all.transferred).toBeLessThanOrEqual(1);
    expect(scoped.transferred).toBeLessThanOrEqual(1);
  } finally {
    await h.close();
  }
}, 180_000);
