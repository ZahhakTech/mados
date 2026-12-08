// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, OWNER, done, mentions, poll, rest, userId } from '../_support/steps.ts';
import { S, copyIn } from '../_support/setup.ts';
import { CONTACT_TOOLS, LEE, M, dashboard, figureOf, newContacts, newContactsWidget, shown, stepTag, window } from './helpers.ts';
import { dashboardMenu, dashboardPage, toastSaying } from './web.ts';

const OPEN = ['dashboards.create', 'dashboards.get'];

export const uses: BindingFile['uses'] = {
  'reporting.dashboard.template.ac1': [...OPEN, ...CONTACT_TOOLS],
  'reporting.dashboard.template.ac2': OPEN,
  'reporting.dashboard.template.ac3': [...OPEN, 'metrics.custom.create'],
  'reporting.dashboard.template.ac5': OPEN,
  'reporting.dashboard.template.ac6': [...OPEN, ...CONTACT_TOOLS, 'metrics.records'],
  'reporting.dashboard.template.ac4': [...OPEN, ...CONTACT_TOOLS, 'shared-items.create', 'shared-items.link', 'shared-items.publish', 'shared-items.get'],
};


async function birchSales(h: Harness, expect: Expect) {
  const tag = stepTag('copy');
  const { period, value } = await window(h, async () => ({
    birch: await newContacts(h, expect, 3, tag, { subAccount: 'Birch' }),
    cedar: await newContacts(h, expect, 2, tag, { subAccount: 'Cedar' }),
  }));
  const board = await dashboard(h, expect, 'sales', [newContactsWidget(tag, { period }), { type: 'text', text: 'Weekly numbers' }], LEE, 'Birch');
  return { tag, period, board, ...value };
}

const cedarId = (h: Harness) => h.world.subAccount('Cedar').id;

export default {
  'reporting.dashboard.template.ac1': async ({ h, expect }) => {
    const { board } = await birchSales(h, expect);
    const copied = await done(expect, rest(h, LEE, null), M.DashboardCopy, { id: board.id, toClientIds: [cedarId(h)] }, 'Lee copies it into Cedar');
    const copy = copied.copies.find((c) => c.clientId === cedarId(h));
    if (!copy) throw new Error('no copy in Cedar');
    const opened = await done(expect, rest(h, LEE, 'Cedar'), M.DashboardGet, { id: copy.dashboardId }, 'Lee opens the copy');
    const shape = (d: typeof board) => d.widgets.map((w) => ({ type: w.type, metric: w.metric, layout: w.layout, text: w.text }));
    expect.equal(shape(opened.dashboard), shape(board), 'the copy has the same widgets and layout');
    const number = opened.dashboard.widgets[0];
    if (!number) throw new Error('no widget');
    expect.equal(shown(expect, opened, number.id, "the copy's widget"), 2, "and shows Cedar's figures");
  },
  'reporting.dashboard.template.ac2': async ({ h, expect }) => {
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())], LEE, 'Birch');
    const outcome = await rest(h, LEE, 'Birch').call(M.DashboardCopy.name, { id: board.id, toClientIds: [h.world.subAccount('Acme').id] });
    expect.refused(outcome, 'not_found', 'Lee copies it into Acme, outside his reach');
  },
  'reporting.dashboard.template.ac3': async ({ h, expect }) => {
    const name = `vip budget ${stepTag()}`;
    const metric = await done(expect, rest(h, 'Birch Admin', 'Birch'), M.CustomMetricCreate, { name, kind: 'count', over: 'contact', dateBy: 'createdAt' }, "a custom Metric in Birch that Cedar lacks");
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag()), { type: 'number', title: 'VIP', metric: metric.key }], LEE, 'Birch');
    const copied = await done(expect, rest(h, LEE, null), M.DashboardCopy, { id: board.id, toClientIds: [cedarId(h)] }, 'Lee copies it into Cedar');
    const copy = copied.copies[0];
    if (!copy) throw new Error('no copy');
    mentions(expect, copy.missingMetrics.join(' '), [name], 'the copy is made, naming the missing Metric');
    const opened = await done(expect, rest(h, LEE, 'Cedar'), M.DashboardGet, { id: copy.dashboardId }, 'Lee opens the copy');
    const vip = opened.dashboard.widgets[1];
    if (!vip) throw new Error('the copy lost the widget');
    const figure = figureOf(opened, vip.id);
    expect.equal([figure.state, figure.result], ['missing-metric', null], 'that widget shows no figure');
    mentions(expect, figure.problem ?? '', [name], 'and names the missing Metric');
  },
  'reporting.dashboard.template.ac5': async ({ h, expect }) => {
    const one = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())], ADMIN);
    const other = await dashboard(h, expect, 'pipeline', [newContactsWidget(stepTag())], ADMIN);
    expect.equal([one.theme.fromBrand, other.theme.fromBrand], [true, true], "both take the Brand's colours");
    const accent = one.theme.accent.toLowerCase() === '#0b7a75' ? '#7a0b3c' : '#0b7a75';
    const page = await dashboardPage(h, ADMIN, one.id);
    await dashboardMenu(page, 'dashboard-theme');
    await page.getByTestId('theme-accent').fill(accent);
    await page.getByTestId('dashboard-theme-dialog-save').click();
    expect.ok((await toastSaying(page, 'Colour and font saved')) !== null, "changing one dashboard's accent colour on the web");
    const changed = (await done(expect, rest(h, ADMIN), M.DashboardGet, { id: one.id }, 'opening it')).dashboard;
    expect.equal([changed.theme.accent.toLowerCase(), changed.theme.fromBrand], [accent, false], 'that dashboard changes');
    const after = (await done(expect, rest(h, ADMIN), M.DashboardGet, { id: other.id }, 'opening the other')).dashboard;
    expect.equal(after.theme, other.theme, "the other keeps the Brand's colours");
  },
  'reporting.dashboard.template.ac6': async ({ h, expect }) => {
    const owner = userId(h, 'Birch Admin');
    const tag = stepTag('private');
    const { period, value } = await window(h, () => newContacts(h, expect, 3, tag, { subAccount: 'Birch', ownerId: owner }));
    const board = await dashboard(
      h,
      expect,
      'sales',
      [newContactsWidget(tag, { period, filter: { all: [{ field: 'tags', op: 'is', value: tag }, { field: 'ownerId', op: 'is', value: owner }] } }), { type: 'table', metric: 'contacts.new', period, columns: ['firstName', 'email'] }],
      LEE,
      'Birch',
    );
    const copy = (await done(expect, rest(h, LEE, null), M.DashboardCopy, { id: board.id, toClientIds: [cedarId(h)] }, 'Lee copies it into Cedar')).copies[0];
    if (!copy) throw new Error('no copy');
    const opened = await done(expect, rest(h, LEE, 'Cedar'), M.DashboardGet, { id: copy.dashboardId }, 'Lee opens the copy');
    const text = JSON.stringify(opened.dashboard);
    for (const id of [owner, ...value.map((c) => c.id), h.world.subAccount('Birch').id]) expect.ok(!text.includes(id), `the copy holds no id from Birch (${id})`);
    for (const widget of opened.dashboard.widgets) {
      const behind = await done(expect, rest(h, LEE, 'Cedar'), M.MetricRecords, { dashboardId: copy.dashboardId, widgetId: widget.id, limit: 500 }, 'the Records behind a copied widget');
      expect.ok(behind.records.every((r) => !value.some((c) => c.id === r.id)), 'no Record from Birch');
    }
    for (const figure of opened.figures) {
      if (figure.state === 'ok') expect.equal(figure.result?.total.value, 0, "a copied figure counts Cedar's Contacts, of which the period holds none, never Birch's 3");
    }
  },
  'reporting.dashboard.template.ac4': async ({ h, expect }) => {
    const tag = stepTag('template');
    const counts = { Acme: 1, Birch: 3, Cedar: 2 } as const;
    const { period } = await window(h, async () => {
      for (const name of ['Acme', 'Birch', 'Cedar'] as const) await newContacts(h, expect, counts[name], tag, { subAccount: name });
    });
    const harbor = rest(h, OWNER, null);
    const first = newContactsWidget(tag, { period });
    const created = await done(expect, harbor, S.SharedItemCreate, { kind: 'dashboard', name: 'Client overview', definition: { name: 'Client overview', widgets: [first] } }, "Harbor's dashboard template as a Shared item");
    const linked = await done(expect, harbor, S.SharedItemLink, { id: created.id, subAccountIds: ['Acme', 'Birch', 'Cedar'].map((n) => h.world.subAccount(n).id) }, 'linking it to Acme, Birch and Cedar');
    const added = newContactsWidget(tag, { period, title: 'New Contacts again' });
    await done(expect, harbor, S.SharedItemPublish, { id: created.id, definition: { name: 'Client overview', widgets: [first, added] } }, 'adding a widget to the template');
    await h.engine?.settle();
    for (const name of ['Acme', 'Birch', 'Cedar'] as const) {
      const copy = copyIn(h, linked.item, name);
      const read = () => done(expect, rest(h, `${name} Admin`, name), M.DashboardGet, { id: copy.objectId }, `${name}'s linked dashboard`);
      let opened = await read();
      opened = await poll(async () => {
        opened = await read();
        return opened.dashboard.widgets.length >= 2 ? opened : null;
      }, `${name}'s linked dashboard to gain the widget`, 60_000).catch(() => opened);
      expect.equal(opened.dashboard.widgets.map((w) => w.title), ['New Contacts', 'New Contacts again'], `${name}'s dashboard gains the widget`);
      const last = opened.dashboard.widgets[1];
      expect.equal(last ? shown(expect, opened, last.id, 'the new widget') : null, counts[name], `with ${name}'s own figures`);
    }
  },
} satisfies Bindings;
