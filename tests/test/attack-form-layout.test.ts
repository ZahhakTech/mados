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

const check = (name: string) => attackCheck('form-layout.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("a form's layout on the hosted form", () => {
  it('two columns (a long answer and a choice take the row), underlined answers and the spacing draw at desktop width; one column on a phone', () => check("two columns, underlined answers and the space between questions, set in the builder's Design, draw on the hosted form at desktop width, and fall back to one column on a phone"), T);
  it('labels beside sit left of the box at desktop width and above it on a phone', () => check("labels beside the answer, set in the builder's Design, sit left of the box at desktop width and above it on a phone"), T);
  it('hidden labels are not seen but stay in the accessibility tree, the placeholder equal to the label', () => check("hidden labels, set in the builder's Design, are not seen on the hosted form but stay in the accessibility tree, each answer's placeholder its label"), T);
});

describe('refusals', () => {
  it('sites.forms.update refuses columns 3, spacing 200 and labels inside, naming the field', () => check('sites.forms.update refuses columns 3, spacing 200 and labels inside, naming the field'), T);
});
