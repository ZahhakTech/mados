// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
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
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-questions-lead-form-browser.${++tests}`;
});

const check = (name: string) => attackCheck('questions-places.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("an ad's lead form in the editor", () => {
  it('saves every usual question as its name and your own as its words, in the order set, and a reload shows the same list', () => check('every usual question saves as its name and your own as its words, in the order set, and a reload shows the same list'), T);
  it("saves the form's type, greeting, privacy policy, consent and thank-you screen, and the phone preview shows each screen", () => check("the form's type, greeting, privacy policy, consent and thank-you screen save, and the phone preview shows each screen"), T);
  it('makes a usual question with changed words your own, and Use the usual words puts back its name', () => check("changing a usual question's words makes it your own; Use the usual words puts back its name"), T);
  it('names a blank question or one over 200 characters on its card and holds Use this form, dropping none', () => check('a blank question or one over 200 characters is named on its card and holds Use this form; none is dropped'), T);
  it('takes 20 questions at most, and saves all 20 in order', () => check('a lead form takes 20 questions at most: Add turns off at 20, and all 20 save in order'), T);
  it("keeps one of the page's own forms by its ref in place of the built form", () => check("picking one of the page's own forms keeps its ref in place of the built form"), T);
  it("shows a running ad's mapping, saves a change to it and lists the answers not added", () => check('a running lead form ad shows which question fills which field, saves a change to it, and lists answers not added'), T);
  it("regression: keeps a question of your own worded as a usual question's name your own, and never twice", () => check("a question of your own worded as a usual question's name stays your own and is not kept twice"), T);
  it("regression: offers a User without manage settings no change to a running ad's mapping", () => check("a User without manage settings in Marketing is offered no change to a running ad's mapping"), T);
});

describe("an ad's lead form, kept to its own", () => {
  it("another Sub-account's lead form ad is not found in the editor or through the tools", () => check("another Sub-account's lead form ad is not found in the editor or through the tools"), T);
  it('without edit in Marketing, Save of a lead form change is refused cleanly', () => check('without edit in Marketing, Save of a lead form change is refused, the change kept unsaved and nothing changed'), T);
});
