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

const check = (name: string) => attackCheck('marketing-part2.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('starting designs in the app', () => {
  it("a form's Design part shows the gallery and a starter changes the preview", () => check("a form's Design part shows the starting designs, and picking one changes the preview"), T);
  it("a Site's Styles part shows the gallery and two starters picked in a row both apply", () => check("a Site's Styles part shows the starting designs, and two picked in a row both apply"), T);
});

describe('Pick a part in the form builder', () => {
  it('outlines the preview and a click on a question opens Ask AI with a chip naming it and the form, the box empty, and the send carrying the form id and the question key, in Fields and Design', () => check("Pick a part in the form builder's preview opens Ask AI naming the question and the form"), T);
});

describe("a funnel's Stats", () => {
  it("a row per step in order with a visitor's view and opt-in; no Stats on a website", () => check("a funnel's Stats part has a row per step in order with a visitor's view and opt-in; a website has no Stats part"), T);
});

describe('the page editor with Ask AI open', () => {
  it('a click on the canvas selects the part, shows its settings and adds it as one chip', () => check('with Ask AI open, a click on the canvas selects the part, shows its settings and makes it a chip in the Ask AI box'), T);
  it('Move up and Move down reorder and save, inside a section too; undo keeps the phone view', () => check("the selected part's bar moves it up and down, saving each move, inside a section too; undo keeps the phone view"), T);
  it('regression: after Move up the moved part stays selected, so Move down puts it back', () => check('after Move up the moved part stays selected, so Move down puts it back'), T);
  it("dark mode keeps the canvas on the page's background; a Site colour swatch changes the part", () => check("in the app's dark mode the canvas keeps the page's own background; a colour setting offers the Site's colours and picking one changes the part"), T);
});
