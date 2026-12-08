// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool, ToolContext } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { bookingPattern, patternChecks } from './attack-form-places.ts';
import type { Break } from './attack-questions-form.ts';

let active: string | null = null;

type Handler = (input: Record<string, unknown>, context: ToolContext, inner: AnyTool['handler']) => Promise<unknown>;

const run = (inner: AnyTool['handler'], input: Record<string, unknown>, context: ToolContext) => (inner as (i: unknown, c: ToolContext) => Promise<unknown>)(input, context);

const without = (value: Record<string, unknown>, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));

const BREAKS: Record<string, { tool: string; handler: Handler }> = {
  'join loses boxes': {
    tool: 'memberships.communities.join',
    handler: (input, context, inner) => {
      const answers = input['answers'];
      if (answers !== null && typeof answers === 'object' && !Array.isArray(answers)) {
        return run(inner, { ...input, answers: without(answers as Record<string, unknown>, 'extras') }, context);
      }
      return run(inner, input, context);
    },
  },
  'join past invite only': {
    tool: 'memberships.communities.join',
    handler: async (input, context, inner) => {
      try {
        return await run(inner, input, context);
      } catch (error) {
        if ((error as { body?: { code?: unknown } } | null)?.body?.code === 'forbidden') return { communityId: input['id'], status: 'requested' };
        throw error;
      }
    },
  },
  'update renames words': {
    tool: 'memberships.communities.update',
    handler: (input, context, inner) => {
      const questions = input['questions'];
      if (!Array.isArray(questions)) return run(inner, input, context);
      return run(inner, { ...input, questions: (questions as unknown[]).map((q, i) => (typeof q === 'string' ? { key: `asked${i + 1}`, label: q, type: 'text', required: true, multiline: true } : q)) }, context);
    },
  },
  'update drops last': {
    tool: 'memberships.communities.update',
    handler: (input, context, inner) => {
      const questions = input['questions'];
      return run(inner, Array.isArray(questions) && questions.length > 1 ? { ...input, questions: questions.slice(0, -1) } : input, context);
    },
  },
  'bundle drops vat': {
    tool: 'regulatory-bundles.create',
    handler: (input, context, inner) => {
      const details = (input['details'] ?? {}) as Record<string, unknown>;
      return run(inner, { ...input, details: without(details, 'vat') }, context);
    },
  },
  'feedback drops phone': {
    tool: 'review-pages.feedback',
    handler: (input, context, inner) => {
      return run(inner, without(input, 'phone'), context);
    },
  },
  'collector drops code': {
    tool: 'testimonials.collectors.submit',
    handler: (input, context, inner) => run(inner, typeof input['phone'] === 'string' ? { ...input, phone: input['phone'].replace(/^\+\d+\s+/, '') } : input, context),
  },
  'sites strips patterns': {
    tool: 'sites.forms.create',
    handler: (input, context, inner) => {
      const fields = input['fields'];
      return run(inner, Array.isArray(fields) ? { ...input, fields: (fields as unknown[]).map((f) => (f !== null && typeof f === 'object' ? { ...(f as Record<string, unknown>), pattern: undefined } : f)) } : input, context);
    },
  },
};

function wrapped(tool: AnyTool): AnyTool {
  if (!Object.values(BREAKS).some((b) => b.tool === tool.name)) return tool;
  const inner = tool.handler.bind(tool);
  const handler: AnyTool['handler'] = async (input, context) => {
    const b = active === null ? undefined : BREAKS[active];
    if (b !== undefined && b.tool === tool.name) return b.handler(input, context, inner) as never;
    return inner(input, context);
  };
  (tool as { handler: AnyTool['handler'] }).handler = handler;
  return tool;
}

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, tools: (deps) => defaultTools(deps).map(wrapped) });
  h.currentStep = 'attack-form-places-variants';
  const start = h.browser.bind(h);
  let started: Promise<HarnessBrowser> | null = null;
  (h as unknown as { browser: () => Promise<HarnessBrowser> }).browser = () => (started ??= start({ source: true }).then(breakingBrowser));
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => () => attackCheck('form-places.ts', name, { h, expect: acceptanceExpect });

const NO_PATTERN: Break = { name: 'no pattern in the browser', find: /else if \(!patternMatches\(field, value\)\)/, put: 'else if (false)' };
const NO_REQUIRED: Break = { name: 'no required in the browser', find: /(function isRequired\(field, answers\) \{)/, put: '$1 return false;' };

let pageBreaks: readonly Break[] = [];
const applied = new Set<string>();
const FORM_MODULE = /\/shared\/questions\/questions-form\.tsx/;

function breakingBrowser(inner: HarnessBrowser): HarnessBrowser {
  return {
    origin: inner.origin,
    path: (subAccount, rest) => inner.path(subAccount, rest),
    close: () => inner.close(),
    page: async (options) => {
      const page = await inner.page(options);
      if (pageBreaks.length > 0) {
        const breaks = pageBreaks;
        await page.route(FORM_MODULE, async (route) => {
          const at = new URL(route.request().url());
          const response = await route.fetch({ url: `${inner.origin}${at.pathname}${at.search}` });
          let body = await response.text();
          for (const one of breaks) {
            const next = body.replace(one.find, one.put);
            if (next !== body) applied.add(one.name);
            body = next;
          }
          await route.fulfill({ response, body });
        });
      }
      return page;
    },
  };
}

async function withSourceBreaks(breaks: readonly Break[], fn: () => Promise<void>): Promise<void> {
  pageBreaks = breaks;
  applied.clear();
  try {
    await fn();
  } finally {
    pageBreaks = [];
  }
}

interface Variant {
  check: string;
  broken: string;
  run: () => Promise<unknown>;
  tool?: string;
  breaks?: readonly Break[];
  caught: RegExp;
}

const VARIANTS: Variant[] = [
  { check: 'join', broken: 'a join that loses the ticked boxes', tool: 'join loses boxes', run: check('join refuses a missing required answer, an unknown option and an unknown key at answers.<key>, and staff read each answer'), caught: /ticking a box the question does not have|staff read her words trimmed, the choice and the boxes/ },
  { check: 'reach', broken: 'a join that admits a Member to an invitation-only group', tool: 'join past invite only', run: check("another Sub-account's group is not found, and a group a Member cannot join takes no answers"), caught: /invitation only/ },
  { check: 'old words', broken: 'a save that keeps words as new questions', tool: 'update renames words', run: check('an old list of words reads as required text questions, round trips unchanged, and takes answers by order and by key'), caught: /neither save changes the group/ },
  { check: 'staff editor', broken: 'a save that drops the last question', tool: 'update drops last', run: check('the staff editor opens old words as cards, and adds, saves and reloads text, choice and checkbox questions'), caught: /the save keeps every question as set/ },
  { check: 'join dialog', broken: 'a join dialog holding no required question', breaks: [NO_REQUIRED], run: check("the Member's join dialog holds required questions, sends every answer, and shows a server refusal at its question"), caught: /Send with the required questions empty says so at each/ },
  { check: 'bundle form', broken: 'a bundle form with no pattern check', breaks: [NO_PATTERN], run: check("the bundle form asks the carrier's details, holds required and patterned ones, and files them whole"), caught: /answers outside their patterns are held at each/ },
  { check: 'bundle form', broken: 'a bundle filed without its VAT number', tool: 'bundle drops vat', run: check("the bundle form asks the carrier's details, holds required and patterned ones, and files them whole"), caught: /the bundle keeps every detail as typed/ },
  { check: 'booking page', broken: 'a booking page with no pattern check', breaks: [NO_PATTERN], run: async () => bookingPattern({ h, browser: await h.browser() }), caught: /held in the browser, under its question, before anything is sent/ },
  { check: 'review page', broken: 'feedback that keeps no phone', tool: 'feedback drops phone', run: check("the review page's feedback without a request's link asks words and who, holds the words, and keeps what is sent"), caught: /with the phone typed/ },
  { check: 'collector', broken: "a collector send that loses the phone's code", tool: 'collector drops code', run: check("a Video collector's details step holds name and email, carries the collector's consent wording, and sends the phone with its code"), caught: /with the phone and its code/ },
  { check: 'pattern at save', broken: 'a Sites form save that keeps no pattern', tool: 'sites strips patterns', run: () => patternChecks(h).refusedAtSave(), caught: /each pattern refused at fields\.0\.pattern/ },
  { check: 'pattern at submit', broken: 'a Sites form whose patterns are lost on save, so none holds an answer', tool: 'sites strips patterns', run: () => patternChecks(h).sitesSubmit(), caught: /each answer outside its pattern refused at its key/ },
];

describe('the checks pass with nothing broken', () => {
  it('every check guarded below passes on this stack', async () => {
    const seen = new Set<Variant['run']>();
    for (const v of VARIANTS) {
      if (seen.has(v.run)) continue;
      seen.add(v.run);
      h.currentStep = `attack-form-places-variants.unbroken.${seen.size}`;
      await v.run();
    }
  }, 30 * 60_000);
});

describe('the checks catch their broken variants', () => {
  for (const [i, variant] of VARIANTS.entries()) {
    it(`${variant.check} catches ${variant.broken}`, async () => {
      h.currentStep = `attack-form-places-variants.broken.${i + 1}`;
      active = variant.tool ?? null;
      let failure: unknown = null;
      try {
        if (variant.breaks) await withSourceBreaks(variant.breaks, async () => void (await variant.run()));
        else await variant.run();
      } catch (error) {
        failure = error;
      } finally {
        active = null;
      }
      if (variant.breaks) expect([...applied], 'every source break reached a page').toEqual(variant.breaks.map((one) => one.name));
      expect(failure, `the ${variant.check} check passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure)).toMatch(variant.caught);
    }, 8 * 60_000);
  }
});
