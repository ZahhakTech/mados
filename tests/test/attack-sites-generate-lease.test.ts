// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

interface Seen {
  charged: number;
  charges: { before: number[]; after: number[] };
  shown: { before: number; after: number };
}

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T = void>(name: string) => attackCheck<T>('sites-generate.ts', name, { h, expect: acceptanceExpect });
const T = 420_000;

const WHILE_ASKING = 'a step whose renewals stall past its lease is taken over by its rescue, and its answer landing while the rescue asks saves nothing';
const AFTER_DONE = "a stalled step's answer landing after its rescue finished the draft changes nothing and charges nothing more";

describe('a model answer slower than the lease', () => {
  it('keeps its step: the heartbeat renews it, no rescue comes due, each unit is asked once and the turn charged once', () => check('a model answer slower than the lease keeps its step: the heartbeat renews it, no rescue comes due, each unit is asked once and the turn charged once'), T);
});

describe('a step whose renewals stall while it is alive', () => {
  let asking: Seen | undefined;
  let done: Seen | undefined;

  it('is taken over by its rescue, and its answer landing while the rescue asks saves nothing', async () => {
    asking = await check<Seen>(WHILE_ASKING);
  }, T);

  it("regression: the stalled step's dropped answer is not charged with the turn: the Wallet pays for 9 answers, Home's review once", () => {
    if (asking === undefined) throw new Error('the check above did not answer, so there is nothing to read');
    expect(asking.charged, "the answers the held turn charged at the finish: the 9 units, never the stalled step's dropped one").toBe(9);
  });

  it('its answer landing after its rescue finished the draft changes nothing and charges the Wallet nothing more', async () => {
    done = await check<Seen>(AFTER_DONE);
    expect(done.charges.after, 'the text charges once the late answer landed and the turn rested').toEqual(done.charges.before);
  }, T);

  it("regression: an answer landing after its turn was settled is waived: the turn's calls count 9 answers as charged", () => {
    if (done === undefined) throw new Error('the check above did not answer, so there is nothing to read');
    expect(done.charged, 'the answers of the held turn not waived').toBe(9);
  });

  it('regression: AI usage shows no cost for that late answer, as the Wallet was never charged', () => {
    if (done === undefined) throw new Error('the check above did not answer, so there is nothing to read');
    expect(done.shown.after, 'what AI usage shows Acme was charged in all').toBe(done.shown.before);
  });
});
