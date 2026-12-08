// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomUUID } from 'node:crypto';
import { newId } from '@mados/shared';
import type { RoleAction } from '@mados/tools';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { buy, established, topUp } from './attack-phone.ts';
import { asRole, bootRecords, loggedBy, ok } from './attack-records.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';
const HARBOR_DIGITAL = 'Harbor Digital';
const FAKE_SECRET = 'whsec_fake_provider_for_tests_only';
const HOUR = 3_600_000;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const SEEDED = {
  Acme: { delivered: 310, failed: 0, optOuts: 1 },
  Birch: { delivered: 410, failed: 10, optOuts: 2 },
  Cedar: { delivered: 205, failed: 0, optOuts: 1 },
} as const;

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
  await topUp(await established(h));
  ok(await rest(KESTREL).call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }), "topping up Kestrel's Wallet");
  for (const [name, s] of Object.entries(SEEDED)) {
    await texts(sub(name), s.delivered, s.failed);
    await optOuts(sub(name), s.optOuts);
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Texts {
  sent: number;
  delivered: number;
  failed: number;
  deliveryRate: number | null;
  errorRate: number | null;
  optOuts: number;
  optOutRate: number | null;
}
interface Issue {
  kind: string;
  level: string;
  detail: string;
  fixUrl: string;
}
interface Row {
  subAccount: { id: string; name: string };
  activeNumbers: number;
  a2p: string;
  lookups: boolean;
  recording: 'all' | 'some' | 'none' | null;
  rebilling: { texts: boolean; calls: boolean; numbers: boolean } | null;
  texts: Texts | null;
  calls: { ended: number; answered: number; completionRate: number | null };
  portsInProgress: number;
  issues: Issue[];
}
interface Overview {
  subAccounts: number;
  activeNumbers: number;
  texts: { sent: number; delivered: number; failed: number; deliveryRate: number | null } | null;
  portsInProgress: number;
  issues: (Issue & { subAccount: { id: string; name: string } })[];
}
interface Warnings {
  errorRate: { warning: number; restriction: number };
  optOutRate: { warning: number; restriction: number };
  recipients: string[];
  requesterId: string | null;
}
interface Exported {
  fileName: string;
  csv: string;
  count: number;
}

const sub = (name: string): string => h.world.subAccount(name).id;
const user = (name: string): string => h.world.user(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const why = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 400)}` : `${outcome.error.code}: ${outcome.error.message}`);
const tag = (): string => newId().slice(-6);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ids = (rows: readonly Row[]): string[] => rows.map((r) => r.subAccount.id);

async function inside(subAccountId: string, who = OWNER): Promise<Driver> {
  return (await h.signedIn(h.world.user(who).email, { subAccountId })).driver('rest');
}

async function accountOf(subAccountId: string): Promise<string> {
  const found = (await h.pools.admin.query<{ account_id: string }>('SELECT account_id::text FROM sub_accounts WHERE id = $1', [subAccountId])).rows[0];
  if (!found) throw new Error(`no Sub-account ${subAccountId}`);
  return found.account_id;
}

async function texts(subAccountId: string, delivered: number, failed = 0, who = OWNER): Promise<void> {
  const d = await inside(subAccountId, who);
  const contact = ok<{ id: string }>(await d.call('contacts.create', { firstName: 'Maya', lastName: `Okafor ${tag()}` }), 'a Contact to text');
  const accountId = await accountOf(subAccountId);
  const conversation = randomUUID();
  await h.pools.admin.query("INSERT INTO conversations (sub_account_id, account_id, id, contact_id, channel) VALUES ($1, $2, $3, $4, 'sms')", [subAccountId, accountId, conversation, contact.id]);
  for (const [status, n] of [
    ['delivered', delivered],
    ['failed', failed],
  ] as const) {
    if (n === 0) continue;
    await h.pools.admin.query(
      `INSERT INTO messages (sub_account_id, account_id, id, conversation_id, contact_id, kind, direction, channel, body, status, at)
       SELECT $1, $2, gen_random_uuid(), $3, $4, 'message', 'outbound', 'sms', 'Your cleaning is tomorrow at 10:00. Reply STOP to opt out.', $5, now() - interval '1 minute'
         FROM generate_series(1, $6::int)`,
      [subAccountId, accountId, conversation, contact.id, status, n],
    );
  }
}

async function deliverFailed(subAccountId: string, n?: number): Promise<void> {
  await h.pools.admin.query(
    `UPDATE messages SET status = 'delivered' WHERE id IN (SELECT id FROM messages WHERE sub_account_id = $1 AND status = 'failed' AND direction = 'outbound' ORDER BY id LIMIT $2)`,
    [subAccountId, n ?? 1_000_000],
  );
}

let phones = 0;
async function optOuts(subAccountId: string, n: number, who = OWNER): Promise<void> {
  if (n === 0) return;
  const d = await inside(subAccountId, who);
  for (let i = 0; i < n; i++) {
    const phone = `+1202555${String(100 + (phones++ % 100)).padStart(4, '0')}`;
    ok(await d.call('consent.withdraw', { destination: { phone }, kind: 'opt-out', channel: 'sms', method: 'keyword', words: 'STOP' }), `${phone} opting out`);
  }
}

async function newClient(name: string, who = OWNER, input: Record<string, unknown> = {}): Promise<string> {
  return ok<{ id: string }>(await rest(who).call('clients.create', { name, timeZone: 'America/Chicago', ...input }), `the Sub-account ${name}`).id;
}

async function listAll(d: Driver, input: Record<string, unknown> = {}, limit = 20): Promise<Row[]> {
  const out: Row[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const got: { rows: Row[]; count: number; cursor: string | null } = ok<{ rows: Row[]; count: number; cursor: string | null }>(await d.call('phone.clients.list', { ...input, limit, ...(cursor === null ? {} : { cursor }) }), 'the Sub-accounts table');
    out.push(...got.rows);
    cursor = got.cursor;
    if (cursor === null) break;
  }
  return out;
}

async function listed(d: Driver, input: Record<string, unknown> = {}): Promise<string[] | string> {
  const outcome = await d.call('phone.clients.list', { ...input, limit: 20 });
  if (!outcome.ok) return outcome.error.code;
  return listAll(d, input).then(ids);
}

const overview = async (d: Driver): Promise<Overview> => ok<Overview>(await d.call('phone.overview.get', {}), 'the overview');

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

type Definer = 'conversations_texting_stats' | 'consent_text_opt_outs';

async function definer(fn: Definer, who: string, place: string | null, subAccountIds: readonly string[]): Promise<Record<string, number> | string> {
  const column = fn === 'conversations_texting_stats' ? 'sent' : 'opt_outs';
  try {
    const rows = await h.db.withTenantClient(await h.tenant(who, place), async (c: pg.PoolClient) => (await c.query<{ id: string; n: number }>(`SELECT sub_account_id::text AS id, ${column} AS n FROM public.${fn}($1::uuid[], 30)`, [subAccountIds])).rows);
    return Object.fromEntries(rows.map((r) => [r.id, r.n]));
  } catch (error) {
    return `refused: ${(error as Error).message.slice(0, 160)}`;
  }
}

const entryOf = (outcome: Outcome, what: string): string => {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
};

async function key(input: Record<string, unknown>): Promise<Driver> {
  const out = ok<{ secret: string }>(await rest(OWNER).call('keys.create', { name: `Reporting export ${tag()}`, ...input }), 'creating a key');
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: h.world.brand(HARBOR_DIGITAL).host, subAccountId: null, token: () => Promise.resolve(out.secret) });
}

async function roleOf(name: string, rights: Record<string, readonly RoleAction[]>): Promise<string> {
  const role = await h.roles.create(await h.tenant(OWNER, null), { name: `${name} ${tag()}`, rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])) });
  if (!role.id) throw new Error('the Role has no id');
  return role.id;
}

const leeManages = <T>(fn: () => Promise<T>): Promise<T> => asRole(h, 'Lee', { rights: { phone: ['view', 'manage-settings', 'export'], clients: ['view'], contacts: ['view', 'edit'] } }, fn);

async function setReach(name: string, subAccountIds: string[]): Promise<void> {
  ok(await rest(OWNER).call('users.reach.set', { userId: user(name), reach: { subAccountIds } }), `${name}'s reach`);
}

async function storedSettings(subAccountId: string): Promise<Record<string, unknown> | null> {
  const { rows } = await h.pools.admin.query<{ data: Record<string, unknown> }>(
    "SELECT data FROM phone.objects WHERE sub_account_id = $1 AND kind = 'settings' AND key = 'settings' AND deleted_at IS NULL",
    [subAccountId],
  );
  return rows[0]?.data ?? null;
}

async function settled(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await h.engine?.settle();
    await sleep(200);
  }
}

async function lookupsIn(subAccountId: string, who = OWNER): Promise<boolean> {
  await settled();
  return ok<{ automaticLookups: boolean }>(await (await inside(subAccountId, who)).call('phone-settings.get', {}), 'its phone settings').automaticLookups;
}

async function createdEvents(subAccountId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'business' AND event_type = 'clients.created' AND data::text LIKE '%' || $1 || '%'",
    [subAccountId],
  );
  return rows[0]?.n ?? 0;
}

async function hourPasses(): Promise<void> {
  await h.clock.advance(HOUR + 60_000);
  await settled();
}

const mailsTo = (address: string) => h.fakes.email.sent.filter((m) => m.to.some((t) => t.toLowerCase() === address.toLowerCase()));
const mailsAbout = (address: string, name: string) => mailsTo(address).filter((m) => m.subject.startsWith(`${name}:`));
const said = (m: { subject: string; text?: string; html?: string; from: string; fromName?: string }) => `${m.from} ${m.fromName ?? ''} ${m.subject} ${m.text ?? ''} ${m.html ?? ''}`;

async function setWarnings(input: Record<string, unknown>, who = OWNER): Promise<Outcome> {
  return rest(who).call('phone.warnings.update', input);
}

async function clearRecipients(who = OWNER): Promise<void> {
  ok(await setWarnings({ recipients: [] }, who), 'clearing the warning addresses');
}

describe('reach in the table, the overview and the export', () => {
  it("each Account's Owner sees its own Sub-accounts and nothing of the other's, in the table, the overview and the export", async () => {
    const harbor = await listAll(rest(OWNER));
    expect(ids(harbor), "Harbor's table").toEqual(expect.arrayContaining([sub('Acme'), sub('Birch'), sub('Cedar')]));
    expect(ids(harbor), 'none of Kestrel or Juniper').not.toEqual(expect.arrayContaining([sub('Kestrel')]));
    expect(ids(harbor)).not.toContain(sub('Juniper'));
    for (const name of ['Acme', 'Birch', 'Cedar'] as const) {
      const row = harbor.find((r) => r.subAccount.id === sub(name));
      const s = SEEDED[name];
      expect([row?.texts?.sent, row?.texts?.failed, row?.texts?.optOuts], `${name}'s texts`).toEqual([s.delivered + s.failed, s.failed, s.optOuts]);
    }
    const kestrel = await listAll(rest(KESTREL));
    expect(ids(kestrel), "Kestrel's table").toContain(sub('Kestrel'));
    const told = JSON.stringify(kestrel) + JSON.stringify(await overview(rest(KESTREL))) + ok<Exported>(await rest(KESTREL).call('phone.clients.export', {}), "Kestrel's export").csv;
    for (const word of ['Acme', 'Birch', 'Cedar', sub('Acme'), sub('Birch'), sub('Cedar')]) expect(told, `Kestrel told of ${word}`).not.toContain(word);
    const ov = await overview(rest(OWNER));
    expect(ov.subAccounts, "the overview counts the table's rows").toBe(harbor.length);
    expect(ov.texts?.sent, "and sums the table's texts").toBe(harbor.reduce((n, r) => n + (r.texts?.sent ?? 0), 0));
  });

  it("Lee (Birch and Cedar) and Sam (Acme) see exactly their Sub-accounts, each with the Owner's figures, and no more in the overview's totals, its issues or the export", async () => {
    const owners = await listAll(rest(OWNER));
    for (const [who, reach] of [
      ['Lee', ['Birch', 'Cedar']],
      ['Sam', ['Acme']],
    ] as const) {
      const theirs = owners.filter((r) => reach.some((n) => sub(n) === r.subAccount.id));
      const rows = await listAll(rest(who));
      expect(ids(rows), `${who}'s table`).toEqual(ids(theirs));
      expect(
        rows.map((r) => r.texts),
        `${who}'s texts are the Owner's for them`,
      ).toEqual(theirs.map((r) => r.texts));
      const ov = await overview(rest(who));
      expect([ov.subAccounts, ov.texts?.sent, ov.texts?.failed], `${who}'s overview`).toEqual([
        theirs.length,
        theirs.reduce((n, r) => n + (r.texts?.sent ?? 0), 0),
        theirs.reduce((n, r) => n + (r.texts?.failed ?? 0), 0),
      ]);
      expect(
        ov.issues.filter((i) => !ids(theirs).includes(i.subAccount.id)).map((i) => i.subAccount.name),
        `${who}'s overview names no other Sub-account`,
      ).toEqual([]);
      const logged = await loggedBy(h, 'phone.clients.export', () => rest(who).call('phone.clients.export', {}));
      const file = ok<Exported>(logged.outcome, `${who}'s export`);
      const names = parseCsv(file.csv)
        .slice(1)
        .map((r) => r[0]);
      expect(names, `${who}'s export`).toEqual(theirs.map((r) => r.subAccount.name));
      expect((logged.lines[0]?.after as { ids?: string[] } | undefined)?.ids, `${who}'s export line`).toEqual(ids(theirs));
    }
  });

  it("a Sub-account's session is refused, and so is a Sub-account's own Admin at Account scope", async () => {
    for (const [what, d] of [
      ["the Owner's session in Acme", rest(OWNER, 'Acme')],
      ["Acme Admin's session in Acme", rest('Acme Admin', 'Acme')],
      ["the Owner's assistant signed in at Acme", h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp')],
    ] as const) {
      for (const tool of ['phone.clients.list', 'phone.overview.get', 'phone.clients.export', 'phone.warnings.get', 'phone.client-defaults.get']) {
        expect(code(await d.call(tool, {})), `${what}: ${tool}`).not.toBe('ok');
      }
    }
    let atAccount: string;
    try {
      atAccount = code(await rest('Acme Admin').call('phone.clients.list', {}));
    } catch (error) {
      atAccount = `no session: ${(error as Error).message.slice(0, 80)}`;
    }
    expect(atAccount, "Acme's Admin at Account scope").not.toBe('ok');
  });

  it('an assistant sees no more than its sponsor, and a key no more than its own rights and reach', async () => {
    const all = ids(await listAll(rest(OWNER)));
    expect(ids(await listAll(h.assistant(OWNER, { subAccount: null }).driver('mcp'))), "the Owner's assistant").toEqual(all);
    expect(ids(await listAll(h.assistant('Lee', { subAccount: null }).driver('mcp'))), "Lee's assistant").toEqual([sub('Birch'), sub('Cedar')].filter((id) => all.includes(id)));
    expect(await listed(await key({ kind: 'scoped', rights: { phone: ['view'] } })), "a key with view in Phone lists Harbor's").toEqual(all);
    const narrow = await listed(await key({ kind: 'scoped', rights: { phone: ['view'] }, subAccountIds: [sub('Acme')] }));
    expect(typeof narrow === 'string' ? narrow : narrow.filter((id) => id !== sub('Acme')), `a key for Acme alone (${String(narrow)})`).toEqual(typeof narrow === 'string' ? expect.stringMatching(/forbidden|not_found/) : []);
    expect(await listed(await key({ kind: 'scoped', rights: { contacts: ['view'] } })), 'a key with nothing in Phone').toBe('forbidden');
  });

  it('search, filters and the cursor: each filter keeps only what it names, every row once, and a malformed cursor is refused', async () => {
    const all = await listAll(rest(OWNER));
    expect(ids(await listAll(rest(OWNER), {}, 2)), 'pages of two walk the same rows').toEqual(ids(all));
    expect(ids(await listAll(rest(OWNER), { q: 'aCm' })), 'q, in any case').toEqual([sub('Acme')]);
    for (const [filter, keep] of [
      [{ issues: true }, (r: Row) => r.issues.length > 0],
      [{ issues: false }, (r: Row) => r.issues.length === 0],
      [{ a2p: 'none' }, (r: Row) => r.a2p === 'none'],
      [{ recording: 'none' }, (r: Row) => (r.recording ?? 'none') === 'none'],
      [{ lookups: true }, (r: Row) => r.lookups],
    ] as const) {
      expect(ids(await listAll(rest(OWNER), filter)), JSON.stringify(filter)).toEqual(ids(all.filter(keep)));
    }
    for (const cursor of ['-1', 'abc', '01', '2.5']) expect(code(await rest(OWNER).call('phone.clients.list', { cursor })), `cursor ${cursor}`).toBe('invalid_input');
    expect(code(await rest(OWNER).call('phone.clients.list', { limit: 201 })), 'a page of 201').toBe('invalid_input');
  });
});

describe('the two definers, called directly', () => {
  const harbor = () => [sub('Acme'), sub('Birch'), sub('Cedar')];
  const seeded = (fn: Definer, ...names: (keyof typeof SEEDED)[]) =>
    Object.fromEntries(names.map((n) => [sub(n), fn === 'conversations_texting_stats' ? SEEDED[n].delivered + SEEDED[n].failed : SEEDED[n].optOuts]));

  for (const fn of ['conversations_texting_stats', 'consent_text_opt_outs'] as const) {
    it(`${fn}: the Owner counts Harbor's, Lee only Birch's and Cedar's, Sam none of Birch's, and nothing for Kestrel, a Sub-account session or a Role without the phone reads`, async () => {
      expect(await definer(fn, OWNER, null, harbor()), "Harbor's Owner").toEqual(seeded(fn, 'Acme', 'Birch', 'Cedar'));
      expect(await definer(fn, 'Lee', null, harbor()), 'Lee, naming Acme too').toEqual(seeded(fn, 'Birch', 'Cedar'));
      expect(await definer(fn, 'Sam', null, [sub('Birch'), sub('Cedar')]), 'Sam, naming Birch and Cedar').toEqual({});
      expect(await definer(fn, KESTREL, null, harbor()), "Kestrel's Owner, naming Harbor's").toEqual({});
      expect(await definer(fn, OWNER, 'Acme', harbor()), "the Owner's session in Acme").toEqual({});
      expect(await definer(fn, 'Acme Admin', 'Acme', [sub('Acme')]), "Acme's Admin in Acme").toEqual({});
      const admin = await definer(fn, 'Acme Admin', null, [sub('Acme')]);
      expect(typeof admin === 'string' ? 'refused' : admin, "Acme's Admin at Account scope").toEqual(typeof admin === 'string' ? 'refused' : {});
      await asRole(h, 'Lee', { rights: { contacts: ['view'], conversations: ['view'] } }, async () => {
        expect(await definer(fn, 'Lee', null, harbor()), 'Lee on a Role with nothing in Phone').toEqual({});
      });
      expect(await definer(fn, OWNER, null, [newId(), sub('Kestrel')]), "ids naming nothing, and Kestrel's").toEqual({});
    });
  }

  it("Lee, whose Role in Birch holds nothing in Phone, still counts Birch's texts through the definer, though the table leaves Birch out", async () => {
    const lee = user('Lee');
    const nothingInPhone = await roleOf('Front desk without phone', { contacts: ['view'], conversations: ['view'] });
    await h.roles.assign(await h.tenant('Birch Admin', 'Birch'), lee, { roleId: nothingInPhone });
    try {
      expect(ids(await listAll(rest('Lee'))), "Lee's table").toEqual([sub('Cedar')]);
      expect(await definer('conversations_texting_stats', 'Lee', null, [sub('Birch')]), 'the definer').toEqual(seeded('conversations_texting_stats', 'Birch'));
    } finally {
      await h.roles.unassign(await h.tenant('Birch Admin', 'Birch'), lee);
    }
  });

  it("the counts are part of the phone reads only: Conversations' and Consent's tools are refused when called on their own", async () => {
    for (const tool of ['conversations.texting-stats.list', 'consent.text-opt-outs.list']) {
      const out = await rest(OWNER).call(tool, { subAccountIds: [sub('Acme')], days: 30 });
      expect(code(out), `${tool}: ${why(out)}`).not.toBe('ok');
    }
  });
});

describe('trash, a module switched off', () => {
  it('a Sub-account in the trash leaves the table, the overview and the export, cannot be switched, and comes back with its figures once restored', async () => {
    const name = `Larkspur Dental ${tag()}`;
    const id = await newClient(name);
    await texts(id, 120, 2);
    const before = await overview(rest(OWNER));
    const row = (await listAll(rest(OWNER), { q: name }))[0];
    expect(row?.texts?.sent).toBe(122);
    ok(await rest(OWNER).call('clients.delete', { id, confirmName: name }), 'trashing it');
    try {
      expect(ids(await listAll(rest(OWNER))), 'the table').not.toContain(id);
      const during = await overview(rest(OWNER));
      expect([during.subAccounts, during.texts?.sent], 'the overview').toEqual([before.subAccounts - 1, (before.texts?.sent ?? 0) - 122]);
      expect(ok<Exported>(await rest(OWNER).call('phone.clients.export', {}), 'the export').csv, 'the export').not.toContain(name);
      expect(code(await rest(OWNER).call('phone.clients.update', { clientId: id, lookups: false })), 'switching it').toBe('not_found');
    } finally {
      ok(await rest(OWNER).call('clients.restore', { id }), 'restoring it');
      await rest(OWNER).call('clients.resume', { id });
    }
    expect((await listAll(rest(OWNER), { q: name }))[0], 'restored, with its figures').toEqual(row);
  });

  it('the Owner calling a definer with a trashed Sub-account counts nothing for it, as every phone read leaves it out', async () => {
    const name = `Ashby Optics ${tag()}`;
    const id = await newClient(name);
    await texts(id, 64);
    ok(await rest(OWNER).call('clients.delete', { id, confirmName: name }), 'trashing it');
    try {
      expect(await definer('conversations_texting_stats', OWNER, null, [id]), 'the definer').toEqual({});
    } finally {
      ok(await rest(OWNER).call('clients.restore', { id }), 'restoring it');
      await rest(OWNER).call('clients.resume', { id });
    }
  });

  it("with Phone switched off in a Sub-account it leaves the table and cannot be switched from it; switched on, it is back", async () => {
    const name = `Harrow Vets ${tag()}`;
    const id = await newClient(name);
    await texts(id, 80);
    ok(await rest(OWNER).call('clients.features.set', { target: { subAccountId: id }, features: { phone: false } }), 'switching Phone off');
    try {
      expect(ids(await listAll(rest(OWNER))), 'the table').not.toContain(id);
      expect(code(await rest(OWNER).call('phone.clients.update', { clientId: id, lookups: false })), 'switching its lookups').toBe('not_found');
    } finally {
      ok(await rest(OWNER).call('clients.features.set', { target: { subAccountId: id }, features: { phone: true } }), 'switching Phone on');
    }
    expect((await listAll(rest(OWNER), { q: name }))[0]?.texts?.sent, 'back').toBe(80);
  });
});

describe('switching lookups and recording from the table', () => {
  let numbers: string[] = [];
  beforeAll(async () => {
    numbers = [(await buy(h, 'Acme')).id, (await buy(h, 'Acme')).id];
  }, 5 * 60_000);

  const acmeNow = async () => {
    const d = rest(OWNER, 'Acme');
    const lookups = ok<{ automaticLookups: boolean }>(await d.call('phone-settings.get', {}), "Acme's settings").automaticLookups;
    const listedNumbers = ok<{ numbers: { id: string; recording: { record: boolean } }[] }>(await d.call('phone-numbers.list', {}), "Acme's numbers").numbers;
    return { lookups, recording: numbers.map((id) => listedNumbers.find((n) => n.id === id)?.recording.record) };
  };

  it("the Owner switches Acme's lookups off and both numbers' recording on in one call: one entry, as asked inside Acme; asked again nothing is written; one undo puts all back", async () => {
    expect(await acmeNow()).toEqual({ lookups: true, recording: [false, false] });
    const first = await loggedBy(h, 'phone.clients.update', () => rest(OWNER).call('phone.clients.update', { clientId: sub('Acme'), lookups: false, recording: true }));
    expect(ok(first.outcome, 'the switch')).toEqual({ clientId: sub('Acme'), lookups: false, recordingChanged: 2 });
    expect(first.entries, 'one entry').toBe(1);
    expect(await acmeNow(), 'inside Acme').toEqual({ lookups: false, recording: [true, true] });
    const row = (await listAll(rest(OWNER), { q: 'Acme' }))[0];
    expect([row?.lookups, row?.recording], "the table's row").toEqual([false, 'all']);
    const again = await loggedBy(h, 'phone.clients.update', () => rest(OWNER).call('phone.clients.update', { clientId: sub('Acme'), lookups: false, recording: true }));
    expect([why(again.outcome).slice(0, 2), again.entries], 'asked again: kept, no entry').toEqual(['ok', 0]);
    expect(code(await rest(OWNER).call('activity-log.undo', { entryId: entryOf(first.outcome, 'the switch') })), 'the undo').toBe('ok');
    expect(await acmeNow(), 'all back').toEqual({ lookups: true, recording: [false, false] });
    expect(code(await rest(OWNER).call('phone.clients.update', { clientId: sub('Acme') })), 'nothing to switch').toBe('invalid_input');
  });

  it("Lee on the built-in User Role (no phone settings) is refused, and Birch's lookups stay on", async () => {
    const out = await rest('Lee').call('phone.clients.update', { clientId: sub('Birch'), lookups: false });
    expect(code(out), why(out)).toBe('forbidden');
    expect(ok<{ automaticLookups: boolean }>(await rest(OWNER, 'Birch').call('phone-settings.get', {}), "Birch's").automaticLookups).toBe(true);
  });

  it("Lee managing phone settings switches Cedar's; Acme, outside his reach, answers as an id that names nothing; Birch, where his Role there lacks the right, is refused and unchanged", async () => {
    const lee = user('Lee');
    const viewOnly = await roleOf('Phone view only', { phone: ['view'], contacts: ['view'] });
    await leeManages(async () => {
      const cedar = await rest('Lee').call('phone.clients.update', { clientId: sub('Cedar'), lookups: false });
      expect(code(cedar), why(cedar)).toBe('ok');
      expect(ok<{ automaticLookups: boolean }>(await rest(OWNER, 'Cedar').call('phone-settings.get', {}), "Cedar's").automaticLookups).toBe(false);
      ok(await rest('Lee').call('activity-log.undo', { entryId: entryOf(cedar, "Lee's switch") }), "Lee undoes his own switch");
      expect(ok<{ automaticLookups: boolean }>(await rest(OWNER, 'Cedar').call('phone-settings.get', {}), "Cedar's").automaticLookups).toBe(true);
      const acme = why(await rest('Lee').call('phone.clients.update', { clientId: sub('Acme'), lookups: false }));
      expect(acme, 'Acme').toBe(why(await rest('Lee').call('phone.clients.update', { clientId: newId(), lookups: false })));
      expect(acme).toMatch(/^not_found/);
      await h.roles.assign(await h.tenant('Birch Admin', 'Birch'), lee, { roleId: viewOnly });
      try {
        const birch = await rest('Lee').call('phone.clients.update', { clientId: sub('Birch'), lookups: false });
        expect(['forbidden', 'not_found'], `Birch: ${why(birch)}`).toContain(code(birch));
      } finally {
        await h.roles.unassign(await h.tenant('Birch Admin', 'Birch'), lee);
      }
    });
    for (const name of ['Acme', 'Birch'] as const) expect(ok<{ automaticLookups: boolean }>(await rest(OWNER, name).call('phone-settings.get', {}), name).automaticLookups, name).toBe(true);
  });

  it("Kestrel's Owner switching Acme answers as an id that names nothing, and a key reaching Birch alone cannot switch Acme from Account scope", async () => {
    const kestrel = why(await rest(KESTREL).call('phone.clients.update', { clientId: sub('Acme'), lookups: false }));
    expect(kestrel).toBe(why(await rest(KESTREL).call('phone.clients.update', { clientId: newId(), lookups: false })));
    expect(kestrel).toMatch(/^not_found/);
    const narrow = await (await key({ kind: 'scoped', rights: { phone: ['view', 'manage-settings'] }, subAccountIds: [sub('Birch')] })).call('phone.clients.update', { clientId: sub('Acme'), lookups: false });
    expect(code(narrow), why(narrow)).not.toBe('ok');
    expect(ok<{ automaticLookups: boolean }>(await rest(OWNER, 'Acme').call('phone-settings.get', {}), "Acme's").automaticLookups).toBe(true);
  });
});

describe('the phone settings new Sub-accounts start with', () => {
  it("with none chosen, a new Sub-account starts with the platform's (lookups on) and nothing is written for it", async () => {
    expect(ok(await rest(OWNER).call('phone.client-defaults.get', {}), 'the defaults')).toEqual({ automaticLookups: true });
    const id = await newClient(`Fairlight Dental ${tag()}`);
    expect(await lookupsIn(id)).toBe(true);
    expect(await storedSettings(id), 'no settings row').toBeNull();
  });

  it('who may change them: Lee on the built-in User Role is refused, and so is a Sub-account session', async () => {
    expect(code(await rest('Lee').call('phone.client-defaults.update', { automaticLookups: false })), 'Lee').toBe('forbidden');
    expect(code(await rest(OWNER, 'Acme').call('phone.client-defaults.update', { automaticLookups: false })), "the Owner's session in Acme").not.toBe('ok');
    expect(ok(await rest(OWNER).call('phone.client-defaults.get', {}), 'the defaults')).toEqual({ automaticLookups: true });
  });

  describe('set to lookups off', () => {
    beforeAll(async () => {
      ok(await rest(OWNER).call('phone.client-defaults.update', { automaticLookups: false }), 'lookups off for new Sub-accounts');
      ok(await rest(OWNER).call('reports.schedules.settings.update', { autoCreate: true }), "Reporting's weekly schedule for new Sub-accounts");
    });
    afterAll(async () => {
      await rest(OWNER).call('reports.schedules.settings.update', { autoCreate: false });
    });

    const weekly = async (subAccountId: string): Promise<number> => {
      await settled();
      const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM report_schedules WHERE sub_account_id = $1 AND auto IS TRUE', [subAccountId]);
      return rows[0]?.n ?? 0;
    };

    it('a Sub-account made by clients.create starts with lookups off; clients.created is raised once; Reporting still makes its weekly schedule; asking again writes nothing', async () => {
      expect(code(await rest(OWNER).call('phone.client-defaults.update', { automaticLookups: false })), 'asked again').toBe('ok');
      const again = await loggedBy(h, 'phone.client-defaults.update', () => rest(OWNER).call('phone.client-defaults.update', { automaticLookups: false }));
      expect(again.entries, 'asked again: no entry').toBe(0);
      const id = await newClient(`Penrose Vets ${tag()}`);
      expect(await lookupsIn(id), 'lookups').toBe(false);
      expect(await createdEvents(id), 'clients.created').toBe(1);
      expect(await weekly(id), "Reporting's weekly schedule").toBe(1);
    });

    it('a Sub-account made from a Snapshot (no Snapshot carries phone settings) starts with lookups off, its event raised once', async () => {
      const t = tag();
      const tagMade = ok<{ id: string }>(await rest(OWNER, 'Cedar').call('tags.create', { name: `new-patient-${t}` }), "Cedar's tag");
      const snap = ok<{ id: string }>(await rest(OWNER).call('snapshots.create', { name: `Clinic setup ${t}`, fromSubAccountId: sub('Cedar'), items: [{ kind: 'tag', id: tagMade.id }] }), 'a Snapshot');
      const id = await newClient(`Elmwood Clinic ${t}`, OWNER, { snapshotId: snap.id });
      expect(await lookupsIn(id), 'lookups').toBe(false);
      expect(await createdEvents(id), 'clients.created').toBe(1);
      expect(await weekly(id), "Reporting's weekly schedule").toBe(1);
    });

    it("a paid sign-up's Sub-account starts with lookups off, its event raised once", async () => {
      const deliver = async (paymentAccountId: string, event: { type: string; data: Record<string, unknown> }) => {
        const payload = JSON.stringify({ id: `evt_${newId()}`, type: event.type, data: event.data });
        const signature = createHmac('sha256', FAKE_SECRET).update(payload).digest('hex');
        const out = await h.anonymous(HARBOR_DIGITAL).driver('rest').call('payments.events.receive', { provider: 'fake', paymentAccountId, payload, signature });
        expect(out.ok, `${event.type}: ${why(out)}`).toBe(true);
      };
      const { account } = ok<{ account: { id: string } }>(await rest(OWNER).call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account");
      await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } });
      ok(await rest(OWNER).call('brands.payment-account.set', { brandId: h.world.brand(HARBOR_DIGITAL).id, paymentAccountId: account.id }), 'Harbor Digital sells through it');
      const plan = ok<{ id: string }>(
        await rest(OWNER).call('client-plans.create', { brandId: h.world.brand(HARBOR_DIGITAL).id, name: `Growth ${tag()}`, price: { amountMicros: 99_000_000, currency: 'USD' }, interval: 'month', approveSignups: false }),
        'a Client plan',
      );
      const t = tag();
      const name = `Seaview Cafe ${t}`;
      const checkout = ok<{ checkoutId: string; paymentAccountId: string; amountDue: { amountMicros: number; currency: string } }>(
        await h.anonymous(HARBOR_DIGITAL).driver('rest').call('client-plans.checkout', { clientPlanId: plan.id, businessName: name, email: `owner.${t}@seaview-cafe.example` }),
        'a visitor checks out',
      );
      await deliver(checkout.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${t}`, amountMicros: checkout.amountDue.amountMicros, currency: checkout.amountDue.currency, checkoutId: checkout.checkoutId } });
      await h.clock.advance(2_000);
      await settled();
      const made = (await h.pools.admin.query<{ id: string }>('SELECT id::text FROM sub_accounts WHERE name = $1', [name])).rows[0]?.id;
      expect(made, 'the sign-up made its Sub-account').toBeDefined();
      expect((await storedSettings(made ?? newId()))?.['automaticLookups'], 'lookups').toBe(false);
      expect(await createdEvents(made ?? newId()), 'clients.created').toBe(1);
      expect(await weekly(made ?? newId()), "Reporting's weekly schedule").toBe(1);
    });

    it('a Sub-account Kestrel made and handed to Harbor gets none of them', async () => {
      const made = ok<{ id: string }>(await rest(KESTREL).call('clients.create', { name: `Marlow Florist ${tag()}`, timeZone: 'Europe/London' }), "Kestrel's Sub-account");
      await settled();
      const offer = ok<{ id: string }>(await rest(KESTREL).call('handovers.start', { subAccountId: made.id, toAccountId: h.world.account('Harbor').id }), 'Kestrel offers it');
      ok(await rest(OWNER).call('handovers.accept', { id: offer.id }), 'Harbor accepts it');
      await settled();
      expect(await storedSettings(made.id), 'no settings row written').toBeNull();
    });

    it('changed back to lookups on: the next new one starts with lookups on and nothing written; one made before keeps lookups off; undoing the change puts off back', async () => {
      const before = await newClient(`Quarry Fitness ${tag()}`);
      expect(await lookupsIn(before)).toBe(false);
      const on = await rest(OWNER).call('phone.client-defaults.update', { automaticLookups: true });
      expect(ok(on, 'lookups on')).toEqual({ automaticLookups: true });
      const after = await newClient(`Quarry Climbing ${tag()}`);
      expect(await lookupsIn(after), 'made after').toBe(true);
      expect(await storedSettings(after), 'nothing written').toBeNull();
      expect(await lookupsIn(before), 'made before').toBe(false);
      ok(await rest(OWNER).call('activity-log.undo', { entryId: entryOf(on, 'lookups on') }), 'undoing it');
      expect(ok(await rest(OWNER).call('phone.client-defaults.get', {}), 'the defaults')).toEqual({ automaticLookups: false });
      const third = await newClient(`Quarry Pilates ${tag()}`);
      expect(await lookupsIn(third), 'made after the undo').toBe(false);
    });

    it('a Sub-account made while the defaults left lookups on keeps them on when the defaults change to off before its clients.created job runs', async () => {
      ok(await rest(OWNER).call('phone.client-defaults.update', { automaticLookups: true }), 'lookups on');
      if (!h.engine) throw new Error('no engine');
      await h.engine.relay.stop();
      let made: string | undefined;
      try {
        made = await newClient(`Kittering Chiropractic ${tag()}`);
        ok(await rest(OWNER).call('phone.client-defaults.update', { automaticLookups: false }), 'lookups off, before its job ran');
      } finally {
        await h.engine.relay.start();
      }
      if (made === undefined) throw new Error('the Sub-account was not made');
      expect(await lookupsIn(made), 'made while on').toBe(true);
    });

    it('a Sub-account made while the defaults say lookups off, whose staff change another phone setting before its job runs, gets lookups off', async () => {
      ok(await rest(OWNER).call('phone.client-defaults.update', { automaticLookups: false }), 'lookups off');
      if (!h.engine) throw new Error('no engine');
      await h.engine.relay.stop();
      let made: string | undefined;
      try {
        made = await newClient(`Bondi Physio ${tag()}`);
        ok(await (await inside(made)).call('phone-settings.update', { likelySpam: 'voicemail' }), 'likely spam to voicemail');
      } finally {
        await h.engine.relay.start();
      }
      if (made === undefined) throw new Error('the Sub-account was not made');
      expect(await lookupsIn(made), 'lookups, as the Account chose when it was made').toBe(false);
    });
  });
});

describe('the warning addresses and levels', () => {
  afterAll(async () => {
    await clearRecipients();
  });

  it('at most 5 addresses once repeats in any case are dropped, each kept in lower case, chosen by whoever saves them', async () => {
    const six = ['frontdesk', 'ops', 'billing', 'owner', 'manager', 'compliance'].map((n) => `${n}@brightwater-group.example`);
    const refused = await setWarnings({ recipients: six });
    expect(code(refused), why(refused)).toBe('invalid_input');
    const withRepeat = [...six.slice(0, 5), 'OPS@Brightwater-Group.example'];
    const saved = ok<Warnings>(await setWarnings({ recipients: withRepeat }), 'five and a repeat');
    expect(saved.recipients).toEqual(six.slice(0, 5));
    expect(saved.requesterId).toBe(user(OWNER));
    expect(ok<Warnings>(await rest(OWNER).call('phone.warnings.get', {}), 'read back').recipients).toEqual(six.slice(0, 5));
  });

  it('a malformed address is refused naming it; the warning level must be above 0 and below the restriction level', async () => {
    const bad = await setWarnings({ recipients: ['ops@brightwater-group.example', 'front desk at brightwater'] });
    expect([code(bad), bad.ok ? [] : (bad.error.fields ?? []).map((f) => f.path)], why(bad)).toEqual(['invalid_input', ['recipients.1']]);
    for (const levels of [
      { warning: 5, restriction: 5 },
      { warning: 6, restriction: 5 },
      { warning: 0, restriction: 5 },
      { warning: 5, restriction: 101 },
    ]) {
      expect(code(await setWarnings({ errorRate: levels })), JSON.stringify(levels)).toBe('invalid_input');
    }
    const kept = ok<Warnings>(await rest(OWNER).call('phone.warnings.get', {}), 'the levels');
    expect([kept.errorRate, kept.optOutRate], 'the defaults stand').toEqual([
      { warning: 5, restriction: 10 },
      { warning: 1, restriction: 3 },
    ]);
  });

  it('a key cannot choose who is emailed, and Lee on the built-in User Role cannot change them', async () => {
    const master = await (await key({ kind: 'master' })).call('phone.warnings.update', { recipients: ['ops@brightwater-group.example'] });
    expect(code(master), why(master)).toBe('invalid_input');
    expect(code(await setWarnings({ recipients: ['lee@harbor-digital.example'] }, 'Lee'))).toBe('forbidden');
  });
});

describe('the warning emails', () => {
  const t = tag();
  const OPS = `ops.${t}@harbor-ops.example`;
  const DESK = `frontdesk.${t}@harbor-ops.example`;
  const brightwater = `Brightwater Dental ${t}`;
  let bw = '';

  beforeAll(async () => {
    bw = await newClient(brightwater);
    await texts(bw, 56, 4);
    ok(await setWarnings({ recipients: [OPS, DESK] }), 'two addresses');
    await hourPasses();
  }, 5 * 60_000);
  afterAll(async () => {
    await clearRecipients();
  });

  it('crossing the warning level emails each address once, naming only that Sub-account, and staying above emails nothing more', async () => {
    for (const address of [OPS, DESK]) {
      const mails = mailsAbout(address, brightwater);
      expect(mails.map((m) => m.subject), address).toEqual([`${brightwater}: texts failing reached your warning level`]);
      const text = mails[0]?.text ?? '';
      expect(text).toContain('4 of 60 texts failed');
      expect(said(mails[0] ?? { subject: '', from: '' }), 'no id').not.toMatch(UUID);
      for (const other of ['Acme', 'Birch', 'Cedar']) expect(said(mails[0] ?? { subject: '', from: '' }), other).not.toContain(other);
    }
    await hourPasses();
    expect([mailsAbout(OPS, brightwater).length, mailsAbout(DESK, brightwater).length], 'staying above').toEqual([1, 1]);
  });

  it('warning to restriction emails again; back to warning is silent; below, then over again, emails again', async () => {
    await texts(bw, 0, 4);
    await hourPasses();
    expect(mailsAbout(OPS, brightwater).map((m) => m.subject.split('your ')[1]), 'up to restriction').toEqual(['warning level', 'restriction level']);
    await deliverFailed(bw, 3);
    await hourPasses();
    expect(mailsAbout(OPS, brightwater).length, 'down to warning: silent').toBe(2);
    await deliverFailed(bw);
    await hourPasses();
    expect(mailsAbout(OPS, brightwater).length, 'below: silent').toBe(2);
    await texts(bw, 0, 6);
    await hourPasses();
    expect(mailsAbout(OPS, brightwater).map((m) => m.subject.split('your ')[1]), 'over again').toEqual(['warning level', 'restriction level', 'warning level']);
    expect(mailsAbout(DESK, brightwater).length, 'the other address too').toBe(3);
  });

  it('under 50 texts nothing is judged; exactly 50 is; a rate exactly at the level is at it; from none straight to restriction is one email', async () => {
    const few = `Copperfield Plumbing ${tag()}`;
    const fifty = `Elm Street Optometry ${tag()}`;
    const exact = `Northwind Fitness ${tag()}`;
    const jump = `Riverside Physio ${tag()}`;
    const fewId = await newClient(few);
    await texts(fewId, 0, 49);
    await texts(await newClient(fifty), 47, 3);
    await texts(await newClient(exact), 95, 5);
    await texts(await newClient(jump), 40, 10);
    await hourPasses();
    expect(mailsAbout(OPS, few), '49 texts, all failed').toEqual([]);
    expect((await listAll(rest(OWNER), { q: few }))[0]?.texts?.errorRate, 'not judged in the table either').toBeNull();
    expect(mailsAbout(OPS, fifty).map((m) => m.subject), '50 texts, 6%').toEqual([`${fifty}: texts failing reached your warning level`]);
    expect(mailsAbout(OPS, exact).map((m) => m.subject), 'exactly 5%').toEqual([`${exact}: texts failing reached your warning level`]);
    expect(mailsAbout(OPS, jump).map((m) => m.subject), 'none to 20%').toEqual([`${jump}: texts failing reached your restriction level`]);
  });

  it('opt-outs past the warning level email once, saying how many numbers opted out', async () => {
    const name = `Maple Grove Bakery ${tag()}`;
    const id = await newClient(name);
    await texts(id, 200);
    await optOuts(id, 3);
    await hourPasses();
    const mails = mailsAbout(OPS, name);
    expect(mails.map((m) => m.subject)).toEqual([`${name}: people opting out of texts reached your warning level`]);
    expect(mails[0]?.text ?? '').toContain('3 numbers opted out across 200 texts sent');
  });

  it('clearing the addresses stops the emails; undoing the clearing starts them again', async () => {
    const name = `Hollis Pilates ${tag()}`;
    const cleared = await setWarnings({ recipients: [] });
    const entry = entryOf(cleared, 'clearing');
    const id = await newClient(name);
    await texts(id, 56, 4);
    await hourPasses();
    await hourPasses();
    expect(mailsAbout(OPS, name), 'while cleared').toEqual([]);
    ok(await rest(OWNER).call('activity-log.undo', { entryId: entry }), 'undoing the clearing');
    expect(ok<Warnings>(await rest(OWNER).call('phone.warnings.get', {}), 'read back').recipients).toEqual([OPS, DESK]);
    await hourPasses();
    expect(mailsAbout(OPS, name).length, 'after the undo').toBe(1);
  });

  it('an email the mailer refused once goes out at a later check', async () => {
    const name = `Saltmarsh Dental ${tag()}`;
    const id = await newClient(name);
    await hourPasses();
    await texts(id, 56, 4);
    h.fakes.email.failNext({ code: 'throttled', message: 'Maximum sending rate exceeded.' }, 1);
    await hourPasses();
    h.fakes.email.failNext({ code: 'throttled', message: '' }, 0);
    await hourPasses();
    expect([mailsAbout(OPS, name).length, mailsAbout(DESK, name).length], 'each address').toEqual([1, 1]);
  });

  it('a Sub-account with a long registered name is warned about like any other', async () => {
    const name = `Brightwater Family and Cosmetic Dentistry, Orthodontics, Implants and Emergency Dental Care of the Greater Riverside, Northgate and Lakeshore Communities, Professional Limited Liability Company, trading as Brightwater Smiles ${tag()} at the Old Harbour Medical Arts Building`;
    const made = await rest(OWNER).call('clients.create', { name, timeZone: 'America/Chicago' });
    expect(code(made), `a long name: ${why(made)}`).toBe('ok');
    const id = ok<{ id: string }>(made, 'the Sub-account').id;
    await texts(id, 56, 4);
    await hourPasses();
    await hourPasses();
    expect(mailsAbout(OPS, name).length, 'warned').toBe(1);
  });
});

describe('whoever chose the addresses', () => {
  const t = tag();
  const LEE_ADDRESS = `lee.${t}@harbor-ops.example`;
  afterAll(async () => {
    await clearRecipients();
  });

  it("Lee chooses: the emails cover Birch and Cedar, never a Sub-account outside his reach", async () => {
    const outside = `Wren Bakery ${tag()}`;
    await leeManages(async () => {
      const saved = ok<Warnings>(await setWarnings({ recipients: [LEE_ADDRESS] }, 'Lee'), 'Lee chooses');
      expect(saved.requesterId).toBe(user('Lee'));
    });
    await texts(await newClient(outside), 56, 4);
    await texts(sub('Birch'), 0, 25);
    await hourPasses();
    expect(mailsAbout(LEE_ADDRESS, 'Birch').length, 'Birch').toBe(1);
    expect(mailsAbout(LEE_ADDRESS, outside), 'outside his reach').toEqual([]);
    for (const m of mailsTo(LEE_ADDRESS)) expect(said(m), 'no other name').not.toContain(outside);
  });

  it('a Sub-account taken out of his reach is not emailed about; given back, it is', async () => {
    await deliverFailed(sub('Birch'));
    await hourPasses();
    await setReach('Lee', [sub('Cedar')]);
    try {
      await texts(sub('Birch'), 0, 40);
      await hourPasses();
      expect(mailsAbout(LEE_ADDRESS, 'Birch').length, 'out of reach').toBe(1);
    } finally {
      await setReach('Lee', [sub('Birch'), sub('Cedar')]);
    }
    await hourPasses();
    expect(mailsAbout(LEE_ADDRESS, 'Birch').length, 'back in reach').toBe(2);
    await deliverFailed(sub('Birch'));
  });

  it('with Lee reaching nothing, the Owner saving a level takes over, and the emails cover the Owner\'s reach again', async () => {
    const name = `Glenrock Chiropractic ${tag()}`;
    const id = await newClient(name);
    await leeManages(async () => {
      ok(await setWarnings({ recipients: [LEE_ADDRESS, `desk.${t}@harbor-ops.example`] }, 'Lee'), 'Lee chooses again');
    });
    ok(await rest(OWNER).call('users.reach.set', { userId: user('Lee'), reach: { none: true } }), 'Lee reaching nothing');
    try {
      const saved = ok<Warnings>(await setWarnings({ errorRate: { warning: 5, restriction: 12 } }), 'the Owner changes a level');
      await texts(id, 56, 4);
      await hourPasses();
      expect([saved.requesterId, mailsAbout(LEE_ADDRESS, name).length], 'who chooses, and the email').toEqual([user(OWNER), 1]);
    } finally {
      await setReach('Lee', [sub('Birch'), sub('Cedar')]);
      ok(await setWarnings({ errorRate: { warning: 5, restriction: 10 } }), 'the levels back');
    }
  });

  it('with Lee removed nothing is emailed; whoever saves next takes over, and the emails cover their reach', async () => {
    await leeManages(async () => {
      expect(ok<Warnings>(await setWarnings({ recipients: [LEE_ADDRESS] }, 'Lee'), 'Lee chooses').requesterId).toBe(user('Lee'));
    });
    ok(await rest(OWNER).call('users.remove', { userId: user('Lee') }), 'removing Lee');
    try {
      await texts(sub('Cedar'), 0, 15);
      await hourPasses();
      expect(mailsAbout(LEE_ADDRESS, 'Cedar'), 'Lee removed').toEqual([]);
      const saved = ok<Warnings>(await setWarnings({ errorRate: { warning: 4, restriction: 10 } }), 'the Owner changes a level');
      expect([saved.requesterId, saved.recipients], 'the Owner takes over').toEqual([user(OWNER), [LEE_ADDRESS]]);
      await hourPasses();
      expect(mailsAbout(LEE_ADDRESS, 'Cedar').length, 'Cedar, now').toBe(1);
    } finally {
      await rest(OWNER).call('users.restore', { userId: user('Lee') });
      await setReach('Lee', [sub('Birch'), sub('Cedar')]);
      await deliverFailed(sub('Cedar'));
      ok(await setWarnings({ errorRate: { warning: 5, restriction: 10 } }), 'the levels back');
    }
  });
});

describe("Kestrel's warning emails", () => {
  it('name only Kestrel: no Harbor name, Brand or id, and Harbor crossing never emails them', async () => {
    const address = `alerts.${tag()}@kestrel-agency.example`;
    ok(await setWarnings({ recipients: [address] }, KESTREL), "Kestrel's address");
    try {
      const harborSide = `Lakeshore Dental ${tag()}`;
      await texts(await newClient(harborSide), 50, 10);
      await texts(sub('Kestrel'), 56, 4, KESTREL);
      await hourPasses();
      const mails = mailsTo(address);
      expect(mails.map((m) => m.subject), "Kestrel's").toEqual(['Kestrel: texts failing reached your warning level']);
      for (const word of ['Harbor', 'Acme', 'Birch', 'Cedar', harborSide, sub('Acme'), sub('Kestrel')]) expect(said(mails[0] ?? { subject: '', from: '' }).toLowerCase(), word).not.toContain(word.toLowerCase());
    } finally {
      await clearRecipients(KESTREL);
      await deliverFailed(sub('Kestrel'));
    }
  });
});

describe('the export', () => {
  it('Sub-account names starting with = + - @ come out inert, with a leading apostrophe, and read back to the same rows', async () => {
    const t = tag();
    const names = [`=HYPERLINK("https://pay.example/${t}","Open invoice")`, `+1 Plumbing and Heating ${t}`, `-Northside Dental ${t}`, `@Harbour Lights Cafe ${t}`, ` =SUM(1,2) Bakery ${t}`];
    const made: { id: string; name: string }[] = [];
    try {
      for (const name of names) {
        const out = await rest(OWNER).call('clients.create', { name, timeZone: 'America/Chicago' });
        if (out.ok) made.push({ id: (out.data as { id: string; name: string }).id, name: (out.data as { name: string }).name });
      }
      expect(made.length, 'clients.create takes each name').toBeGreaterThanOrEqual(4);
      const file = ok<Exported>(await rest(OWNER).call('phone.clients.export', {}), 'the export');
      const rows = parseCsv(file.csv);
      expect(rows.slice(1).every((r) => r.length === rows[0]?.length), 'every row has the header\'s cells').toBe(true);
      const cells = rows.map((r) => r[0] ?? '');
      for (const m of made) {
        expect(cells, m.name).toContain(`'${m.name}`);
        expect(cells, m.name).not.toContain(m.name);
      }
      expect(rows.length - 1, 'one row per Sub-account').toBe(file.count);
    } finally {
      for (const m of made) await rest(OWNER).call('clients.delete', { id: m.id, confirmName: m.name });
    }
  });

  it("its Activity log line holds the count and the ids, and staff who read the whole log but reach Acme alone are told only Acme's", async () => {
    const logged = await loggedBy(h, 'phone.clients.export', () => rest(OWNER).call('phone.clients.export', {}));
    const file = ok<Exported>(logged.outcome, "the Owner's export");
    const entry = entryOf(logged.outcome, "the Owner's export");
    expect([logged.entries, logged.lines.map((l) => l.kind)]).toEqual([1, ['phone-client-export']]);
    const after = logged.lines[0]?.after as { count: number; ids: string[] };
    expect(Object.keys(after).sort()).toEqual(['count', 'ids']);
    expect(after.count).toBe(file.count);
    expect(after.ids).toEqual(expect.arrayContaining([sub('Acme'), sub('Birch'), sub('Cedar')]));
    await asRole(h, 'Kim', { rights: { settings: ['view', 'manage-settings'], phone: ['view'], clients: ['view'], contacts: ['view'] } }, async () => {
      for (const wholeAccount of [false, true]) {
        const read = ok<{ entries: { id: string; lines: { recordKind: string; after: unknown }[] }[] }>(
          await rest('Kim').call('activity-log.list', { action: 'phone.clients.export', wholeAccount, limit: 200 }),
          `Kim reads the log, wholeAccount ${wholeAccount}`,
        );
        expect(read.entries.find((e) => e.id === entry)?.lines.map((l) => l.after), `wholeAccount ${wholeAccount}: the Owner's line, as Kim reads it`).toEqual([{ count: 1, ids: [sub('Acme')] }]);
        const lines = read.entries.flatMap((e) => e.lines.filter((l) => l.recordKind === 'phone-client-export').map((l) => l.after as { count?: number; ids?: string[] } | null));
        expect(lines.length, `wholeAccount ${wholeAccount}: Kim reads the lines`).toBeGreaterThan(0);
        expect(lines.flatMap((l) => (l?.ids ?? []).filter((id) => id !== sub('Acme'))), `wholeAccount ${wholeAccount}: ids outside Acme`).toEqual([]);
        expect(lines.every((l) => l?.count === (l?.ids ?? []).length), `wholeAccount ${wholeAccount}: counts`).toBe(true);
      }
    });
  });

  it('a Role that may view Phone but not export is refused, writing nothing', async () => {
    await asRole(h, 'Lee', { rights: { phone: ['view'], clients: ['view'] } }, async () => {
      const logged = await loggedBy(h, 'phone.clients.export', () => rest('Lee').call('phone.clients.export', {}));
      expect([code(logged.outcome), logged.entries], why(logged.outcome)).toEqual(['forbidden', 0]);
    });
  });

  it("the Owner's assistant waits for a person (bulk-export), logs nothing until approved, then gets the Owner's own file", async () => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const asked = await loggedBy(h, 'phone.clients.export', () => assistant.call('phone.clients.export', { q: 'Acme' }));
    expect(code(asked.outcome), why(asked.outcome)).toBe('approval_required');
    const approval = asked.outcome.ok ? undefined : asked.outcome.error.approval;
    expect([approval?.kind, asked.entries]).toEqual(['bulk-export', 0]);
    ok(await rest(OWNER).call('approvals.decide', { id: approval?.id ?? '', decision: 'approve' }), 'the Owner approves');
    const done = ok<Exported>(await assistant.call('phone.clients.export', { q: 'Acme' }, { approvalId: approval?.id ?? '' }), 'approved');
    const own = ok<Exported>(await rest(OWNER).call('phone.clients.export', { q: 'Acme' }), "the Owner's own");
    expect(done.csv).toBe(own.csv);
  });
});

describe('an assistant approved for a bulk export', () => {
  it("Lee's Account-scope assistant, once Lee approves, still exports Birch and Cedar alone", async () => {
    const assistant = h.assistant('Lee', { subAccount: null }).driver('mcp');
    const asked = await assistant.call('phone.clients.export', {});
    expect(code(asked), why(asked)).toBe('approval_required');
    const id = asked.ok ? '' : (asked.error.approval?.id ?? '');
    ok(await rest('Lee').call('approvals.decide', { id, decision: 'approve' }), 'Lee approves');
    const done = ok<Exported>(await assistant.call('phone.clients.export', {}, { approvalId: id }), 'approved');
    expect(
      parseCsv(done.csv)
        .slice(1)
        .map((r) => r[0]),
    ).toEqual(['Birch', 'Cedar']);
  });
});

describe('a handover', () => {
  it("a Sub-account handed to Kestrel leaves Harbor's reads and definers and arrives in Kestrel's with its texts and opt-outs", async () => {
    const name = `Tidewater Dental ${tag()}`;
    const id = await newClient(name);
    await texts(id, 150, 3);
    await optOuts(id, 1);
    const offer = ok<{ id: string }>(await rest(OWNER).call('handovers.start', { subAccountId: id, toAccountId: h.world.account('Kestrel').id }), 'Harbor offers it');
    ok(await rest(KESTREL).call('handovers.accept', { id: offer.id }), 'Kestrel accepts it');
    expect(ids(await listAll(rest(OWNER))), "Harbor's table").not.toContain(id);
    expect(code(await rest(OWNER).call('phone.clients.update', { clientId: id, lookups: false })), "Harbor switching it").toBe('not_found');
    for (const fn of ['conversations_texting_stats', 'consent_text_opt_outs'] as const) {
      expect(await definer(fn, OWNER, null, [id]), `${fn} for Harbor`).toEqual({});
      expect(await definer(fn, KESTREL, null, [id]), `${fn} for Kestrel`).toEqual({ [id]: fn === 'conversations_texting_stats' ? 153 : 1 });
    }
    const there = (await listAll(rest(KESTREL), { q: name }))[0];
    expect([there?.subAccount.id, there?.texts?.sent, there?.texts?.optOuts], "Kestrel's row").toEqual([id, 153, 1]);
  });
});
