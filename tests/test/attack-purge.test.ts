// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, ok, rest, OWNER, STAFF_ACTIONS } from './attack-records.ts';

const DAY = 86_400_000;
const JUNIPER_OWNER = 'Owner of Juniper';

const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);

async function trashed(h: Harness, place: string, who = OWNER): Promise<string> {
  const made = ok<{ id: string }>(await rest(h, who, place).call('contacts.create', { firstName: 'Trashed', email: `trashed-${newId()}@example.com` }), `a Contact in ${place}`);
  ok(await rest(h, who, place).call('contacts.delete', { id: made.id }), 'putting it in the trash');
  return made.id;
}

async function stillThere(h: Harness, id: string): Promise<boolean> {
  return ((await h.pools.admin.query('SELECT 1 FROM records WHERE id = $1', [id])).rowCount ?? 0) > 0;
}

async function asTenant(h: Harness, tenant: TenantContext, text: string, values: unknown[] = []): Promise<string> {
  try {
    await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query(text, values));
    return 'ok';
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

const due = (type: string, data: Record<string, unknown>) => ({ eventId: newId(), type, recordKind: null, recordId: null, data, activityId: null, occurredAt: new Date().toISOString() });

describe('the purges, the tools that run them and a closed Account', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootRecords({ engine: true });
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });

  it("refuses both purges, their helpers and the keep list to a tool's transaction, as a User or the Account's Owner", async () => {
    const victim = await trashed(h, 'Acme');
    const sam = await h.tenant('Sam', 'Acme');
    const owner = await h.tenant(OWNER, null);
    const tries: Record<string, [TenantContext, string, unknown[]]> = {
      "purge_trash in Sam's call": [sam, `SELECT tenancy.purge_trash('2100-01-01', 1000)`, []],
      "purge_closed_account in Sam's call": [sam, 'SELECT tenancy.purge_closed_account(1000)', []],
      "purge_closed_account in the Owner's call at Account scope": [owner, 'SELECT tenancy.purge_closed_account(1000)', []],
      purge_records: [sam, 'SELECT tenancy.purge_records($1, $2, ARRAY[$3]::uuid[])', [sam.subAccountId, sam.accountId, victim]],
      purge_referrers: [sam, `SELECT tenancy.purge_referrers('public.records'::regclass, $1, $2, ARRAY[$3]::uuid[], 1)`, [sam.subAccountId, sam.accountId, victim]],
      purge_plan: [sam, 'SELECT * FROM tenancy.purge_plan()', []],
      'reading the keep list': [owner, 'SELECT * FROM tenancy.purge_keeps', []],
      'adding to the keep list': [owner, `INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES ('public.records', 'true', 'mine')`, []],
    };
    const outcomes: Record<string, boolean> = {};
    for (const [what, [tenant, text, values]] of Object.entries(tries)) outcomes[what] = (await asTenant(h, tenant, text, values)).startsWith('refused');
    expect(outcomes).toEqual(Object.fromEntries(Object.keys(tries).map((what) => [what, true])));
    expect(await stillThere(h, victim)).toBe(true);
  });

  it('refuses the Account purge for an open Account, even to the platform at its scope', async () => {
    const platform: TenantContext = { accountId: h.world.account('Harbor').id, subAccountId: null, principal: { kind: 'system', id: 'due-events' }, permissionVersion: 1 };
    expect(await asTenant(h, platform, 'SELECT tenancy.purge_closed_account(1000)')).toMatch(/refused: .* is not closed/);
  });

  it('refuses the tools that purge to everyone but the platform, on every surface', async () => {
    const key = ok<{ key: { id: string }; secret: string }>(
      await rest(h, OWNER, null).call('keys.create', { name: `purger ${newId().slice(-6)}`, kind: 'scoped', rights: { contacts: ['view', 'delete'], account: ['view', 'manage-settings'] } }),
      'an Account-level key',
    );
    const trash = due('records.trash-purge', { before: '2100-01-01T00:00:00.000Z' });
    const final = due('accounts.close-final', { purgeAt: '2100-01-01T00:00:00.000Z' });
    const callers: [string, Driver, Driver][] = [
      ['the Owner over REST', rest(h, OWNER, 'Acme'), rest(h, OWNER, null)],
      ['the Owner over the CLI', h.as(OWNER, { subAccount: 'Acme' }).driver('cli'), h.as(OWNER, { subAccount: null }).driver('cli')],
      ["the Owner's assistant", h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp'), h.assistant(OWNER, { subAccount: null }).driver('mcp')],
      ['a key', h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest'), h.app({ id: key.key.id, secret: key.secret }, { subAccount: null, brand: 'Harbor Digital' }).driver('rest')],
    ];
    const victim = await trashed(h, 'Acme');
    for (const [who, inAcme, atAccount] of callers) {
      expect(say(await inAcme.call('records.trash.purge', trash)), `${who}: records.trash.purge`).not.toBe('ok');
      expect(say(await atAccount.call('accounts.close.final', final)), `${who}: accounts.close.final`).not.toBe('ok');
    }
    expect(await stillThere(h, victim)).toBe(true);
  });

  it("shows a User's phone in the Account's whole log to those who manage staff, and to no one else", async () => {
    ok(await rest(h, 'Sam', 'Acme').call('users.update', { phone: '+12025550177' }), 'Sam sets his phone');
    const holdsPhone = async (who: string) => {
      const log = ok<{ entries: { lines: unknown[] }[] }>(await rest(h, who, null).call('activity-log.list', { wholeAccount: true, limit: 200 }), `${who} reading the whole log`);
      return JSON.stringify(log.entries).includes('2025550177');
    };
    expect(await holdsPhone(OWNER), 'the Owner').toBe(true);
    expect(await holdsPhone('Admin of Harbor'), "Harbor's Admin").toBe(true);
    const settingsOnly = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS, settings: ['view', 'manage-settings'] } }, () => holdsPhone('Kim'));
    expect(settingsOnly, 'Kim, with manage-settings in Settings and no right in Users').toBe(false);
  });

  it("keeps a closed Account to its Owner, who only reopens it, exports its data and reads its billing and Wallet: its Admin, a key acting for no User and its Sub-account's staff are refused", async () => {
    const key = ok<{ key: { id: string }; secret: string }>(
      await rest(h, JUNIPER_OWNER, null).call('keys.create', { name: `juniper ${newId().slice(-6)}`, kind: 'scoped', rights: { contacts: ['view'], clients: ['view'] } }),
      "Juniper's Account-level key",
    );
    ok(await rest(h, JUNIPER_OWNER, null).call('accounts.close', { confirmName: 'Juniper' }), 'Juniper closes');
    try {
      const outcomes = {
        "the Sub-account's Admin": say(await rest(h, 'Juniper Admin', 'Juniper').call('contacts.list', {})),
        "the Sub-account's User": say(await rest(h, 'Juniper User', 'Juniper').call('contacts.list', {})),
        'the key at Account scope': say(await h.app({ id: key.key.id, secret: key.secret }, { subAccount: null, brand: 'Juniper' }).driver('rest').call('clients.list', {})),
        'the key in the Sub-account': say(await h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Juniper' }).driver('rest').call('contacts.list', {})),
        "the Owner reading billing": say(await rest(h, JUNIPER_OWNER, null).call('billing.get', {})),
        "the Owner reading the Wallet": say(await rest(h, JUNIPER_OWNER, null).call('wallet.get', {})),
        "the Owner exporting its data": say(await rest(h, JUNIPER_OWNER, null).call('data-exports.start', {})),
      };
      expect(outcomes).toEqual({
        "the Sub-account's Admin": 'forbidden',
        "the Sub-account's User": 'forbidden',
        'the key at Account scope': 'forbidden',
        'the key in the Sub-account': 'forbidden',
        "the Owner reading billing": 'ok',
        "the Owner reading the Wallet": 'ok',
        "the Owner exporting its data": 'ok',
      });
    } finally {
      ok(await rest(h, JUNIPER_OWNER, null).call('accounts.reopen', {}), 'Juniper reopens');
      ok(await rest(h, JUNIPER_OWNER, null).call('clients.resume', { id: h.world.subAccount('Juniper').id }), 'and resumes its Sub-account');
    }
  });

  it(
    "regression: a tool's transaction schedules the platform's purges early: any place may hand any tool a due event with its own data, so a User empties their Sub-account's trash at once and an Account's Owner makes a close final the day it closes",
    async () => {
      const victim = await trashed(h, 'Acme');
      const sam = await h.tenant('Sam', 'Acme');
      expect(
        await asTenant(h, sam, `SELECT engine.schedule_event($1, 'records.trash-purge', NULL, NULL, $2::jsonb, now(), 'records.trash.purge')`, [
          `records.trash-purge:attack-${newId()}`,
          JSON.stringify({ before: '2100-01-01T00:00:00.000Z' }),
        ]),
        "scheduling from Sam's transaction",
      ).toBe('ok');
      ok(await rest(h, 'Juniper Admin', 'Juniper').call('contacts.create', { firstName: 'Kept', email: `kept-${newId()}@example.com` }), 'a Contact of Juniper');
      const closed = ok<{ purgeAt: string }>(await rest(h, JUNIPER_OWNER, null).call('accounts.close', { confirmName: 'Juniper' }), 'Juniper closes');
      const juniper = h.world.account('Juniper').id;
      const before = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM records WHERE account_id = $1', [juniper])).rows[0]?.n);
      expect(
        await asTenant(h, await h.tenant(JUNIPER_OWNER, null), `SELECT engine.schedule_event($1, 'accounts.close-final', NULL, NULL, $2::jsonb, now(), 'accounts.close.final')`, [
          `account-close-final:${juniper}`,
          JSON.stringify({ purgeAt: closed.purgeAt }),
        ]),
        "scheduling from the Owner's transaction",
      ).toBe('ok');
      await h.clock.advance(5_000);
      const after = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM records WHERE account_id = $1', [juniper])).rows[0]?.n);
      expect({ 'the trashed Contact': await stillThere(h, victim), "Juniper's Records": after }).toEqual({ 'the trashed Contact': true, "Juniper's Records": before });
    },
  );
});

describe("a closed Account's final purge", () => {
  let h: Harness;
  const NIGHTLY = ['retention.run', 'activity-log.purge', 'conversations.retention.purge', 'email.retention.purge', 'phone.retention.purge', 'workflows.history.purge'];
  async function rowsOf(accountId: string, options: { nightly?: boolean } = {}): Promise<Map<string, number>> {
    const { rows: tables } = await h.pools.admin.query<{ rel: string }>(
      `SELECT n.nspname || '.' || c.relname AS rel FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped)
       ORDER BY 1`,
    );
    const out = new Map<string, number>();
    for (const t of tables) {
      const nightly = options.nightly === false && t.rel === 'public.tool_operations';
      const n = Number(
        (
          await h.pools.admin.query<{ n: string }>(
            `SELECT count(*) AS n FROM ${t.rel} WHERE account_id = $1${nightly ? " AND NOT (principal_kind = 'system' AND tool = ANY ($2::text[]))" : ''}`,
            nightly ? [accountId, NIGHTLY] : [accountId],
          )
        ).rows[0]?.n,
      );
      if (n > 0) out.set(t.rel, n);
    }
    return out;
  }
  let juniper: string;
  let harborBefore: Map<string, number>;
  let left: Map<string, number>;
  const EMAIL = `gone-${newId()}@example.com`;

  beforeAll(async () => {
    h = await bootRecords({ engine: true });
    juniper = h.world.account('Juniper').id;
    const staff = rest(h, 'Juniper Admin', 'Juniper');
    const contact = ok<{ id: string }>(await staff.call('contacts.create', { firstName: 'Gone', email: EMAIL, phone: '+12025550188' }), 'a Contact of Juniper');
    ok(await staff.call('records.notes.create', { recordIds: [contact.id], body: 'A private note about Gone' }), 'a note');
    ok(await staff.call('companies.create', { name: 'Gone Corp' }), 'a Company');
    ok(await staff.call('tasks.create', { title: 'Call Gone' }), 'a Task');
    ok(await staff.call('tags.create', { name: 'gone-tag' }), 'a tag');
    ok(await rest(h, JUNIPER_OWNER, null).call('keys.create', { name: 'gone key', kind: 'master' }), 'a key');
    ok(await rest(h, OWNER, 'Acme').call('contacts.create', { firstName: 'Stays', email: `stays-${newId()}@example.com` }), "a Contact of Harbor's");
    harborBefore = await rowsOf(h.world.account('Harbor').id, { nightly: false });
    ok(await rest(h, JUNIPER_OWNER, null).call('accounts.close', { confirmName: 'Juniper' }), 'Juniper closes');
    await h.clock.advance(31 * DAY);
    for (let i = 0; i < 3; i++) await h.clock.advance(60_000);
    left = await rowsOf(juniper);
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });

  it("takes no row of any other Account's", async () => {
    expect(await rowsOf(h.world.account('Harbor').id, { nightly: false })).toEqual(harborBefore);
  });

  it('leaves only the tables the law and the Owner’s sign-in keep: none of its Records, people but its Owner, settings or files', async () => {
    const KEPT = /^(public\.(account_state|account_user_roles|users|brands|activity_log|outbox_events|outbox_receipts|tool_operations|consent_entries|consent_confirmations|email_suppressions)|identity\.(subjects|clients|hosts)|billing\.invoices|payments\.(invoices|payments|refunds|account_sales)|wallet\..+)$/;
    expect([...left.keys()].filter((t) => !KEPT.test(t)), 'tables still holding its rows').toEqual([]);
    const people = await h.pools.admin.query<{ name: string }>('SELECT name FROM users WHERE account_id = $1 ORDER BY name', [juniper]);
    expect(people.rows.map((r) => r.name), 'its people').toEqual([JUNIPER_OWNER]);
    const log = await h.pools.admin.query<{ action: string }>('SELECT action FROM activity_log WHERE account_id = $1', [juniper]);
    expect(log.rows.map((r) => r.action).filter((a) => a !== 'accounts.close.final'), 'its Activity log').toEqual([]);
  });

  it(
    "regression: a final close leaves the Account's operations with their answers: its Contacts' names, emails and phones and its notes stay in tool_operations",
    async () => {
      const { rows } = await h.pools.admin.query<{ tool: string; result: unknown }>('SELECT tool, result FROM tool_operations WHERE account_id = $1', [juniper]);
      const holding = rows.filter((r) => /gone|2025550188/i.test(JSON.stringify(r.result))).map((r) => r.tool).sort();
      expect(holding, "operations whose answers hold Juniper's data").toEqual([]);
    },
  );
});

describe("undo in a closed Account (its Owner keeps activity-log.undo, held to what the writing tool needs)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootRecords({ engine: true });
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });

  const entryOf = async (action: string) =>
    (await h.pools.admin.query<{ id: string }>('SELECT id FROM activity_log WHERE account_id = $1 AND action = $2 ORDER BY at DESC, id DESC LIMIT 1', [h.world.account('Juniper').id, action]))
      .rows[0]?.id ?? '';
  const cityOf = async (id: string) => (await h.pools.admin.query<{ city: string | null }>('SELECT city FROM contacts WHERE id = $1', [id])).rows[0]?.city ?? null;

  it("refuses the Owner of a closed Account an undo of a change whose tool they may not call there, and an undo of a request for approval", async () => {
    const contact = ok<{ id: string }>(await rest(h, 'Juniper Admin', 'Juniper').call('contacts.create', { firstName: 'Undone', email: `undone-${newId()}@example.com` }), 'a Contact');
    ok(await rest(h, 'Juniper Admin', 'Juniper').call('contacts.update', { id: contact.id, city: 'Lyon' }), 'its city set');
    const asked = await h.assistant(JUNIPER_OWNER, { subAccount: null }).driver('mcp').call('accounts.close', { confirmName: 'Juniper' });
    expect(say(asked), 'the assistant asks to close').toBe('approval_required');
    const update = await entryOf('contacts.update');
    const request = await entryOf('approvals.request');
    ok(await rest(h, JUNIPER_OWNER, null).call('accounts.close', { confirmName: 'Juniper' }), 'Juniper closes');
    try {
      expect({
        'the update, in Juniper': say(await rest(h, JUNIPER_OWNER, 'Juniper').call('activity-log.undo', { entryId: update })),
        'the request for approval': say(await rest(h, JUNIPER_OWNER, null).call('activity-log.undo', { entryId: request })),
      }).toEqual({ 'the update, in Juniper': 'forbidden', 'the request for approval': 'invalid_input' });
      expect(await cityOf(contact.id)).toBe('Lyon');
    } finally {
      ok(await rest(h, JUNIPER_OWNER, null).call('accounts.reopen', {}), 'Juniper reopens');
      ok(await rest(h, JUNIPER_OWNER, null).call('clients.resume', { id: h.world.subAccount('Juniper').id }), 'and resumes its Sub-account');
    }
  });

  it(
    "regression: in a closed Account its Owner changes Records by undoing an undo: an undo's own entry is held only to activity-log.undo, which they keep there",
    async () => {
      const contact = ok<{ id: string }>(await rest(h, 'Juniper Admin', 'Juniper').call('contacts.create', { firstName: 'Redone', email: `redone-${newId()}@example.com` }), 'a Contact');
      ok(await rest(h, 'Juniper Admin', 'Juniper').call('contacts.update', { id: contact.id, city: 'Lyon' }), 'its city set');
      ok(await rest(h, JUNIPER_OWNER, 'Juniper').call('activity-log.undo', { entryId: await entryOf('contacts.update') }), 'the Owner undoes it');
      const undo = await entryOf('activity-log.undo');
      ok(await rest(h, JUNIPER_OWNER, null).call('accounts.close', { confirmName: 'Juniper' }), 'Juniper closes');
      try {
        const outcome = say(await rest(h, JUNIPER_OWNER, 'Juniper').call('activity-log.undo', { entryId: undo }));
        expect({ 'undoing the undo': outcome, city: await cityOf(contact.id) }).toEqual({ 'undoing the undo': 'forbidden', city: null });
      } finally {
        ok(await rest(h, JUNIPER_OWNER, null).call('accounts.reopen', {}), 'Juniper reopens');
        ok(await rest(h, JUNIPER_OWNER, null).call('clients.resume', { id: h.world.subAccount('Juniper').id }), 'and resumes its Sub-account');
      }
    },
  );
});

describe("the purge of trashed Sub-accounts (db 0040, engine 0012)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootRecords({ engine: true });
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });
  const live = async (place: string) =>
    Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM records WHERE sub_account_id = $1', [h.world.subAccount(place).id])).rows[0]?.n);

  it("refuses the Sub-account purge to a tenant's transaction, and lets no tenant take its due event's key", async () => {
    const owner = await h.tenant(OWNER, null);
    expect(await asTenant(h, owner, 'SELECT tenancy.purge_deleted_sub_accounts(100)')).toMatch(/^refused/);
    await asTenant(h, owner, `SELECT engine.schedule_event('clients.trash-purge', 'clients.trash-purge', NULL, NULL, '{}'::jsonb, 'infinity', 'brands.email-domain-check')`);
    const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM engine.scheduled_event WHERE key = 'clients.trash-purge' AND tool IS DISTINCT FROM 'clients.trash.purge'`);
    expect(rows[0]?.n).toBe('0');
  });

  it(
    "refuses a Sub-account's own transaction dating its deletion 40 days back, so the platform purges nothing of it",
    async () => {
      ok(await rest(h, OWNER, 'Acme').call('contacts.create', { firstName: 'Kept', email: `kept-${newId()}@example.com` }), 'a Contact of Acme');
      const before = await live('Acme');
      await asTenant(h, await h.tenant('Acme Admin', 'Acme'), `UPDATE sub_accounts SET deleted_at = now() - interval '40 days' WHERE id = $1`, [h.world.subAccount('Acme').id]);
      await h.pools.admin.query('SELECT engine.raise_platform_due(100)');
      await h.clock.advance(5_000);
      await h.clock.advance(5_000);
      const { rows } = await h.pools.admin.query<{ deleted: boolean; purged: boolean }>('SELECT deleted_at IS NOT NULL AS deleted, purged_at IS NOT NULL AS purged FROM sub_accounts WHERE id = $1', [h.world.subAccount('Acme').id]);
      expect({ ...(rows[0] ?? { deleted: null, purged: null }), records: await live('Acme') }).toEqual({ deleted: false, purged: false, records: before });
    },
  );
});
