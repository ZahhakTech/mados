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

const check = (name: string) => attackCheck('mcp-model-inputs.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('parked model-inputs steps', () => {
  it("regression: an assistant's Companies export with a bare number is refused at once, before any person is asked (platform.mcp.model-inputs.ac4)", async () => {
    await check("an assistant's export of Companies by a bare number on money is refused before a person is asked");
  }, T);
});
