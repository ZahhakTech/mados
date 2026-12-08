// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest, JUNIPER, OWNER } from './attack-account.ts';

let h: Harness;
let w: Record<'harbor' | 'juniper' | 'quarry' | 'quarrySub' | 'cedar' | 'birch', string>;
let toJuniper: string;
let toQuarry: string;

beforeAll(async () => {
  h = await boot();
  const quarry = newId();
  const quarryBrand = newId();
  const quarrySub = newId();
  await h.pools.admin.query("INSERT INTO accounts (id, name, kind) VALUES ($1, 'Quarry', 'agency')", [quarry]);
  await h.pools.admin.query("INSERT INTO brands (account_id, id, name, is_default) VALUES ($1, $2, 'Quarry', true)", [quarry, quarryBrand]);
  await h.pools.admin.query("INSERT INTO sub_accounts (id, account_id, brand_id, name) VALUES ($1, $2, $3, 'Quarry Secret Client')", [quarrySub, quarry, quarryBrand]);
  w = {
    harbor: h.world.account('Harbor').id,
    juniper: h.world.account('Juniper').id,
    quarry,
    quarrySub,
    cedar: h.world.subAccount('Cedar').id,
    birch: h.world.subAccount('Birch').id,
  };
  await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [w.juniper]);
  toJuniper = ok<{ id: string }>(await rest(h, OWNER).call('handovers.start', { subAccountId: w.cedar, toAccountId: w.juniper }), 'Harbor offers Cedar to Juniper').id;
  toQuarry = ok<{ id: string }>(await rest(h, OWNER).call('handovers.start', { subAccountId: w.birch, toAccountId: w.quarry }), 'Harbor offers Birch to Quarry').id;
});
afterAll(async () => {
  await h.close();
});

interface Named {
  id: string;
  sub_account_name: string | null;
  from_account_name: string | null;
  to_account_name: string | null;
}
const asJuniper = async <T>(fn: (c: pg.PoolClient) => Promise<T>) => h.db.withTenantClient(await h.tenant(JUNIPER, null), fn);
const names = async (c: pg.PoolClient, ids: string[]) => (await c.query<Named>('SELECT * FROM public.account_handover_names($1::uuid[])', [ids])).rows;

describe('handover names', () => {
  it("shows each party the Sub-account's and both Accounts' names, and nothing more", async () => {
    for (const who of [OWNER, JUNIPER]) {
      const list = ok<{ handovers: { id: string; names: Record<string, unknown> }[] }>(await rest(h, who).call('handovers.list', {}), `${who} listing handovers`);
      const offer = list.handovers.find((o) => o.id === toJuniper);
      expect(offer?.names, who).toEqual({ subAccount: 'Cedar', fromAccount: 'Harbor', toAccount: 'Juniper' });
    }
    const juniperSees = ok<{ handovers: { id: string }[] }>(await rest(h, JUNIPER).call('handovers.list', {}), 'Juniper listing handovers');
    expect(juniperSees.handovers.map((o) => o.id)).not.toContain(toQuarry);
    const columns = await asJuniper(async (c) => (await c.query('SELECT * FROM public.account_handover_names($1::uuid[])', [[toJuniper]])).fields.map((f) => f.name));
    expect(columns).toEqual(['id', 'sub_account_name', 'from_account_name', 'to_account_name']);
  });

  it("answers an Account no names for a handover it is not party to, nor for guessed Account, Sub-account or random ids", async () => {
    const got = await asJuniper((c) => names(c, [toQuarry, w.quarry, w.quarrySub, w.birch, w.harbor, newId()]));
    expect(got).toEqual([]);
  });

  it("regression: an Account names any other Account and its Sub-accounts by writing its own handovers row that points at them", async () => {
    const forged = newId();
    const got = await asJuniper(async (c) => {
      try {
        await c.query('SAVEPOINT forge');
        await c.query(
          `INSERT INTO handovers (account_id, id, client_id, from_account_id, to_account_id, kind, status, preview)
           VALUES ($1, $2, $3, $4, $1, 'request', 'open', '{}'::jsonb)`,
          [w.juniper, forged, w.quarrySub, w.quarry],
        );
      } catch {
        await c.query('ROLLBACK TO SAVEPOINT forge');
      }
      return names(c, [forged]);
    });
    const leaked = got.flatMap((n) => [n.sub_account_name, n.from_account_name, n.to_account_name]).filter((name) => name === 'Quarry' || name === 'Quarry Secret Client');
    expect(leaked).toEqual([]);
  });
});
