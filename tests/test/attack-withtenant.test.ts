// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TenantAccessError } from '@mados/db';
import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
let w: Record<'harbor' | 'juniper' | 'acme' | 'birch' | 'cedar' | 'juniperSub' | 'owner' | 'ownerOfJuniper' | 'sam' | 'lee', string>;
const record: Record<string, string> = {};

beforeAll(async () => {
  h = await boot();
  const user = (name: string) => h.world.user(name).id;
  const sub = (name: string) => h.world.subAccount(name).id;
  w = {
    harbor: h.world.account('Harbor').id,
    juniper: h.world.account('Juniper').id,
    acme: sub('Acme'),
    birch: sub('Birch'),
    cedar: sub('Cedar'),
    juniperSub: sub('Juniper'),
    owner: user('Owner of Harbor'),
    ownerOfJuniper: user('Owner of Juniper'),
    sam: user('Sam'),
    lee: user('Lee'),
  };
  for (const s of h.world.subAccounts) {
    record[s.id] = newId();
    await h.pools.migrator.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [s.id, s.accountId, record[s.id]]);
  }
});
afterAll(async () => {
  await h.close();
});

const asUser = (accountId: string, subAccountId: string | null, userId: string): TenantContext => ({
  accountId,
  subAccountId,
  principal: { kind: 'user', id: userId },
  permissionVersion: 1,
});
const operatorIn = (subAccountId: string | null, operatorId: string): TenantContext => ({
  accountId: w.harbor,
  subAccountId,
  principal: { kind: 'operator', id: operatorId },
  permissionVersion: 1,
});
const approve = (accountId: string, operatorId: string, subAccountIds: string[], expiresIn: string, revoked: boolean) =>
  h.pools.migrator.query(
    `INSERT INTO tenancy.operator_access (account_id, id, operator_id, sub_account_ids, expires_at, revoked_at)
     VALUES ($1, $2, $3, $4::uuid[], now() + $5::interval, CASE WHEN $6 THEN now() END)`,
    [accountId, newId(), operatorId, subAccountIds, expiresIn, revoked],
  );
const run = <T>(ctx: TenantContext, fn: (c: pg.PoolClient) => Promise<T>) => h.db.withTenantClient(ctx, fn);
const rows = async (c: pg.PoolClient, sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as Record<string, unknown>[];

describe('Sub-account scope', () => {
  it("reads only its own Sub-account's Records, Sub-account row, and its own Account's Users and Brands", async () => {
    await run(asUser(w.harbor, w.acme, w.sam), async (c) => {
      expect((await rows(c, 'SELECT id FROM records')).map((r) => r['id'])).toEqual([record[w.acme]]);
      expect(await rows(c, 'SELECT id FROM records WHERE id = $1', [record[w.birch]])).toEqual([]);
      expect(await rows(c, 'SELECT id FROM records WHERE id = $1', [record[w.juniperSub]])).toEqual([]);
      expect((await rows(c, 'SELECT id FROM sub_accounts')).map((r) => r['id'])).toEqual([w.acme]);
      expect(new Set((await rows(c, 'SELECT account_id FROM users')).map((r) => r['account_id']))).toEqual(new Set([w.harbor]));
      expect(new Set((await rows(c, 'SELECT account_id FROM brands')).map((r) => r['account_id']))).toEqual(new Set([w.harbor]));
    });
  });

  it("cannot write, change, delete or move Records into another Sub-account or Account, or write another Account's Users", async () => {
    const attempts: Record<string, string> = {
      'insert into Birch': `INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ('${w.birch}', '${w.harbor}', 'contact', '${newId()}')`,
      'insert into Juniper': `INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ('${w.juniperSub}', '${w.juniper}', 'contact', '${newId()}')`,
      'move its own Record to Birch': `UPDATE records SET sub_account_id = '${w.birch}' WHERE id = '${record[w.acme]}'`,
      'insert a User into Juniper': `INSERT INTO users (account_id, id, email, name) VALUES ('${w.juniper}', '${newId()}', 'x@example.com', 'X')`,
      'create a Sub-account': `INSERT INTO sub_accounts (id, account_id, brand_id, name) SELECT '${newId()}', account_id, id, 'New' FROM brands LIMIT 1`,
    };
    for (const [what, sql] of Object.entries(attempts)) {
      await expect(run(asUser(w.harbor, w.acme, w.sam), (c) => c.query(sql)), what).rejects.toThrow();
    }
    const changed = await run(asUser(w.harbor, w.acme, w.sam), async (c) => [
      (await c.query('UPDATE records SET deleted_at = now() WHERE id = $1', [record[w.birch]])).rowCount,
      (await c.query('DELETE FROM records WHERE id = $1', [record[w.birch]])).rowCount,
      (await c.query('UPDATE users SET name = $2 WHERE id = $1', [w.ownerOfJuniper, 'Taken'])).rowCount,
    ]);
    expect(changed).toEqual([0, 0, 0]);
    const birch = await h.pools.admin.query('SELECT deleted_at FROM records WHERE id = $1', [record[w.birch]]);
    expect(birch.rows).toEqual([{ deleted_at: null }]);
  });
});

describe('Account scope', () => {
  it("covers exactly the User's reach, and an agent's sponsor's reach, no wider", async () => {
    const seen = (ctx: TenantContext) => run(ctx, async (c) => (await rows(c, 'SELECT sub_account_id FROM records ORDER BY 1')).map((r) => r['sub_account_id']));
    expect(await seen(asUser(w.harbor, null, w.lee))).toEqual([w.birch, w.cedar].sort());
    expect(await seen(asUser(w.harbor, null, w.owner))).toEqual([w.acme, w.birch, w.cedar].sort());
    expect(await seen({ ...asUser(w.harbor, null, w.lee), principal: { kind: 'connected-assistant', id: 'grant-x', onBehalfOf: w.lee } })).toEqual([w.birch, w.cedar].sort());
    await expect(run(asUser(w.harbor, null, w.lee), (c) => c.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [w.acme, w.harbor, newId()]))).rejects.toThrow();
  });

  it('creates a Sub-account in its own Account only, through the definer alone, and a reach change shows in the next transaction', async () => {
    const harborBrand = h.world.brands.find((b) => b.accountId === w.harbor)?.id;
    const juniperBrand = h.world.brands.find((b) => b.accountId === w.juniper)?.id;
    const made = newId();
    await expect(
      run(asUser(w.harbor, null, w.owner), (c) => c.query(`INSERT INTO sub_accounts (id, account_id, brand_id, name) VALUES ($1, $2, $3, 'Plain')`, [newId(), w.harbor, harborBrand])),
    ).rejects.toThrow();
    await run(asUser(w.harbor, null, w.owner), (c) => c.query(`SELECT account_create_sub_account($1, $2, 'Dune', 'UTC', NULL, 'USD')`, [made, harborBrand]));
    await expect(
      run(asUser(w.harbor, null, w.owner), (c) => c.query(`INSERT INTO sub_accounts (id, account_id, brand_id, name) VALUES ($1, $2, $3, 'Stolen')`, [newId(), w.juniper, juniperBrand])),
    ).rejects.toThrow();
    await expect(
      run(asUser(w.harbor, null, w.owner), (c) => c.query(`SELECT account_create_sub_account($1, $2, 'Stolen', 'UTC', NULL, 'USD')`, [newId(), juniperBrand])),
    ).rejects.toThrow();
    const version = async () => Number((await h.pools.admin.query<{ v: string }>('SELECT permission_version AS v FROM users WHERE id = $1', [w.lee])).rows[0]?.v);
    const before = await version();
    await expect(run(asUser(w.harbor, null, w.owner), (c) => c.query('INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3)', [made, w.harbor, w.lee]))).rejects.toThrow();
    await run(asUser(w.harbor, null, w.owner), (c) => c.query(`SELECT public.staff_user_reach($1, 'chosen', $2::uuid[])`, [w.lee, [w.birch, w.cedar, made]]));
    expect(await version()).toBeGreaterThan(before);
    const scope = await run(asUser(w.harbor, null, w.lee), async (c) => (await rows(c, 'SELECT id FROM sub_accounts ORDER BY 1')).map((r) => r['id']));
    expect(scope).toEqual([w.birch, w.cedar, made].sort());
  });
});

describe('the database refuses a context it does not back, before anything runs', () => {
  const departed = newId();
  const refusals: [string, () => TenantContext][] = [
    ["a Sub-account outside the User's reach", () => asUser(w.harbor, w.acme, w.lee)],
    ['a Sub-account of another Account', () => asUser(w.harbor, w.juniperSub, w.owner)],
    ['a User of another Account', () => asUser(w.harbor, w.acme, w.ownerOfJuniper)],
    ['an unknown User', () => asUser(w.harbor, w.acme, departed)],
    ['an agent acting for an unknown User', () => ({ ...asUser(w.harbor, w.acme, w.sam), principal: { kind: 'in-app-assistant', id: 'a-1', onBehalfOf: departed } })],
    ['an unknown Account', () => asUser(newId(), null, w.owner)],
    ['Account scope for a workflow', () => ({ ...asUser(w.harbor, null, w.owner), principal: { kind: 'workflow', id: 'wf-1' } })],
    ['Account scope for a workflow AI step', () => ({ ...asUser(w.harbor, null, w.owner), principal: { kind: 'workflow-ai-step', id: 's-1' } })],
    ['Account scope for a platform job', () => ({ ...asUser(w.harbor, null, w.owner), principal: { kind: 'system', id: 'relay' } })],
    ['Account scope for a platform job other than due events', () => ({ ...asUser(w.harbor, null, w.owner), principal: { kind: 'system', id: 'triggers' } })],
    ['Account scope for a forged due-events job name', () => ({ ...asUser(w.harbor, null, w.owner), principal: { kind: 'system', id: 'Due-Events' } })],
    ['Account scope for a due-events job name with a suffix', () => ({ ...asUser(w.harbor, null, w.owner), principal: { kind: 'system', id: 'due-events:brands' } })],
    ['Account scope for a due-events job name with a trailing space', () => ({ ...asUser(w.harbor, null, w.owner), principal: { kind: 'system', id: 'due-events ' } })],
    ['Account scope for a visitor posing as the due-events job', () => ({ ...asUser(w.harbor, null, w.owner), principal: { kind: 'visitor', id: 'due-events' } })],
    ['a malformed Account id', () => asUser('harbor', null, w.owner)],
  ];
  for (const [name, ctx] of refusals) {
    it(name, async () => {
      let ran = false;
      await expect(
        run(ctx(), () => {
          ran = true;
          return Promise.resolve();
        }),
      ).rejects.toBeInstanceOf(TenantAccessError);
      expect(ran).toBe(false);
    });
  }

  it('regression: an Operator in a Sub-account no live approval names (none, ended, revoked, or one for Birch only)', async () => {
    const approvals: [string, string[], string, boolean][] = [
      ['op-ended', [w.acme], '-1 hour', false],
      ['op-revoked', [w.acme], '1 day', true],
      ['op-birch', [w.birch], '1 day', false],
    ];
    for (const [operatorId, subs, expires, revoked] of approvals) await approve(w.harbor, operatorId, subs, expires, revoked);
    for (const operatorId of ['op-none', ...approvals.map((a) => a[0])]) {
      let ran = false;
      await expect(
        run(operatorIn(w.acme, operatorId), () => {
          ran = true;
          return Promise.resolve();
        }),
        operatorId,
      ).rejects.toBeInstanceOf(TenantAccessError);
      expect(ran, operatorId).toBe(false);
    }
  });

  it("lets an Operator at Account scope reach exactly the Sub-accounts a live approval of this Account names, and write nowhere else", async () => {
    await approve(w.harbor, 'op-live', [w.acme], '1 day', false);
    await approve(w.harbor, 'op-gone', [w.acme], '-1 hour', false);
    await approve(w.harbor, 'op-gone', [w.birch], '1 day', true);
    await approve(w.juniper, 'op-elsewhere', [w.juniperSub], '1 day', false);
    await approve(w.harbor, 'op-elsewhere', [w.juniperSub], '1 day', false);
    const seen = (operatorId: string) =>
      run(operatorIn(null, operatorId), async (c) => [...new Set((await rows(c, 'SELECT sub_account_id FROM records')).map((r) => r['sub_account_id']))]);
    expect(await seen('op-live')).toEqual([w.acme]);
    expect(await seen('op-gone')).toEqual([]);
    expect(await seen('op-elsewhere')).toEqual([]);
    await expect(run(operatorIn(null, 'op-live'), (c) => c.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [w.birch, w.harbor, newId()]))).rejects.toThrow();
  });

  it("lets the due-events job into its Account's own scope reaching no Sub-account, and no other Account's rows", async () => {
    const due: TenantContext = { accountId: w.harbor, subAccountId: null, principal: { kind: 'system', id: 'due-events' }, permissionVersion: 1 };
    await run(due, async (c) => {
      expect(await rows(c, 'SELECT id FROM records')).toEqual([]);
      expect(await rows(c, 'SELECT id FROM sub_accounts')).toEqual([]);
      expect(new Set((await rows(c, 'SELECT account_id FROM brands')).map((r) => r['account_id']))).toEqual(new Set([w.harbor]));
      expect(new Set((await rows(c, 'SELECT id FROM accounts')).map((r) => r['id']))).toEqual(new Set([w.harbor]));
    });
    await expect(run(due, (c) => c.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [w.acme, w.harbor, newId()]))).rejects.toThrow();
    await expect(run(due, (c) => c.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [w.juniperSub, w.juniper, newId()]))).rejects.toThrow();
    expect(await run(due, async (c) => (await c.query('UPDATE users SET name = name WHERE account_id = $1', [w.juniper])).rowCount)).toBe(0);
  });

  it('a deactivated User, and a second tenant inside the same transaction', async () => {
    await h.pools.admin.query('UPDATE users SET deactivated_at = now() WHERE id = $1', [w.sam]);
    try {
      await expect(run(asUser(w.harbor, w.acme, w.sam), () => Promise.resolve())).rejects.toBeInstanceOf(TenantAccessError);
    } finally {
      await h.pools.admin.query('UPDATE users SET deactivated_at = NULL WHERE id = $1', [w.sam]);
    }
    await expect(
      run(asUser(w.harbor, w.acme, w.sam), (c) => c.query(`SELECT tenancy.enter($1::uuid, $2::uuid, 'user', $3, NULL)`, [w.juniper, w.juniperSub, w.ownerOfJuniper])),
    ).rejects.toThrow(/already has a tenant/);
  });

  it('lets a principal acting for no User into one Sub-account only', async () => {
    const seen = await run({ ...asUser(w.harbor, w.cedar, w.owner), principal: { kind: 'workflow', id: 'wf-1' } }, async (c) => rows(c, 'SELECT sub_account_id FROM records'));
    expect(seen).toEqual([{ sub_account_id: w.cedar }]);
  });
});

describe('the app role with no tenant', () => {
  it('sees no rows, writes none, creates no Account, and a failed tenant transaction leaves nothing behind', async () => {
    const client = await h.pools.app.connect();
    try {
      for (const table of ['records', 'sub_accounts', 'users', 'brands', 'accounts', 'notes', 'activity_log']) {
        expect((await client.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount, table).toBe(0);
      }
      await expect(client.query(`INSERT INTO accounts (id, name, kind) VALUES ($1, 'Mine', 'agency')`, [newId()])).rejects.toThrow();
      await expect(client.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [w.acme, w.harbor, newId()])).rejects.toThrow();
    } finally {
      client.release();
    }
    await expect(run(asUser(w.harbor, null, w.owner), () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(
      run(asUser(w.harbor, w.acme, w.sam), async (c) => {
        await c.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [w.acme, w.harbor, newId()]);
        throw new Error('after the write');
      }),
    ).rejects.toThrow('after the write');
    expect((await h.pools.admin.query('SELECT count(*)::int AS n FROM records WHERE sub_account_id = $1', [w.acme])).rows).toEqual([{ n: 1 }]);
  });
});
