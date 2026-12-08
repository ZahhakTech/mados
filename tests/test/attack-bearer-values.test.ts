// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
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

const check = (name: string) => attackCheck('bearer-values.ts', name, { h, expect: acceptanceExpect });

describe('bearer values', () => {
  it("regression: a booking's self-service link is answered only to someone who may change bookings", async () => {
    await check("a booking's self-service link is answered only to someone who may change bookings");
  }, 300_000);

  it("regression: a Routine's webhook secret is answered only to staff who may change Routines", async () => {
    await check("a Routine's webhook secret is answered only to staff who may change Routines");
  }, 300_000);

  it("regression: a share link's token never reaches the Activity log", async () => {
    await check("a share link's token never reaches the Activity log");
  }, 300_000);
});

describe('bearer values reach code through scripts.tools.call', () => {
  it("regression: a booking's self-service link is answered to code acting for a User", async () => {
    await check("a booking's self-service link is never answered to code acting for a User");
  }, 300_000);

  it('regression: code acting for a User who may manage the phone system is given the port-out PIN', async () => {
    await check('code acting for a User who may manage the phone system gets no port-out PIN');
  }, 300_000);

  it("regression: code acting for a User who may make a Campaign's review link is given its url", async () => {
    await check("a Campaign's review link is answered to a person who may make one, and never to code");
  }, 300_000);
});
