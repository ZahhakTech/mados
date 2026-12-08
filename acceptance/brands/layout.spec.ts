// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import { B, bay, brandNamed, harborDigital, owner, seenBy, withBirchInBay } from '../_support/brands.ts';
import { ACME_USER, BIRCH_USER, OWNER, withoutRight } from '../_support/money.ts';
import { R, call, done, forbidden, lastEntry, loggedBy, mentions, refused } from '../_support/steps.ts';

const BAY = ['brands.create', 'brands.list'] as const;

export const uses: BindingFile['uses'] = {
  'brands.layout.ac1': [...BAY, 'clients.update', 'brands.menu.get'],
  'brands.layout.ac2': BAY,
  'brands.layout.ac3': BAY,
  'brands.layout.ac5': [...BAY, 'brands.menu.get'],
  'brands.layout.ac6': [...BAY, 'activity-log.undo'],
};

async function menuOpen(page: BrowserPage): Promise<boolean> {
  const menu = page.locator('aside[data-menu]').first();
  await menu.waitFor({ state: 'visible' });
  const width = (await menu.boundingBox())?.width ?? 0;
  return (await menu.getAttribute('data-collapsed')) === null && width > 100;
}


async function onSide<T>(h: Harness, expect: Expect, fn: (bayId: string) => Promise<T>): Promise<T> {
  const side = async (what: string) => {
    if ((await brandNamed(h, expect, 'Bay'))?.layout.kind !== 'side') await done(expect, owner(h), B.LayoutSet, { brandId: b.id, kind: 'side' }, what);
  };
  const b = await bay(h, expect);
  await side('Bay uses the side menu');
  try {
    return await fn(b.id);
  } finally {
    await side('Bay back on the side menu');
  }
}

export default {
  'brands.layout.ac4': async ({ h, expect }) => {
    const browser = await h.browser();
    const sam = await browser.page({ as: 'Sam', subAccount: 'Acme' });
    await sam.goto(browser.path('Acme', 'contacts'));
    await sam.getByRole('navigation').first().waitFor({ state: 'visible', timeout: 10_000 });
    expect.ok(await menuOpen(sam), 'the side menu is open for Sam');
    const collapse = sam.getByRole('button', { name: /collapse|hide (the )?menu|close (the )?menu/i }).first();
    expect.ok(await collapse.isVisible(), 'Sam can collapse the side menu');
    await collapse.click();
    await sam.reload();
    await sam.getByRole('navigation').first().waitFor({ state: 'attached', timeout: 10_000 });
    expect.ok(!(await menuOpen(sam)), 'it stays collapsed for Sam on his next visit');
    const kim = await browser.page({ as: 'Kim', subAccount: 'Acme' });
    await kim.goto(browser.path('Acme', 'contacts'));
    await kim.getByRole('navigation').first().waitFor({ state: 'visible', timeout: 10_000 });
    expect.ok(await menuOpen(kim), 'Kim still sees it open');
  },
  'brands.layout.ac1': async ({ h, expect }) => {
    await withBirchInBay(h, expect, async () => {
      await onSide(h, expect, async (bayId) => {
        const before = await seenBy(h, expect, BIRCH_USER, 'Birch');
        await done(expect, owner(h), B.LayoutSet, { brandId: bayId, kind: 'top' }, 'switching Bay to the top bar');
        const after = await seenBy(h, expect, BIRCH_USER, 'Birch');
        expect.equal(after.layout.kind, 'top', "Birch's Users get the top bar");
        expect.equal(after.items, before.items, 'with the same items');
        await loggedBy(h, expect, bayId, OWNER, 'the switch');
      });
    });
  },
  'brands.layout.ac2': async ({ h, expect }) => {
    await onSide(h, expect, async (bayId) => {
      await withoutRight(h, 'brands', 'manage-settings', async () => {
        for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, B.LayoutSet, { brandId: bayId, kind: 'top' }), `over ${d.surface}`);
      });
      expect.equal((await brandNamed(h, expect, 'Bay'))?.layout.kind, 'side', 'nothing changes');
    });
  },
  'brands.layout.ac3': async ({ h, expect }) => {
    await onSide(h, expect, async (bayId) => {
      const message = refused(expect, await call(owner(h), B.LayoutSet, { brandId: bayId, kind: 'diagonal' }), 'invalid_input', 'a layout that does not exist', 'kind');
      mentions(expect, message, ['side', 'top'], 'the error names the layouts on offer');
      expect.equal((await brandNamed(h, expect, 'Bay'))?.layout.kind, 'side', 'nothing changes');
    });
  },
  'brands.layout.ac5': async ({ h, expect }) => {
    const hd = await harborDigital(h, expect);
    await onSide(h, expect, async (bayId) => {
      await done(expect, owner(h), B.LayoutSet, { brandId: bayId, kind: 'top' }, 'Bay switches to the top bar');
      expect.equal((await seenBy(h, expect, ACME_USER, 'Acme')).layout.kind, hd.layout.kind, "Acme keeps the layout of 'Harbor Digital'");
    });
  },
  'brands.layout.ac6': async ({ h, expect }) => {
    await onSide(h, expect, async (bayId) => {
      await done(expect, owner(h), B.LayoutSet, { brandId: bayId, kind: 'top' }, 'switching Bay to the top bar');
      const entry = await lastEntry(h, bayId);
      await done(expect, owner(h), R.ActivityUndo, { entryId: entry.id }, 'undoing the switch');
      expect.equal((await brandNamed(h, expect, 'Bay'))?.layout.kind, 'side', 'Bay uses the side menu again');
      expect.equal((await lastEntry(h, bayId)).undoOf, entry.id, 'the undo is logged');
    });
  },
} satisfies Bindings;
