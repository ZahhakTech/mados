// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { R, approvalOf, approve, call, checkLink, csvRows, done, entries, field, forbidden, loggedBy, open, passTo, rest, shaped, userId, withRole } from '../_support/steps.ts';
import { ASSIGNED_REPORTING, CONTACT_TOOLS, KIM, M, USER, dashboard, newContacts, newContactsWidget, shown, stepTag, threeWidgets, window, withoutReporting } from './helpers.ts';

const FILES = ['dashboards.create', 'dashboards.get', 'records.files.link'];

export const uses: BindingFile['uses'] = {
  'reporting.report.export.ac1': [...CONTACT_TOOLS, ...FILES],
  'reporting.report.export.ac2': [...CONTACT_TOOLS, ...FILES, 'custom-fields.list', 'custom-fields.create'],
  'reporting.report.export.ac3': FILES,
  'reporting.report.export.ac4': [...CONTACT_TOOLS, ...FILES, 'dashboards.share', 'custom-fields.list', 'custom-fields.create'],
  'reporting.report.export.ac5': [...CONTACT_TOOLS, ...FILES, 'approvals.get', 'approvals.decide', 'custom-fields.list', 'custom-fields.create'],
  'reporting.report.export.ac6': [...CONTACT_TOOLS, ...FILES, 'custom-fields.list', 'custom-fields.create'],
  'reporting.report.export.ac7': [...CONTACT_TOOLS, ...FILES, 'custom-fields.list', 'custom-fields.create'],
};

async function table(h: Harness, expect: Expect, n: number, owned = 0) {
  await field(h, expect, 'Budget');
  const tag = stepTag('table');
  const { period, value } = await window(h, async () => [
    ...(await newContacts(h, expect, owned, tag, { ownerId: userId(h, KIM), fields: { budget: 10 } })),
    ...(await newContacts(h, expect, n - owned, tag, { fields: { budget: 20 } })),
  ]);
  const board = await dashboard(h, expect, 'sales', [
    newContactsWidget(tag, { period }),
    newContactsWidget(tag, { type: 'table', title: 'New Contacts', period, columns: ['firstName', 'email', 'budget'] }),
  ]);
  const [number, list] = board.widgets;
  if (!number || !list) throw new Error('two widgets expected');
  return { board, number, list, contacts: value };
}

async function file(h: Harness, expect: Expect, d: ReturnType<typeof rest>, fileId: string) {
  return checkLink(h, expect, await done(expect, d, R.FileLink, { fileId }, 'a link to the export'), 'the export');
}

export default {
  'reporting.report.export.ac1': async ({ h, expect }) => {
    const { counts, widgets } = await threeWidgets(h, expect);
    const board = await dashboard(h, expect, 'sales', widgets);
    const opened = await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, "opening 'sales'");
    const out = await done(expect, rest(h, USER), M.ReportExport, { format: 'pdf', dashboardId: board.id }, 'exporting it as a PDF');
    expect.equal([out.kind, out.rows], ['figures', null], 'an export of figures only');
    const exported = board.widgets.map((w) => out.figures.find((f) => f.widgetId === w.id)?.total.value);
    expect.equal(exported, board.widgets.map((w) => shown(expect, opened, w.id, 'the widget')), "the PDF's figures match the dashboard");
    expect.equal(exported, [...counts], 'and the Contacts added');
    const response = await file(h, expect, rest(h, USER), out.fileId);
    expect.ok(Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString() === '%PDF-', 'the file is a PDF');
    await loggedBy(h, expect, out.id, USER, 'the Activity log records the export');
  },
  'reporting.report.export.ac2': async ({ h, expect }) => {
    const { board, list, contacts } = await table(h, expect, 12);
    const out = await done(expect, rest(h, USER), M.ReportExport, { format: 'csv', dashboardId: board.id, widgetId: list.id }, 'exporting the table as a CSV');
    expect.equal([out.kind, out.rows], ['records', 12], 'a bulk export of 12');
    const rows = csvRows(await (await file(h, expect, rest(h, USER), out.fileId)).text());
    expect.equal(rows.length - 1, 12, 'the file holds those 12 rows');
    const emails = rows.slice(1).map((r) => r.find((cell) => cell.includes('@')) ?? '').sort();
    expect.equal(emails, contacts.map((c) => c.email ?? '').sort(), 'exactly the 12 Contacts listed');
    const logged = await entries(h, out.id);
    expect.ok(logged.some((e) => e.action === M.ReportExport.name && e.lines.some((l) => JSON.stringify(l.after).includes('"rows":12'))), 'the Activity log records a bulk export of 12');
  },
  'reporting.report.export.ac3': async ({ h, expect }) => {
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())], KIM);
    await withRole(h, KIM, withoutReporting(['export']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.ReportExport.name, { format: 'pdf', dashboardId: board.id }), 'exporting without export in Reporting');
    });
  },
  'reporting.report.export.ac4': async ({ h, expect }) => {
    const { board, list, contacts } = await table(h, expect, 12, 3);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, shares: [{ userId: userId(h, KIM), access: 'view' }] }, 'Sam shares it with Kim');
    await withRole(h, KIM, ASSIGNED_REPORTING, async () => {
      const out = await done(expect, rest(h, KIM), M.ReportExport, { format: 'csv', dashboardId: board.id, widgetId: list.id }, 'Kim exports the table');
      const rows = csvRows(await (await file(h, expect, rest(h, KIM), out.fileId)).text());
      expect.equal([out.rows, rows.length - 1], [3, 3], 'the file holds only her 3');
      const mine = contacts.slice(0, 3).map((c) => c.email ?? '').sort();
      expect.equal(rows.slice(1).map((r) => r.find((cell) => cell.includes('@')) ?? '').sort(), mine, 'the 3 she owns');
      expect.ok(!(rows[0] ?? []).some((column) => /budget/i.test(column)), 'with no column for the hidden field');
    });
  },
  'reporting.report.export.ac5': async ({ h, expect }) => {
    const { board, list } = await table(h, expect, 12);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const input = { format: 'csv' as const, dashboardId: board.id, widgetId: list.id };
    const approvalId = approvalOf(expect, await assistant.call(M.ReportExport.name, input), 'the assistant exports the table as a CSV');
    const waiting = await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'the approval');
    expect.equal([waiting.status, waiting.count], ['waiting', 12], 'no file exists until a person approves the export of those 12');
    await approve(h, expect, approvalId);
    const out = shaped(expect, M.ReportExport, await assistant.call(M.ReportExport.name, input, { approvalId }), 'the approved export');
    expect.equal(out.rows, 12, 'then the file holds the 12');
    await file(h, expect, assistant, out.fileId);
  },
  'reporting.report.export.ac6': async ({ h, expect }) => {
    const { board, number } = await table(h, expect, 12);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const out = await done(expect, assistant, M.ReportExport, { format: 'pdf', dashboardId: board.id, widgetId: number.id }, 'the assistant exports the number widget as a PDF');
    expect.equal([out.kind, out.figures.map((f) => f.total.value)], ['figures', [12]], 'the file is made without approval, holding the figure 12');
    await file(h, expect, assistant, out.fileId);
  },
  'reporting.report.export.ac7': async ({ h, expect }) => {
    const { board, list } = await table(h, expect, 3);
    const sam = rest(h, USER);
    const out = await done(expect, sam, M.ReportExport, { format: 'csv', dashboardId: board.id, widgetId: list.id }, 'exporting the table');
    const link = await done(expect, sam, R.FileLink, { fileId: out.fileId }, 'a link to the export');
    await passTo(h, Date.parse(link.expiresAt) + 60_000);
    const opened = await open(h, link.url);
    expect.ok(opened.status >= 400, `opening the expired link is refused, got ${opened.status}`);
    await withRole(h, USER, withoutReporting(['view', 'export']), async () => {
      expect.ok(!(await call(sam, R.FileLink, { fileId: out.fileId })).ok, 'a fresh link is checked again: refused once Sam may no longer see Reporting');
    });
    await file(h, expect, sam, out.fileId);
  },
} satisfies Bindings;
