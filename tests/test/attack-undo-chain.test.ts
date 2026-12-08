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

const check = (name: string) => attackCheck('undo-chain.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('undoing several changes, newest first', () => {
  it('regression: a wait and then a note on it, undone newest first, leave the workflow as it began (platform.activity-log.undo-chain.ac1)', async () => {
    await check('a wait and then a note on it are undone newest first, leaving the workflow as it began');
  }, T);

  it("regression: after the note's undo, its redo and the redo's undo, the wait's entry walks back too (platform.activity-log.undo-chain.ac5)", async () => {
    await check("after the note's undo, its redo and the redo's undo, the wait is undone too");
  }, T);

  it('regression: three saves of a draft, undone newest first, leave it with no steps (platform.activity-log.undo-chain.ac6)', async () => {
    await check('three saves of a draft are undone newest first, leaving it with no steps');
  }, T);

  it('regression: two changes to a Contact, undone newest first, leave it as before (platform.activity-log.undo-chain.ac7)', async () => {
    await check('two changes to a Contact are undone newest first, leaving it as before');
  }, T);

  it('regression: two changes to a tag, undone newest first, leave it as before (platform.activity-log.undo-chain.ac8)', async () => {
    await check('two changes to a tag are undone newest first, leaving it as before');
  }, T);
});
