// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TenantAccessError } from '@mados/db';
import { newId, type TenantContext } from '@mados/shared';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { attackHooks, bootWithAttackTools, callDb, resetHooks } from './attack-tools.ts';
import { noTenantLeftOnPool } from './attack-checks.ts';

const hooks = attackHooks();
let h: Harness;
let birch: { note: string; entry: string; event: string };
let juniper: { note: string; event: string };

async function added(session: ReturnType<Harness['as']>, body: string): Promise<{ note: string; entry: string; event: string }> {
  const outcome = await session.driver('rest').call('notes.add', { body });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  const note = (outcome.data as { id: string }).id;
  const { rows } = await h.pools.admin.query<{ entry: string; event: string }>(
    `SELECT l.entry_id AS entry, o.event_id AS event FROM activity_log_lines l JOIN outbox_events o ON o.activity_id = l.entry_id
     WHERE l.record_id = $1`,
    [note],
  );
  const row = rows[0];
  if (!row) throw new Error('no entry for the note');
  return { note, ...row };
}

beforeAll(async () => {
  h = await bootWithAttackTools(hooks);
  birch = await added(h.as('Lee', { subAccount: 'Birch' }), 'Birch only');
  const j = await added(h.as('Owner of Juniper', { subAccount: 'Juniper' }), 'Juniper only');
  juniper = { note: j.note, event: j.event };
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  resetHooks(hooks);
});

const ids = (name: string) => h.world.subAccount(name).id;

async function asApp<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: h.database.app });
  await client.connect();
  try {
    await client.query('BEGIN');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

async function claimTenant(client: pg.ClientBase, account: string, sub: string): Promise<void> {
  await client.query(
    `SELECT set_config('tenancy.account_id', $1, true), set_config('tenancy.sub_account_id', $2, true),
       set_config('tenancy.sub_account_ids', $3, true)`,
    [account, sub, `{${sub}}`],
  );
}

describe('row-level security and the tenant of a transaction', () => {
  it(
    "regression: the app role can rewrite the tenancy.* settings that row-level security trusts, so a handler in Acme reads Birch's notes",
    async () => {
      hooks.peek = async (context) => {
        const db = callDb(context);
        await db.query(`SELECT set_config('tenancy.sub_account_ids', $1, true)`, [`{${ids('Birch')}}`]);
        const { rows } = await db.query<{ body: string }>('SELECT body FROM notes WHERE id = $1', [birch.note]);
        return { result: rows.map((row) => row.body) };
      };
      const outcome = await h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest').call('attack.peek', {});
      expect(outcome).not.toMatchObject({ ok: true, data: { result: ['Birch only'] } });
      expect(outcome).toMatchObject({ ok: false });
    },
  );

  it(
    'regression: with no tenant entered, the app role sets tenancy.account_id itself, but neither a forged Activity log entry nor events for another Account get in',
    async () => {
      const juniperAccount = h.world.account('Juniper').id;
      await asApp(async (client) => {
        await claimTenant(client, juniperAccount, ids('Juniper'));
        const entry = newId();
        await client.query('SAVEPOINT forged_entry');
        await expect(
          client.query(
            `INSERT INTO activity_log (account_id, sub_account_id, id, principal_kind, principal_id, action, action_class)
             VALUES ($1, $2, $3, 'system', 'forged', 'forged.action', 'irreversible')`,
            [juniperAccount, ids('Juniper'), entry],
          ),
        ).rejects.toThrow();
        await client.query('ROLLBACK TO SAVEPOINT forged_entry');
        const events = [{ event_id: newId(), sub_account_id: ids('Juniper'), kind: 'business', event_type: 'forged', schema_version: 1, data: {} }];
        await expect(client.query('SELECT outbox_append_events($1::uuid, $2::jsonb)', [entry, JSON.stringify(events)])).rejects.toThrow();
      });
    },
  );

  it('regression: with a forged tenant, outbox_record_receipt marks another Account’s event applied, so its consumer would skip it', async () => {
    await asApp(async (client) => {
      await claimTenant(client, h.world.account('Juniper').id, ids('Juniper'));
      await expect(client.query(`SELECT outbox_record_receipt('search', $1::uuid)`, [juniper.event])).rejects.toThrow();
    });
  });

  it(
    'regression: outbox_append_events attaches events to an Activity log entry of an earlier transaction in another Sub-account, so they have no entry of their own',
    async () => {
      hooks.peek = async (context) => {
        const events = [{ event_id: newId(), sub_account_id: context.tenant.subAccountId, kind: 'business', event_type: 'orphan', schema_version: 1, data: {} }];
        const { rows } = await callDb(context).query<{ n: number }>('SELECT outbox_append_events($1::uuid, $2::jsonb) AS n', [
          birch.entry,
          JSON.stringify(events),
        ]);
        return { result: rows[0]?.n ?? null };
      };
      const outcome = await h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest').call('attack.peek', {});
      expect(outcome).toMatchObject({ ok: false });
    },
  );

  it('refuses both writers on the app role with no tenant entered', async () => {
    await asApp(async (client) => {
      await client.query('SAVEPOINT a');
      await expect(client.query(`SELECT outbox_append_events($1::uuid, '[]'::jsonb)`, [birch.entry])).rejects.toThrow(/inside a tenant transaction/);
      await client.query('ROLLBACK TO SAVEPOINT a');
      await expect(client.query(`SELECT outbox_record_receipt('search', $1::uuid)`, [birch.event])).rejects.toThrow(/inside a tenant transaction/);
    });
  });

  it('refuses receipts and events outside the entered tenant, and the outbox tables themselves', async () => {
    const owner = await h.tenant('Owner of Harbor', 'Acme');
    const attempts: Record<string, (client: pg.PoolClient) => Promise<unknown>> = {
      'a receipt for another Account’s event': (c) => c.query(`SELECT outbox_record_receipt('search', $1::uuid)`, [juniper.event]),
      'a receipt for another Sub-account’s event': (c) => c.query(`SELECT outbox_record_receipt('search', $1::uuid)`, [birch.event]),
      'an event in another Sub-account': (c) =>
        c.query('SELECT outbox_append_events($1::uuid, $2::jsonb)', [
          birch.entry,
          JSON.stringify([{ event_id: newId(), sub_account_id: ids('Birch'), kind: 'business', event_type: 'x', schema_version: 1, data: {} }]),
        ]),
      'reading outbox_events': (c) => c.query('SELECT * FROM outbox_events LIMIT 1'),
      'writing outbox_receipts': (c) => c.query(`INSERT INTO outbox_receipts (consumer, event_id, account_id) VALUES ('x', $1, $2)`, [newId(), owner.accountId]),
      'deleting an Activity log entry': (c) => c.query('DELETE FROM activity_log WHERE id = $1', [birch.entry]),
    };
    for (const [what, attempt] of Object.entries(attempts)) {
      await expect(h.db.withTenantClient(owner, attempt), what).rejects.toThrow();
    }
  });

  it('keeps Account scope to the User’s reach, and refuses it to a principal acting for no User', async () => {
    const lee = await h.tenant('Lee', null);
    const seen = await h.db.withTenantClient(lee, async (c) => (await c.query<{ sub: string }>('SELECT DISTINCT sub_account_id AS sub FROM notes')).rows);
    expect(seen.map((row) => row.sub)).toEqual([ids('Birch')]);
    const noUser: TenantContext = { accountId: lee.accountId, subAccountId: null, principal: { kind: 'routine', id: 'some-routine' }, permissionVersion: 1 };
    await expect(h.db.withTenantClient(noUser, () => Promise.resolve(1))).rejects.toBeInstanceOf(TenantAccessError);
    const outcome = await h.runtime.run('notes.add', { body: 'x' }, {
      tenant: { ...noUser, subAccountId: ids('Acme'), principal: { kind: 'connected-assistant', id: 'no-user' } },
      surface: 'mcp',
    });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('refuses a session whose User lost their reach or was deactivated, and writes nothing', async () => {
    const sam = h.as('Sam', { subAccount: 'Acme' });
    const samId = h.world.user('Sam').id;
    const before = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE principal_id = $1', [samId]);
    await h.pools.admin.query('DELETE FROM user_reach WHERE user_id = $1 AND sub_account_id = $2', [samId, ids('Acme')]);
    try {
      for (const driver of sam.drivers) {
        const outcome = await driver.call('notes.add', { body: 'after losing reach' });
        expect(outcome.ok, driver.surface).toBe(false);
        if (!outcome.ok) expect(['not_found', 'forbidden', 'unauthenticated']).toContain(outcome.error.code);
      }
    } finally {
      await h.pools.admin.query('INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3)', [ids('Acme'), h.world.user('Sam').accountId, samId]);
    }
    await h.pools.admin.query('UPDATE users SET deactivated_at = now() WHERE id = $1', [samId]);
    try {
      for (const driver of sam.drivers) expect((await driver.call('notes.add', { body: 'after deactivation' })).ok, driver.surface).toBe(false);
    } finally {
      await h.pools.admin.query('UPDATE users SET deactivated_at = NULL WHERE id = $1', [samId]);
    }
    const after = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE principal_id = $1', [samId]);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  it('leaves no tenant on a pooled connection after a call', async () => {
    await noTenantLeftOnPool(h);
  });
});
