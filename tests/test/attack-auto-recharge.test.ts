// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords, ok, rest, OWNER } from './attack-records.ts';

const USD = (units: number) => ({ amountMicros: units * 1_000_000, currency: 'USD' });

let h: Harness;
let harbor: string;
let juniper: string;

beforeAll(async () => {
  h = await bootRecords({ engine: true });
  harbor = h.world.account('Harbor').id;
  juniper = h.world.account('Juniper').id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function inTenant(tenant: TenantContext, text: string, values: unknown[] = []): Promise<number | 'refused'> {
  try {
    return (await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query(text, values))).rowCount ?? 0;
  } catch {
    return 'refused';
  }
}

const chargesOf = (accountId: string, from = 0) => h.fakes.payments.sent.slice(from).filter((c) => c.customer === accountId);

describe('automatic top-up', () => {
  it("lets no tenant transaction write another Account's setting, the Account's setting from a Sub-account, or a top-up row", async () => {
    const juniperOwner = await h.tenant('Owner of Juniper', null);
    const tries = {
      "Juniper adding Harbor's setting": await inTenant(
        juniperOwner,
        `INSERT INTO wallet.auto_recharge (account_id, id, sub_account_id, is_on, threshold, amount, monthly_limit, currency) VALUES ($1, $2, NULL, true, 1000000000, 500000000, 5000000000, 'USD')`,
        [harbor, newId()],
      ),
      "Juniper changing Harbor's setting": await inTenant(juniperOwner, 'UPDATE wallet.auto_recharge SET amount = 500000000 WHERE account_id = $1', [harbor]),
      "Acme changing the Account's setting": await inTenant(await h.tenant(OWNER, 'Acme'), 'UPDATE wallet.auto_recharge SET amount = 500000000 WHERE sub_account_id IS NULL'),
      'Juniper adding a run of its own': await inTenant(
        juniperOwner,
        `INSERT INTO wallet.topup (id, account_id, sub_account_id, op_key, kind, amount, tax, currency, state, liability, principal_kind, principal_id, day, created_at)
         VALUES ($1, $2, NULL, $3, 'topup', 500000000, 0, 'USD', 'charging', 'ours', 'system', 'wallet.auto-recharge', current_date, now() - interval '1 hour')`,
        [newId(), juniper, `auto:${juniper}:1`],
      ),
    };
    const reached = Object.entries(tries).filter(([, outcome]) => outcome !== 0 && outcome !== 'refused').map(([what]) => what);
    expect(reached, JSON.stringify(tries)).toEqual([]);
  });

  it("charges only the Account whose setting is on, to its own card, and credits only its own Wallet, under its own run key", async () => {
    const mark = h.fakes.payments.sent.length;
    const balance = async () => JSON.stringify(ok<{ account: { balance: unknown } | null }>(await rest(h, 'Owner of Juniper', null).call('wallet.get', {}), "Juniper's Wallet").account?.balance ?? null);
    const before = await balance();
    ok(
      await rest(h, OWNER, null).call('wallet.auto-recharge.update', { on: true, threshold: USD(10), amount: USD(20), monthlyLimit: USD(100) }),
      "Harbor turns automatic top-up on, below its threshold",
    );
    await h.clock.advance(61_000);
    await h.clock.advance(61_000);
    expect(chargesOf(harbor, mark).length, "Harbor's card").toBeGreaterThan(0);
    expect(chargesOf(juniper, mark), "Juniper's card").toEqual([]);
    const runs = await h.pools.admin.query<{ account: string; key: string }>(`SELECT account_id::text AS account, op_key AS key FROM wallet.topup WHERE op_key LIKE 'auto:%'`);
    expect(runs.rows.every((r) => r.key.startsWith(`auto:${r.account}:`)), JSON.stringify(runs.rows)).toBe(true);
    expect(runs.rows.map((r) => r.account).filter((a) => a !== harbor), 'runs of other Accounts').toEqual([]);
    expect(await balance(), "Juniper's balance").toBe(before);
    ok(await rest(h, OWNER, null).call('wallet.auto-recharge.update', { on: false, threshold: USD(10), amount: USD(20), monthlyLimit: USD(100) }), 'Harbor turns it off');
  });

  it("makes no run key out of a manual top-up's operation id: a top-up named like a run is charged and credited once, as itself", async () => {
    const mark = h.fakes.payments.sent.length;
    const juniperOwner = h.as('Owner of Juniper', { subAccount: null }).driver('rest');
    const forged = `auto:${juniper}:1`;
    const topUp = await juniperOwner.call('wallet.topups.create', { amount: USD(25) }, { operationId: forged });
    const keys = await h.pools.admin.query<{ key: string }>('SELECT op_key AS key FROM wallet.topup WHERE account_id = $1', [juniper]);
    expect(keys.rows.map((r) => r.key).filter((k) => k.startsWith('auto:')), "Juniper's top-ups under a run's key").toEqual([]);
    if (topUp.ok) expect(chargesOf(juniper, mark).length, 'charged once').toBe(1);
  });
});
