// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords } from '../test/attack-records.ts';
import { ADMIN, companyId, measure, note, report, requireTestMachine, rest, seedAcme, timedCall, within, type Seeded } from './seed.ts';

const SIZE = { contacts: 1_000, companies: 1_000_000, linked: 0, valued: 0 };
const ADD_MS = 300;
const MIN = 60_000;

let h: Harness;
let seeded: Seeded;

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  seeded = await seedAcme(h, SIZE);
  note(`SCALE seed: ${SIZE.companies} Companies in ${seeded.seconds} s`);
}, 60 * MIN);

beforeEach((context) => {
  note(`START ${context.task.name}`);
});

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

const admin = () => rest(h, ADMIN);
let added = 0;

describe('A Sub-account with 1 million Companies', { timeout: 20 * MIN }, () => {
  it('companies.create.ac9: adding one more answers within 300 ms at p95, with no limit or upgrade message', async () => {
    const refusals: string[] = [];
    const t = await measure(20, async () => {
      added += 1;
      const { ms, outcome } = await within(h, admin(), 'companies.create', { name: `Scale Company ${added}`, domain: `scale-${added}-${Date.now()}.example` }, 'adding a Company');
      if (!outcome.ok) refusals.push(`${outcome.error.code}: ${outcome.error.message}`);
      return ms;
    });
    expect(refusals, 'no add is refused for the size of the Sub-account').toEqual([]);
    expect(t.p95, report('companies.create', t, ADD_MS)).toBeLessThanOrEqual(ADD_MS);
  });

  it('opening a Company (companies.get) answers within 300 ms at p95', async () => {
    const t = await measure(30, async () => (await timedCall(h, admin(), 'companies.get', { id: companyId(1 + Math.floor(Math.random() * SIZE.companies)) }, 'opening a Company')).ms);
    expect(t.p95, report('companies.get', t, ADD_MS)).toBeLessThanOrEqual(ADD_MS);
  });
});
