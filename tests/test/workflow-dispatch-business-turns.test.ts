// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { setTimeout as sleep } from 'node:timers/promises';
import { createDispatcher } from '@mados/engine';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { ACME_MAIN, readyToText } from './attack-bulk-send.ts';
import { bootRecords, ok, rest } from './attack-records.ts';

const birchNumber = '+12025550177';
let h: Harness;

beforeAll(async () => {
  h = await bootRecords({ dispatch: false });
  await readyToText(h);
  await readyToText(h, 0, { subAccount: 'Birch', admin: 'Birch Admin', number: birchNumber, legalName: 'Birch LLC', topUp: false });
}, 120_000);
afterAll(async () => { await h?.close(); });

function dispatcher(rates: Record<string, number>) {
  return createDispatcher({
    system: h.pools.migrator, database: h.db, registry: h.registry,
    permissions: h.workerParts.permissions, operations: h.workerParts.operations, reservations: h.workerParts.reservations,
    providers: { ...h.fakes.sendProviders(), ...h.workerParts.sendProviders },
    batchSize: 2, concurrency: 1, rates, now: () => h.clock.now(),
  });
}

async function queue(business: 'Birch' | 'Acme', n: number): Promise<string> {
  const admin = rest(h, `${business} Admin`, business);
  const phone = `+1206555${String(n).padStart(4, '0')}`;
  const { id } = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Robin', phone }), 'adding the recipient');
  ok(await admin.call('conversations.send', { contactId: id, channel: 'sms', body: `Your service update ${n}.` }), 'queueing the message');
  return phone;
}

it('gives a later business a delivery turn while older messages of another business remain ready', async () => {
  const worker = dispatcher({});
  try {
    const mark = h.fakes.sms.sent.length;
    const birch: string[] = [];
    for (let n = 101; n < 117; n++) birch.push(await queue('Birch', n));
    expect(await worker.runOnce()).toBe(2);
    const acme = await queue('Acme', 140);
    for (let turn = 0; turn < 3; turn++) await worker.runOnce();
    const beforeDrain = h.fakes.sms.sent.slice(mark).map((m) => m.to);
    for (let turn = 0; turn < 20; turn++) {
      if ((await worker.runOnce()) === 0) break;
    }
    const delivered = h.fakes.sms.sent.slice(mark).map((m) => m.to);
    expect(delivered.toSorted()).toEqual([...birch, acme].toSorted());
    expect(beforeDrain).toContain(acme);
    expect(beforeDrain.filter((to) => birch.includes(to)).length).toBeLessThan(birch.length);
    expect(Math.max(...birch.slice(0, 2).map((to) => delivered.indexOf(to))))
      .toBeLessThan(Math.min(...birch.slice(-2).map((to) => delivered.indexOf(to))));
  } finally {
    await worker.stop();
  }
}, 120_000);

it('a busy sending account leaves another business its own first token', async () => {
  const worker = dispatcher({ sms: 0.125 });
  try {
    const mark = h.fakes.sms.sent.length;
    const birch = [await queue('Birch', 120), await queue('Birch', 121)];
    const acme = await queue('Acme', 141);
    expect(await worker.runOnce()).toBe(2);
    expect(worker.stats.throttled).toBeGreaterThan(0);
    await worker.runOnce();
    const afterAcme = h.fakes.sms.sent.slice(mark);
    expect(afterAcme.filter((m) => m.from === birchNumber).map((m) => m.to)).toHaveLength(1);
    expect(afterAcme.filter((m) => m.from === ACME_MAIN).map((m) => m.to)).toEqual([acme]);
    const end = Date.now() + 30_000;
    while (h.fakes.sms.sent.length - mark < 3 && Date.now() < end) {
      await sleep(100);
      await worker.runOnce();
    }
    expect(h.fakes.sms.sent.slice(mark).map((m) => m.to).toSorted()).toEqual([...birch, acme].toSorted());
  } finally {
    await worker.stop();
  }
}, 120_000);
