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

const check = (name: string) => attackCheck('settings-saves-2.ts', name, { h, expect: acceptanceExpect });

describe('A save of one part of a setting or a choice', () => {
  it("regression: a User's choice of one way for one kind leaves the kind's other ways following the place's defaults (platform.notification.preferences.ac7)", async () => {
    await check("Saving one way of one kind of a User's Notifications leaves the others following the defaults");
  }, 300_000);
});
