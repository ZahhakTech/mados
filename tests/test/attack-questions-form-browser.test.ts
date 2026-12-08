// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { ADMIN, allDay, ok, rest, userId } from './attack-calendars.ts';
import * as Q from './attack-questions-form.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  for (const who of ['Sam', 'Kim']) ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `setting ${who}'s hours`);
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const T = 5 * 60_000;
const ctx = () => ({ h, browser });

describe('the questions form on its demo page, signed out', () => {
  it('holds: every type renders with its label, takes its answer, and Send hands on only the shown answers', () => Q.demoEveryType(ctx()), T);
  it('holds: Send holds required and required-when questions, and an email that is not one, at each question', () => Q.demoRequired(ctx()), T);
  it("holds: a refusal's problems land on their own questions alone", () => Q.demoRefusal(ctx()), T);
  it('holds: at 390px, right to left and left to right, nothing leaves the screen', () => Q.demoNarrowAndRtl(ctx()), T);
  it('holds: the dark theme passes WCAG AA contrast, a refusal and picked tiles included', () => Q.demoDarkContrast(ctx()), T);
});

describe('the questions form on the Calendars booking page, signed out', () => {
  it('holds: a booking keeps the shown answers, the hidden source and the default consent, not a question hidden by its condition', () => Q.bookingAnswers(ctx()), T);
  it("holds: twelve options are tiles, thirteen a list, and each option's exact words are kept", () => Q.bookingChoices(ctx()), T);
  it("holds: markup in labels, options and wording shows as words, and a content block's HTML never runs", () => Q.bookingMarkup(ctx()), T);
  it('holds: a refusal at answers.<key> shows under that question alone', () => Q.bookingServerRefusal(ctx()), T);
  it('holds: a list of thirteen options with one kept empty still opens and asks its question', () => Q.bookingEmptyOptionList(ctx()), T);
});

describe('bugs', () => {
  it('regression: on the booking page, "This is required." stays under a question after the visitor answers it', () => Q.bookingProblemClears(ctx()), T);
  it("regression: a Calendar question keyed phone shares the visitor's own phone box's id, so its label opens that box", () => Q.bookingOwnIds(ctx()), T);
  it('regression: a required checkbox kept with no options offers nothing to tick, so the visitor can never book', () => Q.bookingEmptyOptionsCheckbox(ctx()), T);
  it('regression: a consent its Calendar marks required shows no star and is held only by the server', () => Q.bookingRequiredConsent(ctx()), T);
});
