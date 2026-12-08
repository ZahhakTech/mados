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

const check = (name: string) => attackCheck('second-invitation.ts', name, { h, expect: acceptanceExpect });

describe('a second invitation for someone who is already a User', () => {
  it("regression: a second Operator invitation's passkey signs in as the Operator who accepted the first", async () => {
    await check('a second Operator invitation adds no passkey to the Operator who accepted the first');
  }, 300_000);

  it("regression: a second staff invitation's password signs in as the User who accepted the first", async () => {
    await check('a second staff invitation sets no password on the User who accepted the first');
  }, 300_000);
});
