// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, allDay, calendar, rest, unique } from './attack-calendars.ts';
import { patternChecks } from './attack-form-places.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-form-places.${++tests}`;
});

const T = 300_000;
const check = (name: string) => attackCheck('form-places.ts', name, { h, expect: acceptanceExpect });

describe("a field's pattern, saved", () => {
  it('a slow, unreadable or overlong pattern is refused at save in Sites and in each Calendars save, at its field', () => patternChecks(h).refusedAtSave(), T);
  it('a quick pattern of exactly 200 characters, and one with a plain repeat, are kept as written', () => patternChecks(h).keptAtSave(), T);
});

describe("a field's pattern, answered past the browser", () => {
  it('sites.forms.submit refuses an answer outside the whole pattern at answers.<key>, takes a good one trimmed, and never runs a pattern on a choice, a number or a box', () => patternChecks(h).sitesSubmit(), T);
  it('calendars.bookings.create refuses an answer outside the whole pattern at answers.<key>, and books a good one', () => patternChecks(h).bookingCreate(), T);
});

describe("a community group's questions, through the tools", () => {
  it('an old list of words reads as required text questions, round trips unchanged, and takes answers by order and by key', () => check('an old list of words reads as required text questions, round trips unchanged, and takes answers by order and by key'), T);
  it('join refuses a missing required answer, an unknown option and an unknown key at answers.<key>, and staff read each answer', () => check('join refuses a missing required answer, an unknown option and an unknown key at answers.<key>, and staff read each answer'), T);
  it('a staff save keeps each question whole and refuses eleven questions, a choice with no option and two questions with one key', () => check('a staff save keeps each question whole and refuses eleven questions, a choice with no option and two questions with one key'), T);
  it("another Sub-account's group is not found, and a group a Member cannot join takes no answers", () => check("another Sub-account's group is not found, and a group a Member cannot join takes no answers"), T);
});

describe("a regulatory bundle's details, through the tools", () => {
  it('regulatory-bundles.create refuses a missing, unoffered or unpatterned detail at details.<key>', () => check('regulatory-bundles.create refuses a missing, unoffered or unpatterned detail at details.<key>'), T);
});

describe('bugs', () => {
  it('regression: a choice question sent back as its words loses its type and options when a new question in words comes first', () => check('a choice question sent back as its words keeps its key, type and options when a new question comes first'), T);

  it('regression: a pattern repeating overlapping alternatives, (a|aa)+$, saves in Sites and Calendars', async () => {
    const { problems, sitesForm } = patternChecks(h);
    const field = { key: 'code', label: 'Booking code', type: 'text', pattern: '(a|aa)+$' };
    const cal = await calendar(h, { name: unique('Bayside Dental exam'), timeZone: 'UTC', hours: allDay('UTC') });
    const seen = {
      sites: problems(await sitesForm([field])),
      calendars: problems(await rest(h, ADMIN).call('calendars.pages.update', { calendarId: cal.id, form: { fields: [field], consent: null } })),
    };
    expect(seen, 'refused at its field in both').toEqual({ sites: { 'fields.0.pattern': 'invalid_input' }, calendars: { 'form.fields.0.pattern': 'invalid_input' } });
  }, T);

  it("regression: regulatory-bundles.create takes a detail that only contains the carrier's pattern", () => check("regulatory-bundles.create holds a detail to the carrier's whole pattern, as the form does"), T);
});
