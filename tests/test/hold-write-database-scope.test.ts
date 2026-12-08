// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';

let first: Harness;
let second: Harness;
const table = 'public.hold_observation_notes';
beforeAll(async () => {
  first = await boot();
  second = await boot();
  const next = randomInt(10_000_000, 2_000_000_000);
  for (const h of [first, second]) {
    await h.pools.admin.query('CREATE TABLE public.hold_observation_notes (id integer PRIMARY KEY, body text)');
    await (await holdWrite(h, table)).release();
    await h.pools.admin.query("SELECT setval(pg_get_serial_sequence('public.e2e_holds', 'id'), $1, false)", [next]);
  }
}, 120_000);
afterAll(async () => { await Promise.all([first?.close(), second?.close()]); });

it('each parallel fixture observes only a write waiting in its own database', async () => {
  const writing = await holdWrite(first, table);
  const idle = await holdWrite(second, table);
  const pending = first.pools.admin.query("INSERT INTO public.hold_observation_notes VALUES (1, 'First note')");
  try {
    await writing.reached('first note');
    await expect(idle.reached('second note', 250)).rejects.toThrow('timed out waiting');
  } finally {
    await Promise.all([writing.release(), idle.release()]);
    await pending;
  }
  expect((await first.pools.admin.query('SELECT body FROM public.hold_observation_notes')).rows).toEqual([{ body: 'First note' }]);
  expect((await second.pools.admin.query('SELECT body FROM public.hold_observation_notes')).rows).toEqual([]);
});
