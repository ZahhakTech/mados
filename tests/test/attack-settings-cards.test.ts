// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('settings-cards.ts', name, { h, expect: acceptanceExpect });

describe('Settings cards each on their own read', () => {
  it('regression: Business profile shows the business hours and Duplicate Contacts cards a Role may read when it may not read the Sub-account profile (platform.settings.cards.ac14)', async () => {
    await check('Business profile shows the cards a Role may read when it may not read the profile');
  }, 300_000);

  it('regression: Email says once that the Role may not see Email, not once per card (platform.settings.cards.ac17)', async () => {
    await check('Email says once that the Role may not see Email');
  }, 300_000);
});
