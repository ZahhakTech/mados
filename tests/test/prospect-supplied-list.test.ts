// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { Wallet, defaultConfig } from '@mados/wallet';
import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';

type Prospect = { id: string; name: string; city: string; email: string; source: { kind: string; provider: string | null } };

it('a business on a phone keeps the prospects it supplies, with row-specific corrections and no purchased searches', async () => {
  const h = await boot({ relay: { prospecting: true, settings: true } });
  try {
    const account = rest(h, OWNER, null);
    h.fakes.relay.standing({ prospecting: null });
    ok(await account.call('relay-connection.get', {}), 'read standing with no outside business data vendor');
    const wallet = new Wallet(h.pools.migrator, defaultConfig());
    const balance = () => wallet.balance(h.world.account('Harbor').id);
    const before = await balance();
    const asked = h.fakes.prospects.calls();
    const relayCalls = h.fakes.relay.calls.length;
    const list = async (business: string) => ok<{ prospects: Prospect[] }>(
      await rest(h, OWNER, business).call('prospects.list', { city: 'Lyndon', limit: 100 }), 'read the saved prospects independently',
    ).prospects;
    const other = await list('Birch');
    const browser = await h.browser();
    const phone = await browser.page({ as: OWNER, subAccount: 'Acme', phone: { width: 390, height: 844 } });
    const home = browser.path('Acme', 'marketing?type=prospecting');
    await phone.goto(home);
    await phone.getByTestId('prospect-add').click();
    const add = phone.getByTestId('prospect-dialog');
    await add.getByLabel('Business name').fill('Lyndon Clock Shop');
    await add.getByLabel('City', { exact: true }).fill('Lyndon');
    await add.getByLabel('Email', { exact: true }).fill('clock@lyndon.example');
    await add.getByTestId('prospect-save').click();
    await phone.getByTestId('prospect-page').getByText('clock@lyndon.example', { exact: true }).waitFor();
    await phone.getByRole('button', { name: 'Back to Marketing' }).click();
    const csv = [
      'Firm,City,Email',
      'Lyndon Cycle Works,Lyndon,cycles@lyndon.example',
      'Lyndon Watch Repairs,Lyndon,broken-address',
      ',Lyndon,missing@lyndon.example',
      'LYNDON CLOCK SHOP,Lyndon,later@lyndon.example',
    ].join('\n');
    async function upload() {
      await phone.getByTestId('prospect-import').click({ timeout: 10_000 });
      const dialog = phone.getByTestId('import-dialog');
      await dialog.locator('input[type=file]').setInputFiles({ name: 'local-businesses.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
      await dialog.getByRole('combobox', { name: 'Field for Firm' }).click();
      await phone.getByRole('option', { name: 'Business name', exact: true }).click();
      await dialog.getByTestId('import-next').click();
      await dialog.getByTestId('import-start').click();
      await dialog.getByTestId('import-result').waitFor();
      return dialog;
    }
    const first = await upload();
    expect(await first.getByTestId('import-result').innerText()).toMatch(/1 added, 0 updated, 3 rejected/i);
    const problems = first.getByTestId('import-rejections').getByRole('listitem');
    for (const [row, reason] of [[3, /email/i], [4, /name/i], [5, /already|duplicate/i]] as const) {
      const item = problems.filter({ hasText: new RegExp(`Row ${row}\\b`, 'i') });
      expect(await item.innerText()).toMatch(reason);
    }
    await first.getByRole('button', { name: 'Done', exact: true }).click();
    await phone.reload();
    const table = phone.getByTestId('prospects-table');
    await table.getByText('Lyndon Cycle Works', { exact: true }).waitFor();
    expect(await table.getByText('Lyndon Clock Shop', { exact: true }).count()).toBe(1);
    expect(await phone.getByTestId('prospect-find').count()).toBe(0);
    const replay = await upload();
    expect(await replay.getByTestId('import-result').innerText()).toMatch(/0 added, 0 updated, 4 rejected/i);
    const saved = (await list('Acme')).sort((a, b) => a.name.localeCompare(b.name));
    expect(saved.map(({ name, city, email, source }) => [name, city, email, source.kind, source.provider])).toEqual([
      ['Lyndon Clock Shop', 'Lyndon', 'clock@lyndon.example', 'manual', null],
      ['Lyndon Cycle Works', 'Lyndon', 'cycles@lyndon.example', 'manual', null],
    ]);
    expect(await list('Birch')).toEqual(other);
    expect(await balance()).toEqual(before);
    expect(h.fakes.prospects.calls()).toEqual(asked);
    expect(h.fakes.relay.calls.slice(relayCalls).filter((call) => call.seam?.startsWith('prospecting.data.'))).toEqual([]);

    h.fakes.relay.standing({ prospecting: { vendor: 'fake' } });
    ok(await account.call('relay-connection.get', {}), 'read standing with the synthetic search vendor restored');
    await phone.reload();
    await phone.getByTestId('prospect-find').waitFor();
  } finally {
    await h.close();
  }
}, 180_000);

it('the same import can be retried and overlapping lists create each supplied business once', async () => {
  const h = await boot();
  try {
    const staff = rest(h, OWNER, 'Acme');
    const city = 'Cressfield';
    const names = ['Cressfield Clockworks', 'Cressfield Cycle Works'];
    const write = (firms: string[], operationId: string) => staff.call('prospects.import', {
      fileName: 'firms.csv',
      contentBase64: Buffer.from(['Firm,Town', ...firms.map((name) => `${name},${city}`)].join('\n')).toString('base64'),
      mapping: { Firm: 'name', Town: 'city' },
    }, { operationId });
    const saved = async () => ok<{ prospects: Prospect[] }>(
      await staff.call('prospects.list', { city, limit: 500 }), 'read the stored business list',
    ).prospects.map(({ name }) => name).sort();

    const oversized = await write(Array.from({ length: 101 }, (_, i) => `Cressfield Workshop ${i + 1}`), randomUUID());
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.error.code).toBe('invalid_input');
      expect(JSON.stringify(oversized.error)).toContain('100');
    }
    expect(await saved()).toEqual([]);

    const forward = randomUUID();
    const backward = randomUUID();
    const [first, second] = await Promise.all([write(names, forward), write([...names].reverse(), backward)]);
    type Counts = { added: number; rejected: number };
    const one = ok<Counts>(first, 'import the list in its original order');
    const two = ok<Counts>(second, 'import the list in reverse order');
    expect([one.added + two.added, one.rejected + two.rejected]).toEqual([2, 2]);
    expect(ok(await write(names, forward), 'replay the first import with its original operation')).toEqual(one);
    expect(await saved()).toEqual(names);
    expect(h.fakes.prospects.calls()).toEqual({ searches: 0, audits: 0 });
  } finally {
    await h.close();
  }
}, 180_000);
