// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
let sourceItem: string;
const itemName = 'Clinic arrival instructions';
const itemValue = 'Use the accessible side entrance.';

beforeAll(async () => {
  h = await bootRecords({ template: await acceptanceTemplate(), engine: true });
  const brand = h.world.brand('Harbor Digital');
  await h.pools.migrator.query(
    `INSERT INTO sub_accounts (id, account_id, brand_id, name)
     SELECT gen_random_uuid(), $1, $2, '000 Clinic ' || lpad(i::text,3,'0')
     FROM generate_series(1,209) i`, [brand.accountId, brand.id],
  );
  const first = ok<{clients: {id: string}[]}>(await rest(h, OWNER).call('clients.list', { limit: 200 }), 'read the original page');
  for (const business of ['Acme', 'Birch', 'Cedar']) expect(first.clients.map(c => c.id)).not.toContain(h.world.subAccount(business).id);
  sourceItem = ok<{id: string}>(await rest(h, OWNER, 'Acme').call('custom-values.create', { name: itemName, value: itemValue }), 'prepare the source item').id;
}, 600_000);

afterAll(async () => { await h?.close(); });

async function values(business: string) {
  return ok<{customValues: {name: string; value: string}[]}>(await rest(h, OWNER, business).call('custom-values.list', {}), 'read ' + business + ' values').customValues.filter(v => v.name === itemName);
}

it('creates a Snapshot from a business outside the first directory page', async () => {
  const page = await (await h.browser()).page({ as: OWNER, subAccount: null });
  try {
    await page.goto('/agency/snapshots');
    await page.getByTestId('snapshot-create-open').click();
    const dialog = page.getByTestId('snapshot-create');
    await dialog.locator('#snapshot-name').fill('Clinic source directory proof');
    await dialog.locator('#snapshot-from').click();
    const search = page.getByPlaceholder('Find a Sub-account');
    if (await search.isVisible()) await search.fill('Acme');
    await page.getByRole('option', { name: 'Acme', exact: true }).click({ timeout: 8_000 });
    const items = dialog.getByTestId('snapshot-create-items');
    await items.locator('[data-kind="custom-value"] button[aria-expanded]').click();
    await items.getByText(itemName, {exact:true}).waitFor();
    const created = page.waitForResponse(r => new URL(r.url()).pathname === '/api/snapshots/create' && r.request().method() === 'POST');
    await dialog.getByTestId('snapshot-create-submit').click();
    const response = await created;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toMatchObject({ fromSubAccountId: h.world.subAccount('Acme').id });
    const stored = await response.json() as { id?: string; data?: { id: string } };
    const preview = ok<{ kinds: { kind: string; items: { sourceId: string; name: string }[] }[] }>(
      await rest(h, OWNER).call('snapshots.apply.preview', { id: stored.data?.id ?? stored.id, subAccountIds: [h.world.subAccount('Birch').id] }),
      'read the contents captured from the chosen business',
    );
    expect(preview.kinds.find(k => k.kind === 'custom-value')?.items).toContainEqual(expect.objectContaining({ sourceId: sourceItem, name: itemName }));
    await dialog.waitFor({state:'hidden'});
    await page.reload();
    await page.getByTestId('push-Clinic source directory proof').waitFor();
  } finally { await page.close(); }
}, 150_000);

it('applies a previewed Snapshot to the selected later business only', async () => {
  const name = 'Clinic delivery directory proof';
  const id = ok<{id: string}>(await rest(h, OWNER).call('snapshots.create', { name, fromSubAccountId: h.world.subAccount('Acme').id, items:[{kind:'custom-value', id:sourceItem}] }), 'save a Snapshot for delivery').id;
  const page = await (await h.browser()).page({ as: OWNER, subAccount: null });
  try {
    await page.goto('/agency/snapshots');
    await page.getByTestId('push-' + name).click();
    const push = page.getByTestId('snapshot-push');
    const search = push.getByRole('textbox', {name:'Find a Sub-account'});
    if (await search.isVisible()) await search.fill('Birch');
    await push.getByRole('checkbox',{name:'Birch',exact:true}).click({ timeout: 8_000 });
    await push.getByTestId('snapshot-preview').click();
    await push.getByTestId('snapshot-items-next').click();
    const applied = page.waitForResponse(r=> new URL(r.url()).pathname === '/api/snapshots/apply' && r.request().method() === 'POST');
    await push.getByTestId('snapshot-push-submit').click();
    const response = await applied;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toMatchObject({id, subAccountIds:[h.world.subAccount('Birch').id]});
    await expect.poll(() => values('Birch'), {timeout:60_000}).toEqual([expect.objectContaining({value:itemValue})]);
    expect(await values('Cedar')).toEqual([]);
    expect(await values('Acme')).toEqual([expect.objectContaining({value:itemValue})]);
  } finally { await page.close(); }
}, 180_000);
