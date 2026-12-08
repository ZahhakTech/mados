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

const check = (name: string) => attackCheck('funnel-stats.ts', name, { h, expect: acceptanceExpect });

describe("a funnel's figures for a Role that sees only its own Contacts", () => {
  it("regression: a Role that sees only the Contacts assigned to it reads a funnel's figures whole, as a User who sees every Contact does: its views and unique views beside its opt-ins and their rate (sites.funnel.stats.ac20)", async () => {
    await check("a Role that sees only its own Contacts reads a funnel's figures whole");
  }, 300_000);

  it("regression: a Role that sees only the Contacts assigned to it reads a page's views and unique visitors whole, as a User who sees every Contact does (reporting.site-analytics.ac8)", async () => {
    await check("a Role that sees only its own Contacts reads a page's views and unique visitors whole");
  }, 300_000);
});
