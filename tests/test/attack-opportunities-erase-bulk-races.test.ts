// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import type { Outcome } from '../src/index.ts';
import { OWNER, code, said } from './attack-calendars.ts';
import {
  burst,
  buyerWithPurchase,
  call,
  contactRow,
  deadlocks,
  deadlocksSince,
  followsItsContact,
  h,
  IDENTITY_ROW,
  LONG,
  offsets,
  pause,
  queuedOn,
  SETTLE_MS,
  tally,
  under,
  writeOf,
  WRITES,
} from './attack-opportunities-trash-follow-races.ts';
const TYPED_ROW = 'SELECT id FROM opportunities WHERE id = $1 FOR UPDATE';

describe('contacts.erase of a buyer with a live purchase, against a write of the purchase', () => {
  it(
    'fired at once, both ways round: the erasure and the write both answer, no deadlock broken; the purchase ends in the trash with the erased buyer; the write either landed first or was refused as not found',
    async () => {
      const before = await deadlocks();
      let round = 0;
      let gaveWay = 0;
      for (const kind of ['rename', 'move', 'owner'] as const) {
        for (let i = 0; i < 3; i++, round++) {
          const { who, opportunityId } = await buyerWithPurchase(round % 2 === 0 ? 'above' : 'below');
          const [a, b] = offsets(round);
          const write = await writeOf(kind, opportunityId, b);
          const raced = await burst(`erase vs ${kind}`, [call(OWNER, 'contacts.erase', { id: who.id }, a), write.call]);
          gaveWay += raced.gaveWay;
          const [erased, wrote] = raced.outcomes as [Outcome, Outcome];
          expect(code(erased), said(erased)).toBe('ok');
          expect(['ok', 'not_found'], `${WRITES[kind]}: ${said(wrote)}`).toContain(code(wrote));
          expect(await contactRow(who.id)).toEqual({ trashed: true, erased: true });
          const { opportunity } = await followsItsContact(`erase vs ${kind}, round ${round}`, who.id, opportunityId);
          if (wrote.ok) expect(write.holds(opportunity), `${WRITES[kind]} answered ok but did not land: ${JSON.stringify(opportunity)}`).toBe(true);
        }
      }
      const broken = await deadlocksSince(before);
      tally.natural['erase vs a write of its purchase, fired at once'] = JSON.stringify({ rounds: round, gaveWay, deadlocks: broken });
      expect({ gaveWay, deadlocks: broken }).toEqual({ gaveWay: 0, deadlocks: 0 });
    },
    LONG,
  );

  it(
    "regression: driven: contacts.erase queued on the purchase's typed row ahead of opportunities.update renaming it: both answered, no deadlock broken",
    async () => {
      const { who, opportunityId } = await buyerWithPurchase('above');
      const write = await writeOf('rename', opportunityId);
      const run = await queuedOn(TYPED_ROW, opportunityId, call(OWNER, 'contacts.erase', { id: who.id }), write.call);
      tally.natural['erase queued ahead of a rename'] = JSON.stringify({ queued: run.queued, deadlocks: run.deadlocks, erase: code(run.first), rename: code(run.second) });
      expect({ queued: run.queued, erase: code(run.first), deadlocks: run.deadlocks }, `${said(run.first)} / ${said(run.second)}`).toEqual({ queued: true, erase: 'ok', deadlocks: 0 });
      expect(['ok', 'not_found'], said(run.second)).toContain(code(run.second));
    },
    LONG,
  );

  it(
    "regression: driven: contacts.erase queued on the purchase's typed row ahead of opportunities.move: both answered, no deadlock broken",
    async () => {
      const { who, opportunityId } = await buyerWithPurchase('below');
      const write = await writeOf('move', opportunityId);
      const run = await queuedOn(TYPED_ROW, opportunityId, call(OWNER, 'contacts.erase', { id: who.id }), write.call);
      tally.natural['erase queued ahead of a move'] = JSON.stringify({ queued: run.queued, deadlocks: run.deadlocks, erase: code(run.first), move: code(run.second) });
      expect({ queued: run.queued, erase: code(run.first), deadlocks: run.deadlocks }, `${said(run.first)} / ${said(run.second)}`).toEqual({ queued: true, erase: 'ok', deadlocks: 0 });
      expect(['ok', 'not_found'], said(run.second)).toContain(code(run.second));
    },
    LONG,
  );

  it(
    "regression: driven: contacts.erase queued on the purchase's typed row ahead of opportunities.update giving it a new owner: both answered, no deadlock broken",
    async () => {
      const { who, opportunityId } = await buyerWithPurchase('above');
      const write = await writeOf('owner', opportunityId);
      const run = await queuedOn(TYPED_ROW, opportunityId, call(OWNER, 'contacts.erase', { id: who.id }), write.call);
      tally.natural['erase queued ahead of an owner change'] = JSON.stringify({ queued: run.queued, deadlocks: run.deadlocks, erase: code(run.first), owner: code(run.second) });
      expect({ queued: run.queued, erase: code(run.first), deadlocks: run.deadlocks }, `${said(run.first)} / ${said(run.second)}`).toEqual({ queued: true, erase: 'ok', deadlocks: 0 });
      expect(['ok', 'not_found'], said(run.second)).toContain(code(run.second));
    },
    LONG,
  );

  it(
    "regression: driven the other way: opportunities.update queued on the purchase's identity row ahead of contacts.erase: the rename lands first, the erasure takes the purchase to the trash after it, no deadlock broken",
    async () => {
      const { who, opportunityId } = await buyerWithPurchase('above');
      const write = await writeOf('rename', opportunityId);
      const run = await queuedOn(IDENTITY_ROW, opportunityId, write.call, call(OWNER, 'contacts.erase', { id: who.id }));
      tally.natural['rename queued ahead of an erase'] = JSON.stringify({ queued: run.queued, deadlocks: run.deadlocks, rename: code(run.first), erase: code(run.second) });
      expect({ queued: run.queued, rename: code(run.first), erase: code(run.second), deadlocks: run.deadlocks }, `${said(run.first)} / ${said(run.second)}`).toEqual({
        queued: true,
        rename: 'ok',
        erase: 'ok',
        deadlocks: 0,
      });
      const { opportunity } = await followsItsContact('rename queued ahead of an erasure', who.id, opportunityId);
      expect(write.holds(opportunity)).toBe(true);
    },
    LONG,
  );
});

async function drainBulk(ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    const { rows } = await h.pools.admin.query<{ n: string }>(
      `SELECT count(*) AS n FROM bulk_jobs WHERE status IN ('queued', 'running', 'waiting') AND (next_batch_at IS NULL OR next_batch_at <= now())`,
    );
    if (Number(rows[0]?.n ?? 0) === 0) {
      await pause(60);
      return;
    }
    if (Date.now() > until) throw new Error('bulk jobs are still due');
    await pause(25);
  }
}

const bulkDelete = (ids: readonly string[], after = 0) => call(OWNER, 'records.bulk.start', { kind: 'contact', selection: { ids: [...ids] }, action: { type: 'delete' } }, after);

describe("a bulk delete of buyers (records.bulk.start), against owner changes of the buyers' purchases, owners in step", () => {
  it(
    'fired at once, purchases below and above their buyers: the job deletes every buyer, each purchase in the trash with its buyer, an owner change answered or refused as not found, no deadlock broken',
    async () => {
      await pause(SETTLE_MS);
      const before = await deadlocks();
      let gaveWay = 0;
      await under('owners in step', async () => {
        for (let round = 0; round < 4; round++) {
          const pairs = [await buyerWithPurchase('below'), await buyerWithPurchase('above'), await buyerWithPurchase('below')];
          const [a, b] = offsets(round);
          const writes = await Promise.all(pairs.map((p, i) => writeOf('owner', p.opportunityId, i === 0 ? b : b + 3 * i)));
          const raced = await burst(`bulk delete vs owner changes, round ${round}`, [bulkDelete(pairs.map((p) => p.who.id), a), ...writes.map((w) => w.call)]);
          gaveWay += raced.gaveWay;
          expect(code(raced.outcomes[0] as Outcome), said(raced.outcomes[0] as Outcome)).toBe('ok');
          await drainBulk();
          for (const [i, p] of pairs.entries()) {
            const wrote = raced.outcomes[i + 1] as Outcome;
            expect(['ok', 'not_found'], said(wrote)).toContain(code(wrote));
            const { contactTrashed } = await followsItsContact(`bulk delete round ${round}, buyer ${i}`, p.who.id, p.opportunityId);
            expect(contactTrashed, `round ${round}: buyer ${i} deleted by the job`).toBe(true);
          }
        }
      });
      const broken = await deadlocksSince(before);
      tally.natural['bulk delete vs owner changes, fired at once'] = JSON.stringify({ gaveWay, deadlocks: broken });
      expect({ gaveWay, deadlocks: broken }).toEqual({ gaveWay: 0, deadlocks: 0 });
    },
    LONG,
  );

  for (const order of ['below', 'above'] as const) {
    it(
      `driven (the purchase's id ${order} the buyer's): the bulk delete's batch queued on the buyer's identity row ahead of an owner change of the purchase, and the other way round: all answered, no deadlock broken`,
      async () => {
        await under('owners in step', async () => {
          for (const bulkFirst of [true, false]) {
            const { who, opportunityId } = await buyerWithPurchase(order);
            const write = await writeOf('owner', opportunityId);
            const job = bulkDelete([who.id]);
            const run = bulkFirst ? await queuedOn(IDENTITY_ROW, who.id, job, write.call, true) : await queuedOn(IDENTITY_ROW, who.id, write.call, job, true);
            await drainBulk();
            const [started, owner] = bulkFirst ? [run.first, run.second] : [run.second, run.first];
            tally.natural[`${bulkFirst ? 'bulk delete' : 'owner change'} queued first, ${order}`] = JSON.stringify({ queued: run.queued, deadlocks: run.deadlocks, bulk: code(started), owner: code(owner) });
            expect({ queued: run.queued, bulk: code(started), deadlocks: run.deadlocks }, `${said(run.first)} / ${said(run.second)}`).toEqual({ queued: true, bulk: 'ok', deadlocks: 0 });
            expect(['ok', 'not_found'], said(owner)).toContain(code(owner));
            const { contactTrashed } = await followsItsContact(`bulk delete, ${bulkFirst ? 'job' : 'owner change'} queued first`, who.id, opportunityId);
            expect(contactTrashed).toBe(true);
          }
        });
      },
      LONG,
    );
  }
});
