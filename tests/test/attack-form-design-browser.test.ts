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

const check = (name: string) => attackCheck('form-design.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('a content block on the hosted form, in a visitor\'s browser', () => {
  it("reaches no storage, cookie, form, typed answer or window, says no height over 4000px, and its own script runs; the form still sends", () => check('a content block is held in its sandbox on the hosted form'), T);
  it("opened at its own address in a tab, it still has no origin and reads none of the forms host's storage", () => check("a content block's address opened on its own reaches no storage of the forms host"), T);
  it('on a site page that frames the form, its forged ps-person is not taken, while the form frame\'s own is', () => check("a content block's forged person reaches nothing of the site page around the form"), T);
  it("the hosted form's own page reaches no host but its Brand's app host and runs no script but its own", () => check("the hosted form connects only to its Brand's app host"), T);
  it('the preview link shows the draft and says sending is off, sending nothing', () => check('the preview sends nothing'), T);
});

describe('block code and the Send limit', () => {
  it('an agent under a Send limit publishing a block that adds a script, a handler or a javascript: link waits for a person; the block unchanged goes live at once', () => check('new block code from an agent under a Send limit waits for a person'), T);
  it("an agent's first publish of a form with block code waits for a person", () => check("an agent's first publish of a form with block code waits for a person"), T);
  it("a site publish by an agent under a Send limit puts no placed form's block code live without a person", () => check("a site publish by an agent under a Send limit puts no form's block code live without a person"), T);
});

describe('the Sites list', () => {
  it("a website's or funnel's name opens the editor with no app menu; Settings and the back link open its page; a form's name opens its builder", () => check('the Sites list opens a website or funnel in the editor, and a form in its builder'), T);
});
