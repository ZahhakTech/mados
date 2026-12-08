// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type AnyTool } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool) => AnyTool;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  open = await boot({ template: await acceptanceTemplate(), engine: true, tools: (deps) => defaultTools(deps).map((tool) => breaks[tool.name]?.(tool) ?? tool) });
  open.currentStep = 'attack-questions-places-variants';
  return open;
}

const USUAL = new Set(['full_name', 'email', 'phone_number', 'first_name', 'last_name', 'city', 'company_name']);

function leadQuestions(change: (questions: string[]) => string[]): Break {
  return (tool) => ({
    ...tool,
    handler: async (input, context) => {
      const given = input as { leadForm?: { questions: string[] } | null };
      const next = given.leadForm ? { ...given, leadForm: { ...given.leadForm, questions: change([...given.leadForm.questions]) } } : given;
      return tool.handler(next, context);
    },
  });
}

const dropsOwn = leadQuestions((questions) => {
  const at = questions.findLastIndex((q) => !USUAL.has(q));
  return at < 0 ? questions : questions.filter((_, i) => i !== at);
});

const reverses = leadQuestions((questions) => questions.reverse());

const joinsLines: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    const given = input as { questions?: { items?: string[] } };
    const items = given.questions?.items;
    const next = items ? { ...given, questions: { ...given.questions, items: items.map((p) => p.replace(/\s*\n\s*/g, ' ')) } } : given;
    return tool.handler(next, context);
  },
});

const namesNext: Break = (tool) => ({
  ...tool,
  input: z.looseObject({ id: z.string() }),
  handler: async (input, context) => {
    const parsed = (tool.input as z.ZodType).safeParse(input);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((i) => {
        const path = i.path.map(String).join('.');
        return { path: path.replace(/^questions\.items\.(\d+)/, (_, n: string) => `questions.items.${Number(n) + 1}`), message: i.message };
      });
      throw new ToolError({ code: 'invalid_input', message: fields[0]?.message ?? 'Invalid input.', fields });
    }
    return tool.handler(parsed.data as typeof input, context);
  },
});

interface Variant {
  check: string;
  broken: string;
  breaks: Record<string, Break>;
  caught: RegExp;
}

const ROUND_TRIP = 'every usual question saves as its name and your own as its words, in the order set, and a reload shows the same list';
const PROMPTS = 'one to three prompts save and reload with their line breaks, in the order set';

const VARIANTS: Variant[] = [
  { check: ROUND_TRIP, broken: 'a lead form save that loses the last question of your own', breaks: { 'ads.update': dropsOwn }, caught: /ads\.get keeps each usual question by its exact network name/ },
  { check: ROUND_TRIP, broken: 'a lead form save that keeps the questions back to front', breaks: { 'ads.update': reverses }, caught: /ads\.get keeps each usual question by its exact network name/ },
  { check: PROMPTS, broken: "a prompts save that joins each prompt's lines", breaks: { 'testimonials.collectors.update': joinsLines }, caught: /testimonials\.collectors\.get keeps the three prompts as typed/ },
  { check: 'a refusal at questions.items.N shows on card N alone, and the collector is unchanged', broken: 'a prompts save whose refusal names the next prompt', breaks: { 'testimonials.collectors.update': namesNext }, caught: /the refusal shows on the third card alone/ },
];

describe('the questions editor row-id check catches its broken variant', () => {
  it("a new field's Key typed in the Sites form builder catches cards keyed by the field's key", async () => {
    const h = await bootBroken({});
    const failure = await attackCheck('questions-row-ids.ts', "a new field's Key and label typed in the Sites form builder save and reload whole, and a moved card keeps its key and its refusal", { h, expect: acceptanceExpect, given: { breakRowIds: 'yes' } }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure, 'the check passed on cards keyed by the field key').toBeInstanceOf(Error);
    expect(String(failure)).toMatch(/the new field's Key box holds every character typed/);
  }, 8 * 60_000);
});

describe('the lead form and collector checks catch their broken variants', () => {
  for (const variant of VARIANTS) {
    it(`${variant.check} catches ${variant.broken}`, async () => {
      const h = await bootBroken(variant.breaks);
      const failure = await attackCheck('questions-places.ts', variant.check, { h, expect: acceptanceExpect }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, `${variant.check} passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure)).toMatch(variant.caught);
    }, 8 * 60_000);
  }
});
