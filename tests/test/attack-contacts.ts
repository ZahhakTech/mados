// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, b64, code, ok, rest } from './attack-records.ts';

export { OWNER, b64, code, ok, rest };

export interface ContactOut {
  id: string;
  version: number;
  firstName: string;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  emails: { value: string; label: string | null; primary: boolean }[];
  phones: { value: string; label: string | null; primary: boolean }[];
  type: string;
  city: string | null;
  companyName: string | null;
  dnd: string[];
  ownerId: string | null;
  followerIds: string[];
  tags: { name: string }[];
  fields: Record<string, unknown>;
  deletedAt: string | null;
}

let made = 0;
const run = newId().slice(-6);

export function email(word = 'c'): string {
  return `${word}-${run}-${++made}@example.com`;
}

export function phone(): string {
  return `+1202${2_000_000 + Math.floor(Math.random() * 7_999_999)}`;
}

export const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 400)}` : JSON.stringify(outcome.error));

export function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function contact(h: Harness, input: Record<string, unknown> = {}, d: Driver = rest(h)): Promise<ContactOut> {
  return ok<ContactOut>(await d.call('contacts.create', { firstName: 'Ada', email: email(), ...input }), `adding ${JSON.stringify(input)}`);
}

export async function getContact(h: Harness, id: string, d: Driver = rest(h)): Promise<ContactOut> {
  return ok<ContactOut>(await d.call('contacts.get', { id }), `reading ${id}`);
}

export async function setDuplicates(h: Harness, duplicates: 'allowed' | 'not-allowed', subAccount = 'Acme', matchFirst?: 'email' | 'phone'): Promise<void> {
  ok(await rest(h, OWNER, subAccount).call('contacts.settings.update', { duplicates, ...(matchFirst ? { matchFirst } : {}) }), 'setting the duplicate rules');
}

export async function noDuplicates<T>(h: Harness, fn: () => Promise<T>): Promise<T> {
  await setDuplicates(h, 'not-allowed');
  try {
    return await fn();
  } finally {
    await setDuplicates(h, 'allowed');
  }
}

async function assignedRoleId(h: Harness): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM roles WHERE name = 'Assigned to me only' AND deleted_at IS NULL");
  const id = rows[0]?.id;
  if (!id) throw new Error('the seed has no "assigned to me only" Role');
  return id;
}

export async function asAssigned<T>(h: Harness, who: string, fn: () => Promise<T>): Promise<T> {
  const owner = await h.tenant(OWNER, null);
  await h.roles.assign(owner, h.world.user(who).id, { roleId: await assignedRoleId(h) });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { builtIn: 'user' });
  }
}

const budgets = new WeakMap<Harness, { id: string; key: string }>();
export async function budget(h: Harness): Promise<{ id: string; key: string }> {
  const known = budgets.get(h);
  if (known) return known;
  const listed = ok<{ fields: { id: string; key: string; name: string }[] }>(await rest(h).call('custom-fields.list', { kind: 'contact' }), 'listing fields');
  const found = listed.fields.find((f) => f.key === 'budget') ?? ok<{ id: string; key: string }>(await rest(h).call('custom-fields.create', { kind: 'contact', name: 'Budget', type: 'money' }), 'adding Budget');
  budgets.set(h, found);
  return found;
}

export async function preview(d: Driver, keepId: string, mergeId: string, pick?: Record<string, 'keep' | 'merge'>): Promise<{ id: string; values: Record<string, unknown>; moves: Record<string, number> }> {
  return ok(await d.call('contacts.merge.preview', { keepId, mergeId, ...(pick ? { pick } : {}) }), 'previewing a merge');
}

export async function merge(d: Driver, keepId: string, mergeId: string, pick?: Record<string, 'keep' | 'merge'>): Promise<ContactOut> {
  const p = await preview(d, keepId, mergeId, pick);
  return ok<ContactOut>(await d.call('contacts.merge.apply', { previewId: p.id }), 'applying a merge');
}

export interface ImportOut {
  id: string;
  rows: number;
  added: number;
  updated: number;
  rejected: number;
  rejectedFileId: string | null;
  results?: { row: number; outcome: string; contactId: string | null; reason: string | null }[];
}

export function importCall(csv: string, mapping: Record<string, string | null>, mode: 'add' | 'update' | 'add-update' = 'add', tags: string[] = []): Record<string, unknown> {
  return { fileName: 'people.csv', contentBase64: b64(csv), mapping, mode, tags };
}

export async function importCsv(d: Driver, csv: string, mapping: Record<string, string | null>, mode: 'add' | 'update' | 'add-update' = 'add', tags: string[] = []): Promise<ImportOut> {
  const started = ok<ImportOut>(await d.call('contacts.import.start', importCall(csv, mapping, mode, tags)), 'importing');
  return ok<ImportOut>(await d.call('contacts.import.get', { id: started.id, results: true }), 'reading the import');
}

export async function download(h: Harness, d: Driver, fileId: string): Promise<string> {
  const { url } = ok<{ url: string }>(await d.call('records.files.link', { fileId }), 'linking the file');
  const response = await h.fetch(url, { method: 'GET', headers: {} });
  must(response.status === 200, `the file host answered ${response.status}`);
  return response.text();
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

export interface StoredContact {
  email: string | null;
  phone: string | null;
  emails: { value: string }[];
  first_name: string;
  city: string | null;
  dnd: string[];
  deleted_at: Date | null;
  erased_at: Date | null;
  version: string;
}

export async function stored(h: Harness, id: string): Promise<StoredContact | undefined> {
  const { rows } = await h.pools.admin.query<StoredContact>(
    `SELECT c.email, c.phone, c.emails, c.first_name, c.city, c.dnd, c.erased_at, r.deleted_at, r.version::text AS version
     FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.id = c.id WHERE c.id = $1`,
    [id],
  );
  return rows[0];
}

export async function holdersOf(h: Harness, value: string, subAccount = 'Acme'): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT c.id FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.id = c.id AND r.deleted_at IS NULL
     WHERE c.sub_account_id = $1 AND (c.emails @> $2::jsonb OR c.phones @> $2::jsonb) ORDER BY c.id`,
    [h.world.subAccount(subAccount).id, JSON.stringify([{ value }])],
  );
  return rows.map((r) => r.id);
}

export interface OutboxRow {
  kind: 'change' | 'business';
  record_kind: string | null;
  record_id: string | null;
  record_version: string | null;
  event_type: string | null;
  data: Record<string, unknown> | null;
}

export async function eventsOf(h: Harness, entryId: string): Promise<OutboxRow[]> {
  const { rows } = await h.pools.admin.query<OutboxRow>(
    'SELECT kind, record_kind, record_id, record_version::text AS record_version, event_type, data FROM outbox_events WHERE activity_id = $1 ORDER BY seq',
    [entryId],
  );
  return rows;
}

export async function otherTenantsSeeNothing(h: Harness): Promise<void> {
  const ada = await contact(h, { phone: phone(), city: 'Paris' });
  const other = await contact(h);
  const acmePreview = await preview(rest(h), ada.id, other.id);
  const exported = ok<{ id: string }>(await rest(h).call('contacts.export.start', { selection: { ids: [ada.id] }, columns: ['email'] }), 'exporting Ada');
  const imported = ok<{ id: string }>(await rest(h).call('contacts.import.start', importCall(`firstName,email\nIvy,${email('ivy')}\n`, { firstName: 'firstName', email: 'email' })), 'importing');
  const calls: [string, Record<string, unknown>][] = [
    ['contacts.get', { id: ada.id }],
    ['contacts.update', { id: ada.id, city: 'Oslo' }],
    ['contacts.delete', { id: ada.id }],
    ['contacts.restore', { id: ada.id }],
    ['contacts.dnd.set', { id: ada.id, channels: 'all', on: true }],
    ['contacts.export-data', { id: ada.id }],
    ['contacts.merge.preview', { keepId: ada.id, mergeId: other.id }],
    ['contacts.merge.apply', { previewId: acmePreview.id }],
    ['contacts.import.get', { id: imported.id }],
    ['contacts.export.get', { id: exported.id }],
  ];
  const acme = h.world.subAccount('Acme').id;
  const count = async () => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [acme])).rows[0]?.n);
  const before = await count();
  for (const who of [h.as('Birch Admin', { subAccount: 'Birch' }), h.as('Owner of Juniper', { subAccount: 'Juniper' }), h.assistant('Birch Admin', { subAccount: 'Birch' })]) {
    for (const d of who.drivers) {
      for (const [tool, input] of calls) {
        const outcome = await d.call(tool, input);
        must(code(outcome) === 'not_found', `${who.label} over ${d.surface}: ${tool} on Acme's Contact: ${said(outcome)}`);
      }
      const byIds = await d.call('contacts.export.start', { selection: { ids: [ada.id] }, columns: ['email'] });
      must(!byIds.ok || (byIds.data as { count: number }).count === 0, `${who.label} over ${d.surface}: exporting Acme's Contact by id: ${said(byIds)}`);
    }
  }
  must((await count()) === before, "an entry was written in Acme");
  const now = await stored(h, ada.id);
  must(now?.city === 'Paris' && now.deleted_at === null && now.dnd.length === 0, `Acme's Contact changed: ${JSON.stringify(now)}`);
}

export async function assignedOnlyLeaksNothing(h: Harness): Promise<void> {
  const kim = h.world.user('Kim').id;
  const hidden = await contact(h, { firstName: 'Hidden', lastName: 'Person', email: email('hidden'), phone: phone() });
  const mine = await contact(h, { firstName: 'Mine', ownerId: kim });
  await noDuplicates(h, async () => {
    await asAssigned(h, 'Kim', async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        const add = await d.call('contacts.create', { firstName: 'Copy', email: hidden.email, ownerId: kim });
        must(code(add) === 'invalid_input' && !said(add).includes(hidden.id) && !said(add).includes('Hidden'), `adding the hidden email over ${d.surface}: ${said(add)}`);
        const edit = await d.call('contacts.update', { id: mine.id, phone: hidden.phone });
        must(code(edit) === 'invalid_input' && !said(edit).includes(hidden.id) && !said(edit).includes('Hidden'), `adding the hidden phone over ${d.surface}: ${said(edit)}`);
        for (const [tool, input] of [
          ['contacts.get', { id: hidden.id }],
          ['contacts.dnd.set', { id: hidden.id, channels: ['sms'], on: true }],
          ['contacts.export-data', { id: hidden.id }],
        ] as const) {
          const outcome = await d.call(tool, input);
          must(code(outcome) === 'not_found', `${tool} on the hidden Contact over ${d.surface}: ${said(outcome)}`);
        }
        const p = await d.call('contacts.merge.preview', { keepId: mine.id, mergeId: hidden.id });
        must(code(p) === 'not_found', `previewing a merge with the hidden Contact over ${d.surface}: ${said(p)}`);
        const exported = ok<{ count: number }>(await d.call('contacts.export.start', { selection: { ids: [mine.id, hidden.id] }, columns: ['firstName', 'email'] }), 'exporting');
        must(exported.count === 1, `the export counted ${exported.count} Contacts, the hidden one included`);
      }
    });
  });
}

export async function upsertMatchesFormats(h: Harness): Promise<void> {
  const number = phone();
  const local = number.slice(2);
  const ada = await contact(h, { email: email('Ada').toLowerCase(), phone: number });
  const at = ada.email ?? '';
  const forms: Record<string, unknown>[] = [
    { email: at.toUpperCase() },
    { email: `  ${at}  ` },
    { phone: `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}` },
    { phone: `${local.slice(0, 3)}.${local.slice(3, 6)}.${local.slice(6)}` },
    { phone: `1-${local.slice(0, 3)}-${local.slice(3, 6)}-${local.slice(6)}` },
    { phone: `001${local}` },
    { phone: `+1 ${local}` },
  ];
  for (const form of forms) {
    const outcome = ok<{ result: string; contact: { id: string } }>(await rest(h).call('contacts.upsert', form), `upserting ${JSON.stringify(form)}`);
    must(outcome.result === 'updated' && outcome.contact.id === ada.id, `upserting ${JSON.stringify(form)} did not match Ada: ${JSON.stringify(outcome)}`);
  }
  must((await holdersOf(h, at)).length === 1 && (await holdersOf(h, number)).length === 1, 'an upsert added a Contact');
}

export async function mergeUndoRestoresBoth(h: Harness): Promise<void> {
  const owner = rest(h);
  const keep = await contact(h, { firstName: 'Keep', tags: ['keep-tag'] });
  const gone = await contact(h, { firstName: 'Gone', city: 'Lyon', phone: phone(), tags: ['gone-tag'] });
  ok(await owner.call('records.notes.create', { recordIds: [gone.id], body: 'Gone note' }), 'a note');
  const merged = await merge(owner, keep.id, gone.id);
  must(merged.city === 'Lyon' && merged.phone === gone.phone, `the merge kept ${JSON.stringify(merged)}`);
  const undone = ok<{ conflicts: unknown[] }>(await owner.call('activity-log.undo', { entryId: await entryAbout(h, 'contacts.merge.apply', keep.id) }), 'undoing the merge');
  must(undone.conflicts.length === 0, `the undo had conflicts: ${JSON.stringify(undone)}`);
  const k = await getContact(h, keep.id);
  must(k.city === null && k.phone === null && k.tags.map((t) => t.name).join() === 'keep-tag', `the kept Contact after undo: ${JSON.stringify(k)}`);
  const g = await getContact(h, gone.id);
  must(g.deletedAt === null && g.city === 'Lyon' && g.tags.map((t) => t.name).join() === 'gone-tag', `the merged Contact after undo: ${JSON.stringify(g)}`);
  const notes = ok<{ entries: unknown[] }>(await owner.call('records.timeline.list', { recordId: gone.id, types: ['note'] }), 'notes');
  must(notes.entries.length === 1, `the merged Contact has ${notes.entries.length} notes after undo`);
}

export async function erasureLeavesNoValues(h: Harness): Promise<void> {
  const secret = email('erase-me');
  const ada = await contact(h, { firstName: 'Erasable', email: secret, city: 'Turin' });
  ok(await rest(h).call('contacts.update', { id: ada.id, city: 'Milan' }), 'an edit');
  ok(await rest(h).call('contacts.erase', { id: ada.id }), 'erasing');
  const until = Date.now() + 10_000;
  for (;;) {
    const e = ok<{ completedAt: string | null }>(await rest(h).call('contacts.erasures.get', { id: ada.id }), 'the erasure');
    if (e.completedAt !== null) break;
    must(Date.now() < until, 'the erasure never completed');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const row = await stored(h, ada.id);
  must(row !== undefined && row.email === null && row.city === null && row.first_name !== 'Erasable', `the row keeps values: ${JSON.stringify(row)}`);
  must((await holdersOf(h, secret)).length === 0, 'the value index keeps the email');
  const { rows } = await h.pools.admin.query<{ n: string }>(
    `SELECT count(*) AS n FROM activity_log_lines WHERE record_id = $1 AND (coalesce(before::text, '') || coalesce(after::text, '')) ~ $2`,
    [ada.id, 'Turin|Milan|Erasable|erase-me'],
  );
  must(Number(rows[0]?.n) === 0, `${rows[0]?.n} Activity log lines keep the Contact's values`);
}

export async function exportHonoursRole(h: Harness): Promise<void> {
  const b = await budget(h);
  const kim = h.world.user('Kim').id;
  const mine = await contact(h, { firstName: 'KimsOwn', ownerId: kim, fields: { [b.key]: 4200 } });
  const theirs = await contact(h, { firstName: 'NotKims', fields: { [b.key]: 9100 } });
  await asAssigned(h, 'Kim', async () => {
    const d = h.as('Kim', { subAccount: 'Acme' }).driver('rest');
    const refused = await d.call('contacts.export.start', { selection: { ids: [mine.id, theirs.id] }, columns: ['firstName', b.key] });
    must(code(refused) === 'invalid_input', `exporting the hidden Budget column: ${said(refused)}`);
    const job = ok<{ fileId: string; count: number }>(await d.call('contacts.export.start', { selection: { ids: [mine.id, theirs.id] }, columns: ['firstName', 'email'] }), 'exporting');
    const text = await download(h, d, job.fileId);
    must(text.includes('KimsOwn') && !text.includes('NotKims') && job.count === 1, `the export holds: ${text}`);
  });
}
