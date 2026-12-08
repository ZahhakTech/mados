// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { sweep } from './attack-date-bounds.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

it('regression: no date or instant field of a covered module takes a year outside 1900 to 2999', async () => {
  const s = await sweep(h);
  expect(s.taken, `others (no word on the field): ${s.others.slice(0, 40).join(' | ')}`).toEqual([]);
}, 20 * 60_000);
