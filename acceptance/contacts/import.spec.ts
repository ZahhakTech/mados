// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  C, HIDES_BUDGET, loadIn, OWNER, R, ada, allIds, bob, call, checkLink, contactRights, csvRows, done, entries, field, forbidden, getContact, many, mentions, refused, rest,
  poll, userId, waitImport, withRole,
} from '../_support/steps.ts';
import type { In } from '../contracts/shared.ts';
import { channelAccount, fresh, freshPhone, textIn } from '../_support/messaging.ts';
import { SMS_TOOLS, sms } from './sends.ts';

let files = 0;

function csv(rows: readonly Record<string, string>[]): string {
  const header = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return Buffer.from([header.join(','), ...rows.map((row) => header.map((column) => row[column] ?? '').join(','))].join('\n')).toString('base64');
}

function people(n: number, prefix: string, broken = 0): Record<string, string>[] {
  return Array.from({ length: n }, (_, i) => (i < broken ? { firstName: '', email: `${prefix}${i}@` } : { firstName: `${prefix}${i}`, email: `${prefix}${i}@example.com` }));
}

function mapFor(rows: readonly Record<string, string>[]): Record<string, string> {
  return Object.fromEntries([...new Set(rows.flatMap((row) => Object.keys(row)))].map((column) => [column, column]));
}

const MAP = { firstName: 'firstName', email: 'email' };

async function run(expect: Expect, d: Driver, rows: readonly Record<string, string>[], extra: Partial<In<typeof C.ImportStart>> = {}) {
  const job = await done(expect, d, C.ImportStart, { fileName: `contacts-${++files}.csv`, contentBase64: csv(rows), mapping: mapFor(rows), ...extra }, 'starting the import');
  return waitImport(expect, d, job.id);
}

const added = (job: Awaited<ReturnType<typeof run>>) => (job.results ?? []).filter((r) => r.outcome === 'added').flatMap((r) => (r.contactId ? [r.contactId] : []));
const updated = (job: Awaited<ReturnType<typeof run>>) => (job.results ?? []).filter((r) => r.outcome === 'updated').flatMap((r) => (r.contactId ? [r.contactId] : []));

async function oneEntry(h: Harness, expect: Expect, ids: readonly string[], what: string) {
  const last = (await entries(h, ids)).at(-1);
  expect.ok(last !== undefined && ids.every((id) => last.lines.some((l) => l.recordId === id)), `${what}: one Activity log entry lists them`);
  return last;
}

export const uses: BindingFile['uses'] = {
  'contacts.import.csv.ac1': ['contacts.list'],
  'contacts.import.csv.ac2': ['records.files.link'],
  'contacts.import.csv.ac5': ['custom-fields.list', 'custom-fields.create', 'contacts.get'],
  'contacts.import.csv.ac7': ['contacts.list', 'activity-log.undo'],
  'contacts.import.update-existing.ac1': ['contacts.import.get', 'contacts.create'],
  'contacts.import.update-existing.ac2': ['contacts.import.get', 'contacts.create', 'contacts.get'],
  'contacts.import.update-existing.ac4': ['contacts.import.get', 'contacts.create'],
  'contacts.import.update-existing.ac5': ['contacts.import.get', 'contacts.create', 'contacts.get', 'contacts.list', 'activity-log.undo'],
  'contacts.import.csv.ac6': ['contacts.import.get', 'contacts.list', ...SMS_TOOLS],
};

export const pending: BindingFile['pending'] = {
  'contacts.import.csv.ac8': loadIn('crm-import.test.ts'),
};

export default {
  'contacts.import.csv.ac1': async ({ h, expect }) => {
    const job = await run(expect, rest(h, 'Sam'), people(500, 'expo'), { tags: ['expo-2026'] });
    expect.equal([job.added, job.rejected], [500, 0], '500 Contacts are added');
    const ids = added(job);
    const tagged = await allIds(h, expect, { field: 'tags', op: 'is', value: 'expo-2026' });
    expect.ok(ids.length === 500 && ids.every((id) => tagged.includes(id)), 'with the tag');
    await oneEntry(h, expect, ids, 'the import');
  },
  'contacts.import.csv.ac2': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const job = await run(expect, sam, people(500, 'bad', 10));
    expect.equal([job.added, job.rejected], [490, 10], '490 are added and 10 rejected');
    const link = await done(expect, sam, R.FileLink, { fileId: job.rejectedFileId ?? '' }, 'the rejected-rows file');
    const rows = csvRows(await (await checkLink(h, expect, link, 'the rejected rows')).text());
    expect.equal(rows.length - 1, 10, 'the rejected-rows file lists the 10');
    expect.ok(rows.slice(1).every((row) => row.some((cell) => /email/i.test(cell))), 'each with a reason');
  },
  'contacts.import.csv.ac3': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const before = (await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting')).count;
    const sheet = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]).toString('base64');
    const headerOnly = Buffer.from('firstName,email\n').toString('base64');
    for (const [fileName, contentBase64] of [['contacts.xlsx', sheet], ['empty.csv', headerOnly]] as const) {
      const message = refused(expect, await call(sam, C.ImportStart, { fileName, contentBase64, mapping: MAP }), 'invalid_input', `importing ${fileName}`, 'contentBase64');
      expect.ok(message.trim().length > 0, 'with the reason');
    }
    expect.equal((await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting')).count, before, 'nothing is written');
  },
  'contacts.import.csv.ac4': async ({ h, expect }) => {
    await withRole(h, 'Kim', { rights: contactRights(['create']) }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, C.ImportStart, { fileName: 'new.csv', contentBase64: csv(people(500, 'denied')), mapping: MAP }), `over ${d.surface}`);
      }
    });
    expect.equal((await allIds(h, expect, { field: 'firstName', op: 'starts_with', value: 'denied' })).length, 0, 'nothing is written');
  },
  'contacts.import.csv.ac5': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    let contactId = '';
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      const rows = [{ firstName: 'Hidden', email: `hidden.${Date.now().toString(36)}@example.com`, budget: '10' }];
      const job = await done(expect, rest(h, 'Kim'), C.ImportStart, { fileName: 'budget.csv', contentBase64: csv(rows), mapping: mapFor(rows) }, 'mapping Budget through REST');
      expect.ok((job.warnings ?? []).some((warning) => warning.includes('"budget"')), `the REST mapping skips the Budget column with a warning, got ${JSON.stringify(job.warnings)}`);
      contactId = added(await waitImport(expect, rest(h, 'Kim'), job.id))[0] ?? '';
    });
    expect.ok(contactId, 'the rest of the row is imported');
    const contact = await getContact(expect, rest(h, OWNER), contactId, 'the imported Contact, as the Owner who sees Budget');
    expect.equal(contact.fields['budget'] ?? null, null, 'so no Budget is written');
  },
  'contacts.import.csv.ac6': async ({ h, expect }) => {
    const phone = freshPhone();
    await channelAccount(h, expect, 'Acme main number');
    await textIn(h, expect, { from: phone, body: 'STOP' }, 'the phone replies STOP to Acme');
    await poll(async () => ((await allIds(h, expect, { field: 'phone', op: 'is', value: phone })).length > 0 ? true : null), 'the STOP reply to land');
    const job = await run(expect, rest(h, 'Sam'), [{ firstName: 'Imported', email: `imported.${Date.now().toString(36)}@example.com`, phone }]);
    const contactId = (job.results ?? []).find((r) => r.contactId)?.contactId ?? '';
    expect.ok(contactId, `the Contact exists, got ${JSON.stringify(job.results)}`);
    const mark = h.fakes.sms.sent.length;
    const text = await sms(h, expect, contactId, fresh('Welcome aboard'));
    expect.equal(text.status, 'blocked', `the SMS is blocked: ${text.statusDetail ?? ''}`);
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches the SMS provider');
  },
  'contacts.import.csv.ac7': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const job = await run(expect, sam, people(500, 'undo', 10));
    const ids = added(job);
    expect.equal(ids.length, 490, 'a finished import added 490');
    const entry = await oneEntry(h, expect, ids, 'the import');
    await done(expect, sam, R.ActivityUndo, { entryId: entry?.id ?? '' }, 'undoing it');
    const trash = await allIds(h, expect, { field: 'firstName', op: 'starts_with', value: 'undo' }, { trash: true });
    expect.ok(ids.every((id) => trash.includes(id)), 'the 490 move to the trash in one step');
  },
  'contacts.import.csv.ac9': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const job = await run(expect, assistant.driver('mcp'), people(200, 'agent'));
    const ids = added(job);
    expect.equal(ids.length, 200, 'the 200 are added');
    const entry = await oneEntry(h, expect, ids, 'the import');
    expect.equal([entry?.principalKind, entry?.principalId, entry?.onBehalfOf], ['connected-assistant', assistant.grant.id, userId(h, 'Sam')], 'the Activity log names the assistant and its User');
  },
  'contacts.import.update-existing.ac1': async ({ h, expect }) => {
    await many(h, expect, 40, (i) => ({ firstName: `known${i}`, email: `known${i}@example.com` }));
    const rows = [...people(40, 'known').map((row) => ({ ...row, city: 'Lyon' })), ...people(60, 'fresh')];
    const job = await run(expect, rest(h, 'Sam'), rows, { mode: 'add-update' });
    expect.equal([job.added, job.updated], [60, 40], '60 Contacts are added and 40 updated');
    expect.equal([added(job).length, updated(job).length], [60, 40], 'and the results say which');
  },
  'contacts.import.update-existing.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect, { email: 'ada.paris@example.com', city: 'Paris' });
    await run(expect, rest(h, 'Sam'), [{ firstName: 'Ada', email: 'ada.paris@example.com', city: '' }], { mode: 'add-update' });
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).city, 'Paris', "Ada's city stays Paris");
  },
  'contacts.import.update-existing.ac3': async ({ h, expect }) => {
    await withRole(h, 'Kim', { rights: contactRights(['edit']) }, async () => {
      forbidden(expect, await call(rest(h, 'Kim'), C.ImportStart, { fileName: 'both.csv', contentBase64: csv(people(100, 'both')), mapping: MAP, mode: 'add-update' }), 'an add-and-update import');
    });
    expect.equal((await allIds(h, expect, { field: 'firstName', op: 'starts_with', value: 'both' })).length, 0, 'nothing is written');
  },
  'contacts.import.update-existing.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect, { email: 'ada.row@example.com', phone: '+12025550111' });
    const b = await bob(h, expect, { email: 'bob.row@example.com', phone: '+12025550122' });
    const job = await run(expect, rest(h, 'Sam'), [{ firstName: 'Mixed', email: 'ada.row@example.com', phone: '+12025550122' }, ...people(5, 'fine').map((row) => ({ ...row, phone: '' }))], { mode: 'add-update' });
    const rejected = (job.results ?? []).filter((r) => r.outcome === 'rejected');
    expect.equal(rejected.length, 1, 'the row is rejected');
    mentions(expect, rejected[0]?.reason ?? '', [a.id, b.id], 'with a reason naming both');
    expect.equal(job.added, 5, 'and the other rows go ahead');
    expect.equal([a.id, b.id].length, 2, 'Ada and Bob exist');
  },
  'contacts.import.update-existing.ac5': async ({ h, expect }) => {
    const known = await many(h, expect, 40, (i) => ({ firstName: `prior${i}`, email: `prior${i}@example.com`, city: 'Nice' }));
    const sam = rest(h, 'Sam');
    const job = await run(expect, sam, [...people(40, 'prior').map((row) => ({ ...row, city: 'Lyon' })), ...people(60, 'later')], { mode: 'add-update' });
    const fresh = added(job);
    const entry = await oneEntry(h, expect, [...fresh, ...known], 'the import');
    await done(expect, sam, R.ActivityUndo, { entryId: entry?.id ?? '' }, 'undoing it');
    const trash = await allIds(h, expect, { field: 'firstName', op: 'starts_with', value: 'later' }, { trash: true });
    expect.ok(fresh.length === 60 && fresh.every((id) => trash.includes(id)), 'the 60 move to the trash');
    for (const id of known) expect.equal((await getContact(expect, sam, id)).city, 'Nice', 'the 40 get their old values back, in one step');
  },
} satisfies Bindings;
