// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { bookingPattern } from './attack-form-places.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-form-places-browser.${++tests}`;
});

const T = 300_000;
const check = (name: string) => attackCheck('form-places.ts', name, { h, expect: acceptanceExpect });

describe("a community group's questions in the browser", () => {
  it('the staff editor opens old words as cards, and adds, saves and reloads text, choice and checkbox questions', () => check('the staff editor opens old words as cards, and adds, saves and reloads text, choice and checkbox questions'), T);
  it('without Memberships edit the questions cannot change, through the tools or the editor', () => check('without Memberships edit the questions cannot change, through the tools or the editor'), T);
  it("the Member's join dialog holds required questions, sends every answer, and shows a server refusal at its question", () => check("the Member's join dialog holds required questions, sends every answer, and shows a server refusal at its question"), T);
  it("a group kept as words asks its questions in the Member's dialog, and staff read the answers", () => check("a group kept as words asks its questions in the Member's dialog, and staff read the answers"), T);
});

describe("a regulatory bundle's carrier details in the browser", () => {
  it("the bundle form asks the carrier's details, holds required and patterned ones, and files them whole", () => check("the bundle form asks the carrier's details, holds required and patterned ones, and files them whole"), T);
  it("the carrier's refusal at details.<key> shows under its question", () => check("the carrier's refusal at details.<key> shows under its question"), T);
});

describe('signed out', () => {
  it("a Calendar's patterned question holds a bad answer in the browser and books a good one", async () => bookingPattern({ h, browser: await h.browser() }), T);
  it("the review page's feedback without a request's link asks words and who, holds the words, and keeps what is sent", () => check("the review page's feedback without a request's link asks words and who, holds the words, and keeps what is sent"), T);
  it("the review page's feedback with a request's link asks the words alone and keeps them on the request's Contact", () => check("the review page's feedback with a request's link asks the words alone and keeps them on the request's Contact"), T);
  it("a Video collector's details step holds name and email, carries the collector's consent wording, and sends the phone with its code", () => check("a Video collector's details step holds name and email, carries the collector's consent wording, and sends the phone with its code"), T);
});

describe('bugs', () => {
  it('regression: the join dialog says nothing when the server refuses at a question it does not show', () => check('the join dialog says a refusal at a question it does not show'), T);
});
