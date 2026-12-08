// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { readyToText } from '../test/attack-bulk-send.ts';
import { bootRecords } from '../test/attack-records.ts';
import { note, ok, phoneOf, requireTestMachine, rest, seedAcme } from './seed.ts';

const CONTACTS = 100_000;
const CRASH_AT = [1, 15_000, 30_000, 45_000, 60_000, 80_000];
const MIN = 60_000;
let h: Harness;

function crashAt(points: readonly number[], mark: number): () => number {
  const sent = h.fakes.sms.sent;
  const push = sent.push.bind(sent);
  let fired = 0;
  sent.push = (...items) => {
    const n = push(...items);
    const due = points[fired];
    if (due !== undefined && n - mark >= due) {
      h.fakes.sms.behaveNext('crash-after-accept');
      fired++;
    }
    return n;
  };
  return () => fired;
}

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords({ engine: true, wallet: { limits: { topUpDaily: 100_000_000_000n } } });
  const seeded = await seedAcme(h, { contacts: CONTACTS, companies: 0, linked: 0, valued: 0 });
  note(`SCALE bulk send seed: ${CONTACTS} Contacts in ${seeded.seconds} s`);
  await readyToText(h, 5_000_000_000);
}, 30 * MIN);

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

interface Job {
  id: string;
  status: string;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  notStarted: number;
}

describe('A bulk SMS to a smart list of 100,000 Contacts', () => {
  it('sends each Contact exactly one text, even when the worker crashes on the way (contacts.bulk.once.ac1)', async () => {
    const sam = rest(h, 'Sam');
    const mark = h.fakes.sms.sent.length;
    const list = ok<{ id: string }>(await sam.call('records.smart-lists.save', { name: 'Scale send', filter: { field: 'email', op: 'contains', value: '@mail' } }), 'saving the smart list');
    const t0 = performance.now();
    const crashes = crashAt(CRASH_AT, mark);
    const started = ok<Job>(await sam.call('records.bulk.start', { kind: 'contact', selection: { smartListId: list.id }, action: { type: 'send', channel: 'sms', body: 'Our spring sale starts today' } }), 'starting the send');
    expect(started.total, 'the smart list fixes 100,000 recipients').toBe(CONTACTS);

    let job = started;
    for (let waited = 0; job.status !== 'finished' && job.status !== 'cancelled' && waited < 90 * MIN; waited += 2_000) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      if (waited % 60_000 === 0) await h.clock.advance(5 * MIN);
      job = ok<Job>(await sam.call('records.bulk.get', { id: started.id }), 'reading the send');
    }
    await h.clock.advance(5 * MIN);
    job = ok<Job>(await sam.call('records.bulk.get', { id: started.id }), 'reading the finished send');
    const seconds = Math.round((performance.now() - t0) / 1000);

    const counts = new Map<string, number>();
    for (const m of h.fakes.sms.sent.slice(mark)) counts.set(m.to, (counts.get(m.to) ?? 0) + 1);
    let missing = 0;
    let twice = 0;
    for (let i = 1; i <= CONTACTS; i++) {
      const n = counts.get(phoneOf(i)) ?? 0;
      if (n === 0) missing++;
      if (n > 1) twice++;
    }
    note(`SCALE bulk send: ${CONTACTS} recipients, ${crashes()} crashes, status ${job.status}, ${job.done} sent, ${job.failed} failed, ${job.notStarted} not started in ${seconds} s; ${missing} missing, ${twice} twice`);
    expect(crashes(), 'the worker crashed at each point on the way').toBe(CRASH_AT.length);
    expect(job.status, 'the send finishes').toBe('finished');
    expect({ missing, twice }, 'one text for each Contact, none twice').toEqual({ missing: 0, twice: 0 });
    expect(job.done, 'the job reports 100,000 sent').toBe(CONTACTS);
  }, 120 * MIN);
});
