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

const check = (name: string) => attackCheck('chat-rating.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("the chat widget's feedback card", () => {
  it('regression: the chat widget asks how the chat was only once it has ended, not while it goes on (sites.chat-widget.rating.ac5)', async () => {
    await check('the chat widget asks how the chat was only once it has ended');
  }, T);
});
