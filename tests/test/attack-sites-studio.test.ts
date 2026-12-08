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

const check = (name: string) => attackCheck('sites-studio.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('a hostile model writing outside the Site', () => {
  it("writing site.json, a climbing path or another project's page file is refused and changes neither Site", () => check("the model writing site.json, a climbing path or another project's page file changes nothing"), T);
  it("an update or insert naming another project's page is refused and changes neither Site", () => check("an edit naming another project's page changes neither"), T);
  it('a new page at an address already taken never replaces the page there', () => check('a new page at an address already taken never replaces the page there'), T);
  it('a component the model writes reaches no network or metadata server while the page builds', () => check('a component the model writes reaches no network or metadata server while the page builds'), T);
});

describe('parked studio steps', () => {
  it('regression: the studio names the part it changed, such as the hero, beside the page (sites.studio.ask.ac1)', async () => {
    await check('the answer names the part it changed');
  }, T);
});

describe('parked studio run steps', () => {
  it("regression: no connection waits idle in a transaction while a studio run's model answers (sites.studio.runs.ac4)", async () => {
    await check("no connection waits in a transaction while a run's model answers");
  }, T);

  it("regression: a studio run's model calls tie back to its held turn, charged with its change or waived when it is stopped (sites.studio.runs.ac5)", async () => {
    await check("a run's model calls tie back to its held turn");
  }, T);
});

describe('parked studio run undo steps', () => {
  it("regression: undoing a finished editor ask from the Activity log brings back the version before, as the editor's Undo does (sites.studio.runs.ac12)", async () => {
    await check('undoing a finished editor ask from the Activity log brings back the version before');
  }, T);
});
