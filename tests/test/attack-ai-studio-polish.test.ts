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

const check = (name: string) => attackCheck('ai-studio-polish.ts', name, { h, expect: acceptanceExpect });
const T = 600_000;

describe('a draft in the background', () => {
  it('answers once its outline has made the project, named from the outline, and is charged once for what it delivered', () => check('a draft asked in the background answers once its outline has made the project, named from the outline, and is charged once for what it delivered'), T);
  it('discarded while a page is being written keeps its project, charges only the outline it delivered, and saves nothing that lands after', () => check('a background draft discarded while a page is being written keeps its project, charges only the outline it delivered, and saves nothing that lands after'), T);
  it('whose outline fails reads in plain words, charges nothing, Retry goes on from the outline, and another Sub-account cannot touch it', () => check('a background draft whose outline fails reads in plain words, charges nothing, Retry goes on from the outline, and another Sub-account cannot touch it'), T);
  it("started in the Studio opens in the editor naming its type, and a stop's Retry and Discard work there", () => check("started in the Studio, a draft opens in the editor naming its type, and a stop's Retry and Discard work there"), T);
});

describe('names from the outline', () => {
  it('a hostile name is kept as words, a long one cut at a word, and an empty, blank, missing or non-text one falls back to the business', () => check('a hostile name is kept as words, a long one cut at a word, and an empty, blank, missing or non-text one falls back to the business'), T);
  it('regression: a name of invisible characters only falls back to the business', () => check('a name of invisible characters only falls back to the business'), T);
  it('regression: a name holding a NUL character still drafts, named without it', () => check('a name holding a NUL character still drafts, named without it'), T);
});

describe("a project's ?type=", () => {
  it("tampered with comes back to its own type, lights its tab and Recents, and shows nothing of another Sub-account's", () => check("a project's ?type= tampered with comes back to its own type, lights its tab and Recents, and shows nothing of another Sub-account's"), T);
});

describe("the framed Calendar's visit length", () => {
  it("replaces the one the description gives, and no price, phone number or percentage changes", () => check("the framed Calendar's length replaces the one the description gives, and no price, phone number or percentage changes"), T);
  it('regression: a travel time named before the visit length is never taken for it', () => check('a travel time named before the visit length is never taken for it'), T);
  it('regression: another length of time with the same number as the visit is never rewritten', () => check('another length of time with the same number as the visit is never rewritten'), T);
});

describe('the Template library in the Studio', () => {
  it("opens a website and a funnel in the editor and a form, survey and quiz in their builder; another Sub-account's template is never offered", () => check("the Template library's start opens a website and a funnel in the editor and a form, survey and quiz in their builder; another Sub-account's template is never offered"), T);
});
