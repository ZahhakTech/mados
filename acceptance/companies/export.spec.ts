// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM, CO, R, approvalOf, approve, call, checkLink, clock, csvRows, done, entries, fieldOn, forbidden, open, passTo, rest, userId, withRole, without } from '../_support/crm.ts';
import type { Filter } from '../contracts/shared.ts';
import { companySet, ids, waitExport } from './helpers.ts';

const FIVE = ['name', 'domain', 'phone', 'email', 'city'];
const TAG = 'export-120';

async function exported(h: Parameters<typeof checkLink>[0], expect: Expect, d: Driver, filter: Filter, columns: string[], approvalId?: string) {
  const outcome = await call(d, CO.ExportStart, { selection: { filter }, columns }, approvalId ? { approvalId } : undefined);
  const job = expect.done<{ id: string }>(outcome, 'starting the export');
  const out = await waitExport(expect, d, job.id);
  const link = await done(expect, d, R.FileLink, { fileId: out.fileId ?? '' }, 'a link to the file');
  return { job: out, rows: csvRows(await (await checkLink(h, expect, link, 'the export')).text()) };
}

const SET = ['companies.create', 'companies.list', 'companies.export.get'] as const;

export const uses: BindingFile['uses'] = {
  'companies.export.csv.ac1': [...SET],
  'companies.export.csv.ac2': ['companies.create', 'companies.list'],
  'companies.export.csv.ac3': [...SET, 'custom-fields.list', 'custom-fields.create'],
  'companies.export.csv.ac4': [...SET, 'approvals.get', 'approvals.decide'],
  'companies.export.csv.ac5': [...SET],
};

export default {
  'companies.export.csv.ac1': async ({ h, expect }) => {
    const set = await companySet(h, expect, 120, TAG);
    const sam = rest(h, 'Sam');
    const { job, rows } = await exported(h, expect, sam, set.filter, FIVE);
    expect.equal([rows.length - 1, rows[0]?.length], [120, 5], 'the file holds exactly those 120 rows and 5 columns');
    const logged = JSON.stringify(await entries(h, job.id));
    expect.ok(logged.includes('120') && logged.includes(TAG), `the Activity log records a bulk export with the count and filter: ${logged.slice(0, 400)}`);
  },
  'companies.export.csv.ac2': async ({ h, expect }) => {
    const set = await companySet(h, expect, 120, TAG);
    await withRole(h, 'Kim', without('companies', ['export']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, CO.ExportStart, { selection: { filter: set.filter }, columns: FIVE }), `over ${d.surface}`);
    });
  },
  'companies.export.csv.ac3': async ({ h, expect }) => {
    await fieldOn(h, expect, 'company', 'Budget');
    const kim = userId(h, 'Kim');
    const set = await companySet(h, expect, 30, 'export-assigned', (i) => (i < 3 ? { ownerId: kim, fields: { budget: 1 } } : { fields: { budget: 1 } }));
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const d = rest(h, 'Kim');
      const { rows } = await exported(h, expect, d, set.filter, FIVE);
      const hers = await ids(h, expect, set.filter, { who: 'Kim' });
      expect.equal(rows.length - 1, hers.length, 'the file holds only the Companies she owns or follows');
      expect.equal(rows.length - 1, 3, 'her 3');
      expect.ok(!(rows[0] ?? []).some((column) => /budget/i.test(column)), 'and no Budget column');
    });
  },
  'companies.export.csv.ac4': async ({ h, expect }) => {
    const set = await companySet(h, expect, 120, TAG);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, CO.ExportStart, { selection: { filter: set.filter }, columns: FIVE }), 'the assistant exports them');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'no file exists until a person approves');
    await approve(h, expect, approvalId);
    const { job, rows } = await exported(h, expect, assistant, set.filter, FIVE, approvalId);
    expect.equal([job.count, rows.length - 1], [120, 120], 'then a link to exactly those 120 is issued');
  },
  'companies.export.csv.ac5': async ({ h, expect }) => {
    const set = await companySet(h, expect, 120, TAG);
    const sam = rest(h, 'Sam');
    const { job } = await exported(h, expect, sam, set.filter, FIVE);
    const fileId = job.fileId ?? '';
    const old = await done(expect, sam, R.FileLink, { fileId }, 'a link to the export');
    await passTo(h, Date.parse(old.expiresAt) + 60_000);
    const stale = await open(h, old.url);
    expect.ok(stale.status !== 200, `opening the expired link is refused, got ${stale.status}`);
    expect.refused(await call(rest(h, 'Kim'), R.FileLink, { fileId }), 'not_found', 'Kim asking for a fresh link to Sam\'s export');
    const fresh = await done(expect, sam, R.FileLink, { fileId }, 'Sam asking for a fresh link');
    const life = (Date.parse(fresh.expiresAt) - clock(h)) / 1000;
    expect.ok(life > 0 && life <= R.FILE_LINK_MAX_SECONDS, `the fresh link is short-lived again (${life}s)`);
    const response = await open(h, fresh.url);
    expect.equal(response.status, 200, 'the fresh link opens');
    expect.equal(csvRows(await response.text()).length - 1, 120, 'with the same 120 rows');
  },
} satisfies Bindings;
