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

const check = (name: string) => attackCheck('workflows-forms-2.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the builder forms', () => {
  it("a trigger's own name saves as typed, stops at 100 characters, goes when cleared, and the workflow publishes", async () => {
    await check("a trigger's own name saves as typed, stops at 100 and goes when cleared");
  }, T);

  it("regression: a trigger's own name typed with a pause after a word's space keeps the space", async () => {
    await check("a trigger's own name keeps a space typed before a pause");
  }, T);

  it("the inbound webhook's email and phone paths save as a mapping and its kept fields as a list, a cleared path goes, and the workflow publishes", async () => {
    await check("the inbound webhook's mapping and kept fields save in the server's shape");
  }, T);

  it("a community group trigger picks the group by its name and saves its id", async () => {
    await check('the community group is picked by name and saved by id');
  }, T);

  it('each of the thirteen Wait type rows saves a wait of its kind with no refusal', async () => {
    await check('every Wait type row saves a wait of its kind');
  }, T);

  it("regression: a date wait on 'sub-account' time shows its time in the Sub-account's zone", async () => {
    await check("a date wait shows in the Sub-account's zone on 'sub-account' time");
  }, T);

  it('a tag deleted from the library stays on its tag step and reads as not in the tags', async () => {
    await check('a deleted tag stays on its step, labelled');
  }, T);
});
