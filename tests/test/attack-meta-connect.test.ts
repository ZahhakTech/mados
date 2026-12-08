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

const run = (name: string) => attackCheck('meta-connect.ts', name, { h, expect: acceptanceExpect });

describe("Meta's connect page and its state", () => {
  it("regression: a state made for Acme is refused in Birch, as invalid_input at credentials, and nothing connects", async () => {
    await run('a state made for another Sub-account is refused');
  }, 300_000);

  it("regression: a WhatsApp state is refused for a Facebook Page", async () => {
    await run('a state made for another Channel is refused');
  }, 300_000);

  it('regression: a state signed with one character changed, or a body changed under the old signature, is refused', async () => {
    await run('a state whose signature was changed is refused');
  }, 300_000);

  it('the right state connects the account', async () => {
    await run('the right state connects');
  }, 300_000);

  it("regression: the page hands its code to no window on another origin than the state's", async () => {
    await run('the connect page hands its code only to the window on the state origin');
  }, 300_000);

  it('regression: a state past its hour is refused', async () => {
    await run('a state past its hour is refused');
  }, 300_000);
});
