// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, ok, rest, OWNER } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);

async function inTenant<T extends Record<string, unknown>>(tenant: TenantContext, text: string, values: unknown[] = []): Promise<T[] | string> {
  try {
    return (await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query<T>(text, values))).rows;
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

const refused = (result: unknown[] | string) => (typeof result === 'string' ? 'refused' : 'done');

class Rollback<T> extends Error {
  readonly value: T;
  constructor(value: T) {
    super('rolled back on purpose');
    this.value = value;
  }
}

async function rollingBack<T>(tenant: TenantContext, fn: (c: pg.PoolClient) => Promise<T>): Promise<T | string> {
  try {
    await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => {
      throw new Rollback(await fn(c));
    });
    return 'committed';
  } catch (error) {
    if (error instanceof Rollback) return error.value as T;
    return `refused: ${(error as Error).message}`;
  }
}

describe('a definer takes its authority from the database, not from its caller', () => {
  it("regression: engine.publish_version stores whatever publisher Role and User its caller names: Acme User publishes a workflow that runs as Harbor's Owner", async () => {
    const workflow = newId();
    const owner = h.world.user(OWNER).id;
    const done = await inTenant(await h.tenant('Acme User', 'Acme'), `SELECT engine.publish_version($1, $2, '{"steps": []}'::jsonb, NULL, '{"builtIn": "owner"}'::jsonb, $3)`, [workflow, newId(), owner]);
    const { rows } = await h.pools.admin.query<{ role: unknown; user_id: string }>('SELECT publisher_role AS role, publisher_user_id AS user_id FROM engine.workflow_version WHERE workflow_id = $1', [workflow]);
    await h.pools.admin.query('UPDATE engine.workflow_version SET retired_at = now() WHERE workflow_id = $1', [workflow]);
    expect({ call: refused(done), stored: rows }).toEqual({ call: 'refused', stored: [] });
  });

  it("regression: payments.account_sale_sold writes the amount, status and payment its caller names into another Account's ledger: Juniper books a paid 1,000,000 USD sale in Harbor's", async () => {
    const harbor = h.world.account('Harbor').id;
    const account = newId();
    await h.pools.admin.query("INSERT INTO payments.accounts (account_id, id, provider, provider_account_id, status, created_at) VALUES ($1, $2, 'fake', $3, 'ready', now())", [harbor, account, `acct_${account}`]);
    const reference = `forged ${newId().slice(-6)}`;
    const done = await inTenant(
      await h.tenant('Owner of Juniper', null),
      `SELECT payments.account_sale_sold($1, $2, 1000000000000, 'USD', 'nothing was sold', $3, $4, 'pay_made_up', 'paid')`,
      [harbor, newId(), reference, account],
    );
    const { rows } = await h.pools.admin.query('SELECT amount::text, status FROM payments.account_sales WHERE account_id = $1 AND reference = $2', [harbor, reference]);
    expect({ call: refused(done), "in Harbor's ledger": rows }).toEqual({ call: 'refused', "in Harbor's ledger": [] });
  });

  it("regression: account_handover_status moves a handover from any status to any other: Juniper accepts an offer Harbor withdrew, in Harbor's rows too", async () => {
    const cedar = h.world.subAccount('Cedar').id;
    const juniper = h.world.account('Juniper').id;
    const started = ok<{ id: string }>(await rest(h, OWNER, null).call('handovers.start', { subAccountId: cedar, toAccountId: juniper }), 'Harbor offers Cedar to Juniper');
    ok(await rest(h, OWNER, null).call('handovers.cancel', { id: started.id }), 'and withdraws it');
    const done = await inTenant(await h.tenant('Owner of Juniper', null), "SELECT account_handover_status($1, 'cancelled', 'accepted') AS v", [started.id]);
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM handovers WHERE account_id = $1 AND id = $2', [h.world.account('Harbor').id, started.id]);
    expect({ "Juniper's call": refused(done), "Harbor's row": rows[0]?.status }).toMatchObject({ "Harbor's row": 'cancelled' });
  });

  it("regression: snapshot_shared_by_token hands a revoked link's Snapshot content to another Account's transaction", async () => {
    const snap = ok<{ id: string }>(
      await rest(h, OWNER, null).call('snapshots.create', { name: `Shared ${newId().slice(-6)}`, fromSubAccountId: h.world.subAccount('Acme').id, items: [{ kind: 'pipeline', all: true }] }),
      'a Snapshot of Acme',
    );
    const link = ok<{ id: string; token: string }>(await rest(h, OWNER, null).call('snapshots.share-links.create', { id: snap.id }), 'shared by link');
    ok(await rest(h, OWNER, null).call('snapshots.share-links.revoke', { id: link.id }), 'and revoked');
    expect(say(await rest(h, 'Owner of Juniper', null).call('snapshots.import', { token: link.token })), 'snapshots.import').toBe('invalid_input');
    const read = await inTenant<{ shared: { content?: unknown; items?: unknown } | null }>(await h.tenant('Owner of Juniper', null), 'SELECT snapshot_shared_by_token($1) AS shared', [link.token]);
    const shared = typeof read === 'string' ? null : (read[0]?.shared ?? null);
    expect({ content: shared?.content !== undefined && shared.content !== null, items: shared?.items !== undefined && shared.items !== null }).toEqual({ content: false, items: false });
  });
});

describe("a definer checks the caller's Role where its tool does", () => {
  it("regression: tenancy.move_offer offers a Sub-account to another Account for any User who reaches it: Lee, a User, offers Birch to Juniper", async () => {
    const birch = h.world.subAccount('Birch').id;
    const juniper = h.world.account('Juniper').id;
    expect(say(await rest(h, 'Lee', null).call('handovers.start', { subAccountId: birch, toAccountId: juniper })), 'Lee through handovers.start').toBe('forbidden');
    const done = await inTenant(await h.tenant('Lee', null), 'SELECT tenancy.move_offer($1, $2)', [birch, juniper]);
    const { rows } = await h.pools.admin.query('SELECT to_account_id FROM tenancy.sub_account_moves WHERE sub_account_id = $1', [birch]);
    await h.pools.admin.query('DELETE FROM tenancy.sub_account_moves WHERE sub_account_id = $1', [birch]);
    expect({ call: refused(done), offered: rows }).toEqual({ call: 'refused', offered: [] });
  });

  it("regression: tenancy.operator_access_put lets any User give an Operator access, until whenever the caller says: Lee lets one into Birch for ten years", async () => {
    const birch = h.world.subAccount('Birch').id;
    const id = newId();
    const done = await inTenant(await h.tenant('Lee', null), "SELECT tenancy.operator_access_put($1, 'operator-ten-years', ARRAY[$2]::uuid[], now() + interval '10 years', false)", [id, birch]);
    const { rows } = await h.pools.admin.query('SELECT expires_at FROM tenancy.operator_access WHERE id = $1', [id]);
    await h.pools.admin.query('DELETE FROM tenancy.operator_access WHERE id = $1', [id]);
    expect({ call: refused(done), granted: rows.length }).toEqual({ call: 'refused', granted: 0 });
  });

  it("regression: the billing definers act for any transaction at the Account's scope, whatever its Role: Lee, a User, starts Harbor's agency trial", async () => {
    const harbor = h.world.account('Harbor').id;
    expect(say(await rest(h, 'Lee', null).call('billing.subscription.start', { planId: 'agency' })), 'Lee through billing.subscription.start').toBe('forbidden');
    const done = await inTenant(await h.tenant('Lee', null), "SELECT billing.start_trial($1, 'agency')", [harbor]);
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM billing.accounts WHERE account_id = $1', [harbor]);
    await h.pools.admin.query(
      "UPDATE billing.accounts SET status = 'none', plan_id = NULL, started_at = NULL, trial_started_at = NULL, trial_ends_at = NULL, trial_used = false, allowance = 0 WHERE account_id = $1",
      [harbor],
    );
    expect({ call: refused(done), status: rows[0]?.status }).toEqual({ call: 'refused', status: 'none' });
  });

  it("regression: permissions.caller_may reads Roles the caller's own transaction may rewrite: Lee makes himself Owner and trashes Birch in one transaction", async () => {
    const birch = h.world.subAccount('Birch').id;
    const lee = h.world.user('Lee').id;
    const seen = await asRole(h, 'Lee', { rights: { contacts: ['view', 'edit'] } }, async () => {
      const tenant = await h.tenant('Lee', null);
      const plain = await inTenant(tenant, 'SELECT account_trash_sub_account($1, true) AS at', [birch]);
      const rewritten = await rollingBack(tenant, async (c) => {
        await c.query("UPDATE account_user_roles SET built_in = 'owner', role_id = NULL WHERE user_id = $1", [lee]);
        return (await c.query('SELECT account_trash_sub_account($1, true) AS at', [birch])).rowCount;
      });
      return { plain: refused(plain), 'after rewriting his Role': typeof rewritten === 'string' ? 'refused' : 'done' };
    });
    expect(seen).toEqual({ plain: 'refused', 'after rewriting his Role': 'refused' });
  });

  it("regression: account_create_sub_account makes a Sub-account past the Account's Plan limit: Harbor, on Studio (four), makes a fifth", async () => {
    const harbor = h.world.account('Harbor').id;
    const brand = h.world.subAccount('Acme').brandId;
    const made = newId();
    let fourth: string | null = null;
    ok(await rest(h, OWNER, null).call('billing.subscription.start', { planId: 'studio', paymentMethodToken: 'fake_pm_visa_4242' }), 'Harbor starts the Studio Plan');
    try {
      fourth = ok<{ id: string }>(await rest(h, OWNER, null).call('clients.create', { name: 'Fourth', timeZone: 'UTC' }), 'Harbor adds a fourth').id;
      expect(say(await rest(h, OWNER, null).call('clients.create', { name: 'Fifth', timeZone: 'UTC' })), 'clients.create').toBe('invalid_input');
      const done = await inTenant(await h.tenant(OWNER, null), "SELECT account_create_sub_account($1, $2, 'Fifth', 'UTC', NULL, 'USD')", [made, brand]);
      const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL AND paused_at IS NULL', [harbor]);
      expect({ call: refused(done), open: rows[0]?.n }).toEqual({ call: 'refused', open: 4 });
    } finally {
      await h.pools.admin.query('UPDATE sub_accounts SET deleted_at = now(), paused_at = now() WHERE id = ANY ($1::uuid[])', [[made, ...(fourth === null ? [] : [fourth])]]);
      await h.pools.admin.query("UPDATE billing.accounts SET status = 'none', plan_id = NULL, started_at = NULL, trial_started_at = NULL, trial_ends_at = NULL, trial_used = false, allowance = 0 WHERE account_id = $1", [harbor]);
    }
  });
});

describe('a Grant is written only by the tools that give, narrow, confirm and revoke Grants', () => {
  async function capped(): Promise<string> {
    const clientId = `https://assistant.example/${newId()}/client-metadata.json`;
    const grant = ok<{ id: string }>(await rest(h, 'Sam').call('grants.create', { clientId, access: 'full', spendingCap: { amountMicros: 20_000_000, currency: 'USD' } }), 'Sam connecting an assistant');
    return grant.id;
  }
  const stored = async (id: string) => (await h.pools.admin.query<{ data: Record<string, unknown>; deleted: boolean }>("SELECT data, deleted_at IS NOT NULL AS deleted FROM platform_objects WHERE id = $1 AND kind = 'grant'", [id])).rows[0];
  const tried = async (text: string, values: unknown[]) => {
    const out = await rollingBack(await h.tenant('Sam', 'Acme'), async (c) => (await c.query(text, values)).rowCount ?? 0);
    return typeof out === 'string' ? 'refused' : out;
  };

  it("regression: a tenant transaction rewrites a Grant's row: its spending cap, tools and Send limit are whatever the transaction writes", async () => {
    const id = await capped();
    const before = await stored(id);
    expect(before?.data, 'the Grant as grants.create kept it').toBeDefined();
    const wider = JSON.stringify({ ...before?.data, spendingCap: null, spendingLeftMicros: null, tools: null, sendLimit: 'off', access: 'full' });
    const seen = {
      update: await tried('UPDATE platform_objects SET data = $2::jsonb WHERE id = $1', [id, wider]),
      insert: await tried("INSERT INTO platform_objects (account_id, id, sub_account_id, kind, user_id, data) SELECT account_id, $2, sub_account_id, 'grant', user_id, $3::jsonb FROM platform_objects WHERE id = $1", [id, newId(), wider]),
      delete: await tried('DELETE FROM platform_objects WHERE id = $1', [id]),
      definer: await tried('SELECT platform_grant_put($1, sub_account_id, user_id, $2::jsonb, false, false) FROM platform_objects WHERE id = $1', [id, wider]),
    };
    const turnedAway = Object.fromEntries(Object.entries(seen).map(([what, did]) => [what, did === 'refused' || did === 0]));
    expect(turnedAway, JSON.stringify(seen)).toEqual({ update: true, insert: true, delete: true, definer: true });
    expect(await stored(id), 'the Grant is as it was').toEqual(before);
  });

  it("the Grant's own tools still write it: revoking it through grants.revoke ends it", async () => {
    const id = await capped();
    ok(await rest(h, 'Sam').call('grants.revoke', { id }), 'Sam revoking his Grant');
    const after = await stored(id);
    expect(after?.deleted === true || /revoked/i.test(JSON.stringify(after?.data)), `the Grant is revoked: ${JSON.stringify(after)}`).toBe(true);
  });
});
