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

const check = (name: string) => attackCheck('phone-kept.ts', name, { h, expect: acceptanceExpect });

describe('phone lists after a repeat', () => {
  it('regression: a User who may edit in the phone system, verifying a caller ID before the Sub-account has a number, is answered internal', async () => {
    await check('a User who may edit in the phone system verifies a caller ID before the Sub-account has a number');
  }, 300_000);

  it('regression: a second verification call to a number still pending, and its undo, show in verified-numbers.list', async () => {
    await check('a second verification call to a number still pending, and its undo, show in verified-numbers.list');
  }, 300_000);

  it('regression: publishing a phone menu whose draft is already live is kept, with no new version', async () => {
    await check('publishing a phone menu whose draft is already live is kept, with no new version');
  }, 300_000);
});
