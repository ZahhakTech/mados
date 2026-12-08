// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { Wallet, defaultConfig } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { JUNIPER, OWNER, ok, rest } from './attack-account.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
  const topUp = await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('wallet.topups.create', { amount: { amountMicros: 50_000_000, currency: 'USD' } });
  if (!topUp.ok) throw new Error(`topping up: ${JSON.stringify(topUp.error)}`);
});
afterAll(async () => {
  await h.close();
});

interface Usage {
  id: string;
  opId: string;
  charge: { amountMicros: number } | null;
}

async function chargedTexts(n: number): Promise<Usage[]> {
  const w = new Wallet(h.pools.migrator, defaultConfig());
  const subAccountId = h.world.subAccount('Acme').id;
  await w.openAccount({ accountId: h.world.account('Harbor').id });
  await w.openSubAccount({ accountId: h.world.account('Harbor').id, subAccountId });
  await w.reloadPrices();
  const ops: string[] = [];
  for (let i = 0; i < n; i++) {
    const opId = `op-${randomUUID()}`;
    const providerRef = `SM${randomUUID().replace(/-/g, '')}`;
    const reserved = await w.reserve({ subAccountId, opId, item: 'sms.out', units: 1n });
    if (reserved.status === 'refused') throw new Error(`reserving a text: ${JSON.stringify(reserved, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`);
    await w.markAttempted(subAccountId, opId);
    await w.saveProviderRef(subAccountId, opId, providerRef);
    await w.settle({ subAccountId, opId, provider: 'twilio', providerRef, reservationId: reserved.reservationId, item: 'sms.out', quantity: 1n, quantityOut: 0n, direction: 'outbound' });
    ops.push(opId);
  }
  const listed = await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, limit: 200 });
  if (!listed.ok) throw new Error(`listing usage: ${JSON.stringify(listed.error)}`);
  return (listed.data as { usage: Usage[] }).usage.filter((u) => ops.includes(u.opId));
}

async function approvedOperator() {
  const op = h.operator('Harbor', { subAccount: 'Acme', approved: false });
  const asked = await op.driver('internal').call('operator-access.request', { subAccountIds: [h.world.subAccount('Acme').id], scope: 'read-write', hours: 4, reason: 'Looking into a support request.' });
  if (!asked.ok) throw new Error(`asking for access: ${JSON.stringify(asked.error)}`);
  const decided = await h.as('Owner of Harbor').driver('rest').call('operator-access.decide', { id: (asked.data as { id: string }).id, decision: 'approve' });
  if (!decided.ok) throw new Error(`approving access: ${JSON.stringify(decided.error)}`);
  return op.driver('internal');
}

describe('reversals', () => {
  it('regression: an Operator cannot reverse texts charged this hour: the Wallet says $0 was charged, though the usage shows each charge (a reversal reads only hour-closed postings)', async () => {
    const usage = await chargedTexts(2);
    expect(usage.map((u) => (u.charge?.amountMicros ?? 0) > 0)).toEqual([true, true]);
    const cost = usage.reduce((sum, u) => sum + (u.charge?.amountMicros ?? 0), 0);
    const operator = await approvedOperator();
    const reversed = await operator.call('wallet.reversals.create', { accountId: h.world.account('Harbor').id, usageIds: usage.map((u) => u.id), reason: 'Sent twice by our bug' });
    expect(reversed.ok ? (reversed.data as { amount: { amountMicros: number } }).amount.amountMicros : JSON.stringify(reversed.error)).toBe(cost);
  });

  it("regression: a reversal stands when its Activity log entry fails: the call fails, the money moves back with no entry, and a retry is refused as already reversed", async () => {
    const [usage] = await chargedTexts(1);
    if (!usage) throw new Error('no text charged');
    const harbor = h.world.account('Harbor').id;
    const operator = await approvedOperator();
    const operationId = `reversal-${randomUUID()}`;
    const input = { accountId: harbor, usageIds: [usage.id], reason: 'Sent twice by our bug' };
    const entries = async () => Number((await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log WHERE account_id = $1 AND action = 'wallet.reversals.create'", [harbor])).rows[0]?.n ?? 0);
    const reversed = async () => (await h.pools.admin.query<{ amount: string }>('SELECT amount::text FROM wallet.transfer WHERE op_key = $1', [`reversal:${usage.id}`])).rows.map((r) => r.amount);
    const before = await entries();
    await h.failActivityLog(harbor);
    const failed = await operator.call('wallet.reversals.create', input, { operationId }).finally(() => h.clearFaults());
    expect({ failed: failed.ok ? 'ok' : failed.error.code, reversed: await reversed(), entries: (await entries()) - before }, 'a failed call leaves nothing reversed').toEqual({ failed: 'internal', reversed: [], entries: 0 });
    const again = await operator.call('wallet.reversals.create', input, { operationId });
    await h.clock.advance(60_000);
    expect({ again: again.ok ? 'ok' : again.error.code, entries: (await entries()) - before, reversed: (await reversed()).length }, 'sent again, the reversal is taken once and posted').toEqual({ again: 'ok', entries: 1, reversed: 1 });
  });
});

describe('a reversal asked for, then applied by the Wallet (wallet 0032)', () => {
  const harbor = () => h.world.account('Harbor').id;
  const requestsFor = async (usageId: string) =>
    Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM wallet.reversal_request WHERE $1::uuid = ANY(usage_ids)', [usageId])).rows[0]?.n ?? 0);
  const entries = async () => Number((await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log WHERE account_id = $1 AND action = 'wallet.reversals.create'", [harbor()])).rows[0]?.n ?? 0);

  it('the same ask sent again is answered as it stands and kept: one request, one entry', async () => {
    const [usage] = await chargedTexts(1);
    if (!usage) throw new Error('no text charged');
    const operator = await approvedOperator();
    const input = { accountId: harbor(), usageIds: [usage.id], reason: 'Sent twice by our bug' };
    const before = await entries();
    const first = await operator.call('wallet.reversals.create', input);
    const again = await operator.call('wallet.reversals.create', input);
    const id = (o: typeof first) => (o.ok ? (o.data as { id: string }).id : `refused: ${o.error.code}`);
    expect({ first: first.ok, again: again.ok, same: id(first) === id(again), requests: await requestsFor(usage.id), entries: (await entries()) - before }).toEqual({
      first: true,
      again: true,
      same: true,
      requests: 1,
      entries: 1,
    });
  });

  it('another ask naming a usage event a request already holds is refused, and asks for nothing', async () => {
    const [usage] = await chargedTexts(1);
    if (!usage) throw new Error('no text charged');
    const operator = await approvedOperator();
    const first = await operator.call('wallet.reversals.create', { accountId: harbor(), usageIds: [usage.id], reason: 'Sent twice by our bug' });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const other = await operator.call('wallet.reversals.create', { accountId: harbor(), usageIds: [usage.id], reason: 'Charged at the wrong price' });
    expect({ other: other.ok ? 'accepted' : 'refused', requests: await requestsFor(usage.id) }).toEqual({ other: 'refused', requests: 1 });
  });

  it('a request the Wallet refuses as it applies ends failed saying why, frees its usage for a new ask, and raises one reversal_refused alert', async () => {
    const [usage] = await chargedTexts(1);
    if (!usage) throw new Error('no text charged');
    const operator = await approvedOperator();
    const asked = await operator.call('wallet.reversals.create', { accountId: harbor(), usageIds: [usage.id], reason: 'Sent twice by our bug' });
    if (!asked.ok) throw new Error(`the ask failed: ${JSON.stringify(asked.error)}`);
    const id = (asked.data as { id: string }).id;
    await h.pools.migrator.query('UPDATE wallet.reversal_usage SET amount = amount * 1000 WHERE account_id = $1 AND request_id = $2', [harbor(), id]);
    await h.clock.advance(60_000);
    const { rows } = await h.pools.admin.query<{ state: string; failure: string | null }>('SELECT state, failure FROM wallet.reversal_request WHERE id = $1', [id]);
    const held = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM wallet.reversal_usage WHERE request_id = $1', [id])).rows[0]?.n ?? 0);
    const alerts = Number((await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM wallet.internal_alert WHERE kind = 'reversal_refused' AND detail ->> 'request' = $1", [id])).rows[0]?.n ?? 0);
    const again = await operator.call('wallet.reversals.create', { accountId: harbor(), usageIds: [usage.id], reason: 'Asked again once the first was refused' });
    expect({ state: rows[0]?.state, says: /charged/.test(rows[0]?.failure ?? ''), held, alerts, askedAgain: again.ok ? 'accepted' : JSON.stringify(again.error) }).toEqual({
      state: 'failed',
      says: true,
      held: 0,
      alerts: 1,
      askedAgain: 'accepted',
    });
  });
});

describe('the hour close after a handover (wallet 0017)', () => {
  it("regression: a handover stops the hour close: the old Account's lines of the moved Sub-account make every later run fail", async () => {
    const harbor = h.world.account('Harbor').id;
    const juniper = h.world.account('Juniper').id;
    const birch = h.world.subAccount('Birch').id;
    const w = new Wallet(h.pools.migrator, defaultConfig());
    await w.openAccount({ accountId: harbor });
    await w.openSubAccount({ accountId: harbor, subAccountId: birch });
    await w.reloadPrices();
    for (let i = 0; i < 2; i++) {
      const opId = `op-${randomUUID()}`;
      const providerRef = `SM${randomUUID().replace(/-/g, '')}`;
      const reserved = await w.reserve({ subAccountId: birch, opId, item: 'sms.out', units: 1n });
      if (reserved.status === 'refused') throw new Error(`reserving a text: ${reserved.reason}`);
      await w.markAttempted(birch, opId);
      await w.saveProviderRef(birch, opId, providerRef);
      await w.settle({ subAccountId: birch, opId, provider: 'twilio', providerRef, reservationId: reserved.reservationId, item: 'sms.out', quantity: 1n, quantityOut: 0n, direction: 'outbound' });
    }
    await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [juniper]);
    const offer = ok<{ id: string }>(await rest(h, OWNER).call('handovers.start', { subAccountId: birch, toAccountId: juniper }), 'Harbor offers Birch');
    ok(await rest(h, JUNIPER).call('handovers.accept', { id: offer.id }), 'Juniper accepts Birch');

    const closed = await new Wallet(h.pools.migrator, defaultConfig()).hourCloseAll().then(
      () => 'closed',
      (error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    const { rows } = await h.pools.migrator.query<{ n: number }>(
      `select count(*)::int as n from wallet.line l
         join wallet.balance_row b on b.kind = 'slice' and b.account_id = l.account_id and b.sub_account_id = l.sub_account_id
        where l.account_id = $1 and l.sub_account_id = $2 and l.seq > b.posted_through`,
      [harbor, birch],
    );
    expect({ closed, unposted: rows[0]?.n }).toEqual({ closed: 'closed', unposted: 0 });
  });
});
