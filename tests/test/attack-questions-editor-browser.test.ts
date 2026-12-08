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
  if (h) h.currentStep = `attack-questions-editor-browser.${++tests}`;
});

const check = (name: string) => attackCheck('course-quiz.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the Sites builder', () => {
  it('adds, moves, removes and sets every kind of field, saves them, and Publish takes edits not saved', () => check('the Sites builder adds, moves, removes and sets every kind of field, and Publish takes edits not saved'), T);
});

describe('the course quiz editor', () => {
  it('keeps a first-shape question\'s id and re-indexes right answers when a choice is removed', () => check('the course quiz editor keeps ids and re-indexes right answers when a choice is removed'), T);
});

describe("a Member's quiz", () => {
  it('a Member takes a several-answer quiz in her browser, with tick boxes, and is marked right', () => check('a Member takes a several-answer quiz in her browser'), T);
});
