// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Page } from '@playwright/test';
import type { Harness } from '../src/index.ts';
import { fixture, type Fixture, type ItemOut } from './attack-save-template.ts';
import { OWNER, acct, asRole, bootShared, ok, sub } from './attack-shared.ts';
import { close, opened, sent } from './attack-template-library.ts';

let h: Harness;
let projects: Fixture;
beforeAll(async () => {
  h = await bootShared();
  projects = await fixture(h);
  const brand = h.world.brand('Harbor Digital');
  await h.pools.migrator.query(
    `INSERT INTO sub_accounts (id, account_id, brand_id, name)
     SELECT gen_random_uuid(), $1, $2, '001 Partner ' || lpad(i::text,3,'0') FROM generate_series(1,205) i`,
    [brand.accountId, brand.id],
  );
  const first = ok<{ clients: { id: string }[] }>(await acct(h).call('clients.list', { limit: 200 }), 'read the first two hundred directory entries');
  expect(first.clients).toHaveLength(200);
  expect(first.clients.some(c => [sub(h, 'Acme'), sub(h, 'Birch')].includes(c.id))).toBe(false);
}, 180_000);
afterAll(async () => { await h?.close(); });

function choice(page: Page, name: string) {
  return page.getByTestId('save-template-sub-accounts').locator('[data-sub-account="' + name + '"]');
}

async function dialog(kind: 'form' | 'site', who = OWNER) {
  const id = kind === 'form' ? projects.forms.form.projectId : projects.funnel.id;
  const page = await opened(h, who, 'Acme', 'sites/' + id);
  if (kind === 'site') await page.getByTestId('publish-options').click();
  await page.getByTestId('save-template').waitFor();
  const directoryReads: string[] = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname === '/api/clients/list') directoryReads.push(req.method());
  });
  await page.getByTestId('save-template').click();
  await page.getByTestId('save-template-dialog').waitFor();
  return { page, directoryReads };
}

it.each(['site', 'form'] as const)('keeps the late source and the selected late business when a %s template is saved from its own screen', async kind => {
  const { page, directoryReads } = await dialog(kind);
  try {
    const source = choice(page, 'Acme');
    await source.waitFor({ timeout: 8_000 });
    expect(await source.getAttribute('aria-checked')).toBe('true');
    const search = page.getByTestId('save-template-business-search');
    await search.fill('Birch');
    const target = choice(page, 'Birch');
    await target.waitFor();
    expect(await target.getAttribute('aria-checked')).toBe('false');
    await target.click();
    await search.fill('001 Partner');
    await choice(page, '001 Partner 001').waitFor();
    await page.getByTestId('save-template-business-pages-next').click();
    await expect.poll(() => choice(page, '001 Partner 001').count()).toBe(0);
    await search.fill('Cedar');
    await choice(page, 'Cedar').waitFor();
    expect(await choice(page, 'Cedar').getAttribute('aria-checked')).toBe('false');
    await search.fill('Birch');
    await target.waitFor();
    expect(await target.getAttribute('aria-checked')).toBe('true');
    const name = 'Large directory ' + kind + ' template';
    await page.getByTestId('save-template-name').fill(name);
    const result = await sent(page, 'shared-items.create', () => page.getByTestId('save-template-save').click());
    expect(result.status).toBeGreaterThanOrEqual(200);
    expect(result.status).toBeLessThan(300);
    const itemId = (result.answer['data'] as { id: string }).id;
    const saved = ok<ItemOut>(await acct(h).call('shared-items.get', { id: itemId }), 'read the actual linked template');
    expect(saved).toMatchObject({ name, kind, saved: { subAccountId: sub(h, 'Acme') } });
    expect(saved.copies.map(copy => copy.subAccountId).sort()).toEqual([sub(h, 'Acme'), sub(h, 'Birch')].sort());
    expect(saved.copies.every(copy => Boolean(copy.objectId))).toBe(true);
    expect(directoryReads).toEqual([]);
  } finally { await close(page); }
}, 120_000);

it('shows a named staff member only the businesses they can reach when saving a template', async () => {
  await asRole(h, 'Sam', { 'shared-items': ROLE_ACTIONS, sites: ROLE_ACTIONS, clients: ['view'] }, async () => {
    const { page } = await dialog('form', 'Sam');
    try {
      await choice(page, 'Acme').waitFor();
      const boxes = await page.getByTestId('save-template-sub-accounts').locator('[data-sub-account]').all();
      const names = await Promise.all(boxes.map(box => box.getAttribute('data-sub-account')));
      expect(names).toEqual(['Acme']);
      expect(await choice(page, 'Acme').getAttribute('aria-checked')).toBe('true');
    } finally { await close(page); }
  });
}, 100_000);

it('allows an agency to replace one destination at the 500-business save limit', async () => {
  const brand = h.world.brand('Harbor Digital');
  await h.pools.migrator.query(
    `INSERT INTO sub_accounts (id, account_id, brand_id, name)
     SELECT gen_random_uuid(), $1, $2, '001 Partner ' || lpad(i::text,3,'0') FROM generate_series(206,505) i`,
    [brand.accountId, brand.id],
  );
  const { page } = await dialog('form');
  const partner = (n: number) => '001 Partner ' + String(n).padStart(3, '0');
  try {
    await page.getByTestId('save-template-business-search').fill('001 Partner');
    for (let first = 1; first < 491; first += 10) {
      await choice(page, partner(first)).waitFor();
      const checkboxes = page.getByTestId('save-template-sub-accounts').locator('button[data-sub-account]');
      expect(await checkboxes.count()).toBe(10);
      for (const checkbox of await checkboxes.all()) await checkbox.click();
      await expect.poll(() => choice(page, partner(first + 9)).getAttribute('aria-checked')).toBe('true');
      await page.getByTestId('save-template-business-pages-next').click();
    }
    for (let i=491; i<=499; i++) await choice(page, partner(i)).click();
    const extra = choice(page, partner(500));
    expect(await extra.isDisabled()).toBe(true);
    await choice(page, partner(499)).click();
    expect(await extra.isEnabled()).toBe(true);
    await extra.click();
    expect(await choice(page, partner(499)).isDisabled()).toBe(true);
    expect(await extra.getAttribute('aria-checked')).toBe('true');
  } finally { await close(page); }
}, 120_000);
