// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

const DAY = 24 * 60 * 60_000;

let h: Harness;
beforeAll(async () => {
  const left = DAY - (Date.now() % DAY);
  if (left < 10 * 60_000) await new Promise((resolve) => setTimeout(resolve, left + 1_000));
  const booted = Date.now();
  const noon = booted - (booted % DAY) + DAY / 2;
  h = await boot({ template: await acceptanceTemplate(), engine: true, now: () => noon + (Date.now() - booted) });
}, 20 * 60_000);
afterAll(async () => {
  await h?.close();
});

const TOOLS = ['conversations.send', 'conversations.texting-volume.get', 'conversations.scheduled.cancel', 'own-providers.connect', 'activity-log.undo'];

function needs(ctx: TestContext): void {
  const missing = TOOLS.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

const answer = <T>(name: string) => attackCheck<T>('texting-ramp.ts', name, { h, expect: acceptanceExpect });

describe("a new Account's daily texting volume", () => {
  it("eight texts at once from Acme and Birch on Harbor's last three places: three go today, five wait for a later day, none fail, and Birch's next text waits too", async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>("texts at once from Acme and Birch on the day's last three places")).toEqual({ where: { 'a later day': 5, today: 3 }, birchAgain: 'a later day', dueToday: 0 });
  }, 300_000);

  it('a text the carrier refuses gives its place back: the next text goes today', async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('a text the carrier refuses gives its place back')).toEqual({ refused: 'failed', freed: -1, next: 'today', end: 0 });
  }, 300_000);

  it('regression: a text cancelled before its time keeps its place in the day: the next text waits for a later day', async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('a cancelled text gives its place back')).toEqual({
      scheduled: 'scheduled for later today',
      sentNow: 'today',
      full: 0,
      extra: 'a later day',
      freed: -1,
      after: 'today',
      end: 0,
    });
  }, 300_000);

  it("regression: undoing the cancel of a scheduled text whose place another text took puts the day past its volume", async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('undo of a cancelled text whose place in the day was taken')).toEqual({
      third: 'today',
      full: 0,
      undo: 'invalid_input',
      back: 'cancelled',
      after: 0,
      reachedToday: 2,
    });
  }, 300_000);

  it('undoing the cancel of a scheduled text whose place is still free brings it back for today, the day full and not past its volume', async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('undo of a cancelled text whose place in the day is still free')).toEqual({ undo: 'ran', back: 'scheduled for today', after: 0, reachedToday: 2 });
  }, 300_000);

  it("a text over Acme's own carrier account goes on a full day and is not counted; one from our number waits", async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>("a text over a Sub-account's own carrier account is never counted")).toEqual({ fromOwn: 'today', fromOurs: 'a later day', dueToday: 0 });
  }, 300_000);

  it("regression: a dispatch changed in a transaction not yet committed holds no day's count", async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>("a dispatch changed in a transaction not yet committed holds no day's count")).toEqual({ sent: 'today', rowChangedMeanwhile: true, dueToday: 0 });
  }, 300_000);

  it("a text scheduled for tomorrow is taken while today's count is held", async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>('a text for another day waits for no hold on today')).toEqual({ finished: true, scheduledFor: 'the time asked', status: 'scheduled' });
  }, 300_000);

  it("an established Account has no daily volume: its texts go at once, even while today's count is held, and are never counted", async (ctx) => {
    needs(ctx);
    expect(await answer<Record<string, unknown>>("an established Account's texts are neither held nor counted")).toEqual({ volume: { newAccount: false, perDay: null }, where: { today: 4 }, heldFinished: true, counted: 0 });
  }, 300_000);
});
