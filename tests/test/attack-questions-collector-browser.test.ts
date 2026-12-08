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
  if (h) h.currentStep = `attack-questions-collector-browser.${++tests}`;
});

const check = (name: string) => attackCheck('questions-places.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("a Video collector's prompts in its builder", () => {
  it('saves one to three prompts and reloads them with their line breaks, in the order set', () => check('one to three prompts save and reload with their line breaks, in the order set'), T);
  it("regression: shows a prompt's line breaks in the preview, as the builder's box keeps them", () => check("a prompt's line breaks show in the builder's preview as they do in its box"), T);
  it('keeps one of the record and upload buttons shown, saves the switches, and the preview follows', () => check('the record and upload switches keep one button shown, save, and the preview follows'), T);
  it('shows a refusal at questions.items.N on card N alone', () => check('a refusal at questions.items.N shows on card N alone, and the collector is unchanged'), T);
  it('regression: keeps a refusal off a prompt that was never refused when an earlier card is removed', () => check('a refusal on a card does not move to another prompt when an earlier card is removed'), T);
  it('renders in the dark theme', () => check("the builder's Questions page renders in the dark theme, its cards and prompt box readable"), T);
});

describe("a Video collector's prompts, kept to their own", () => {
  it("another Sub-account's Video collector is not found in the builder or through the tools", () => check("another Sub-account's Video collector is not found in the builder or through the tools"), T);
  it('without edit in Reputation, Save of a prompt change is refused cleanly', () => check('without edit in Reputation, Save of a prompt change is refused, the change kept unsaved and nothing changed'), T);
});
