// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { connectNumber } from './attack-conversations.ts';
import { asRole, bootRecords, code, field, ok, rest, OWNER, STAFF_ACTIONS } from './attack-records.ts';

let h: Harness;
let w: { harbor: string; juniper: string; acme: string; birch: string; cedar: string; kim: string; sam: string };
let a: Record<'a1' | 'a2' | 'a3' | 'a4' | 'a5' | 'a6', string>;

const ASSIGNED = { rights: { contacts: STAFF_ACTIONS, companies: STAFF_ACTIONS }, onlyAssigned: true } as const;

beforeAll(async () => {
  h = await bootRecords();
  w = {
    harbor: h.world.account('Harbor').id,
    juniper: h.world.account('Juniper').id,
    acme: h.world.subAccount('Acme').id,
    birch: h.world.subAccount('Birch').id,
    cedar: h.world.subAccount('Cedar').id,
    kim: h.world.user('Kim').id,
    sam: h.world.user('Sam').id,
  };
  const owner = rest(h);
  ok(await owner.call('companies.create', { name: 'Northwind Corp', domain: 'northwind-corp.example' }), 'a Company of nobody');
  ok(await owner.call('companies.create', { name: 'Kestrel Corp', domain: 'kestrel-corp.example', ownerId: w.kim }), "Kim's Company");
  const contact = async (name: string, city: string, extra: Record<string, unknown> = {}) =>
    ok<{ id: string }>(await owner.call('contacts.create', { firstName: name, email: `${name.toLowerCase()}-${newId()}@example.com`, city, ...extra }), `adding ${name}`).id;
  a = {
    a1: await contact('Mira', 'Lyon', { ownerId: w.kim }),
    a2: await contact('Miranda', 'Paris', { ownerId: w.kim }),
    a3: await contact('Mirabel', 'Lyon'),
    a4: await contact('Mireille', 'Lyon'),
    a5: await contact('Miriam', 'Lyon'),
    a6: await contact('Mirko', 'Paris'),
  };
  ok(await owner.call('records.followers.add', { recordId: a.a3, userIds: [w.kim] }), 'Kim follows a3');
  ok(await owner.call('companies.contacts.link', { contactIds: [a.a1], domain: 'kestrel-corp.example' }), "a1 at Kim's Company");
  ok(await owner.call('companies.contacts.link', { contactIds: [a.a4, a.a5, a.a6], domain: 'northwind-corp.example' }), 'a4 to a6 at Northwind');
  const trashed = await contact('Mirela', 'Lyon');
  ok(await owner.call('contacts.delete', { id: trashed }), 'one of nobody in the trash');
  for (const [who, sub] of [[OWNER, 'Birch'], [OWNER, 'Cedar'], ['Owner of Juniper', 'Juniper']] as const) {
    const d = rest(h, who, sub);
    for (const name of ['Mira', 'Mirabel', 'Miriam']) ok(await d.call('contacts.create', { firstName: name, email: `${sub.toLowerCase()}-${newId()}@example.com`, city: 'Lyon' }), `a Contact in ${sub}`);
    ok(await d.call('companies.create', { name: `${sub} Corp` }), `a Company in ${sub}`);
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

class Rollback extends Error {
  readonly value: unknown;
  constructor(value: unknown) {
    super('rolled back on purpose');
    this.value = value;
  }
}

async function acmeKey(): Promise<TenantContext> {
  const made = ok<{ id: string }>(await rest(h, 'Acme Admin').call('keys.create', { name: `counts ${newId().slice(-6)}`, kind: 'scoped', rights: { contacts: ['view'] } }), 'a key for Acme');
  return { ...(await h.tenant(OWNER, 'Acme')), principal: { kind: 'app', id: made.id } };
}

async function inTenant<T>(tenant: TenantContext, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  try {
    await h.db.withTenantClient(tenant, async (c) => {
      throw new Rollback(await fn(c));
    });
  } catch (error) {
    if (error instanceof Rollback) return error.value as T;
    throw error;
  }
  throw new Error('the tenant transaction was not rolled back');
}

async function attempt(c: pg.ClientBase, text: string, values: unknown[] = []): Promise<{ allowed: boolean; rows: number }> {
  await c.query('SAVEPOINT attempt');
  try {
    const result = await c.query(text, values);
    await c.query('RELEASE SAVEPOINT attempt');
    return { allowed: true, rows: result.rowCount ?? 0 };
  } catch {
    await c.query('ROLLBACK TO SAVEPOINT attempt');
    return { allowed: false, rows: 0 };
  }
}

async function heldCounts(subAccountId: string): Promise<{ kinds: Record<string, number>; rows: number }> {
  const { rows } = await h.pools.admin.query<{ kind: string; n: string; rows: string }>(
    'SELECT kind, sum(live) AS n, count(*) AS rows FROM record_counts WHERE sub_account_id = $1 GROUP BY kind ORDER BY kind',
    [subAccountId],
  );
  return { kinds: Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)])), rows: rows.reduce((n, r) => n + Number(r.rows), 0) };
}

async function liveContacts(subAccountId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM records WHERE sub_account_id = $1 AND kind = 'contact' AND deleted_at IS NULL`, [subAccountId]);
  return Number(rows[0]?.n ?? 0);
}

interface Listed {
  contacts: { id: string }[];
  count: number;
  cursor: string | null;
}

async function listed(d: Driver, input: Record<string, unknown>, limit = 500): Promise<{ count: number; ids: string[]; counts: number[] }> {
  const ids: string[] = [];
  const counts: number[] = [];
  let cursor: string | null = null;
  do {
    const page: Listed = ok<Listed>(await d.call('contacts.list', { ...input, limit, ...(cursor === null ? {} : { cursor }) }), `listing ${JSON.stringify(input)}`);
    counts.push(page.count);
    ids.push(...page.contacts.map((c) => c.id));
    cursor = page.cursor;
  } while (cursor !== null && counts.length < 50);
  return { count: counts[0] ?? -1, ids, counts };
}

describe('record_counts as the app role (db migrations 0017, 0022 and 0029)', () => {
  it('lets the app role only read record_counts: only the count triggers write it', async () => {
    const { rows } = await h.pools.admin.query<{ privilege: string; held: boolean }>(
      `SELECT p AS privilege, has_table_privilege('mados_app', 'public.record_counts', p) AS held
       FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.privilege, r.held]))).toEqual({ SELECT: true, INSERT: false, UPDATE: false, DELETE: false, TRUNCATE: false });
    const own = await inTenant(await h.tenant('Sam', 'Acme'), (c) => attempt(c, `INSERT INTO record_counts (sub_account_id, account_id, kind, live) VALUES ($1, $2, 'contact', 1000)`, [w.acme, w.harbor]));
    expect(own, 'adding to its own counts').toEqual({ allowed: false, rows: 0 });
  });

  it("lets a session in one Sub-account read only its own counts, and add, remove or fold none of another's", async () => {
    await h.pools.admin.query(`INSERT INTO record_counts (sub_account_id, account_id, kind, live) SELECT $1, $2, 'contact', 0 FROM generate_series(1, 40)`, [w.birch, w.harbor]);
    const birch = await heldCounts(w.birch);
    const juniper = await heldCounts(h.world.subAccount('Juniper').id);
    const seen = await inTenant(await h.tenant('Sam', 'Acme'), async (c) => {
      const places = (await c.query<{ sub: string }>('SELECT DISTINCT sub_account_id AS sub FROM record_counts')).rows.map((r) => r.sub);
      const delta = `INSERT INTO record_counts (sub_account_id, account_id, kind, live) VALUES ($1, $2, 'contact', 1000)`;
      return {
        places,
        'add to Birch': await attempt(c, delta, [w.birch, w.harbor]),
        'add to Juniper': await attempt(c, delta, [h.world.subAccount('Juniper').id, w.juniper]),
        'add to Birch under Juniper': await attempt(c, delta, [w.birch, w.juniper]),
        'remove Birch': await attempt(c, 'DELETE FROM record_counts WHERE sub_account_id = $1', [w.birch]),
        'remove Juniper': await attempt(c, 'DELETE FROM record_counts WHERE account_id = $1', [w.juniper]),
        'change any': await attempt(c, 'UPDATE record_counts SET live = 0'),
        'fold Birch': await attempt(c, `SELECT tenancy.fold_record_counts($1, $2, 'contact')`, [w.birch, w.harbor]),
      };
    });
    expect(seen).toEqual({
      places: [w.acme],
      'add to Birch': { allowed: false, rows: 0 },
      'add to Juniper': { allowed: false, rows: 0 },
      'add to Birch under Juniper': { allowed: false, rows: 0 },
      'remove Birch': { allowed: false, rows: 0 },
      'remove Juniper': { allowed: false, rows: 0 },
      'change any': { allowed: false, rows: 0 },
      'fold Birch': { allowed: true, rows: 1 },
    });
    await h.db.withTenantClient(await h.tenant('Sam', 'Acme'), (c) => c.query(`SELECT tenancy.fold_record_counts($1, $2, 'contact')`, [w.birch, w.harbor]));
    expect(await heldCounts(w.birch), "Birch's counts and their rows").toEqual(birch);
    expect(await heldCounts(h.world.subAccount('Juniper').id), "Juniper's counts").toEqual(juniper);
  });

  it('keeps Account scope to the Sub-accounts the User reaches, and another Account to its own', async () => {
    const lee = await inTenant(await h.tenant('Lee', null), async (c) => (await c.query<{ sub: string }>('SELECT DISTINCT sub_account_id AS sub FROM record_counts ORDER BY 1')).rows.map((r) => r.sub));
    expect(lee.sort()).toEqual([w.birch, w.cedar].sort());
    const juniper = await inTenant(await h.tenant('Owner of Juniper', null), async (c) => (await c.query<{ account: string }>('SELECT DISTINCT account_id AS account FROM record_counts')).rows.map((r) => r.account));
    expect(juniper).toEqual([w.juniper]);
  });

  it('gives a key acting for no User in Acme only Acme’s counts', async () => {
    const places = await inTenant(await acmeKey(), async (c) => (await c.query<{ sub: string }>('SELECT DISTINCT sub_account_id AS sub FROM record_counts')).rows.map((r) => r.sub));
    expect(places).toEqual([w.acme]);
  });

  it('reads no counts and folds none with no tenant entered', async () => {
    const before = await heldCounts(w.birch);
    const client = new pg.Client({ connectionString: h.database.app });
    await client.connect();
    try {
      await client.query('BEGIN');
      expect((await client.query<{ n: string }>('SELECT count(*) AS n FROM record_counts')).rows[0]?.n).toBe('0');
      await client.query(`SELECT tenancy.fold_record_counts($1, $2, 'contact')`, [w.birch, w.harbor]);
      expect((await attempt(client, `INSERT INTO record_counts (sub_account_id, account_id, kind, live) VALUES ($1, $2, 'contact', 5)`, [w.birch, w.harbor])).allowed).toBe(false);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
    expect(await heldCounts(w.birch)).toEqual(before);
  });

  it("moves only the writer's own Sub-account's counts, through adds, the trash and restores", async () => {
    const others = await Promise.all([w.birch, w.cedar, h.world.subAccount('Juniper').id].map(heldCounts));
    const owner = rest(h);
    const before = (await heldCounts(w.acme)).kinds['contact'] ?? 0;
    const made = ok<{ id: string }>(await owner.call('contacts.create', { firstName: 'Counted', email: `counted-${newId()}@example.com` }), 'adding one');
    expect((await heldCounts(w.acme)).kinds['contact']).toBe(before + 1);
    ok(await owner.call('contacts.delete', { id: made.id }), 'trashing it');
    expect((await heldCounts(w.acme)).kinds['contact']).toBe(before);
    ok(await owner.call('contacts.restore', { id: made.id }), 'restoring it');
    expect((await heldCounts(w.acme)).kinds['contact']).toBe(before + 1);
    expect((await heldCounts(w.acme)).kinds['contact'], 'the held count is the live count').toBe(await liveContacts(w.acme));
    expect(await Promise.all([w.birch, w.cedar, h.world.subAccount('Juniper').id].map(heldCounts)), 'the other places').toEqual(others);
  });
});

describe('list counts through the API', () => {
  it('counts for Acme’s staff and a key acting for no User exactly Acme’s live Contacts, whatever Birch and Juniper hold', async () => {
    const live = await liveContacts(w.acme);
    expect((await listed(rest(h), {})).count, 'the Owner').toBe(live);
    expect((await listed(rest(h, 'Sam'), {})).count, 'Sam').toBe(live);
    const key = ok<{ key: { id: string }; secret: string }>(await rest(h, 'Acme Admin').call('keys.create', { name: `count ${newId().slice(-6)}`, kind: 'scoped', rights: { contacts: ['view'] } }), 'a scoped key');
    expect((await listed(h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest'), {})).count, 'a key acting for no User').toBe(live);
    expect((await listed(rest(h, 'Lee', 'Birch'), {})).count, 'Lee in Birch').toBe(await liveContacts(w.birch));
  });

  it('counts for an "assigned to me only" User only the Records they own or follow, in every way a count is made', async () => {
    const lists: Record<string, Record<string, unknown>> = {
      'the whole list': {},
      'a filter on a typed field': { filter: { field: 'city', op: 'is', value: 'Lyon' } },
      '"contains", counted with its first page': { filter: { field: 'firstName', op: 'contains', value: 'ir' } },
      'a linked Company condition': { filter: { all: [{ field: 'firstName', op: 'contains', value: 'ir' }, { field: 'linked.company.name', op: 'contains', value: 'Corp' }] } },
      'the trash': { trash: true },
    };
    const kimSees: Record<string, string[]> = {
      'the whole list': [a.a1, a.a2, a.a3],
      'a filter on a typed field': [a.a1, a.a3],
      '"contains", counted with its first page': [a.a1, a.a2, a.a3],
      'a linked Company condition': [a.a1],
      'the trash': [],
    };
    const got = await asRole(h, 'Kim', ASSIGNED, async () => {
      const out: Record<string, { count: number; ids: string[]; later: number[] }> = {};
      for (const [name, input] of Object.entries(lists)) {
        const whole = await listed(rest(h, 'Kim'), input);
        const paged = await listed(rest(h, 'Kim'), input, 1);
        out[name] = { count: whole.count, ids: [...whole.ids].sort(), later: [...new Set(paged.counts)] };
      }
      const companies = ok<{ count: number; companies: { id: string }[] }>(await rest(h, 'Kim').call('companies.list', {}), 'her Companies');
      return { lists: out, companies: { count: companies.count, rows: companies.companies.length } };
    });
    expect(got).toEqual({
      lists: Object.fromEntries(Object.entries(kimSees).map(([name, ids]) => [name, { count: ids.length, ids: [...ids].sort(), later: ids.length ? [ids.length] : [0] }])),
      companies: { count: 1, rows: 1 },
    });
  });

  it("finds through the search box's start-of-word path of a large Sub-account no hidden field's value and no Record the User may not see", async () => {
    const secret = await field(h, { name: `Private code ${newId().slice(-6)}`, type: 'text' });
    ok(await rest(h).call('contacts.create', { firstName: 'Bettina', email: `bettina-${newId()}@example.com`, fields: { [secret.key]: 'quokkafizzlewort' } }), 'a Contact whose hidden field holds quokkafizzlewort');
    const named = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Quokkafinch', email: `qf-${newId()}@example.com` }), 'a Contact named Quokkafinch').id;
    const hits = async (d: Driver, q: string) => {
      const outcome = await d.call('search.query', { q });
      return outcome.ok ? (outcome.data as { hits: { id: string }[] }).hits.map((hit) => hit.id).sort() : code(outcome);
    };
    await h.pools.admin.query(`INSERT INTO record_counts (sub_account_id, account_id, kind, live) VALUES ($1, $2, 'contact', 20000)`, [w.acme, w.harbor]);
    try {
      let owners = await hits(rest(h), 'quokkafi');
      for (const end = Date.now() + 15_000; owners.length !== 2 && Date.now() < end; owners = await hits(rest(h), 'quokkafi')) await new Promise((resolve) => setTimeout(resolve, 250));
      expect(owners.length, 'the Owner finds both').toBe(2);
      expect(await hits(rest(h), 'okkafinch'), 'the start-of-word path: the middle of a name finds nothing').toEqual([]);
      const hidden = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS }, hiddenFields: [secret.key] }, async () => ({
        start: await hits(rest(h, 'Kim'), 'quokkafi'),
        whole: await hits(rest(h, 'Kim'), 'quokkafizzlewort'),
      }));
      expect(hidden, 'Kim, with the field hidden').toEqual({ start: [named], whole: [] });
      expect(await asRole(h, 'Kim', ASSIGNED, () => hits(rest(h, 'Kim'), 'quokkafi')), 'Kim, assigned to her only').toEqual([]);
      expect(await hits(rest(h, 'Lee', 'Birch'), 'quokkafi'), 'Lee in Birch').toEqual([]);
    } finally {
      await h.pools.admin.query(`INSERT INTO record_counts (sub_account_id, account_id, kind, live) VALUES ($1, $2, 'contact', -20000)`, [w.acme, w.harbor]);
    }
  });
});

describe('every app policy after tenancy.hoist_policy_calls (db migration 0017)', () => {
  it("shows no session another Account's rows in any table, nor another Sub-account's (but the Account-wide reach table)", async () => {
    const { rows: tables } = await h.pools.admin.query<{ schema: string; name: string; sub: boolean; birch: boolean }>(
      `SELECT n.nspname AS schema, c.relname AS name,
         EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'sub_account_id' AND NOT a.attisdropped) AS sub, false AS birch
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity AND has_table_privilege('mados_app', c.oid, 'SELECT')
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped)
       ORDER BY 1, 2`,
    );
    let filled = 0;
    for (const t of tables.filter((t) => t.sub)) {
      const n = await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM ${t.schema}.${t.name} WHERE sub_account_id = ANY ($1::uuid[])`, [[w.birch, h.world.subAccount('Juniper').id]]);
      if (Number(n.rows[0]?.n) > 0) filled++;
    }
    expect(tables.length, 'tables under row-level security').toBeGreaterThan(150);
    expect(filled, 'tables holding rows of Birch or Juniper').toBeGreaterThan(10);
    const ACCOUNT_WIDE = new Set(['public.user_reach']);
    const sessions: [string, TenantContext, string[]][] = [
      ['Sam in Acme', await h.tenant('Sam', 'Acme'), [w.acme]],
      ['a key acting for no User in Acme', await acmeKey(), [w.acme]],
      ['the Owner of Juniper', await h.tenant('Owner of Juniper', 'Juniper'), [h.world.subAccount('Juniper').id]],
      ['Lee at Account scope', await h.tenant('Lee', null), [w.birch, w.cedar]],
      ['the Owner of Harbor at Account scope', await h.tenant(OWNER, null), [w.acme, w.birch, w.cedar]],
    ];
    const leaks: string[] = [];
    for (const [who, tenant, reach] of sessions) {
      await inTenant(tenant, async (c) => {
        for (const t of tables) {
          const relation = `${t.schema}.${t.name}`;
          const subs = t.sub && !ACCOUNT_WIDE.has(relation) ? ', count(*) FILTER (WHERE sub_account_id IS NOT NULL AND NOT (sub_account_id = ANY ($2::uuid[]))) AS other_sub' : ', 0 AS other_sub';
          await c.query('SAVEPOINT sweep');
          try {
            const { rows } = await c.query<{ other_account: string; other_sub: string }>(
              `SELECT count(*) FILTER (WHERE account_id IS DISTINCT FROM $1) AS other_account${subs} FROM ${relation}`,
              [tenant.accountId, reach],
            );
            const row = rows[0];
            if (Number(row?.other_account) > 0 || Number(row?.other_sub) > 0) leaks.push(`${who}: ${relation} ${JSON.stringify(row)}`);
            await c.query('RELEASE SAVEPOINT sweep');
          } catch {
            await c.query('ROLLBACK TO SAVEPOINT sweep');
          }
        }
      });
    }
    expect(leaks).toEqual([]);
  });
});

describe('Sending businesses (consent migration 0010)', () => {
  it("regression: Sam's session in Acme neither reads nor renames Birch's Sending business, and reads Acme's own", async () => {
    for (const [sub, name] of [
      [w.acme, 'Acme Inc'],
      [w.birch, 'Birch Bakery'],
    ] as const) {
      await h.pools.admin.query('INSERT INTO sending_businesses (account_id, id, home_sub_account_id, name) VALUES ($1, $2, $2, $3) ON CONFLICT DO NOTHING', [w.harbor, sub, name]);
    }
    const seen = await inTenant(await h.tenant('Sam', 'Acme'), async (c) => {
      const read = await c.query<{ id: string }>('SELECT id FROM sending_businesses WHERE id = ANY ($1::uuid[])', [[w.acme, w.birch]]);
      const renamed = await attempt(c, "UPDATE sending_businesses SET name = 'Taken over' WHERE id = $1", [w.birch]);
      return { read: read.rows.map((r) => r.id), renamedRows: renamed.rows };
    });
    expect(seen).toEqual({ read: [w.acme], renamedRows: 0 });
  });
});

describe('internal texts to Users (notifications.send with sms)', () => {
  const PHONE = '+12025550143';
  let text: string;

  beforeAll(async () => {
    ok(await rest(h, 'Sam').call('users.update', { phone: PHONE }), 'Sam keeps his phone in his profile');
    await connectNumber(h, 'Acme');
    const sent = ok<{ notifications: { id: string; sms?: { status: string } | null }[] }>(
      await rest(h).call('notifications.send', { userIds: [w.sam], kind: 'workflow', title: 'A lead is waiting', body: 'Call Ada back today.', sms: true }),
      'texting Sam',
    );
    const found = await h.pools.admin.query<{ id: string }>(`SELECT id FROM platform_objects WHERE kind = 'notification-text' AND data->>'notificationId' = $1`, [sent.notifications[0]?.id]);
    text = found.rows[0]?.id ?? '';
    if (!text) throw new Error(`notifications.send made no text: ${JSON.stringify(sent)}`);
  });

  it('texts only Users who work in the Sub-account, and gives no one outside the dispatcher the text', async () => {
    const before = Number((await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM platform_objects WHERE kind = 'notification-text'`)).rows[0]?.n);
    for (const who of ['Lee', 'Owner of Juniper']) {
      const outcome = await rest(h).call('notifications.send', { userIds: [h.world.user(who).id], kind: 'workflow', title: 'x', body: 'y', sms: true });
      expect(code(outcome), `texting ${who} from Acme`).toBe('invalid_input');
    }
    expect(Number((await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM platform_objects WHERE kind = 'notification-text'`)).rows[0]?.n)).toBe(before);
    for (const [who, d] of [
      ['the Owner', rest(h)],
      ['Sam himself', rest(h, 'Sam')],
      ["Sam's assistant", h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp')],
    ] as const) {
      const prepared = await d.call('notifications.dispatch.prepare', { id: text });
      expect(prepared.ok, `${who} preparing the text`).toBe(false);
      expect(JSON.stringify(prepared), `${who} learns no phone`).not.toContain(PHONE.slice(2));
    }
    const birch = await inTenant(await h.tenant(OWNER, 'Birch'), async (c) => (await c.query(`SELECT 1 FROM platform_objects WHERE id = $1`, [text])).rowCount);
    expect(birch, 'a session in Birch reads the text').toBe(0);
  });

  it('shows Sam’s phone to no one who does not manage staff, on users.get', async () => {
    const shown = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS, settings: ['view', 'manage-settings'] } }, async () =>
      ok<{ phone: string | null }>(await rest(h, 'Kim').call('users.get', { id: w.sam }), 'Kim reading Sam').phone,
    );
    expect(shown).toBeNull();
  });

  it(
    "regression: a User's phone, shown only to them and to those who manage staff, is read from the Activity log by anyone who reads the whole log: notifications.send's text line holds it in `to` and users.update's profile line in `phone`",
    async () => {
      const lines = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS, settings: ['view', 'manage-settings'] } }, async () => {
        const log = ok<{ entries: { action: string; lines: { recordKind: string; after: unknown }[] }[] }>(await rest(h, 'Kim').call('activity-log.list', { limit: 100 }), 'Kim reading the log');
        return log.entries.flatMap((e) => e.lines.filter((l) => JSON.stringify(l).includes(PHONE)).map((l) => `${e.action} ${l.recordKind}`));
      });
      expect(lines, "lines holding Sam's phone").toEqual([]);
    },
  );
});
