// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../../src/index.ts';
import { tablesWithoutMoveRule } from '../../src/invariants/tables.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
});
afterAll(async () => {
  await h.close();
});

it('every tenant table names what a Sub-account move does with its rows', async () => {
  expect(await tablesWithoutMoveRule(h), 'name each in tenancy.move_rules, in its package\'s own migration').toEqual([]);
});
