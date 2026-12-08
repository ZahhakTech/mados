// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type { Driver, Harness } from '../src/index.ts';
import { OWNER, asAssigned, code, contact, email, must, ok, rest, said, type ContactOut } from './attack-contacts.ts';
import { STAFF_ACTIONS, asRole, b64 } from './attack-records.ts';

export { OWNER, STAFF_ACTIONS, asAssigned, asRole, b64, code, contact, email, must, ok, rest, said, type ContactOut };

export interface CompanyOut {
  id: string;
  version: number;
  name: string;
  domain: string | null;
  phone: string | null;
  email: string | null;
  ownerId: string | null;
  autoCreated: boolean;
  contactCount: number;
  fields: Record<string, unknown>;
  deletedAt: string | null;
}

export interface ObjectOut {
  id: string;
  kind: string;
  key: string;
  plural: string;
  nameFieldKey: string;
  rightsModule: string;
  fields: { id: string; key: string; name: string; type: string; required: boolean; unique: boolean }[];
  deletedAt: string | null;
}

export interface ObjectRecordOut {
  id: string;
  objectId: string;
  kind: string;
  version: number;
  name: string;
  ownerId: string | null;
  fields: Record<string, unknown>;
  deletedAt: string | null;
}

const run = newId().slice(-6);
let made = 0;
export function fresh(word: string): string {
  return `${word} ${run}-${++made}`;
}

export function domain(word = 'firm'): string {
  return `${word}-${run}-${++made}.example`;
}

export const userId = (h: Harness, name: string) => h.world.user(name).id;

export async function company(h: Harness, input: Record<string, unknown> = {}, d: Driver = rest(h)): Promise<CompanyOut> {
  return ok<CompanyOut>(await d.call('companies.create', { name: fresh('Company'), ...input }), `adding a Company ${JSON.stringify(input)}`);
}

export async function liveWithDomain(h: Harness, domainName: string, subAccount = 'Acme'): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT c.id FROM companies c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.id = c.id
     WHERE c.sub_account_id = $1 AND c.domain = $2 AND r.deleted_at IS NULL ORDER BY c.id`,
    [h.world.subAccount(subAccount).id, domainName],
  );
  return rows.map((r) => r.id);
}

export async function linkedTo(h: Harness, recordId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT CASE WHEN l.from_id = $1 THEN l.to_id ELSE l.from_id END AS id FROM record_links l
     WHERE (l.from_id = $1 OR l.to_id = $1) AND l.deleted_at IS NULL ORDER BY 1`,
    [recordId],
  );
  return rows.map((r) => r.id);
}

export async function withAutoLink<T>(h: Harness, fn: () => Promise<T>, subAccount = 'Acme'): Promise<T> {
  const owner = rest(h, OWNER, subAccount);
  const on = await owner.call('companies.settings.update', { autoLink: true });
  must(on.ok || code(on) === 'invalid_input', `turning the setting on: ${said(on)}`);
  try {
    return await fn();
  } finally {
    const off = await owner.call('companies.settings.update', { autoLink: false });
    must(off.ok || code(off) === 'invalid_input', `turning the setting off: ${said(off)}`);
  }
}

export async function entryAbout(h: Harness, action: string, recordId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $1
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, recordId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry about ${recordId}`);
  return id;
}

export const undo = (d: Driver, entryId: string) => d.call('activity-log.undo', { entryId });

export async function customObject(h: Harness, input: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<ObjectOut> {
  const word = fresh('Thing').replace(/[^A-Za-z0-9 ]/g, ' ');
  const made = ok<{ object: ObjectOut | null }>(
    await rest(h, OWNER, subAccount).call('custom-objects.create', { singular: word, plural: `${word}s`, nameField: { name: 'Title' }, ...input }),
    `defining a custom object ${JSON.stringify(input)}`,
  );
  if (!made.object) throw new Error('custom-objects.create made no object');
  return made.object;
}

export async function objectRecord(h: Harness, o: ObjectOut, fields: Record<string, unknown> = {}, d: Driver = rest(h), extra: Record<string, unknown> = {}): Promise<ObjectRecordOut> {
  return ok<ObjectRecordOut>(
    await d.call('custom-objects.records.create', { objectId: o.id, fields: { title: fresh('Record'), ...fields }, ...extra }),
    `adding a Record of ${o.plural} ${JSON.stringify(fields)}`,
  );
}

export function objectRights(o: ObjectOut, own: readonly (typeof STAFF_ACTIONS)[number][] = STAFF_ACTIONS) {
  return { contacts: STAFF_ACTIONS, notes: STAFF_ACTIONS, 'custom-objects': STAFF_ACTIONS, [o.rightsModule]: own };
}

const entriesIn = async (h: Harness, subAccount: string) =>
  Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [h.world.subAccount(subAccount).id])).rows[0]?.n);

async function liveOrDeleted(h: Harness, id: string): Promise<{ deleted: boolean; version: string } | undefined> {
  const { rows } = await h.pools.admin.query<{ deleted: boolean; version: string }>('SELECT deleted_at IS NOT NULL AS deleted, version::text AS version FROM records WHERE id = $1', [id]);
  return rows[0];
}

export async function otherTenantsSeeNothing(h: Harness): Promise<void> {
  const c = await company(h, { domain: domain() });
  const other = await company(h);
  const o = await customObject(h);
  const r = await objectRecord(h, o);
  const person = await contact(h);
  const calls: [string, Record<string, unknown>][] = [
    ['companies.get', { id: c.id }],
    ['companies.update', { id: c.id, name: 'Taken' }],
    ['companies.delete', { id: c.id }],
    ['companies.merge.preview', { keepId: c.id, mergeId: other.id }],
    ['companies.contacts.link', { contactIds: [person.id] }],
    ['custom-objects.get', { id: o.id }],
    ['custom-objects.update', { id: o.id, singular: 'Taken' }],
    ['custom-objects.delete', { id: o.id }],
    ['custom-objects.records.create', { objectId: o.id, fields: { title: 'Taken' } }],
    ['custom-objects.records.get', { id: r.id }],
    ['custom-objects.records.update', { id: r.id, fields: { title: 'Taken' } }],
    ['custom-objects.records.delete', { id: r.id }],
    ['custom-objects.records.list', { objectId: o.id }],
  ];
  const before = await entriesIn(h, 'Acme');
  for (const who of [h.as('Birch Admin', { subAccount: 'Birch' }), h.as('Owner of Juniper', { subAccount: 'Juniper' }), h.assistant('Birch Admin', { subAccount: 'Birch' })]) {
    for (const d of who.drivers) {
      for (const [tool, input] of calls) {
        const outcome = await d.call(tool, input);
        must(code(outcome) === 'not_found', `${who.label} over ${d.surface}: ${tool} on Acme's object: ${said(outcome)}`);
      }
      const theirs = await d.call('companies.list', { filter: { field: 'domain', op: 'is', value: c.domain } });
      must(theirs.ok && !JSON.stringify(theirs.data).includes(c.id), `${who.label} over ${d.surface}: companies.list by Acme's domain: ${said(theirs)}`);
    }
  }
  must((await entriesIn(h, 'Acme')) === before, 'an entry was written in Acme');
  const stored = await liveOrDeleted(h, c.id);
  must(stored?.deleted === false && stored.version === String(c.version), `Acme's Company changed: ${JSON.stringify(stored)}`);
  must((await liveOrDeleted(h, r.id))?.deleted === false, "Acme's Record was deleted");
}

export async function assignedOnlyHolds(h: Harness): Promise<void> {
  const kim = userId(h, 'Kim');
  const hers = await company(h, { ownerId: kim, phone: '+12025550177' });
  const theirs = await company(h, { name: `${hers.name} Ltd`, phone: '+12025550177' });
  await asAssigned(h, 'Kim', async () => {
    for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
      ok(await d.call('companies.get', { id: hers.id }), `Kim reading her Company over ${d.surface}`);
      for (const [tool, input] of [
        ['companies.get', { id: theirs.id }],
        ['companies.update', { id: theirs.id, name: 'Seen' }],
        ['companies.delete', { id: theirs.id }],
        ['companies.merge.preview', { keepId: hers.id, mergeId: theirs.id }],
      ] as const) {
        const outcome = await d.call(tool, input);
        must(code(outcome) === 'not_found', `Kim: ${tool} on another's over ${d.surface}: ${said(outcome)}`);
      }
      const listed = ok<{ companies: { id: string }[] }>(await d.call('companies.list', { filter: { field: 'name', op: 'contains', value: hers.name } }), 'Kim listing');
      must(listed.companies.map((c) => c.id).join() === hers.id, `Kim's Companies: ${JSON.stringify(listed.companies.map((c) => c.id))}`);
      const pairs = ok<{ pairs: { companyIds: string[] }[] }>(await d.call('companies.duplicates.list', {}), 'Kim listing duplicates');
      must(!pairs.pairs.some((p) => p.companyIds.includes(theirs.id)), "companies.duplicates.list shows Kim a pair with another's Company");
    }
  });
}

export async function autoLinkLinksByDomain(h: Harness): Promise<void> {
  const d = domain('linked');
  const c = await company(h, { domain: d });
  await withAutoLink(h, async () => {
    const ada = await contact(h, { email: `ada@${d.toUpperCase()}` });
    must((await linkedTo(h, ada.id)).includes(c.id), `a Contact on ${d} is not linked to its Company: ${JSON.stringify(await linkedTo(h, ada.id))}`);
    must((await liveWithDomain(h, d)).length === 1, `${d} is held by ${JSON.stringify(await liveWithDomain(h, d))}`);
    const cy = await contact(h, { email: `cy-${run}-${++made}@gmail.com` });
    must((await linkedTo(h, cy.id)).length === 0, 'a Contact on gmail.com is linked');
    must((await liveWithDomain(h, 'gmail.com')).length === 0, 'a Company with the domain gmail.com was made');
  });
}

export async function oneCompanyPerDomainAtOnce(h: Harness): Promise<void> {
  const d = domain('race');
  await withAutoLink(h, () => contact(h, { email: `warm@${domain('warm')}` }));
  await withAutoLink(h, async () => {
    const people = await Promise.all([0, 1, 2, 3].map((i) => rest(h, i % 2 ? 'Sam' : 'Kim').call('contacts.create', { firstName: `Racer ${i}`, email: `racer${i}@${d}` })));
    for (const p of people) must(p.ok, `adding a Contact at once: ${said(p)}`);
    const held = await liveWithDomain(h, d);
    must(held.length === 1, `${d} is held by ${held.length} live Companies`);
    for (const p of people) {
      const id = p.ok ? (p.data as { id: string }).id : '';
      must((await linkedTo(h, id)).join() === held.join(), `${id} is linked to ${JSON.stringify(await linkedTo(h, id))}, not ${JSON.stringify(held)}`);
    }
  });
}

export async function uniqueValuesHold(h: Harness): Promise<void> {
  const o = await customObject(h, { fields: [{ name: 'Code', type: 'text', unique: true }] });
  const value = fresh('CODE');
  const first = await objectRecord(h, o, { code: value });
  const again = await rest(h).call('custom-objects.records.create', { objectId: o.id, fields: { title: 'Again', code: ` ${value.toLowerCase()} ` } });
  must(code(again) === 'invalid_input', `adding a Record with a taken unique value: ${said(again)}`);
  const second = await objectRecord(h, o, { code: fresh('OTHER') });
  const edit = await rest(h).call('custom-objects.records.update', { id: second.id, fields: { code: value } });
  must(code(edit) === 'invalid_input', `editing a Record onto a taken unique value: ${said(edit)}`);
  ok(await rest(h).call('custom-objects.records.delete', { id: first.id }), 'deleting the first');
  ok(await rest(h).call('custom-objects.records.update', { id: second.id, fields: { code: value } }), 'taking its value');
  const back = await rest(h).call('custom-objects.records.restore', { id: first.id });
  must(code(back) === 'invalid_input', `restoring a Record whose unique value is taken: ${said(back)}`);
}

export async function rightsModuleGuardsWrites(h: Harness): Promise<void> {
  const o = await customObject(h);
  const r = await objectRecord(h, o);
  await asRole(h, 'Kim', { rights: objectRights(o, []) }, async () => {
    const kim = rest(h, 'Kim');
    for (const [tool, input] of [
      ['custom-objects.records.create', { objectId: o.id, fields: { title: 'Kim' } }],
      ['custom-objects.records.update', { id: r.id, fields: { title: 'Kim' } }],
      ['custom-objects.records.delete', { id: r.id }],
      ['records.tags.add', { recordId: r.id, tags: ['kim'] }],
    ] as const) {
      const outcome = await kim.call(tool, input);
      must(code(outcome) === 'forbidden', `Kim with no right in ${o.rightsModule}: ${tool}: ${said(outcome)}`);
    }
  });
}
