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

const check = (name: string) => attackCheck('workflows-screens-2.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the workflow editor', () => {
  it('a paused workflow shows the Draft / Publish switch off; on resumes it and its held Enrollment, off unpublishes it and leaves the Enrollment active', async () => {
    await check('the Draft / Publish switch resumes a paused workflow and unpublishes');
  }, T);

  it('Test workflow takes ten Contacts, its picker then takes no eleventh, and each of the ten gets a finished run', async () => {
    await check('the Test panel takes ten Contacts and no eleventh');
  }, T);

  it('?step= opens that step in view, ?tab=logs with step and outcome filters Execution logs to them, and Back after a tab change goes back', async () => {
    await check('the address opens a step, filters the logs and Back goes back');
  }, T);

  it('Errors (n) counts the problems and opens the trigger, Search finds a step by part of its name and opens it in view, Shift E and Shift F open them', async () => {
    await check('Errors and Search open their step, from the keys too');
  }, T);

  it('a Role that may only view finds the editor read-only, the switch off-limits and no Enrol, Move or Remove in Enrollment history; the server refuses her a move', async () => {
    await check('a view-only Role finds no change offered and the server refuses one');
  }, T);

  it("the Actions and Add trigger panels' Apps tabs add an installed App's own action and trigger event, and the draft publishes", async () => {
    await check("the Apps tabs add an installed App's action and trigger event");
  }, T);

  it("moving an if/else's path on the paths page swaps its step's side with the path it passed, the others keeping theirs", async () => {
    await check("an if/else's paths change sides on the canvas after a move");
  }, T);
});

describe('paths laid out as listed', () => {
  it('regression: four paths, each to its own step, sit left to right as listed, None last', async () => {
    await check("an if/else's paths sit left to right as listed");
  }, T);

  it('regression: four paths sit left to right as listed when two of them meet again at one step', async () => {
    await check("an if/else's paths sit left to right as listed when two meet again");
  }, T);
});
