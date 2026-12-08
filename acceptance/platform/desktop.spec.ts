// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { P } from '../_support/platform.ts';
import { bob, call, done, withRole } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'platform.desktop.install.ac2': ['contacts.create', 'contacts.get'],
};


export default {
  'platform.desktop.install.ac1': async ({ h, expect }) => {
    const manifest = await done(expect, h.anonymous('Harbor Digital').driver('rest'), P.WebManifest, {}, "the manifest on Harbor's app host");
    expect.equal(manifest.name, 'Harbor Digital', "it opens with Harbor's Brand name");
    expect.ok(manifest.icons.length > 0 && manifest.display === 'standalone', 'with an icon, in its own window');
  },

  'platform.desktop.install.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await withRole(h, 'Kim', 'assigned', async () => {
      expect.refused(await call(h.as('Kim', { subAccount: 'Acme' }).driver('rest'), C.ContactGet, { id: b.id }), 'not_found', 'Kim opening Bob, as in the browser');
    });
  },
  'platform.desktop.install.ac3': async ({ h, expect }) => {
    const browser = await h.browser();
    const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'contacts'));
    const menuButton = page.getByTestId('account-menu');
    const opened = await menuButton.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
    expect.ok(opened, `Sam's account menu shows at ${page.url()}`);
    await menuButton.click();
    const menu = await page.getByRole('menu').first().innerText().catch(() => '');
    expect.ok(/install/i.test(menu), `the menu has the install option: ${JSON.stringify(menu)}`);
    expect.ok(/chrome|edge|supported browser/i.test(menu), `it explains how to install from a supported browser: ${JSON.stringify(menu)}`);
  },
} satisfies Bindings;
