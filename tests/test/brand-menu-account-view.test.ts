// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { asRole } from './attack-records.ts';

it('checks the Brand editor’s view right once while keeping the signed-in business sidebar readable', async () => {
  let explicitBrandReads = 0;
  const h = await boot({
    template: await acceptanceTemplate(),
    permissions: (real) => ({
      ...real,
      check(request) {
        const { name, permission } = request.tool;
        if (request.asked && name === 'brands.menu.get' && permission.module === 'brands' && permission.action === 'view') explicitBrandReads++;
        return real.check(request);
      },
    }),
  });
  try {
    const brandId = h.world.brand('Harbor Digital').id;
    const account = h.as('Sam', { subAccount: null }).driver('rest');
    const business = h.as('Sam', { subAccount: 'Acme' }).driver('rest');
    await asRole(h, 'Sam', { rights: { brands: ['view'] } }, async () => {
      explicitBrandReads = 0;
      const editor = await account.call('brands.menu.get', { brandId });
      expect(editor).toMatchObject({ ok: true, data: { brandId } });
      expect(editor).toHaveProperty('data.items.0.key');
      expect(explicitBrandReads, 'the Account editor checks brands:view once').toBe(1);

      explicitBrandReads = 0;
      expect(await account.call('brands.menu.get', {})).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
      expect(explicitBrandReads).toBe(1);
    });
    await asRole(h, 'Sam', { rights: { contacts: ['view'] } }, async () => {
      for (const input of [{ brandId }, {}]) {
        explicitBrandReads = 0;
        expect(await account.call('brands.menu.get', input)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(explicitBrandReads).toBe(1);
      }
      explicitBrandReads = 0;
      const sidebar = await business.call('brands.menu.get', {});
      expect(sidebar).toMatchObject({ ok: true, data: { brandId } });
      expect(sidebar).toHaveProperty('data.items.0.key');
      expect(explicitBrandReads, 'reading the ordinary sidebar needs no explicit Brand right').toBe(0);
      expect(await business.call('brands.menu.get', { brandId })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      expect(explicitBrandReads).toBe(1);
    });
  } finally {
    await h.close();
  }
});
