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

const check = (name: string) => attackCheck('settings-saves.ts', name, { h, expect: acceptanceExpect });

describe("A Sub-account's first save of one setting the Account set", () => {
  it('regression: saving open tracking alone leaves click tracking following the Account (platform.privacy.retention.ac7)', async () => {
    await check('Saving open tracking alone leaves click tracking following the Account');
  }, 300_000);

  it("regression: saving one Notification default keeps the Account's other defaults, and the Sub-account follows the Account's later change (platform.notification.preferences.ac6)", async () => {
    await check("Saving one Notification default keeps the Account's others, still following it");
  }, 300_000);
});
