// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  CO, R, call, checkLink, csv, csvRows, done, forbidden, loggedByAssistant, mapFor, mentions, northwind, oneEntryFor, refused, rest, undoLast, withRole, without,
} from '../_support/crm.ts';
import type { Filter, In } from '../contracts/shared.ts';
import { addedIds, count, rows, waitImport } from './helpers.ts';

let files = 0;

async function run(expect: Expect, d: Driver, data: readonly Record<string, string>[], extra: Partial<In<typeof CO.ImportStart>> = {}) {
  const job = await done(expect, d, CO.ImportStart, { fileName: `companies-${++files}.csv`, contentBase64: csv(data), mapping: mapFor(data), ...extra }, 'starting the import');
  return waitImport(expect, d, job.id);
}

const under = (prefix: string): Filter => ({ field: 'domain', op: 'starts_with', value: `${prefix}-` });

export const uses: BindingFile['uses'] = {
  'companies.import.csv.ac2': ['companies.create', 'records.files.link'],
  'companies.import.csv.ac3': ['companies.create', 'companies.get'],
  'companies.import.csv.ac4': ['companies.list'],
  'companies.import.csv.ac5': ['companies.list'],
  'companies.import.csv.ac6': ['companies.list', 'activity-log.undo'],
};

export default {
  'companies.import.csv.ac1': async ({ h, expect }) => {
    const { rows: data } = rows(300);
    const job = await run(expect, rest(h, 'Sam'), data);
    expect.equal([job.added, job.rejected], [300, 0], '300 Companies are added');
    await oneEntryFor(h, expect, addedIds(job), 'the import');
  },
  'companies.import.csv.ac2': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    const { rows: data } = rows(299);
    data.push({ name: 'Northwind again', domain: n.domain ?? '' });
    const sam = rest(h, 'Sam');
    const job = await run(expect, sam, data);
    expect.equal([job.added, job.rejected], [299, 1], '299 are added and one is rejected');
    const link = await done(expect, sam, R.FileLink, { fileId: job.rejectedFileId ?? '' }, 'the rejected-rows file');
    const lines = csvRows(await (await checkLink(h, expect, link, 'the rejected rows')).text());
    expect.equal(lines.length - 1, 1, 'it lists the one row');
    mentions(expect, lines.slice(1).join(' '), ['Northwind'], 'with the clash named');
  },
  'companies.import.csv.ac3': async ({ h, expect }) => {
    const n = await northwind(h, expect, { phone: '+12025550120' });
    const { rows: data } = rows(299);
    data.push({ name: 'Northwind', domain: n.domain ?? '', phone: '+12025550121' });
    const sam = rest(h, 'Sam');
    const job = await run(expect, sam, data, { updateExisting: true });
    expect.equal([job.added, job.updated, job.rejected], [299, 1, 0], '299 are added and Northwind is updated');
    expect.equal((await done(expect, sam, CO.CompanyGet, { id: n.id }, 'Northwind')).phone, '+12025550121', 'Northwind has the new phone');
  },
  'companies.import.csv.ac4': async ({ h, expect }) => {
    const before = await count(h, expect, { field: 'createdAt', op: 'not_empty' });
    const empty = Buffer.from('name,domain\n').toString('base64');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const message = refused(expect, await call(d, CO.ImportStart, { fileName: 'empty.csv', contentBase64: empty, mapping: { name: 'name', domain: 'domain' } }), 'invalid_input', `a header-only CSV over ${d.surface}`, 'contentBase64');
      mentions(expect, message, ['row'], 'with the reason');
    }
    expect.equal(await count(h, expect, { field: 'createdAt', op: 'not_empty' }), before, 'nothing is written');
  },
  'companies.import.csv.ac5': async ({ h, expect }) => {
    const { prefix, rows: data } = rows(300);
    await withRole(h, 'Kim', without('companies', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, CO.ImportStart, { fileName: 'kim.csv', contentBase64: csv(data), mapping: mapFor(data) }), `starting the import over ${d.surface}`);
      }
    });
    expect.equal(await count(h, expect, under(prefix)), 0, 'nothing is written');
  },
  'companies.import.csv.ac6': async ({ h, expect }) => {
    const { prefix, rows: data } = rows(300);
    const sam = rest(h, 'Sam');
    const job = await run(expect, sam, data);
    const added = addedIds(job);
    expect.equal(added.length, 300, 'the import added 300');
    await undoLast(h, expect, sam, added[0] ?? '', 'undoing the import');
    expect.equal(await count(h, expect, under(prefix)), 0, 'the 300 leave the live Companies');
    expect.equal(await count(h, expect, under(prefix), { trash: true }), 300, 'and move to the trash in one step');
  },
  'companies.import.csv.ac7': async ({ h, expect }) => {
    const { rows: data } = rows(50);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const job = await run(expect, assistant.driver('mcp'), data);
    expect.equal(job.added, 50, 'the 50 are added');
    const added = addedIds(job);
    await oneEntryFor(h, expect, added, 'the import');
    await loggedByAssistant(h, expect, added[0] ?? '', assistant.grant.id, 'Sam', 'the import');
  },
} satisfies Bindings;
