// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  browser = await h.browser({ source: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Check = (ctx: Q.FormContext) => Promise<void>;

interface Variant {
  broken: string;
  check: Check;
  breaks: Q.Break[];
  caught: RegExp;
}

const VARIANTS: Variant[] = [
  {
    broken: 'a form that sends the answer of a question hidden by its condition',
    check: Q.bookingAnswers,
    breaks: [{ name: 'sends hidden', find: /(if \(NO_ANSWER\.has\(field\.type\)) \|\| !shows\(field, fields, answers\)\)/, put: '$1)' }],
    caught: /the booking keeps the shown answers/,
  },
  {
    broken: 'a form that ignores required',
    check: Q.demoRequired,
    breaks: [{ name: 'ignores required', find: /(function isRequired\(field, answers\) \{)/, put: '$1 return false;' }],
    caught: /Send with the required questions empty sends nothing/,
  },
  {
    broken: 'a form that ticks no consent by default',
    check: Q.bookingAnswers,
    breaks: [{ name: 'no default consent', find: /field\.consent\?\.checkedByDefault === true/, put: 'false' }],
    caught: /the consent ticked as its Calendar says/,
  },
  {
    broken: 'a form that shows thirteen options as tiles',
    check: Q.bookingChoices,
    breaks: [{ name: 'thirteen tiles', find: /const MOST_TILES = 12;/, put: 'const MOST_TILES = 13;' }],
    caught: /twelve options are a tile each and thirteen a list/,
  },
  {
    broken: 'a form that squeezes the spaces in an answer',
    check: Q.bookingChoices,
    breaks: [{ name: 'squeezes spaces', find: /(sent\[field\.key\] = typeof value === "string" \? )value\.trim\(\)/, put: '$1value.replace(/\\s+/g, " ").trim()' }],
    caught: /the booking keeps each option's exact words/,
  },
  {
    broken: "a form that runs a content block's HTML",
    check: Q.bookingMarkup,
    breaks: [
      { name: 'content shows with html too', find: /field\.text\?\.trim\(\) \?/, put: '(field.text ?? field.html)?.trim() ?' },
      { name: 'content runs its html', find: /children: field\.text(?=[\s,}])/, put: 'dangerouslySetInnerHTML: { __html: (field.html ?? "") + (field.text ?? "") }' },
    ],
    caught: /no content block's HTML runs/,
  },
  {
    broken: "a form that shows every problem under every question",
    check: Q.bookingServerRefusal,
    breaks: [{ name: 'problems everywhere', find: /said\.filter\(\(p\) => p\.path === path \|\|/, put: 'said.filter((p) => true ||' }],
    caught: /shows under that question alone/,
  },
  {
    broken: 'a form whose address boxes keep a fixed width',
    check: Q.demoNarrowAndRtl,
    breaks: [{ name: 'wide address', find: /className: "grid grid-cols-2 gap-2"/, put: 'className: "grid gap-2", style: { gridTemplateColumns: "repeat(2, 240px)" }' }],
    caught: /no question leaves the screen/,
  },
  {
    broken: "a form whose consent wording is dim grey",
    check: Q.demoDarkContrast,
    breaks: [{ name: 'dim wording', find: /className: "ps-7 text-small text-text-muted"/, put: 'className: "ps-7 text-small", style: { color: "#555555" }' }],
    caught: /below WCAG AA contrast/,
  },
];

describe('the questions form checks pass on the unbroken source', () => {
  it('the demo and booking checks pass with no break', async () => {
    for (const check of [Q.demoEveryType, Q.demoRequired, Q.bookingAnswers, Q.bookingChoices, Q.bookingMarkup, Q.bookingServerRefusal, Q.demoNarrowAndRtl, Q.demoDarkContrast]) await check({ h, browser });
  }, 20 * 60_000);
});

describe('the questions form checks catch their broken variants', () => {
  for (const variant of VARIANTS) {
    it(`${variant.check.name} catches ${variant.broken}`, async () => {
      const failure = await variant.check({ h, browser, breaks: variant.breaks }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, `${variant.check.name} passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure)).toMatch(variant.caught);
    }, 6 * 60_000);
  }
});
