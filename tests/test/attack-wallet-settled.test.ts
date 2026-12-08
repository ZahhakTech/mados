// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest, JUNIPER, OWNER } from './attack-account.ts';

let h: Harness;
let w: Record<'harbor' | 'juniper' | 'quarry' | 'acme' | 'birch' | 'cedar', string>;

beforeAll(async () => {
  h = await boot();
  const quarry = newId();
  await h.pools.admin.query("INSERT INTO accounts (id, name, kind) VALUES ($1, 'Quarry', 'agency')", [quarry]);
  w = {
    harbor: h.world.account('Harbor').id,
    juniper: h.world.account('Juniper').id,
    quarry,
    acme: h.world.subAccount('Acme').id,
    birch: h.world.subAccount('Birch').id,
    cedar: h.world.subAccount('Cedar').id,
  };
  await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [w.juniper]);
});
afterAll(async () => {
  await h.close();
});

const ask = (subAccountId: string, who = JUNIPER) => rest(h, who).call('wallet.settled.get', { subAccountId });
const offer = async (subAccount: string, to: string) => ok<{ id: string }>(await rest(h, OWNER).call('handovers.start', { subAccountId: subAccount, toAccountId: to }), 'Harbor makes an offer').id;
const shape = (outcome: Outcome) => (outcome.ok ? { ok: true, keys: Object.keys(outcome.data as object) } : { ok: false, status: outcome.status, code: outcome.error.code, message: outcome.error.message });
const asTenant = async <T>(user: string, subAccount: string | null, fn: (c: pg.PoolClient) => Promise<T>) => h.db.withTenantClient(await h.tenant(user, subAccount), fn);
const settledIn = (c: pg.PoolClient, subAccountId: string) =>
  c.query<{ s: boolean | null }>('SELECT wallet.offered_sub_account_settled($1::uuid) AS s', [subAccountId]).then((r) => r.rows[0]?.s ?? null);

describe('whether an offered Sub-account is settled', () => {
  it('answers the receiving Account yes or no and nothing else, while the offer is live', async () => {
    const id = await offer(w.cedar, w.juniper);
    const answer = await ask(w.cedar);
    expect(answer).toMatchObject({ ok: true, data: { settled: true } });
    expect(Object.keys(answer.ok ? (answer.data as object) : {})).toEqual(['settled']);
    ok(await rest(h, OWNER).call('handovers.cancel', { id }), 'Harbor withdraws the offer');
    expect(shape(await ask(w.cedar)), 'after the offer is withdrawn').toMatchObject({ ok: false, code: 'not_found' });
  });

  it('answers an Account with no live offer exactly as for an id that names nothing', async () => {
    const nothing = shape(await ask(newId()));
    expect(nothing).toMatchObject({ ok: false, code: 'not_found' });
    for (const id of [w.acme, w.birch, w.harbor, w.quarry]) expect(shape(await ask(id)), id).toEqual(nothing);
    await offer(w.birch, w.quarry);
    expect(shape(await ask(w.birch))).toEqual(nothing);
    await offer(w.acme, w.juniper);
    expect((await ask(w.acme)).ok, 'Acme offered to Juniper').toBe(true);
    await offer(w.acme, w.quarry);
    expect(shape(await ask(w.acme)), 'once the offer went to Quarry instead').toEqual(nothing);
    await asTenant(JUNIPER, null, async (c) => {
      for (const id of [w.acme, w.birch, w.cedar, newId()]) expect(await settledIn(c, id), id).toBeNull();
    });
  });

  it('lets no Account forge an offer of a Sub-account it does not have, to ask about it', async () => {
    expect((await rest(h, JUNIPER).call('handovers.start', { subAccountId: w.cedar, toAccountId: w.juniper })).ok).toBe(false);
    expect((await rest(h, JUNIPER).call('handovers.start', { subAccountId: w.cedar, toAccountId: w.quarry })).ok).toBe(false);
    await expect(asTenant(JUNIPER, null, (c) => c.query('SELECT tenancy.move_offer($1::uuid, $2::uuid)', [w.cedar, w.juniper]))).rejects.toThrow();
    await expect(
      asTenant(JUNIPER, null, (c) => c.query('INSERT INTO tenancy.sub_account_moves (sub_account_id, account_id, to_account_id) VALUES ($1, $2, $3)', [w.cedar, w.harbor, w.juniper])),
    ).rejects.toThrow();
    const rowsSeen = await asTenant(JUNIPER, null, (c) => c.query<{ available: string }>('SELECT available FROM wallet.balance_row WHERE sub_account_id = $1', [w.cedar]).then((r) => r.rows, (): { available: string }[] => []));
    expect(rowsSeen, "Cedar's Wallet rows, read as Juniper").toEqual([]);
    expect(shape(await ask(w.cedar))).toMatchObject({ ok: false, code: 'not_found' });
  });

  it("regression: a session inside one of the receiving Account's Sub-accounts learns whether the offered Sub-account is settled", async () => {
    await offer(w.cedar, w.juniper);
    expect((await ask(w.cedar)).ok, 'the receiving Account itself may ask').toBe(true);
    expect(await asTenant('Juniper Admin', 'Juniper', (c) => settledIn(c, w.cedar))).toBeNull();
  });
});
