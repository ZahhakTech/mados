// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect as expect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("the 'A subscription payment fails' trigger", () => {
  it("enrols the subscription's Contact once for one declined renewal, the relay replaying its event included, and starts no other Sub-account's workflow", async () => {
    await attackCheck('payment-failed-trigger.ts', 'one declined renewal enrols once', { h, expect });
  });
});
