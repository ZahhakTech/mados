// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool } from '@mados/tools';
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
  open.currentStep = 'attack-questions-editor-variants';
  return open;
}

const neverMultiple: Break = (tool) => ({
  ...tool,
  output: z.looseObject({}),
  handler: async (input, context) => {
    const out = (await tool.handler(input, context)) as { quiz: { questions: { multiple: boolean }[] } | null };
    return out.quiz === null ? out : { ...out, quiz: { ...out.quiz, questions: out.quiz.questions.map((q) => ({ ...q, multiple: false })) } };
  },
});

const publishDropsFields: Break = (tool) => ({
  ...tool,
  handler: (input, context) => {
    const sent = input as { publish?: boolean; fields?: unknown };
    if (sent.publish !== true) return tool.handler(input, context);
    const saved: Record<string, unknown> = { ...sent };
    delete saved['fields'];
    return tool.handler(saved, context);
  },
});

const renumbersQuestions: Break = (tool) => ({
  ...tool,
  handler: (input, context) => {
    const { operations, ...rest } = input as { operations?: { quiz?: { questions: Record<string, unknown>[] } | null }[] };
    const renumbered = operations?.map((op) => (op.quiz ? { ...op, quiz: { ...op.quiz, questions: op.quiz.questions.map((q, i) => ('key' in q ? { ...q, key: `q${i + 1}` } : { ...q, id: `q${i + 1}` })) } } : op));
    return tool.handler(renumbered === undefined ? input : { ...rest, operations: renumbered }, context);
  },
});

interface Variant {
  check: string;
  broken: string;
  breaks: Record<string, Break>;
  caught: RegExp;
}

const VARIANTS: Variant[] = [
  { check: 'a Member takes a several-answer quiz in her browser', broken: 'a lesson that says no question takes several answers', breaks: { 'memberships.lessons.get': neverMultiple }, caught: /the several-answer question shows three tick boxes/ },
  { check: 'the Sites builder adds, moves, removes and sets every kind of field, and Publish takes edits not saved', broken: 'a publish that drops the fields not saved', breaks: { 'sites.forms.update': publishDropsFields }, caught: /Publish puts the survey live|with the edits not saved/ },
  { check: 'the course quiz editor keeps ids and re-indexes right answers when a choice is removed', broken: "a lesson save that renumbers its questions' ids", breaks: { 'memberships.courses.update': renumbersQuestions }, caught: /keeps its id intro/ },
];

describe('the questions editor browser checks catch their broken variants', () => {
  for (const variant of VARIANTS) {
    it(`${variant.check} catches ${variant.broken}`, async () => {
      const h = await bootBroken(variant.breaks);
      const failure = await attackCheck('course-quiz.ts', variant.check, { h, expect: acceptanceExpect }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, `${variant.check} passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure)).toMatch(variant.caught);
    }, 8 * 60_000);
  }
});
