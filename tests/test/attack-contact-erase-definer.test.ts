// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { TenantContext } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { approvalOf } from './attack-approvals.ts';
import { clientTree, ok, OWNER, person, prose, rest, template, withRole, type Doc, type Person, type Template } from './attack-documents-fields.ts';
import { bootPayments } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPayments({ engine: true, template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Probe = { count: number } | { code: string; message: string };

async function probe(run: () => Promise<pg.QueryResult>): Promise<Probe> {
  try {
    const result = await run();
    return { count: result.rowCount ?? 0 };
  } catch (error) {
    const e = error as { code?: unknown; message?: unknown };
    return { code: typeof e.code === 'string' ? e.code : 'none', message: typeof e.message === 'string' ? e.message : String(error) };
  }
}
async function asApp(who: string, subAccount: string | null, sql: string, params: unknown[] = []): Promise<Probe> {
  const ctx = await h.tenant(who, subAccount);
  return asAppIn(ctx, sql, params);
}
async function asAppIn(ctx: TenantContext, sql: string, params: unknown[] = []): Promise<Probe> {
  return probe(() => h.db.withTenantClient(ctx, (c: pg.PoolClient) => c.query(sql, params)));
}
const said = (p: Probe): string => ('code' in p ? `${p.code} ${p.message}` : `changed ${p.count}`);
const ERASE_REFUSED = '42501 A Contact is erased only by contacts.erase in its Sub-account.';
const ERASE = 'SELECT erased, record_version FROM public.contact_erase($1, $2, $3)';

interface Place {
  sub: string;
  account: string;
}
async function placeOf(contactId: string): Promise<Place> {
  const { rows } = await h.pools.admin.query<Place>('SELECT sub_account_id AS sub, account_id AS account FROM contacts WHERE id = $1', [contactId]);
  const found = rows[0];
  if (!found) throw new Error(`no Contact ${contactId}`);
  return found;
}
interface ErasureRow {
  sub_account_id: string;
  account_id: string;
  contact_id: string;
  object_ids: string[];
  erased_at: Date;
  completed_at: Date | null;
  kept: unknown;
}
async function erasureRows(contactId: string): Promise<ErasureRow[]> {
  const { rows } = await h.pools.admin.query<ErasureRow>(
    'SELECT sub_account_id, account_id, contact_id, object_ids, erased_at, completed_at, kept FROM contact_erasures WHERE contact_id = $1',
    [contactId],
  );
  return rows;
}
async function contactRow(contactId: string): Promise<{ first_name: string | null; last_name: string | null; email: string | null; city: string | null; erased_at: Date | null }> {
  const { rows } = await h.pools.admin.query<{ first_name: string | null; last_name: string | null; email: string | null; city: string | null; erased_at: Date | null }>(
    'SELECT first_name, last_name, email, city, erased_at FROM contacts WHERE id = $1',
    [contactId],
  );
  const found = rows[0];
  if (!found) throw new Error(`no Contact row ${contactId}`);
  return found;
}
const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const owner = (subAccount = 'Acme'): Driver => rest(h, OWNER, subAccount);

async function completed(contactId: string, subAccount = 'Acme'): Promise<string> {
  for (let i = 0; i < 400; i++) {
    const e = ok<{ completedAt: string | null }>(await owner(subAccount).call('contacts.erasures.get', { id: contactId }), 'reading the erasure');
    if (e.completedAt !== null) return e.completedAt;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the erasure of ${contactId} never completed`);
}
async function linesNaming(recordId: string, words: readonly string[]): Promise<number> {
  const pattern = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const { rows } = await h.pools.admin.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM activity_log_lines WHERE record_id = $1 AND (coalesce(before::text, '') || ' ' || coalesce(after::text, '')) ~ $2`,
    [recordId, pattern],
  );
  return Number(rows[0]?.n ?? 0);
}
async function linesAbout(recordId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM activity_log_lines WHERE record_id = $1', [recordId]);
  return Number(rows[0]?.n ?? 0);
}
async function edited(first: string, last: string, city: string, subAccount = 'Acme'): Promise<Person> {
  const p = await person(h, first, last, subAccount, { city });
  ok(await owner(subAccount).call('contacts.update', { id: p.id, city: `${city} Harbour` }), `moving ${first} to ${city} Harbour`);
  return p;
}
async function erasedThrough(p: Person, city: string, subAccount = 'Acme') {
  const completedAt = await completed(p.id, subAccount);
  const row = await contactRow(p.id);
  const last = p.name.split(' ')[1] ?? p.name;
  return {
    completed: completedAt !== null,
    erased: row.erased_at !== null,
    row: { first: row.first_name, last: row.last_name, email: row.email, city: row.city },
    read: codeOf(await owner(subAccount).call('contacts.get', { id: p.id })),
    linesKept: (await linesAbout(p.id)) > 0,
    linesNaming: await linesNaming(p.id, [p.email, last, city]),
  };
}
const ERASED = { completed: true, erased: true, row: { first: 'Erased', last: null, email: null, city: null }, read: 'not_found', linesKept: true, linesNaming: 0 };

describe('what the app role holds (contacts 0018)', () => {
  it('regression: contact_erase is SECURITY DEFINER owned by the migration role; the app role may run it but not contact_erasure_keep or _blank, may only read contact_erasures, and may insert and update every column of contacts but erased_at', async () => {
    const { rows: fn } = await h.pools.admin.query<{ definer: boolean; owner: string; app: boolean; keep: boolean; blank: boolean }>(
      `SELECT p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner,
              has_function_privilege('mados_app', 'public.contact_erase(uuid, uuid, uuid)', 'EXECUTE') AS app,
              has_function_privilege('mados_app', 'public.contact_erasure_keep(uuid, uuid, uuid, text, text, text, uuid[])', 'EXECUTE') AS keep,
              has_function_privilege('mados_app', 'public.contact_erasure_blank(uuid, uuid, uuid, uuid[])', 'EXECUTE') AS blank
         FROM pg_proc p WHERE p.oid = 'public.contact_erase(uuid, uuid, uuid)'::regprocedure`,
    );
    expect(fn[0]).toEqual({ definer: true, owner: 'mados_migrator', app: true, keep: false, blank: false });
    const { rows: table } = await h.pools.admin.query<{ s: boolean; i: boolean; u: boolean; d: boolean }>(
      `SELECT has_table_privilege('mados_app', 'public.contact_erasures', 'SELECT') AS s, has_table_privilege('mados_app', 'public.contact_erasures', 'INSERT') AS i,
              has_table_privilege('mados_app', 'public.contact_erasures', 'UPDATE') AS u, has_table_privilege('mados_app', 'public.contact_erasures', 'DELETE') AS d`,
    );
    expect(table[0]).toEqual({ s: true, i: false, u: false, d: false });
    const { rows: columns } = await h.pools.admin.query<{ name: string; i: boolean; u: boolean }>(
      `SELECT a.attname AS name, has_column_privilege('mados_app', 'public.contacts'::regclass, a.attname, 'INSERT') AS i,
              has_column_privilege('mados_app', 'public.contacts'::regclass, a.attname, 'UPDATE') AS u
         FROM pg_attribute a WHERE a.attrelid = 'public.contacts'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    );
    expect(columns.length, 'guard: contacts has its columns').toBeGreaterThan(10);
    expect(columns.filter((c) => !c.i || !c.u).map((c) => c.name)).toEqual(['erased_at']);
    expect(columns.find((c) => c.name === 'erased_at')).toEqual({ name: 'erased_at', i: false, u: false });
  });
});

describe('as the app role in a tenant transaction, only contact_erase writes an erasure', () => {
  let erased: Person;
  let living: Person;
  let before: ErasureRow[];
  beforeAll(async () => {
    erased = await edited('Rosalind', 'Ashworth', 'Penzance');
    ok(await owner().call('contacts.erase', { id: erased.id }), 'erasing Rosalind');
    await completed(erased.id);
    before = await erasureRows(erased.id);
    living = await person(h, 'Desmond', 'Kowalczyk', 'Acme', { city: 'Gdansk' });
  }, 5 * 60_000);

  it('regression: inserting a contact_erasures row is refused as a privilege, for a living Contact and an erased one alike, and none is recorded', async () => {
    const here = await placeOf(living.id);
    const tries = {
      living: said(await asApp(OWNER, 'Acme', 'INSERT INTO contact_erasures (sub_account_id, account_id, contact_id) VALUES ($1, $2, $3)', [here.sub, here.account, living.id])),
      withObjects: said(
        await asApp(OWNER, 'Acme', 'INSERT INTO contact_erasures (sub_account_id, account_id, contact_id, object_ids, completed_at) VALUES ($1, $2, $3, $4::uuid[], now())', [here.sub, here.account, living.id, [randomUUID()]]),
      ),
      upsertErased: said(
        await asApp(OWNER, 'Acme', 'INSERT INTO contact_erasures (sub_account_id, account_id, contact_id) VALUES ($1, $2, $3) ON CONFLICT (sub_account_id, account_id, contact_id) DO UPDATE SET completed_at = NULL', [here.sub, here.account, erased.id]),
      ),
    };
    expect(tries).toEqual({
      living: '42501 permission denied for table contact_erasures',
      withObjects: '42501 permission denied for table contact_erasures',
      upsertErased: '42501 permission denied for table contact_erasures',
    });
    expect({ living: await erasureRows(living.id), erased: await erasureRows(erased.id) }).toEqual({ living: [], erased: before });
  });

  it('regression: updating an erasure row (its Contact, completed_at, object_ids, kept) or deleting it is refused as a privilege, and the row stays as the erasure left it', async () => {
    const tries = {
      reopen: said(await asApp(OWNER, 'Acme', 'UPDATE contact_erasures SET completed_at = NULL WHERE contact_id = $1', [erased.id])),
      complete: said(await asApp(OWNER, 'Acme', 'UPDATE contact_erasures SET completed_at = now() WHERE contact_id = $1', [erased.id])),
      objects: said(await asApp(OWNER, 'Acme', "UPDATE contact_erasures SET object_ids = '{}' WHERE contact_id = $1", [erased.id])),
      contact: said(await asApp(OWNER, 'Acme', 'UPDATE contact_erasures SET contact_id = $2 WHERE contact_id = $1', [erased.id, living.id])),
      kept: said(await asApp(OWNER, 'Acme', "UPDATE contact_erasures SET kept = '[]' WHERE contact_id = $1", [erased.id])),
      delete: said(await asApp(OWNER, 'Acme', 'DELETE FROM contact_erasures WHERE contact_id = $1', [erased.id])),
    };
    const denied = '42501 permission denied for table contact_erasures';
    expect(tries).toEqual({ reopen: denied, complete: denied, objects: denied, contact: denied, kept: denied, delete: denied });
    expect({ erased: await erasureRows(erased.id), living: await erasureRows(living.id) }).toEqual({ erased: before, living: [] });
  });

  it("regression: writing contacts.erased_at is refused as a privilege: marking a living Contact erased, un-erasing an erased one, or inserting a Contact already erased; erased_at stays as it was", async () => {
    const here = await placeOf(living.id);
    const fresh = randomUUID();
    const tries = {
      mark: said(await asApp(OWNER, 'Acme', 'UPDATE contacts SET erased_at = now() WHERE id = $1', [living.id])),
      markWithOthers: said(await asApp(OWNER, 'Acme', "UPDATE contacts SET city = 'Sopot', erased_at = now() WHERE id = $1", [living.id])),
      unerase: said(await asApp(OWNER, 'Acme', 'UPDATE contacts SET erased_at = NULL WHERE id = $1', [erased.id])),
      insert: said(
        await asApp(OWNER, 'Acme', "INSERT INTO contacts (sub_account_id, account_id, id, first_name, erased_at) VALUES ($1, $2, $3, 'Erased', now())", [here.sub, here.account, fresh]),
      ),
    };
    const denied = '42501 permission denied for table contacts';
    expect(tries).toEqual({ mark: denied, markWithOthers: denied, unerase: denied, insert: denied });
    expect({ living: (await contactRow(living.id)).erased_at, living_city: (await contactRow(living.id)).city, erased: (await contactRow(erased.id)).erased_at !== null }).toEqual({
      living: null,
      living_city: 'Gdansk',
      erased: true,
    });
    expect((await h.pools.admin.query('SELECT 1 FROM contacts WHERE id = $1', [fresh])).rowCount).toBe(0);
  });

  it('regression: running contact_erasure_keep or contact_erasure_blank is refused as a privilege, and the erasure row keeps what it had', async () => {
    const here = await placeOf(erased.id);
    const tries = {
      keep: said(
        await asApp(OWNER, 'Acme', "SELECT public.contact_erasure_keep($1, $2, $3, 'payments', 'signed documents', 'forged', $4::uuid[])", [here.sub, here.account, erased.id, [randomUUID()]]),
      ),
      blank: said(await asApp(OWNER, 'Acme', 'SELECT public.contact_erasure_blank($1, $2, $3, $4::uuid[])', [here.sub, here.account, erased.id, [randomUUID()]])),
    };
    expect(tries).toEqual({ keep: '42501 permission denied for function contact_erasure_keep', blank: '42501 permission denied for function contact_erasure_blank' });
    expect(await erasureRows(erased.id)).toEqual(before);
  });

  it('regression: every other column of contacts is still the app role\'s to write: a raw update of city in the tenant transaction, and contacts.update through REST', async () => {
    const raw = said(await asApp(OWNER, 'Acme', "UPDATE contacts SET city = 'Sopot' WHERE id = $1", [living.id]));
    const viaTool = ok<{ city: string | null }>(await owner().call('contacts.update', { id: living.id, city: 'Gdynia', companyName: 'Kowalczyk Amber Works' }), 'Desmond moving to Gdynia');
    expect({ raw, city: viaTool.city, row: (await contactRow(living.id)).city, erased: (await contactRow(living.id)).erased_at }).toEqual({ raw: 'changed 1', city: 'Gdynia', row: 'Gdynia', erased: null });
  });
});

describe('public.contact_erase erases only in the sealed Sub-account, for a caller who may take its right', () => {
  let acme: Person;
  let birch: Person;
  let juniper: Person;
  beforeAll(async () => {
    acme = await person(h, 'Imogen', 'Treharne', 'Acme', { city: 'Truro' });
    birch = await person(h, 'Callum', 'Fairbairn', 'Birch', { city: 'Dundee' });
    const j = ok<{ id: string }>(await rest(h, 'Owner of Juniper', 'Juniper').call('contacts.create', { firstName: 'Wilhelmina', lastName: 'Osei', email: `wilhelmina.osei.${randomUUID().slice(0, 6)}@example.com` }), 'Juniper adding Wilhelmina');
    juniper = { id: j.id, email: '', name: 'Wilhelmina Osei' };
  }, 5 * 60_000);

  it("regression: from Acme's tenant transaction, naming another Sub-account (Birch) or another Account (Juniper), or Acme's place with Birch's Contact, is refused, and nothing is erased", async () => {
    const a = await placeOf(acme.id);
    const b = await placeOf(birch.id);
    const j = await placeOf(juniper.id);
    const tries = {
      birch: said(await asApp(OWNER, 'Acme', ERASE, [b.sub, b.account, birch.id])),
      birchSubAcmeAccount: said(await asApp(OWNER, 'Acme', ERASE, [b.sub, a.account, birch.id])),
      acmeSubJuniperAccount: said(await asApp(OWNER, 'Acme', ERASE, [a.sub, j.account, acme.id])),
      juniper: said(await asApp(OWNER, 'Acme', ERASE, [j.sub, j.account, juniper.id])),
      acmePlaceBirchContact: said(await asApp(OWNER, 'Acme', ERASE, [a.sub, a.account, birch.id])),
    };
    expect(tries).toEqual({
      birch: ERASE_REFUSED,
      birchSubAcmeAccount: ERASE_REFUSED,
      acmeSubJuniperAccount: ERASE_REFUSED,
      juniper: ERASE_REFUSED,
      acmePlaceBirchContact: 'P0002 No Contact to erase: it is not in this Sub-account, or it is erased already.',
    });
    expect({
      acme: (await contactRow(acme.id)).erased_at,
      birch: (await contactRow(birch.id)).erased_at,
      juniper: (await contactRow(juniper.id)).erased_at,
      rows: [...(await erasureRows(acme.id)), ...(await erasureRows(birch.id)), ...(await erasureRows(juniper.id))],
      birchRead: codeOf(await owner('Birch').call('contacts.get', { id: birch.id })),
    }).toEqual({ acme: null, birch: null, juniper: null, rows: [], birchRead: 'ok' });
  });

  it("regression: at Account scope (no Sub-account sealed), even the Owner naming Acme's place and Contact is refused", async () => {
    const a = await placeOf(acme.id);
    expect(said(await asApp(OWNER, null, ERASE, [a.sub, a.account, acme.id]))).toBe(ERASE_REFUSED);
    expect({ erased: (await contactRow(acme.id)).erased_at, rows: await erasureRows(acme.id) }).toEqual({ erased: null, rows: [] });
  });

  it('regression: the app role with no tenant at all (what only a restore replay on the migration role may do) is refused', async () => {
    const a = await placeOf(acme.id);
    expect(said(await probe(() => h.pools.app.query(ERASE, [a.sub, a.account, acme.id])))).toBe(ERASE_REFUSED);
    expect({ erased: (await contactRow(acme.id)).erased_at, rows: await erasureRows(acme.id) }).toEqual({ erased: null, rows: [] });
  });

  it("regression: Sam, whose Role may view, add and edit Contacts but not delete them (contacts.erase's right), is refused in Acme; the same Role with delete erases (the control), and the worker completes it", async () => {
    const a = await placeOf(acme.id);
    const control = await person(h, 'Bartholomew', 'Penhaligon', 'Acme', { city: 'Falmouth' });
    const refused = await withRole(h, 'Sam', { rights: { contacts: ['view', 'create', 'edit'] } }, async () => said(await asAppIn(await h.tenant('Sam', 'Acme'), ERASE, [a.sub, a.account, acme.id])));
    const allowed = await withRole(h, 'Sam', { rights: { contacts: ['view', 'create', 'edit', 'delete'] } }, async () => said(await asAppIn(await h.tenant('Sam', 'Acme'), ERASE, [a.sub, a.account, control.id])));
    expect({ refused, allowed }).toEqual({ refused: ERASE_REFUSED, allowed: 'changed 1' });
    expect({ acme: (await contactRow(acme.id)).erased_at, rows: await erasureRows(acme.id) }).toEqual({ acme: null, rows: [] });
    await completed(control.id);
    const row = await contactRow(control.id);
    expect({ erased: row.erased_at !== null, first: row.first_name, email: row.email, rows: (await erasureRows(control.id)).length }).toEqual({ erased: true, first: 'Erased', email: null, rows: 1 });
  });

  it("regression: the Owner's raw call in Acme for an Acme Contact erases (the definer's allowed path), and a second call answers that nothing is left to erase", async () => {
    const a = await placeOf(acme.id);
    const first = said(await asApp(OWNER, 'Acme', ERASE, [a.sub, a.account, acme.id]));
    const again = said(await asApp(OWNER, 'Acme', ERASE, [a.sub, a.account, acme.id]));
    expect({ first, again }).toEqual({ first: 'changed 1', again: 'P0002 No Contact to erase: it is not in this Sub-account, or it is erased already.' });
    await completed(acme.id);
    expect((await erasureRows(acme.id)).length).toBe(1);
  });
});

describe("a real erasure still completes on every path, and other modules' triggers still run", () => {
  let order: Template;
  const FORM_EMAIL = { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true };
  const FORM_NOTE = { key: 'note', label: 'What can we help with?', type: 'text' };
  let formId = '';
  let birchFormId = '';
  const visitor = (subAccount = 'Acme'): Driver => h.anonymous('Harbor Digital', subAccount).driver('rest');

  async function form(subAccount: string): Promise<string> {
    const made = ok<{ id: string }>(await owner(subAccount).call('sites.forms.create', { name: `Garden design enquiry ${randomUUID().slice(0, 6)}`, fields: [FORM_EMAIL, FORM_NOTE] }), 'building the enquiry form');
    ok(await owner(subAccount).call('sites.forms.update', { id: made.id, publish: true }), 'publishing it');
    return made.id;
  }
  async function traces(p: Person, subAccount = 'Acme'): Promise<{ doc: string; submission: string; note: string }> {
    const doc = ok<Doc>(await owner(subAccount).call('payments.documents.create', { templateId: subAccount === 'Acme' ? order.id : birchOrder.id, recipients: [{ contactId: p.id }] }), `a draft for ${p.name}`);
    const note = `${p.name} would like a quote for a walled kitchen garden`;
    const sent = ok<{ submissionId: string }>(await visitor(subAccount).call('sites.forms.submit', { formId: subAccount === 'Acme' ? formId : birchFormId, answers: { email: p.email, note } }), `${p.name} submitting the enquiry`);
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<{ contact_id: string | null }>('SELECT contact_id FROM sites_submissions WHERE id = $1', [sent.submissionId]);
    if (rows[0]?.contact_id !== p.id) throw new Error(`setup: the submission names ${rows[0]?.contact_id}, not ${p.id}`);
    return { doc: doc.id, submission: sent.submissionId, note };
  }
  async function traceState(t: { doc: string; submission: string; note: string }, subAccount = 'Acme') {
    const doc = ok<Doc>(await owner(subAccount).call('payments.documents.get', { id: t.doc }), 'reading the document');
    const { rows } = await h.pools.admin.query<{ answers: unknown; contact_id: string | null }>('SELECT answers, contact_id FROM sites_submissions WHERE id = $1', [t.submission]);
    const s = rows[0];
    return { document: doc.status, submissionBlank: s !== undefined && JSON.stringify(s.answers) === '{}' && s.contact_id === null, submissionKeepsNote: JSON.stringify(s?.answers ?? {}).includes(t.note) };
  }
  const GONE = { document: 'withdrawn', submissionBlank: true, submissionKeepsNote: false };
  const KEPT = { document: 'draft', submissionBlank: false, submissionKeepsNote: true };

  let birchOrder: Template;
  let birchCanary: Person;
  let birchTraces: { doc: string; submission: string; note: string };
  beforeAll(async () => {
    order = await template(h, { body: prose(clientTree()) });
    birchOrder = await template(h, { body: prose(clientTree()) }, 'Birch');
    formId = await form('Acme');
    birchFormId = await form('Birch');
    birchCanary = await person(h, 'Eilidh', 'MacSween', 'Birch', { city: 'Stornoway' });
    birchTraces = await traces(birchCanary, 'Birch');
  }, 5 * 60_000);

  it('regression: through REST (contacts.erase), the Contact is erased, the worker completes it and blanks the Activity log, the draft is withdrawn and the submission blanked', async () => {
    const p = await edited('Percival', 'Lightfoot', 'Whitby');
    const t = await traces(p);
    expect(await traceState(t), 'guard: before').toEqual(KEPT);
    expect(await linesNaming(p.id, ['Whitby']), 'guard: the Activity log names the city before').toBeGreaterThan(0);
    ok(await owner().call('contacts.erase', { id: p.id }), 'erasing Percival');
    expect(await erasedThrough(p, 'Whitby')).toEqual(ERASED);
    expect(await traceState(t)).toEqual(GONE);
  });

  it("regression: through MCP, an assistant's erase waits for a person, and once the Owner approves it the same call erases, and the worker completes it", async () => {
    const p = await edited('Georgiana', 'Featherstonehaugh', 'Lyme Regis');
    const t = await traces(p);
    const agent = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(await agent.call('contacts.erase', { id: p.id }));
    expect((await contactRow(p.id)).erased_at, 'nothing is erased while it waits').toBeNull();
    ok(await owner().call('approvals.decide', { id: approvalId, decision: 'approve' }), 'the Owner approving');
    ok(await agent.call('contacts.erase', { id: p.id }, { approvalId }), 'the assistant erasing under the approval');
    expect(await erasedThrough(p, 'Lyme Regis')).toEqual(ERASED);
    expect(await traceState(t)).toEqual(GONE);
  });

  it('regression: through a privacy erasure request (erasure-requests.create, then .complete, which includes contacts.erase), the request completes, the Contact is erased and the worker completes it', async () => {
    const p = await edited('Thaddeus', 'Wolstenholme', 'Harrogate');
    const t = await traces(p);
    const asked = ok<{ id: string; status: string }>(await owner().call('erasure-requests.create', { contactId: p.id, source: 'letter', note: 'Signed letter received at the front desk' }), 'logging his request');
    expect(asked.status).toBe('open');
    const done = ok<{ status: string; closedAt: string | null }>(await owner().call('erasure-requests.complete', { id: asked.id }), 'completing it');
    expect([done.status, done.closedAt !== null]).toEqual(['completed', true]);
    expect(await erasedThrough(p, 'Harrogate')).toEqual(ERASED);
    expect(await traceState(t)).toEqual(GONE);
  });

  describe("a restore's replay of the journaled erasure (recovery.replay_entry on the migration role)", () => {
    let p: Person;
    let t: { doc: string; submission: string; note: string };
    let replayed = '';
    beforeAll(async () => {
      p = await edited('Ottoline', 'Gathercole', 'Ludlow');
      t = await traces(p);
      const where = await placeOf(p.id);
      const at = new Date(h.clock.now()).toISOString();
      const entry = { accountId: where.account, id: randomUUID(), subAccountId: where.sub, at, kind: 'erasure', eventType: 'contacts.erased', ref: { contactId: p.id, erasedAt: at } };
      replayed = (await h.pools.migrator.query<{ r: string }>('SELECT recovery.replay_entry($1::jsonb) AS r', [JSON.stringify(entry)])).rows[0]?.r ?? '';
    }, 5 * 60_000);

    it('regression: the replay erases her, the worker completes it and blanks the Activity log, the draft is withdrawn and the submission blanked', async () => {
      expect(replayed).toBe('applied');
      expect(await erasedThrough(p, 'Ludlow')).toEqual(ERASED);
      expect(await traceState(t)).toEqual(GONE);
    });

    it('regression: a second replay changes nothing', async () => {
      const where = await placeOf(p.id);
      const before = await erasureRows(p.id);
      const entry = { accountId: where.account, id: randomUUID(), subAccountId: where.sub, at: new Date(h.clock.now()).toISOString(), kind: 'erasure', eventType: 'contacts.erased', ref: { contactId: p.id } };
      await h.pools.migrator.query('SELECT recovery.replay_entry($1::jsonb)', [JSON.stringify(entry)]);
      expect(await erasureRows(p.id)).toEqual(before);
    });
  });

  it("regression: the Contact in Birch with the same kinds of rows is untouched by every erasure above: still readable, her draft still a draft, her submission whole, no erasure row", async () => {
    expect({
      read: codeOf(await owner('Birch').call('contacts.get', { id: birchCanary.id })),
      erased: (await contactRow(birchCanary.id)).erased_at,
      rows: await erasureRows(birchCanary.id),
      traces: await traceState(birchTraces, 'Birch'),
    }).toEqual({ read: 'ok', erased: null, rows: [], traces: KEPT });
  });
});
