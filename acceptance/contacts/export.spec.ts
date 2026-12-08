// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ident,
  C, R, ada, allIds, approvalOf, approve, call, checkLink, contactRights, csvRows, done, entries, field, forbidden, open, passTo, poll, rest, tagSet, userId, withRole,
} from '../_support/steps.ts';
import { APP_TOOLS, appIn, liveAgent } from '../records/principals.ts';

const SIX = ['firstName', 'lastName', 'email', 'phone', 'city', 'type'];

async function finished(expect: Expect, d: Driver, id: string) {
  return poll(async () => {
    const job = await done(expect, d, C.ExportGet, { id }, 'reading the export');
    return job.status === 'finished' ? job : null;
  }, 'the export');
}

export const uses: BindingFile['uses'] = {
  'contacts.export.csv.ac6': ['contacts.export.get', 'contacts.list', 'records.files.link'],
  'contacts.export.csv.ac5': [...APP_TOOLS],
  'contacts.export.csv.ac7': ['contacts.list', 'contacts.get'],
  'contacts.export.csv.ac1': ['contacts.export.get', 'contacts.list'],
  'contacts.export.csv.ac3': ['contacts.export.get', 'contacts.list', 'custom-fields.list', 'custom-fields.create'],
  'contacts.export.csv.ac4': ['contacts.export.get', 'contacts.list', 'approvals.get', 'approvals.decide'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'contacts.export.csv.ac5': async ({ h, expect }) => {
    const app = await appIn(h, expect, ['contacts.view', 'contacts.export', 'sensitive.bulk-export'], ['contacts.view']);
    const outcome = await call(app.driver, C.ExportStart, { selection: { filter: { field: 'firstName', op: 'not_empty' } }, columns: SIX });
    const message = outcome.ok ? '' : outcome.error.message;
    forbidden(expect, outcome, 'an App without the export scope exporting through REST');
    expect.ok(/export/i.test(message), `the refusal names the missing scope: ${message}`);
  },
  'contacts.export.csv.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const agent = liveAgent(h, ['contacts.export.start', 'contacts.list', 'contacts.get']);
    forbidden(expect, await call(agent.driver, C.ExportStart, { selection: { filter: { field: 'firstName', op: 'not_empty' } }, columns: SIX }), 'the Live AI agent exporting Contacts');
    const listed = await call(agent.driver, C.ContactList, { limit: 200 });
    if (listed.ok) {
      const data = listed.data as { contacts: unknown[]; count: number };
      expect.equal([data.contacts.length, data.count], [0, 0], 'the Live AI agent lists no Contact');
    }
    expect.ok(!JSON.stringify(listed).includes(a.email ?? ident(h, 'ada@example.com')), 'nothing about the Contacts is disclosed');
  },
  'contacts.export.csv.ac1': async ({ h, expect }) => {
    const set = await tagSet(h, expect, 1234, 'export-1234');
    const sam = rest(h, 'Sam');
    const job = await done(expect, sam, C.ExportStart, { selection: { filter: set.filter }, columns: SIX }, 'exporting with 6 columns');
    const out = await finished(expect, sam, job.id);
    const response = await checkLink(h, expect, await done(expect, sam, R.FileLink, { fileId: out.fileId ?? '' }, 'a link to the file'), 'the export');
    const rows = csvRows(await response.text());
    expect.equal([rows.length - 1, rows[0]?.length], [1234, 6], 'the file holds exactly those 1,234 rows and 6 columns');
    const logged = JSON.stringify(await entries(h, job.id));
    expect.ok(logged.includes('1234') && logged.includes('export-1234'), 'the Activity log records a bulk export with the count and filter');
  },
  'contacts.export.csv.ac2': async ({ h, expect }) => {
    const set = await tagSet(h, expect, 1234, 'export-1234');
    await withRole(h, 'Kim', { rights: contactRights(['export']) }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.ExportStart, { selection: { filter: set.filter }, columns: SIX }), `over ${d.surface}`);
    });
  },
  'contacts.export.csv.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const kim = userId(h, 'Kim');
    const set = await tagSet(h, expect, 30, 'export-assigned', (i) => (i < 3 ? { ownerId: kim, fields: { budget: 1 } } : { fields: { budget: 1 } }));
    await withRole(h, 'Kim', 'assigned', async () => {
      const d = rest(h, 'Kim');
      const job = await done(expect, d, C.ExportStart, { selection: { filter: set.filter }, columns: SIX }, 'exporting every column she is offered');
      const out = await finished(expect, d, job.id);
      const rows = csvRows(await (await checkLink(h, expect, await done(expect, d, R.FileLink, { fileId: out.fileId ?? '' }, 'a link'), 'the export')).text());
      expect.equal(rows.length - 1, (await allIds(h, expect, set.filter, { who: 'Kim' })).length, 'the file holds only the Contacts she owns or follows');
      expect.equal(rows.length - 1, 3, 'her 3');
      expect.ok(!(rows[0] ?? []).some((column) => /budget/i.test(column)), 'and no column for the hidden field');
    });
  },
  'contacts.export.csv.ac4': async ({ h, expect }) => {
    const set = await tagSet(h, expect, 1234, 'export-1234');
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const input = { selection: { filter: set.filter }, columns: SIX };
    const approvalId = approvalOf(expect, await call(assistant, C.ExportStart, input), 'the assistant exports them');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'no file exists until a person approves');
    await approve(h, expect, approvalId);
    const job = expect.done<{ id: string }>(await call(assistant, C.ExportStart, input, { approvalId }), 'the approved export');
    const out = await finished(expect, assistant, job.id);
    expect.equal(out.count, 1234, 'exactly those 1,234');
    await checkLink(h, expect, await done(expect, assistant, R.FileLink, { fileId: out.fileId ?? '' }, 'a link is issued'), 'the export');
  },
  'contacts.export.csv.ac6': async ({ h, expect }) => {
    const set = await tagSet(h, expect, 30, 'export-expiry');
    const sam = rest(h, 'Sam');
    const job = await done(expect, sam, C.ExportStart, { selection: { filter: set.filter }, columns: SIX }, 'exporting them');
    const out = await finished(expect, sam, job.id);
    const link = await done(expect, sam, R.FileLink, { fileId: out.fileId ?? '' }, 'a link to the file');
    await passTo(h, Date.parse(link.expiresAt) + 60_000);
    const opened = await open(h, link.url);
    expect.ok(opened.status >= 400, `the expired link is refused, got ${opened.status}`);
    await withRole(h, 'Kim', { rights: contactRights(['view', 'export']) }, async () => {
      expect.ok(!(await call(rest(h, 'Kim'), R.FileLink, { fileId: out.fileId ?? '' })).ok, 'a User who may not see Contacts gets no fresh link');
    });
    await checkLink(h, expect, await done(expect, sam, R.FileLink, { fileId: out.fileId ?? '' }, 'Sam asks again, through the permission check'), 'the fresh link');
  },
} satisfies Bindings;
