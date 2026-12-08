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
  if (h) h.currentStep = `attack-course-quiz.${++tests}`;
});

const check = (name: string) => attackCheck('course-quiz.ts', name, { h, expect: acceptanceExpect });
const T = 240_000;

describe('grading', () => {
  it('a first-shape quiz still grades and is kept as written', () => check('a first-shape quiz still grades and is kept as written'), T);
  it('single and several right answers grade, each question all or nothing (no partial credit within a question)', () => check('single and several right answers grade, each question all or nothing'), T);
  it('a change to the key applies to new attempts only; the same question in the other shape is no change', () => check('a change to the key applies to new attempts only'), T);
});

describe('what a Member receives', () => {
  it('a Member never receives the answers: not in the lesson, progress, home or attempt, and her lesson is the same after only the key changes', () => check('a Member never receives the answers'), T);
});

describe('malformed input', () => {
  it('a malformed quiz is refused at each field path, by assessments.update, courses.update and courses.create', () => check('a malformed quiz is refused at each field path, by every way it is saved'), T);
  it("a Member's malformed answers are refused at their path and use no attempt", () => check("a Member's malformed answers are refused and use no attempt"), T);
  it("regression: more than ten choices is refused at the question, not its choices, in a message that lists the other shape's fields", () => check('more than ten choices is refused naming the choices and the limit'), T);
  it('a choice over 500 characters is refused naming it and the limit', () => check('a choice over 500 characters is refused naming it and the limit'), T);
});

describe("a Member's list answer", () => {
  it("regression: once a Member answers with a list of ticks, staff's attempts list of the course answers internal", () => check("a Member's list answer reads back to staff and to her"), T);
});

describe('reach and rights', () => {
  it("another Sub-account's quiz, lesson and form are neither read nor written, by its staff or its Member", () => check("another Sub-account's quiz, lesson and form are out of reach"), T);
  it('a Role without edit in Memberships saves no quiz, and without edit in Sites saves or publishes no form', () => check('a Role without edit saves no quiz and no form'), T);
});
