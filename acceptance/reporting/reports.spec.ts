// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import { BIRCH_ADMIN, done, forbidden, mentions, rest, userId, withRole } from '../_support/steps.ts';
import { ASSIGNED_REPORTING, CONTACT_TOOLS, KIM, M, USER, newContacts, newContactsWidget, stepTag, total, twoPeriods, window, withoutReporting } from './helpers.ts';
import { reportPage, reportingPage, toastSaying, undoInToast } from './web.ts';

export const uses: BindingFile['uses'] = {
  'reporting.report.create.ac1': [...CONTACT_TOOLS, 'reports.get'],
  'reporting.report.create.ac3': ['metrics.custom.create', 'dashboards.create', 'dashboard-templates.create'],
  'reporting.report.create.ac4': [...CONTACT_TOOLS],
  'reporting.report.create.ac5': ['activity-log.undo', 'reports.get'],
};

type Run = Awaited<ReturnType<typeof run>>;

function run(expect: Expect, d: Driver, input: In<typeof M.ReportRun>, what: string) {
  return done(expect, d, M.ReportRun, input, what);
}

function section(result: Run, title: string) {
  const found = result.sections.find((s) => (s.title ?? '').toLowerCase().includes(title));
  if (!found) throw new Error(`the report has no section about ${title}: ${result.sections.map((s) => s.title).join(', ')}`);
  return found;
}

async function twoSections(h: Harness, expect: Expect, tag: string, period?: { from: string; to: string }) {
  return done(
    expect,
    rest(h, USER),
    M.ReportCreate,
    {
      name: 'new Contacts',
      sections: [
        { kind: 'heading', title: 'This month' },
        { kind: 'figure', title: 'new Contacts', widget: newContactsWidget(tag, period ? { period } : {}) },
        { kind: 'text', text: 'Notes for the team' },
      ],
    },
    'Sam builds a report',
  );
}

export default {
  'reporting.report.create.ac1': async ({ h, expect }) => {
    const { current } = await twoPeriods(
      h,
      () => newContacts(h, expect, 2, stepTag('before')),
      () => newContacts(h, expect, 4, stepTag('last')),
    );
    const name = `monthly summary ${stepTag()}`;
    const page = await reportingPage(h, USER);
    await page.getByTestId('report-new').click({ timeout: 20_000 });
    await page.getByTestId('report-name').fill(name);
    await page.getByTestId('report-from').click();
    await page.getByTestId('report-from-monthly-summary').click();
    await page.getByTestId('report-create').click();
    expect.ok((await toastSaying(page, `${name} created`)) !== null, "building a report from 'monthly summary' on the web");
    await page.locator(`[data-testid="report-page"][data-name="${name}"]`).waitFor({ state: 'visible', timeout: 20_000 });
    const id = new URL(page.url()).searchParams.get('report') ?? '';
    const report = await done(expect, rest(h, USER), M.ReportGet, { id }, 'the report the web made');
    expect.equal([report.name, report.compare], [name, true], 'it is the report built on the web, beside the period before');
    const result = await run(expect, rest(h, USER), { id: report.id, period: current }, 'running it for last month');
    const contacts = section(result, 'contacts');
    expect.equal(contacts.state, 'ok', 'the new Contacts section shows figures');
    expect.equal([total(contacts.result ?? never()), contacts.result?.previous?.total.value], [4, 2], "Acme's 4 new Contacts beside the 2 of the period before");
    const calls = section(result, 'call');
    expect.equal([calls.state, calls.result?.total.value, calls.result?.previous?.total.value], ['ok', 0, 0], 'and the calls section, with no calls in either');
  },
  'reporting.report.create.ac2': async ({ h, expect }) => {
    await withRole(h, KIM, withoutReporting(['create']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.ReportCreate.name, { name: 'monthly summary', library: 'monthly-summary' }), 'building a report without create in Reporting');
    });
  },
  'reporting.report.create.ac3': async ({ h, expect }) => {
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const name = `vip count ${stepTag()}`;
    const metric = await done(expect, birch, M.CustomMetricCreate, { name, kind: 'count', over: 'contact', dateBy: 'createdAt' }, 'a custom Metric only Birch has');
    const board = await done(expect, birch, M.DashboardCreate, { name: 'vip', widgets: [newContactsWidget(stepTag()), { type: 'number', title: 'VIP', metric: metric.key }] }, "Birch's dashboard using it");
    const template = await done(expect, birch, M.TemplateCreate, { dashboardId: board.id, name: `vip template ${stepTag()}` }, 'saving it as a template');
    const report = await done(expect, rest(h, USER), M.ReportCreate, { name: 'vip', templateId: template.id }, 'Sam builds a report from it in Acme');
    const result = await run(expect, rest(h, USER), { id: report.id }, 'running it');
    const missing = result.sections.find((s) => s.state === 'missing-metric');
    expect.ok(missing && missing.result === null, 'the report is saved, and that section shows no figure');
    mentions(expect, missing?.problem ?? '', [name], 'it names the missing Metric');
    expect.ok(result.sections.some((s) => s.state === 'ok'), 'the other section still shows its figure');
  },
  'reporting.report.create.ac4': async ({ h, expect }) => {
    const tag = stepTag('mine');
    const { period } = await window(h, async () => {
      await newContacts(h, expect, 3, tag, { ownerId: userId(h, KIM) });
      await newContacts(h, expect, 9, tag);
    });
    const report = await twoSections(h, expect, tag, period);
    await done(expect, rest(h, USER), M.ReportUpdate, { id: report.id, shares: [{ userId: userId(h, KIM), access: 'view' }] }, 'Sam shares it with Kim');
    expect.equal(total(section(await run(expect, rest(h, USER), { id: report.id }, 'Sam runs it'), 'contacts').result ?? never()), 12, 'Sam sees 12');
    await withRole(h, KIM, ASSIGNED_REPORTING, async () => {
      const result = await run(expect, rest(h, KIM), { id: report.id }, 'Kim runs it');
      expect.equal(total(section(result, 'contacts').result ?? never()), 3, 'it shows 3');
    });
  },
  'reporting.report.create.ac5': async ({ h, expect }) => {
    const report = await twoSections(h, expect, stepTag());
    const page = await reportPage(h, USER, report.id);
    await page.locator('[data-testid="report-section"][data-kind="text"]').getByTestId('section-menu').click({ timeout: 20_000 });
    await page.getByTestId('section-remove').click();
    expect.ok((await toastSaying(page, 'removed')) !== null, 'removing the text section on the web');
    const removed = await done(expect, rest(h, USER), M.ReportGet, { id: report.id }, 'reading it');
    expect.equal(removed.sections.length, 2, 'the section is gone');
    expect.ok(await undoInToast(page, 'removed'), 'undoing it from the toast');
    await page.locator('[data-testid="report-section"][data-kind="text"]').waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
    const back = await run(expect, rest(h, USER), { id: report.id }, 'running the report');
    expect.equal(back.sections.map((s) => s.sectionId), report.sections.map((s) => s.id), 'the section is back');
  },
  'reporting.report.create.ac6': async ({ h, expect }) => {
    const report = await twoSections(h, expect, stepTag());
    expect.refused(await rest(h, BIRCH_ADMIN, 'Birch').call(M.ReportRun.name, { id: report.id }), 'not_found', "the Admin of Birch runs Acme's report by id");
  },
} satisfies Bindings;

function never(): never {
  throw new Error('the section has no figure');
}
