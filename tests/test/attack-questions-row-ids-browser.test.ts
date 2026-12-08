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
  if (h) h.currentStep = `attack-questions-row-ids-browser.${++tests}`;
});

const check = (name: string) => attackCheck('questions-row-ids.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('regression: typing in a card of the questions editor keeps its box, and a moved card stays itself', () => {
  it("regression: a new field's Key and label typed in the Sites form builder save and reload whole, and a moved card keeps its key and its refusal", () => check("a new field's Key and label typed in the Sites form builder save and reload whole, and a moved card keeps its key and its refusal"), T);
  it("regression: a new question's words typed in the course quiz editor save and reload whole, and a moved card keeps its words and its refusal", () => check("a new question's words typed in the course quiz editor save and reload whole, and a moved card keeps its words and its refusal"), T);
});
