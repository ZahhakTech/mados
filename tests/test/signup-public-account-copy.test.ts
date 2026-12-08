// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
beforeAll(async () => { h = await boot({ template: await acceptanceTemplate() }); }, 600_000);
afterAll(async () => { await h?.close(); });

it('the actual paid Plan choices still show their free trial: Studio 14 days, Agency 60 (the founding pilot)', async () => {
  const page = await (await h.browser()).page({ as: 'Owner of Harbor', subAccount: null });
  await page.goto('/agency/settings/billing?plans=1');
  const choices = page.getByTestId('billing-plan-options');
  for (const [id, days] of [['studio', 14], ['agency', 60]] as const) {
    const offer = choices.locator(`[data-plan="${id}"]`);
    await offer.waitFor({ state: 'visible' });
    expect(await offer.innerText()).toMatch(new RegExp(`${days}.day free trial`, 'i'));
  }
});
