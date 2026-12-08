// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createTenantDatabase, postgresError, type TenantDatabase } from '@mados/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7, type Pool, type TenantContext } from '../src/index.ts';
import { testUrls } from './db.ts';
import { World, makeWorld, migratorPool } from './support/world.ts';

let pool: Pool;
let app: pg.Pool;
let tenants: TenantDatabase;
let W: World;
const id = { harbor: '', juniper: '', hb: '', jb: '', acme: '', birch: '', jun: '', owner: '', sam: '', jo: '' };

const ctx = (accountId: string, subAccountId: string | null, userId: string): TenantContext => ({ accountId, subAccountId, principal: { kind: 'user', id: userId }, permissionVersion: 1 });

async function read(c: TenantContext, sql: string): Promise<Record<string, unknown>[]> {
  return tenants.withTenant(c, async (tx) => (await tx.execute(sql)).rows);
}

async function attempt(c: TenantContext, sql: string): Promise<string> {
  try {
    await tenants.withTenant(c, (tx) => tx.execute(sql));
    return 'ok';
  } catch (e) {
    return postgresError(e)?.code ?? String(e);
  }
}

beforeAll(async () => {
  pool = migratorPool(4);
  app = new pg.Pool({ connectionString: testUrls().app, max: 2 });
  tenants = createTenantDatabase(app);
  for (const k of Object.keys(id) as (keyof typeof id)[]) id[k] = uuidv7();
  await pool.query(`DELETE FROM user_reach; DELETE FROM users; DELETE FROM sub_accounts; DELETE FROM brands; DELETE FROM accounts`).catch(() => undefined);
  await pool.query(`INSERT INTO accounts (id, name, kind) VALUES ($1, 'Harbor', 'agency'), ($2, 'Juniper', 'agency')`, [id.harbor, id.juniper]);
  await pool.query(`INSERT INTO brands (account_id, id, name, is_default) VALUES ($1, $2, 'Harbor', true), ($3, $4, 'Juniper', true)`, [id.harbor, id.hb, id.juniper, id.jb]);
  await pool.query(`INSERT INTO sub_accounts (id, account_id, brand_id, name) VALUES ($1, $2, $3, 'Acme'), ($4, $2, $3, 'Birch'), ($5, $6, $7, 'Jun')`, [
    id.acme, id.harbor, id.hb, id.birch, id.jun, id.juniper, id.jb,
  ]);
  await pool.query(
    `INSERT INTO users (account_id, id, email, name, reach) VALUES ($1, $2, 'owner@harbor.test', 'Owner', 'all'), ($1, $3, 'sam@harbor.test', 'Sam', 'chosen'), ($4, $5, 'o@juniper.test', 'Jo', 'all')`,
    [id.harbor, id.owner, id.sam, id.juniper, id.jo],
  );
  await pool.query(`INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3)`, [id.acme, id.harbor, id.sam]);

  W = await makeWorld(pool, '2026-11-05T10:00:00Z');
  const w = W.wallet();
  await World.prices(w);
  for (const [a, subs] of [[id.harbor, [id.acme, id.birch]], [id.juniper, [id.jun]]] as const) {
    await w.openAccount({ accountId: a, agencyCurrency: 'USD' });
    for (const s of subs) await w.openSubAccount({ accountId: a, subAccountId: s, rebillCurrency: 'USD' });
    for (const item of ['sms.out', 'sms.in']) await w.setAgencyPrice(a, 'USD', item, 20_000n, new Date('2026-01-01T00:00:00Z'));
  }
  for (const [a, s] of [[id.harbor, id.acme], [id.harbor, id.birch], [id.juniper, id.jun]] as const) {
    await w.opening('USD', `${a}/${s}:slice`, 1_000_000n);
    await w.opening(`${a}-USD`, `${a}/${s}:cw`, 1_000_000n);
    const r = await w.reserve({ subAccountId: s, opId: `op-${s}`, item: 'sms.out', units: 1n });
    if (r.status !== 'reserved') throw new Error('setup');
    await w.charge({ subAccountId: s, opId: `in-${s}`, provider: 'twilio', providerRef: `SM-${s}`, item: 'sms.in', quantity: 1n });
  }
  await w.opening('USD', `${id.harbor}:wallet`, 50_000_000n);
  await w.opening('USD', `${id.juniper}:wallet`, 70_000_000n);
});

afterAll(async () => {
  await W.close();
  await app.end();
  await pool.end();
});

describe('the app role reads only its tenant', () => {
  it('in Sub-account scope sees its own slice, Sub-account Wallet, reservations, permits and usage, nothing else', async () => {
    const c = ctx(id.harbor, id.acme, id.sam);
    expect(await read(c, `SELECT kind, sub_account_id FROM wallet.balance_row ORDER BY kind`)).toEqual([
      { kind: 'slice', sub_account_id: id.acme },
      { kind: 'sub_wallet', sub_account_id: id.acme },
    ]);
    for (const t of ['reservation', 'permit', 'usage_event']) {
      expect(await read(c, `SELECT DISTINCT sub_account_id FROM wallet.${t}`), t).toEqual([{ sub_account_id: id.acme }]);
    }
  });

  it('in Account scope sees the Account row and its own Sub-accounts, never another Account', async () => {
    const rows = await read(ctx(id.harbor, null, id.owner), `SELECT kind, account_id, sub_account_id FROM wallet.balance_row ORDER BY kind, sub_account_id`);
    expect(rows.every((r) => r['account_id'] === id.harbor)).toBe(true);
    expect(rows.map((r) => `${String(r['kind'])}:${String(r['sub_account_id'])}`).sort()).toEqual(
      [`account:null`, `slice:${id.acme}`, `slice:${id.birch}`, `sub_wallet:${id.acme}`, `sub_wallet:${id.birch}`].sort(),
    );
    const jun = await read(ctx(id.juniper, null, id.jo), `SELECT account_id FROM wallet.balance_row`);
    expect(jun.every((r) => r['account_id'] === id.juniper)).toBe(true);
    expect(jun).toHaveLength(3);
  });

  it('a User reaching one Sub-account cannot read another Sub-account of the same Account', async () => {
    expect(await read(ctx(id.harbor, null, id.sam), `SELECT DISTINCT sub_account_id FROM wallet.reservation`)).toEqual([{ sub_account_id: id.acme }]);
    expect(await attempt(ctx(id.harbor, id.birch, id.sam), `SELECT 1`)).not.toBe('ok');
  });

  it('cannot enter another Account to read it', async () => {
    expect(await attempt(ctx(id.juniper, id.jun, id.owner), `SELECT 1 FROM wallet.balance_row`)).not.toBe('ok');
    expect(await attempt(ctx(id.harbor, id.jun, id.owner), `SELECT 1 FROM wallet.balance_row`)).not.toBe('ok');
  });

  it('never reads our ledger, lines, the row journal, prices, reconciliation or alerts', async () => {
    for (const t of ['transfer', 'line', 'ledger_account', 'row_change', 'price_book', 'reconciliation_open', 'internal_alert']) {
      const r = await attempt(ctx(id.harbor, null, id.owner), `SELECT 1 FROM wallet.${t} LIMIT 1`);
      const rows = r === 'ok' ? await read(ctx(id.harbor, null, id.owner), `SELECT 1 FROM wallet.${t} LIMIT 1`) : [];
      expect(rows, t).toEqual([]);
    }
  });

  it('outside withTenant sees no Wallet row at all', async () => {
    const r = await app.query(`SELECT count(*)::int AS n FROM wallet.balance_row`);
    expect(r.rows).toEqual([{ n: 0 }]);
  });
});

describe('the app role writes nothing', () => {
  it('cannot update, insert or delete Wallet rows, nor move money through the Wallet\'s SQL functions', async () => {
    const before = await W.balances();
    const rowsBefore = (await pool.query(`SELECT id, available::text, reserved::text FROM wallet.balance_row ORDER BY id`)).rows;
    const c = ctx(id.harbor, id.acme, id.owner);
    const slice = (await pool.query<{ id: string }>(`SELECT id FROM wallet.balance_row WHERE sub_account_id = $1 AND kind = 'slice'`, [id.acme])).rows[0]?.id ?? '';
    const tries = [
      `UPDATE wallet.balance_row SET available = available + 1000000000, cause = 'gift'`,
      `UPDATE wallet.reservation SET state = 'settled'`,
      `DELETE FROM wallet.reservation`,
      `DELETE FROM wallet.deferred_charge`,
      `UPDATE wallet.permit SET status = 'queued'`,
      `INSERT INTO wallet.transfer (id, op_key, ledger, kind, debit_account_id, credit_account_id, amount, created_at)
         SELECT '${uuidv7()}', 'x', 'USD', 'refund-request', id, id, 1, now() FROM wallet.balance_row LIMIT 1`,
      `SELECT * FROM wallet.apply_moves(ARRAY[0], ARRAY['${slice}'::uuid], ARRAY[1000000000::bigint], ARRAY[0::bigint], ARRAY[NULL::bigint], ARRAY['gift'], now())`,
      `SELECT * FROM wallet.reserve_batch('${slice}'::uuid, NULL, 1, 1, -1000000, 0, now())`,
    ];
    for (const sql of tries) expect(await attempt(c, sql), sql.slice(0, 60)).not.toBe('ok');
    expect(await W.balances()).toEqual(before);
    expect((await pool.query(`SELECT id, available::text, reserved::text FROM wallet.balance_row ORDER BY id`)).rows).toEqual(rowsBefore);
  });

  it('no row can point into another tenant: a permit on another Sub-account\'s reservation is refused by the database', async () => {
    const r = (await pool.query<{ id: string }>(`SELECT id FROM wallet.reservation WHERE sub_account_id = $1`, [id.acme])).rows[0]?.id ?? '';
    const e = await pool
      .query(`INSERT INTO wallet.permit (id, reservation_id, account_id, sub_account_id, op_id, status, created_at) VALUES ($1, $2, $3, $4, 'stolen', 'queued', now())`, [uuidv7(), r, id.juniper, id.jun])
      .then(() => 'ok')
      .catch((err: unknown) => postgresError(err)?.code ?? 'error');
    expect(e).toBe('23503');
  });
});
