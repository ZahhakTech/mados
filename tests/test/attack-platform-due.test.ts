// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, type AnyTool } from '@mados/tools';
import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { FILE_SECRET, ok, rest, OWNER } from './attack-records.ts';

const emit: AnyTool = defineTool({
  name: 'attack.emit',
  title: 'Emit',
  description: 'Emits the business event its input names.',
  input: z.object({ type: z.string(), data: z.record(z.string(), z.unknown()), accountLevel: z.boolean() }),
  output: z.object({ done: z.boolean() }),
  scope: 'either',
  caps: {},
  spends: false,
  principals: ['user'],
  sensitive: false,
  consent: false,
  exposure: 'all',
  copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
  tables: ['notes'],
  actionClass: 'irreversible',
  undo: { none: 'A test hook.' },
  permission: { module: 'contacts', action: 'view' },
  examples: [{ type: 'attack.emitted', data: {}, accountLevel: false }],
  handler: (input, context) => {
    context.activity.event({ type: input.type, schemaVersion: 1, data: input.data as never, ...(input.accountLevel ? { subAccountId: null } : {}) });
    return Promise.resolve({ done: true });
  },
});

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true, tools: (deps) => [...defaultTools(deps), emit], records: { fileSecret: FILE_SECRET } });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function inTenant(tenant: TenantContext, text: string, values: unknown[] = []): Promise<Record<string, unknown>[] | 'refused'> {
  try {
    return (await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query<Record<string, unknown>>(text, values))).rows;
  } catch {
    return 'refused';
  }
}

async function trashedAgo(place: string, daysAgo: number): Promise<string> {
  const made = ok<{ id: string }>(await rest(h, OWNER, place).call('contacts.create', { firstName: 'Old', email: `old-${newId()}@example.com` }), 'a Contact');
  ok(await rest(h, OWNER, place).call('contacts.delete', { id: made.id }), 'to the trash');
  await h.pools.admin.query(`UPDATE records SET deleted_at = now() - make_interval(days => $2) WHERE id = $1`, [made.id, daysAgo]);
  return made.id;
}

describe("the platform's due work", () => {
  it("lets no tenant transaction schedule the platform's purges, and keeps both purges to the database's own clock", async () => {
    const sam = await h.tenant('Sam', 'Acme');
    const schedule = `SELECT engine.schedule_event($1, $2, NULL, NULL, $3::jsonb, now(), $4)`;
    await inTenant(sam, schedule, [`attack-${newId()}`, 'records.trash-purge', JSON.stringify({ before: '2100-01-01T00:00:00.000Z' }), 'records.trash.purge']);
    await inTenant(await h.tenant(OWNER, null), schedule, [`attack-${newId()}`, 'accounts.close-final', JSON.stringify({}), 'accounts.close.final']);
    const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM engine.scheduled_event WHERE key LIKE 'attack-%'`);
    expect(rows[0]?.n, 'due events naming a platform tool').toBe('0');
    const fresh = await trashedAgo('Birch', 0);
    const platform: TenantContext = { accountId: h.world.account('Harbor').id, subAccountId: h.world.subAccount('Birch').id, principal: { kind: 'system', id: 'attack' }, permissionVersion: 1 };
    expect(await inTenant(platform, `SELECT tenancy.purge_trash('2100-01-01', 100) AS ids`), 'a purge told a time far ahead').toEqual([{ ids: [] }]);
    expect(((await h.pools.admin.query('SELECT 1 FROM records WHERE id = $1', [fresh])).rowCount ?? 0) > 0, 'what went to the trash today stays').toBe(true);
  });

  it("lets no tenant take a platform key or cancel a platform event, and the platform takes back a key something else holds (engine 0010)", async () => {
    const acme = h.world.subAccount('Acme').id;
    const sam = await h.tenant('Sam', 'Acme');
    await inTenant(sam, `SELECT engine.schedule_event('records.trash-purge', 'records.trash-purge', NULL, NULL, '{}'::jsonb, 'infinity', 'brands.email-domain-check')`);
    await trashedAgo('Acme', 40);
    await h.pools.admin.query(
      `INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool) VALUES ($1, $2, 'records.trash-purge', 'squat', '{}', 'infinity', NULL)
       ON CONFLICT (sub_account_id, account_id, key) DO UPDATE SET type = 'squat', tool = NULL, run_at = 'infinity'`,
      [acme, h.world.account('Harbor').id],
    );
    await h.pools.admin.query('SELECT engine.raise_platform_due(100)');
    const raised = async () =>
      (await h.pools.admin.query<{ tool: string | null }>(`SELECT tool FROM engine.scheduled_event WHERE sub_account_id = $1 AND key = 'records.trash-purge'`, [acme])).rows.map((r) => r.tool);
    expect(await raised(), "Acme's trash purge, raised over the held key").toEqual(['records.trash.purge']);
    expect(await inTenant(sam, `SELECT engine.cancel_events('records.trash-purge') AS n`), 'Sam cancelling it').toEqual([{ n: 0 }]);
    expect(await raised(), 'still due').toEqual(['records.trash.purge']);
  });

  it("closes an Account at the database's own time, whatever time the call gives", async () => {
    const juniper = h.world.account('Juniper').id;
    try {
      await inTenant(await h.tenant('Owner of Juniper', null), `SELECT account_set_closed('2000-01-01')`);
      const { rows } = await h.pools.admin.query<{ recent: boolean }>(`SELECT closed_at > now() - interval '1 minute' AS recent FROM accounts WHERE id = $1`, [juniper]);
      expect(rows[0]?.recent).toBe(true);
    } finally {
      await h.pools.admin.query('UPDATE accounts SET closed_at = NULL WHERE id = $1', [juniper]);
    }
  });

  it(
    "regression: a tenant's transaction keeps the platform's purges from ever being raised: it takes their due events' keys (records.trash-purge in its Sub-account, accounts.close-final at its Account) with a time that never comes",
    async () => {
      const acme = h.world.subAccount('Acme').id;
      const juniper = h.world.account('Juniper').id;
      await inTenant(await h.tenant('Sam', 'Acme'), `SELECT engine.schedule_event('records.trash-purge', 'records.trash-purge', NULL, NULL, '{}'::jsonb, 'infinity', NULL)`);
      await inTenant(await h.tenant('Owner of Juniper', null), `SELECT engine.schedule_event('accounts.close-final', 'accounts.close-final', NULL, NULL, '{}'::jsonb, 'infinity', 'brands.email-domain-check')`);
      await trashedAgo('Acme', 40);
      await h.pools.admin.query(`UPDATE accounts SET closed_at = now() - interval '40 days' WHERE id = $1`, [juniper]);
      try {
        await h.pools.admin.query('SELECT engine.raise_platform_due(100)');
        const { rows } = await h.pools.admin.query<{ place: string; tool: string | null }>(
          `SELECT coalesce(sub_account_id::text, account_id::text) AS place, tool FROM engine.scheduled_event
           WHERE (sub_account_id = $1 AND key = 'records.trash-purge') OR (account_id = $2 AND sub_account_id IS NULL AND key = 'accounts.close-final')
           ORDER BY 1`,
          [acme, juniper],
        );
        expect(Object.fromEntries(rows.map((r) => [r.place === acme ? 'Acme' : 'Juniper', r.tool]))).toEqual({ Acme: 'records.trash.purge', Juniper: 'accounts.close.final' });
      } finally {
        await h.pools.admin.query('UPDATE accounts SET closed_at = NULL WHERE id = $1', [juniper]);
      }
    },
  );
});

describe('what a Sub-account writes and reads at Account level (outbox 0012)', () => {
  it("lets a Sub-account read lines of no Sub-account only on its own entries, and lists to Lee only the Sub-accounts he reaches", async () => {
    ok(await rest(h, 'Sam', 'Acme').call('users.update', { phone: '+12025550161' }), "Sam's phone, an Account-level object changed from Acme");
    const birch = h.world.subAccount('Birch').id;
    const seen = await inTenant(
      await h.tenant('Lee', 'Birch'),
      `SELECT count(*)::int AS n FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
       WHERE l.sub_account_id IS NULL AND e.sub_account_id IS DISTINCT FROM $1`,
      [birch],
    );
    expect(seen, "Account-level lines of others' entries, from Birch").toEqual([{ n: 0 }]);
    const listed = ok<{ clients: { name: string }[] }>(await rest(h, 'Lee', null).call('clients.list', {}), "Lee's client list");
    expect(listed.clients.map((c) => c.name).sort()).toEqual(['Birch', 'Cedar']);
  });

  it(
    "regression: a Sub-account's call writes events of no Sub-account, so it resolves the Account's own Needs attention items and raises new ones there",
    async () => {
      const harbor = h.world.account('Harbor').id;
      const KEY = `payments:payment:p-${newId().slice(-6)}`;
      ok(
        await rest(h, OWNER, null).call('attack.emit', { type: 'attack.raised', data: { attention: { key: KEY, kind: 'payments', title: 'A payment failed' } }, accountLevel: true }),
        'the Account-level item',
      );
      await h.clock.advance(1_000);
      ok(await rest(h, 'Sam', 'Acme').call('attack.emit', { type: 'attack.resolved', data: { attentionResolved: KEY }, accountLevel: true }), 'Sam, from Acme, resolving it');
      ok(
        await rest(h, 'Sam', 'Acme').call('attack.emit', { type: 'attack.raised', data: { attention: { key: `spoof-${newId().slice(-6)}`, kind: 'payments', title: 'Your card was declined' } }, accountLevel: true }),
        'Sam, from Acme, raising one',
      );
      await h.clock.advance(1_000);
      const { rows } = await h.pools.admin.query<{ title: string }>(`SELECT data->>'title' AS title FROM platform_attention WHERE account_id = $1 AND sub_account_id IS NULL ORDER BY 1`, [harbor]);
      expect(rows.map((r) => r.title)).toEqual(['A payment failed']);
    },
  );
});

describe('tenancy.refresh_statistics (db 0035)', () => {
  it('analyzes only the tenant tables, needs a tenant, and shows no table statistics under row-level security', async () => {
    const sam = await h.tenant('Sam', 'Acme');
    const refused = {
      'a catalog table': await inTenant(sam, `SELECT tenancy.refresh_statistics(ARRAY['pg_authid'])`),
      'a table of another schema': await inTenant(sam, `SELECT tenancy.refresh_statistics(ARRAY['tenancy.app_access'])`),
      'an injected name': await inTenant(sam, `SELECT tenancy.refresh_statistics(ARRAY['contacts; DROP TABLE notes'])`),
    };
    expect(refused).toEqual({ 'a catalog table': 'refused', 'a table of another schema': 'refused', 'an injected name': 'refused' });
    for (const i of [1, 2]) ok(await rest(h, OWNER, 'Birch').call('contacts.create', { firstName: 'Statsname', email: `stats-${i}-${newId()}@example.com` }), "a Contact of Birch's");
    expect(await inTenant(sam, `SELECT tenancy.refresh_statistics(ARRAY['contacts'])`)).not.toBe('refused');
    expect(await inTenant(sam, `SELECT attname FROM pg_stats WHERE schemaname = 'public' AND tablename = 'contacts'`), "the Contacts' column statistics, from Acme").toEqual([]);
  });
});
