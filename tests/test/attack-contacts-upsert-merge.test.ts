// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  h.currentStep = 'attack-contacts-upsert-merge';
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 6 * 60_000;
const MERGE = ['contacts.create', 'contacts.get', 'contacts.upsert', 'contacts.merge.apply'];
const check = <T = void>(name: string) => attackCheck<T>('contacts-upsert-merge.ts', name, { h, expect: acceptanceExpect });

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = [...MERGE, ...tools].filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

interface Round {
  how: string;
  waited?: boolean;
  first: string;
  answer: string;
  gaveWay: number;
  merge: string;
  on: string | null;
  also?: Record<string, unknown>;
}

const codeOf = (said: string) => (said === 'ok' ? 'ok' : said.slice(0, said.indexOf(':')));

async function driven(label: string, name: string, also: Record<string, unknown> = {}): Promise<void> {
  const round = JSON.parse((await check<{ round: string }>(name)).round) as Round;
  console.log(`CONTACTS-UPSERT-MERGE driven ${label} ${JSON.stringify(round)}`);
  expect({ first: codeOf(round.first), answer: round.answer, merge: round.merge, on: round.on, also: round.also ?? {} }).toEqual({
    first: expect.stringMatching(/^(ok|operation_in_progress)$/) as string,
    answer: 'ok',
    merge: 'ok',
    on: 'kept',
    also: expect.objectContaining(also) as Record<string, unknown>,
  });
}

async function raced(label: string, name: string, also: Record<string, unknown> = {}): Promise<void> {
  const start = await deadlocksAtStart(h);
  const rounds = JSON.parse((await check<{ rounds: string }>(name)).rounds) as Round[];
  const deadlocks = (await settledDeadlocks(h)) - start;
  console.log(`CONTACTS-UPSERT-MERGE rounds ${label} ${JSON.stringify({ deadlocks, gaveWay: rounds.reduce((n, r) => n + r.gaveWay, 0), rounds })}`);
  expect({
    deadlocks,
    rounds: rounds.map((r) => ({ how: r.how, first: codeOf(r.first), answer: r.answer, merge: r.merge, on: r.on, also: r.also ?? {} })),
  }).toEqual({
    deadlocks: 0,
    rounds: rounds.map((r) => ({
      how: r.how,
      first: expect.stringMatching(/^(ok|operation_in_progress)$/) as string,
      answer: 'ok',
      merge: 'ok',
      on: 'kept',
      also: expect.objectContaining(also) as Record<string, unknown>,
    })),
  });
}

describe('a visitor page sent while a merge of the Contact holding the email typed is under way', () => {
  it('regression: driven: a form submitted while the merge is held is saved on the kept Contact, which takes the city typed', async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit');
    await driven('form', 'a form submitted while a merge of the Contact holding its email is held', { keptTookTheCity: true });
  }, SLOW);

  it('a form submitted at once with the merge, over rounds both ways and held: no deadlock broken, every merge goes, every submission is saved on the kept Contact', async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit');
    await raced('form', 'a form submitted at once with the merge, over rounds', { keptTookTheCity: true });
  }, SLOW);

  it('regression: driven: a booking made on the booking page while the merge is held is booked for the kept Contact', async (ctx) => {
    needs(ctx, 'calendars.resources.create', 'calendars.create', 'calendars.bookings.create');
    await driven('booking', 'a booking made while a merge of the Contact holding its email is held');
  }, SLOW);

  it('a booking made at once with the merge, over rounds both ways and held: no deadlock broken, every merge goes, every booking is for the kept Contact', async (ctx) => {
    needs(ctx, 'calendars.resources.create', 'calendars.create', 'calendars.bookings.create');
    await raced('booking', 'a booking made at once with the merge, over rounds');
  }, SLOW);

  it('driven: a checkout paid with the email typed while the merge is held: one charge, the order on the kept Contact', async (ctx) => {
    needs(ctx, 'payments.products.create', 'payments.checkouts.create', 'payments.checkouts.complete');
    await driven('checkout', 'a checkout paid while a merge of the Contact holding its email is held', { startedWithNoContact: true, charges: 1 });
  }, SLOW);

  it('a checkout paid at once with the merge, over rounds both ways and held: no deadlock broken, every merge goes, one charge each, every order on the kept Contact', async (ctx) => {
    needs(ctx, 'payments.products.create', 'payments.checkouts.create', 'payments.checkouts.complete');
    await raced('checkout', 'a checkout paid at once with the merge, over rounds', { startedWithNoContact: true, charges: 1 });
  }, SLOW);

  it('regression: driven: a chat started with the email typed while the merge is held opens on the kept Contact, its handle naming the kept Contact', async (ctx) => {
    needs(ctx, 'channel-accounts.connect', 'live-chat.visitor.open', 'live-chat.visitor.details', 'live-chat.visitor.write');
    await driven('chat', 'a chat started while a merge of the Contact holding its email is held', { chats: 1, handle: ['kept'] });
  }, SLOW);

  it('a chat started at once with the merge, over rounds both ways and held: no deadlock broken, every merge goes, every chat on the kept Contact', async (ctx) => {
    needs(ctx, 'channel-accounts.connect', 'live-chat.visitor.open', 'live-chat.visitor.details', 'live-chat.visitor.write');
    await raced('chat', 'a chat started at once with the merge, over rounds', { chats: 1, handle: ['kept'] });
  }, SLOW);
});
