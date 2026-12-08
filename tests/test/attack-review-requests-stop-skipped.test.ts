// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

interface Seen {
  stopped: boolean;
  outcome: string | null;
  reason: string | null;
  textsAfter: number;
}
interface Out {
  job: { status: string; total: number; done: number; skipped: number; failed: number };
  people: Seen[];
}

const check = <T>(name: string) => attackCheck<T>('review-stop-skipped.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

function wellSaid(reason: string | null, why: RegExp): boolean {
  const text = reason ?? '';
  return text.startsWith('Skipped: ') && why.test(text) && /[^.!?]\.$/.test(text) && !/\.\.|!\.|\?\./.test(text);
}

describe('a bulk review request to Contacts who texted STOP', () => {
  it('asked at once, the four who texted STOP read skipped with why and the job counts 3 done and 4 skipped; only the other three are texted', async () => {
    const out = await check<Out>('seven Contacts asked at once, four of whom texted STOP');
    expect(out.people.map((p) => p.stopped), 'guard: the 1st, 3rd, 4th and 6th texted STOP').toEqual([true, false, true, true, false, true, false]);
    expect(
      out.people.map((p) => (p.stopped ? { outcome: p.outcome, wellSaid: wellSaid(p.reason, /opted out by replying STOP/) } : { outcome: p.outcome, reason: p.reason })),
      `each Contact's result: ${JSON.stringify(out.people.map((p) => [p.outcome, p.reason]))}`,
    ).toEqual(out.people.map((p) => (p.stopped ? { outcome: 'skipped', wellSaid: true } : { outcome: 'done', reason: null })));
    expect(out.job).toEqual({ status: 'finished', total: 7, done: 3, skipped: 4, failed: 0 });
    expect(out.people.map((p) => p.textsAfter), 'texts after the STOPs: one review request to each who did not opt out').toEqual(out.people.map((p) => (p.stopped ? 0 : 1)));
  }, T);

  it('asked one a day, the two who text STOP while they wait read skipped with why when their day comes; the job counts 3 done and 2 skipped', async () => {
    const out = await check<Out>('five Contacts asked one a day, two of whom text STOP while they wait');
    expect(out.people.filter((p) => p.stopped).length, 'guard: two texted STOP').toBe(2);
    expect(
      out.people.map((p) => (p.stopped ? { outcome: p.outcome, wellSaid: wellSaid(p.reason, /opted out by replying STOP/) } : { outcome: p.outcome, reason: p.reason })),
      `each Contact's result: ${JSON.stringify(out.people.map((p) => [p.outcome, p.reason]))}`,
    ).toEqual(out.people.map((p) => (p.stopped ? { outcome: 'skipped', wellSaid: true } : { outcome: 'done', reason: null })));
    expect(out.job).toEqual({ status: 'finished', total: 5, done: 3, skipped: 2, failed: 0 });
    expect(out.people.filter((p) => p.stopped).map((p) => p.textsAfter), 'nothing reaches the two after their STOP').toEqual([0, 0]);
  }, T);
});

describe('a bulk review request to a Contact with Do Not Disturb on for texts', () => {
  it('reads skipped with the reason a request on its own is blocked for; the Contact beside it is done', async () => {
    const out = await check<Out & { guard: { status: string; statusDetail: string | null } }>('a Contact with Do Not Disturb on for texts, asked in a job');
    expect(out.guard.status, `guard: a request on its own is blocked (${JSON.stringify(out.guard)})`).toBe('blocked');
    expect(out.guard.statusDetail ?? '').toMatch(/Do Not Disturb/);
    const [quiet, plain] = out.people;
    expect({ outcome: quiet?.outcome, wellSaid: wellSaid(quiet?.reason ?? null, /Do Not Disturb/), texts: quiet?.textsAfter }, `the Contact with DND on: ${JSON.stringify(quiet)}`).toEqual({ outcome: 'skipped', wellSaid: true, texts: 0 });
    expect({ outcome: plain?.outcome, reason: plain?.reason, texts: plain?.textsAfter }).toEqual({ outcome: 'done', reason: null, texts: 1 });
    expect(out.job).toEqual({ status: 'finished', total: 2, done: 1, skipped: 1, failed: 0 });
  }, T);
});
