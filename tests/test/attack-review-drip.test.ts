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

const check = <T>(name: string) => attackCheck<T>('review-drip.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

interface Daily {
  summary: string;
  said: string;
  dripStarted: string | null;
  asked: { batch: unknown; startAt: unknown };
  days: number[];
  job: { status: string; total: number; batch: unknown };
  results: Record<string, { outcome: string; reason: string | null }>;
  ids: { stopper: string; askedAlone: string; all: string[] };
  aloneStatus: string;
  toStopperAfter: number;
  toAskedAloneAfter: number;
}

interface Later {
  summary: string;
  wanted: string;
  asked: { batch: unknown; startAt: unknown };
  counts: number[];
  job: { total: number; done: number; batch: unknown };
}

interface Others {
  tag: string;
  tagDialogHadDrip: boolean;
  tagPreview: string;
  tags: string[][];
  plain: { closed: boolean; results: string; dripStarted: string | null; batch: unknown; startAt: unknown; done: number; texts: number[] };
}

describe('a review request from the Contacts list, asked gradually', () => {
  it('goes out a batch a day from now, and each request is checked when its turn comes: one who texted STOP after the start is not sent to, one asked on their own meanwhile is not asked again', async () => {
    const out = await check<Daily>('five Contacts asked gradually, one a day from now');
    expect(out.asked, 'what the dialog gave records.bulk.start').toEqual({ batch: { size: 1, everyMinutes: 1440 }, startAt: null });
    expect(out.summary, 'the dialog says how many batches that makes').toMatch(/5 batches of up to 1\b/);
    expect(out.dripStarted ?? out.said, 'once started it says it carries on by itself').toMatch(/1 at a time, every day/);
    expect(out.days, 'Contacts dealt with after each day on the clock').toEqual([1, 2, 3, 4, 5]);
    expect(out.job.total).toBe(5);
    expect(out.job.batch).toEqual({ size: 1, everyMinutes: 1440 });
    expect(out.aloneStatus, 'the request sent on its own after the start').toBe('sent');
    const stopper = out.results[out.ids.stopper];
    expect(stopper?.reason ?? '', `the Contact who texted STOP: ${JSON.stringify(stopper)}`).toMatch(/opted out by replying STOP/);
    const alone = out.results[out.ids.askedAlone];
    expect(alone?.outcome, `the Contact asked on their own meanwhile: ${JSON.stringify(alone)}`).toBe('skipped');
    expect(alone?.reason ?? '').toMatch(/Asked for a review in the last 30 days/);
    const others = out.ids.all.filter((id) => id !== out.ids.stopper && id !== out.ids.askedAlone).map((id) => out.results[id]?.outcome);
    expect(others, 'the other three are asked').toEqual(['done', 'done', 'done']);
    expect([out.toStopperAfter, out.toAskedAloneAfter], 'texts to those two after STOP and their own request').toEqual([0, 0]);
  }, T);

  it('from a set time a day from now, by hours: nothing goes before the start, two at the start and two 12 hours later', async () => {
    const out = await check<Later>('four Contacts asked gradually, two every 12 hours from tomorrow');
    expect(out.asked, 'what the dialog gave records.bulk.start').toEqual({ batch: { size: 2, everyMinutes: 720 }, startAt: out.wanted });
    expect(out.summary).toMatch(/2 batches of up to 2\b/);
    expect(out.counts, 'dealt with at once, 10 minutes before the start, 10 minutes after it, and 12 hours later').toEqual([0, 0, 2, 4]);
    expect(out.job).toEqual({ total: 4, done: 4, batch: { size: 2, everyMinutes: 720 } });
  }, T);
});

describe("the Contacts list's other bulk actions", () => {
  it('tagging in bulk offers no gradual ask and tags each Contact; a review request at once is followed by the dialog to its end and asks each Contact once', async () => {
    const out = await check<Others>("the Contacts list's other bulk actions");
    expect(out.tagDialogHadDrip, 'the tag dialog offers Ask gradually').toBe(false);
    expect(out.tagPreview, 'the tag dialog names the three ticked').toMatch(/\b3\b/);
    expect(out.tags.map((t) => t.includes(out.tag)), 'the tag on each of the three').toEqual([true, true, true]);
    expect(out.plain.dripStarted, 'no "carries on by itself" for a request at once').toBeNull();
    expect([out.plain.batch, out.plain.startAt], 'no batch or start was asked').toEqual([null, null]);
    expect(out.plain.closed, 'the dialog followed the job to its end').toBe(true);
    expect(out.plain.results).toMatch(/^2 done, 0 skipped, 0 failed of 2$/);
    expect([out.plain.done, ...out.plain.texts]).toEqual([2, 1, 1]);
  }, T);
});
