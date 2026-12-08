// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { asRole } from './attack-records.ts';

let h: Harness;
const formerName = 'Zinnia archived studio';
let formerId: string;

beforeAll(async () => {
  h = await boot();
  const brand = h.world.brand('Harbor Digital');
  await h.pools.migrator.query(
    `INSERT INTO sub_accounts (id,account_id,brand_id,name,deleted_at)
     SELECT gen_random_uuid(), $1, $2, 'Aardvark office ' || lpad(n::text,3,'0'),
       CASE WHEN archived THEN now() END
     FROM generate_series(1,205) n CROSS JOIN unnest(ARRAY[true,false]) archived`, [brand.accountId, brand.id],
  );
  const former = await h.pools.migrator.query<{id: string}>(
    'INSERT INTO sub_accounts (id,account_id,brand_id,name,deleted_at) VALUES (gen_random_uuid(),$1,$2,$3,now()) RETURNING id',
    [brand.accountId, brand.id, formerName],
  );
  formerId = former.rows[0]!.id;
  await h.pools.migrator.query(
    `INSERT INTO client_settings (sub_account_id,account_id,paused_at,deleted_at)
     SELECT id,account_id,deleted_at,deleted_at FROM sub_accounts
     WHERE account_id=$1 AND deleted_at IS NOT NULL AND (name LIKE 'Aardvark office %' OR id=$2)
     ON CONFLICT (sub_account_id,account_id) DO UPDATE SET paused_at=EXCLUDED.paused_at, deleted_at=EXCLUDED.deleted_at`, [brand.accountId, formerId],
  );
  for (const trash of [false, true]) {
    const first = ok<{clients: {id: string}[]}>(await rest(h, OWNER).call('clients.list', {trash, limit: 200}), 'first business page');
    expect(first.clients).toHaveLength(200);
    expect(first.clients.map(c => c.id)).not.toContain(trash ? formerId : h.world.subAccount('Birch').id);
  }
}, 120_000);
afterAll(async () => { await h?.close(); });

it('opens a later business Wallet with its caps immediately available, and requests limits only for displayed rows', async () => {
  const id = h.world.subAccount('Birch').id;
  const page = await (await h.browser()).page({as: OWNER, subAccount: 'Birch'});
  const reads = new Set<string>();
  page.on('request', req => {
    const url = new URL(req.url());
    const sub = url.searchParams.get('subAccountId');
    if (url.pathname === '/api/wallet/caps/get' && sub) reads.add(sub);
  });
  try {
    await page.goto('/s/' + id + '/wallet');
    const row = page.getByTestId('client-wallet-Birch');
    await row.waitFor({timeout: 10_000});
    expect(await page.getByTestId('client-wallets').getByRole('row').nth(1).innerText()).toContain('Birch');
    await row.getByTestId('caps-Birch').click();
    await page.getByRole('dialog').waitFor();
    expect(reads.has(id)).toBe(true);
    expect(reads.size).toBeLessThan(100);
    expect(await page.getByTestId('client-wallets').getByRole('row').count()).toBeLessThan(100);
  } finally { await page.close(); }
}, 120_000);

it('filters usage by a business beyond the first two hundred in Trash', async () => {
  const page = await (await h.browser()).page({as: OWNER, subAccount: null});
  try {
    await page.goto('/agency/wallet');
    const section = page.getByTestId('wallet-section-usage');
    await section.getByRole('combobox').first().click();
    const search = page.getByTestId('wallet-usage-business-search');
    if (await search.isVisible()) await search.fill(formerName);
    const option = page.getByRole('option', {name:formerName, exact:true});
    await option.waitFor({timeout:10_000});
    const response = page.waitForResponse(r => {
      const url = new URL(r.url());
      return url.pathname === '/api/wallet/usage/list' && url.searchParams.get('subAccountId') === formerId;
    });
    await option.click();
    expect((await response).status()).toBe(200);
    expect(await section.getByRole('combobox').first().innerText()).toContain(formerName);
  } finally { await page.close(); }
}, 120_000);

it('shows only assigned active businesses to an agency staff member with named reach', async () => {
  const ids = ['Birch','Cedar'].map(name => h.world.subAccount(name).id);
  ok(await rest(h, OWNER).call('users.reach.set', {userId:h.world.user('Kim').id, reach:{subAccountIds:ids}}), 'assign two businesses');
  await asRole(h, 'Kim', {rights:{clients:['view'],billing:['view']}}, async () => {
    const page = await (await h.browser()).page({as:'Kim', subAccount:null});
    try {
      await page.goto('/agency/wallet');
      const table = page.getByTestId('client-wallets');
      await table.getByTestId('client-wallet-Cedar').waitFor();
      expect(await table.getByRole('row').count()).toBe(3);
      expect(await table.getByTestId('client-wallet-Birch').count()).toBe(1);
      expect(await table.getByTestId('client-wallet-Acme').count()).toBe(0);
    } finally { await page.close(); }
  });
}, 120_000);


it('returns only archived names and IDs in reach to the Wallet directory', async () => {
  const ownerRows = ok<{clients:{id:string;name:string}[]}>(
    await rest(h, OWNER).call('clients.trash.names',{}), 'read the archived names',
  ).clients;
  const last = ownerRows.find(row => row.id === formerId);
  expect(last).toEqual({id:formerId,name:formerName});
  expect(ownerRows.filter(row => row.name.startsWith('Aardvark office '))).toHaveLength(205);
  expect(ownerRows.some(row => row.id === h.world.subAccount('Birch').id)).toBe(false);
  const ids = ['Birch','Cedar'].map(name => h.world.subAccount(name).id);
  ok(await rest(h,OWNER).call('users.reach.set',{userId:h.world.user('Kim').id,reach:{subAccountIds:ids}}),'assign only active offices');
  await asRole(h,'Kim',{rights:{clients:['view'],billing:['view']}},async () => {
    const named = ok<{clients:unknown[]}>(await rest(h,'Kim').call('clients.trash.names',{}),'read assigned archived names');
    expect(named.clients).toEqual([]);
  });
});

it('lets the Owner finish choosing a usage business when a slow Wallet overview arrives', async () => {
  const page = await (await h.browser()).page({ as: OWNER, subAccount: null });
  const balance = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const usageReads: number[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname === '/api/wallet/usage/list' && url.searchParams.get('subAccountId') === formerId) {
      usageReads.push(response.status());
    }
  });

  try {
    await page.route(/\/api\/wallet\/get(?:\?|$)/, async route => {
      const response = await route.fetch();
      requested.resolve();
      await balance.promise;
      await route.fulfill({ response });
    });
    await page.goto('/agency/wallet');
    await requested.promise;
    const picker = page.getByTestId('wallet-usage-business');
    const search = page.getByTestId('wallet-usage-business-search');
    const option = page.getByRole('option', { name: formerName, exact: true });
    const offered = await picker.isVisible() && await picker.isEnabled();
    if (offered) {
      await picker.click();
      await search.fill(formerName);
      await option.waitFor();
    }
    balance.resolve();
    await page.getByTestId('wallet-balance').waitFor();
    if (!offered) {
      await picker.click();
      await search.fill(formerName);
    }
    await option.click({ timeout: 6_000 });
    await expect.poll(() => usageReads).toContain(200);
    expect(await picker.innerText()).toContain(formerName);
  } finally {
    balance.resolve();
    await page.close();
  }
}, 120_000);

it('keeps usage available when the agency balance cannot be read', async () => {
  const page = await (await h.browser()).page({ as: OWNER, subAccount: null });
  try {
    await page.route(/\/api\/wallet\/get(?:\?|$)/, route => route.fulfill({
      status: 503,
      json: { error: { code: 'internal', message: 'Wallet overview temporarily unavailable.' } },
    }));
    await page.goto('/agency/wallet');
    await page.getByText('Wallet overview temporarily unavailable.', { exact: false }).first().waitFor();
    const picker = page.getByTestId('wallet-usage-business');
    await picker.click();
    await page.getByTestId('wallet-usage-business-search').fill(formerName);
    await page.getByRole('option', { name: formerName, exact: true }).click();
    expect(await picker.innerText()).toContain(formerName);
  } finally {
    await page.close();
  }
}, 120_000);
