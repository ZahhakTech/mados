// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import type { Outcome } from '../src/index.ts';
import { OWNER, code, entryOf, ok, rest, said } from './attack-calendars.ts';
import {
  burst,
  type Buyer,
  buyerWithPurchase,
  call,
  type Call,
  deadlocks,
  deadlocksSince,
  followsItsContact,
  h,
  IDENTITY_ROW,
  LONG,
  offsets,
  type OpportunityWrite,
  type Order,
  type Owners,
  pause,
  queuedOn,
  SETTLE_MS,
  tally,
  under,
  writeOf,
  WRITES,
} from './attack-opportunities-trash-follow-races.ts';

type ContactSide = 'delete' | 'restore' | 'undo the delete' | 'undo the restore';

async function contactSide(side: ContactSide, who: Buyer, after = 0): Promise<Call> {
  if (side === 'delete') return call(OWNER, 'contacts.delete', { id: who.id }, after);
  ok(await rest(h, OWNER).call('contacts.delete', { id: who.id }), `moving ${who.name} to the trash`);
  if (side === 'restore') return call(OWNER, 'contacts.restore', { id: who.id }, after);
  if (side === 'undo the delete') return call(OWNER, 'activity-log.undo', { entryId: await entryOf(h, 'contacts.delete', who.id) }, after);
  ok(await rest(h, OWNER).call('contacts.restore', { id: who.id }), `bringing ${who.name} back`);
  return call(OWNER, 'activity-log.undo', { entryId: await entryOf(h, 'contacts.restore', who.id) }, after);
}

const SIDES: readonly ContactSide[] = ['delete', 'restore', 'undo the delete', 'undo the restore'];

const editedSince = (side: ContactSide, outcome: Outcome) => side.startsWith('undo') && !outcome.ok && outcome.error.code === 'invalid_input' && /edited since/.test(String(outcome.error.message));

describe("a buyer moved to the trash, restored, or either undone, against a write of the buyer's purchase", () => {
  it(
    'fired at once, the purchase id below and above the buyer, renames and moves under default owners and owner changes under owners in step: every call answers or is refused as not found; the purchase is in the trash exactly when the buyer is; no deadlock broken',
    async () => {
      let round = 0;
      let gaveWay = 0;
      const plans: readonly [Owners, OpportunityWrite][] = [
        ['default owners', 'rename'],
        ['default owners', 'move'],
        ['owners in step', 'owner'],
      ];
      await pause(SETTLE_MS);
      let before = await deadlocks();
      let byDefault: { gaveWay: number; deadlocks: number } | null = null;
      for (const [owners, kind] of plans) {
        if (owners === 'owners in step' && byDefault === null) {
          byDefault = { gaveWay, deadlocks: await deadlocksSince(before) };
          before = await deadlocks();
        }
        await under(owners, async () => {
          for (const side of SIDES) {
            for (const order of ['below', 'above'] as const) {
              const { who, opportunityId } = await buyerWithPurchase(order);
              const [a, b] = offsets(round++);
              const moving = await contactSide(side, who, a);
              const write = await writeOf(kind, opportunityId, b);
              const raced = await burst(`${side} vs ${kind}`, [moving, write.call]);
              gaveWay += raced.gaveWay;
              const [moved, wrote] = raced.outcomes as [Outcome, Outcome];
              const what = `${owners}, ${side} vs ${WRITES[kind]}, purchase ${order} the buyer`;
              const refused = editedSince(side, moved) && wrote.ok;
              if (!refused) expect(code(moved), `${what}: ${said(moved)}`).toBe('ok');
              expect(['ok', 'not_found'], `${what}: ${said(wrote)}`).toContain(code(wrote));
              const { contactTrashed, opportunity } = await followsItsContact(what, who.id, opportunityId);
              const lands = side === 'delete' || side === 'undo the restore';
              expect(contactTrashed, `${what}: where the buyer ends`).toBe(refused ? !lands : lands);
              if (wrote.ok) expect(write.holds(opportunity), `${what}: the write answered ok but did not land: ${JSON.stringify(opportunity)}`).toBe(true);
            }
          }
        });
      }
      const inStep = { gaveWay: gaveWay - (byDefault?.gaveWay ?? 0), deadlocks: await deadlocksSince(before) };
      tally.natural['trash moves vs writes of the purchase, fired at once'] = JSON.stringify({ rounds: round, byDefault, inStep });
      expect({ byDefault, inStep }).toEqual({ byDefault: { gaveWay: 0, deadlocks: 0 }, inStep: { gaveWay: 0, deadlocks: 0 } });
    },
    LONG,
  );

  async function moveFirst(side: ContactSide, order: Order, settle = false): Promise<void> {
    await under('owners in step', async () => {
      const { who, opportunityId } = await buyerWithPurchase(order);
      const moving = await contactSide(side, who);
      const write = await writeOf('owner', opportunityId);
      const run = await queuedOn(IDENTITY_ROW, who.id, moving, write.call, settle);
      tally.natural[`${side} queued ahead of an owner change, ${order}`] = JSON.stringify({ queued: run.queued, deadlocks: run.deadlocks, move: code(run.first), owner: code(run.second) });
      expect({ queued: run.queued, move: code(run.first), deadlocks: run.deadlocks }, `${said(run.first)} / ${said(run.second)}`).toEqual({ queued: true, move: 'ok', deadlocks: 0 });
      expect(['ok', 'not_found'], said(run.second)).toContain(code(run.second));
      await followsItsContact(`${side} queued ahead of an owner change`, who.id, opportunityId);
    });
  }

  async function ownerFirst(side: ContactSide, order: Order): Promise<void> {
    await under('owners in step', async () => {
      const { who, opportunityId } = await buyerWithPurchase(order);
      const moving = await contactSide(side, who);
      const write = await writeOf('owner', opportunityId);
      const run = await queuedOn(IDENTITY_ROW, who.id, write.call, moving);
      tally.natural[`an owner change queued ahead of ${side}, ${order}`] = JSON.stringify({ queued: run.queued, deadlocks: run.deadlocks, owner: code(run.first), move: code(run.second) });
      const move = editedSince(side, run.second) && run.first.ok ? 'refused: edited since' : code(run.second);
      expect({ queued: run.queued, move, deadlocks: run.deadlocks }, `${said(run.first)} / ${said(run.second)}`).toEqual({ queued: true, move: move === 'refused: edited since' ? move : 'ok', deadlocks: 0 });
      expect(['ok', 'not_found'], said(run.first)).toContain(code(run.first));
      await followsItsContact(`an owner change queued ahead of ${side}`, who.id, opportunityId);
    });
  }

  it(
    "regression: driven (owners in step, the purchase's id below the buyer's): contacts.delete queued on the buyer's identity row ahead of an owner change of the purchase: all answered, no deadlock broken",
    () => moveFirst('delete', 'below'),
    LONG,
  );
  it(
    "regression: driven (owners in step, the purchase's id below the buyer's): contacts.restore queued on the buyer's identity row ahead of an owner change of the purchase: all answered, no deadlock broken",
    () => moveFirst('restore', 'below'),
    LONG,
  );
  it("driven (owners in step, the purchase's id above the buyer's): contacts.delete and contacts.restore queued ahead of an owner change of the purchase: all answered, no deadlock broken", async () => {
    await moveFirst('delete', 'above', true);
    await moveFirst('restore', 'above', true);
  }, LONG);
  for (const order of ['below', 'above'] as const) {
    it(`driven (owners in step, the purchase's id ${order} the buyer's): the undo of a delete and of a restore queued ahead of an owner change of the purchase (the undo locks both by id): all answered, no deadlock broken`, async () => {
      await moveFirst('undo the delete', order);
      await moveFirst('undo the restore', order);
    }, LONG);
    it(`driven (owners in step, the purchase's id ${order} the buyer's): an owner change of the purchase queued ahead of each of the buyer's moves: all answered (an undo of a change edited since refused as such), no deadlock broken`, async () => {
      for (const side of SIDES) await ownerFirst(side, order);
    }, LONG);
  }
});
