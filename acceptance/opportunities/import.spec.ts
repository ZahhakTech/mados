// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  C, O, OWNER, R, call, checkLink, csv, csvRows, done, entries, forbidden, many, mapFor, micros, notFound, pipeline, poll, rest, stage, undoLast, withRole, without,
  type Pipeline,
} from '../_support/crm.ts';
import { adaWebsite, get, inPipeline, token } from './helpers.ts';

let files = 0;

async function run(expect: Expect, d: Driver, p: Pipeline, rows: readonly Record<string, string>[]) {
  const job = await done(expect, d, O.ImportStart, { fileName: `opportunities-${++files}.csv`, contentBase64: csv(rows), mapping: mapFor(rows), pipelineId: p.id }, 'starting the import');
  return poll(async () => {
    const read = await done(expect, d, O.ImportGet, { id: job.id, results: true }, 'reading the import');
    return read.status === 'finished' ? read : null;
  }, 'the import to finish');
}

async function existing(h: Harness, expect: Expect): Promise<{ emails: string[]; ids: Set<string> }> {
  const filter = { field: 'tags', op: 'is' as const, value: 'opportunity-import' };
  const read = async () => (await done(expect, rest(h, OWNER), C.ContactList, { filter, limit: 500 }, 'the existing Contacts')).contacts.filter((c) => c.email !== null).slice(0, 150);
  let found = await read();
  if (found.length < 150) {
    await many(h, expect, 150 - found.length, () => ({}), 'Acme', ['opportunity-import']);
    found = await read();
  }
  return { emails: found.flatMap((c) => (c.email ? [c.email] : [])), ids: new Set(found.map((c) => c.id)) };
}

function newContacts(job: Awaited<ReturnType<typeof run>>, before: ReadonlySet<string>): string[] {
  return [...new Set((job.results ?? []).flatMap((r) => (r.contactId && !before.has(r.contactId) ? [r.contactId] : [])))];
}

function rows(emails: readonly string[], stageName: (i: number) => string = () => 'New'): Record<string, string>[] {
  return emails.map((email, i) => ({ name: `Imported ${i}`, stage: stageName(i), value: String(1000 + i), email }));
}

function fresh(n: number): string[] {
  const t = token('newcontact');
  return Array.from({ length: n }, (_, i) => `${t}x${i}@example.com`);
}

const opportunityIds = (job: Awaited<ReturnType<typeof run>>) => (job.results ?? []).flatMap((r) => (r.opportunityId ? [r.opportunityId] : []));

export const uses: BindingFile['uses'] = {
  'opportunities.import.csv.ac1': ['pipelines.create', 'contacts.create', 'contacts.list', 'opportunities.list'],
  'opportunities.import.csv.ac2': ['pipelines.create', 'records.files.link'],
  'opportunities.import.csv.ac3': ['pipelines.create', 'contacts.create', 'opportunities.create', 'opportunities.get', 'opportunities.list'],
  'opportunities.import.csv.ac4': ['pipelines.create', 'opportunities.list'],
  'opportunities.import.csv.ac5': ['pipelines.create', 'contacts.create', 'contacts.list', 'contacts.get', 'opportunities.list', 'activity-log.undo'],
};

export default {
  'opportunities.import.csv.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const old = await existing(h, expect);
    const job = await run(expect, rest(h, 'Sam'), p, rows([...old.emails, ...fresh(50)]));
    expect.equal([job.added, job.rejected, job.contactsAdded], [200, 0, 50], '200 Opportunities are added with 50 new Contacts');
    const added = opportunityIds(job);
    expect.equal((await inPipeline(h, expect, p)).sort(), [...added].sort(), 'they are in the pipeline');
    const contacts = newContacts(job, old.ids);
    expect.equal(contacts.length, 50, 'the 50 new Contacts');
    const both = [...added, ...contacts];
    const last = (await entries(h, both)).at(-1);
    expect.ok(last !== undefined && both.every((id) => last.lines.some((l) => l.recordId === id)), 'one Activity log entry lists both');
  },
  'opportunities.import.csv.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const sam = rest(h, 'Sam');
    const job = await run(expect, sam, p, rows(fresh(200), (i) => (i < 10 ? 'Closing' : 'New')));
    expect.equal([job.added, job.rejected], [190, 10], '190 are added and 10 rejected');
    const link = await done(expect, sam, R.FileLink, { fileId: job.rejectedFileId ?? '' }, 'the rejected-rows file');
    const lines = csvRows(await (await checkLink(h, expect, link, 'the rejected rows')).text());
    expect.equal(lines.length - 1, 10, 'the file lists the 10');
    expect.ok(lines.slice(1).every((line) => line.join(',').includes('Closing')), 'each with the stage named');
  },
  'opportunities.import.csv.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const email = `${token('ada')}@example.com`;
    const a = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email }, 'adding Ada');
    const o = await adaWebsite(h, expect, p, 'New', { contactId: a.id });
    const job = await run(expect, rest(h, 'Sam'), p, [{ name: 'Ada website', stage: 'New', value: '9000', email }]);
    expect.equal([job.added, job.updated], [0, 1], 'the row updates her Opportunity');
    expect.equal((await get(expect, rest(h, OWNER), o.id)).value.amountMicros, micros(9000), "Ada's Opportunity has the new value");
    expect.equal(await inPipeline(h, expect, p), [o.id], 'and no second one exists');
    expect.equal(stage(p, 'New'), (await get(expect, rest(h, OWNER), o.id)).stageId, 'in its stage');
  },
  'opportunities.import.csv.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const input = rows(fresh(200));
    await withRole(h, 'Kim', without('opportunities', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, O.ImportStart, { fileName: 'refused.csv', contentBase64: csv(input), mapping: mapFor(input), pipelineId: p.id }), `over ${d.surface}`);
      }
    });
    expect.equal((await inPipeline(h, expect, p)).length, 0, 'nothing is written');
  },
  'opportunities.import.csv.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const old = await existing(h, expect);
    const sam = rest(h, 'Sam');
    const job = await run(expect, sam, p, rows([...old.emails, ...fresh(50)]));
    expect.equal([job.added, job.contactsAdded], [200, 50], 'a finished import added 200 Opportunities and 50 Contacts');
    const added = opportunityIds(job);
    const contacts = newContacts(job, old.ids);
    expect.equal(contacts.length, 50, 'the 50 new Contacts');
    await undoLast(h, expect, sam, added[0] ?? '', 'undoing the import');
    expect.equal((await inPipeline(h, expect, p)).length, 0, 'the 200 Opportunities leave');
    expect.equal((await inPipeline(h, expect, p, undefined, OWNER, true)).length, 200, 'and move to the trash');
    for (const id of contacts) await notFound(expect, sam, id, 'each new Contact moves to the trash');
    const stillThere = (await done(expect, sam, C.ContactList, { filter: { field: 'tags', op: 'is', value: 'opportunity-import' }, limit: 500 }, 'the existing Contacts')).count;
    expect.ok(stillThere >= 150, 'the existing Contacts stay');
  },
} satisfies Bindings;
