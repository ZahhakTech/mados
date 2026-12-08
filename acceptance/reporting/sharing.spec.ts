// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, done, forbidden, mentions, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { ASSIGNED_REPORTING, CONTACT_TOOLS, KIM, LEE, M, USER, dashboard, newContacts, newContactsWidget, shown, stepTag, window } from './helpers.ts';
import { dashboardMenu, dashboardPage, toastSaying } from './web.ts';

const OPEN = ['dashboards.create', 'dashboards.get', 'dashboards.list'];

export const uses: BindingFile['uses'] = {
  'reporting.dashboard.share.ac1': OPEN,
  'reporting.dashboard.share.ac2': [...OPEN, 'dashboards.widgets.update'],
  'reporting.dashboard.share.ac3': [...OPEN, ...CONTACT_TOOLS],
  'reporting.dashboard.share.ac4': OPEN,
  'reporting.dashboard.share.ac5': OPEN,
  'reporting.dashboard.share.ac6': OPEN,
  'reporting.dashboard.share.ac7': [...OPEN, 'activity-log.undo'],
  'reporting.dashboard.share.ac8': OPEN,
};

const sales = (h: Parameters<typeof dashboard>[0], expect: Parameters<typeof dashboard>[1]) => dashboard(h, expect, 'sales', [newContactsWidget(stepTag())]);

export default {
  'reporting.dashboard.share.ac1': async ({ h, expect }) => {
    const board = await sales(h, expect);
    expect.refused(await rest(h, KIM).call(M.DashboardGet.name, { id: board.id }), 'not_found', "Sam's dashboard is private to him at first");
    const page = await dashboardPage(h, USER, board.id);
    await dashboardMenu(page, 'dashboard-share');
    await page.locator('#share-person').click();
    await page.getByRole('option', { name: new RegExp(KIM) }).first().click();
    await page.getByTestId('share-add').click();
    await page.getByTestId('share-row').first().waitFor({ state: 'visible' });
    await page.getByTestId('dashboard-share-dialog-save').click();
    expect.ok((await toastSaying(page, 'Sharing saved')) !== null, 'Sam shares it with Kim to view on the web');
    const opened = await done(expect, rest(h, KIM), M.DashboardGet, { id: board.id }, 'Kim opens it');
    expect.equal(opened.dashboard.access, 'view', 'Kim can open it, to view');
    const list = await done(expect, rest(h, KIM), M.DashboardList, {}, "Kim's list of dashboards");
    expect.ok(list.dashboards.some((d) => d.id === board.id), 'and it shows in her list');
  },
  'reporting.dashboard.share.ac2': async ({ h, expect }) => {
    const board = await sales(h, expect);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, shares: [{ userId: userId(h, KIM), access: 'view' }] }, 'Sam shares it with Kim to view');
    const widget = board.widgets[0];
    if (!widget) throw new Error('no widget');
    const outcome = await rest(h, KIM).call(M.WidgetUpdate.name, { dashboardId: board.id, widgetId: widget.id, title: 'Kim was here' });
    forbidden(expect, outcome, 'Kim changes a widget');
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['view'], 'saying she may only view it');
  },
  'reporting.dashboard.share.ac3': async ({ h, expect }) => {
    const tag = stepTag('shared');
    const { period } = await window(h, async () => {
      await newContacts(h, expect, 3, tag, { ownerId: userId(h, KIM) });
      await newContacts(h, expect, 9, tag);
    });
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(tag, { period })]);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, shares: [{ userId: userId(h, KIM), access: 'view' }] }, 'Sam shares it with Kim');
    const widget = board.widgets[0];
    if (!widget) throw new Error('no widget');
    expect.equal(shown(expect, await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, 'Sam opens it'), widget.id, "Sam's view"), 12, 'Sam sees all 12');
    await withRole(h, KIM, ASSIGNED_REPORTING, async () => {
      const opened = await done(expect, rest(h, KIM), M.DashboardGet, { id: board.id }, 'Kim opens it');
      expect.equal(shown(expect, opened, widget.id, "Kim's view"), 3, 'the new Contacts widget shows 3');
    });
  },
  'reporting.dashboard.share.ac4': async ({ h, expect }) => {
    const board = await sales(h, expect);
    const outcome = await rest(h, USER).call(M.DashboardShare.name, { id: board.id, shares: [{ userId: userId(h, LEE), access: 'view' }] });
    const message = refused(expect, outcome, 'invalid_input', 'Sam shares it with Lee, who does not reach Acme', 'shares');
    mentions(expect, message, ['unknown'], 'refused as an unknown User');
    const after = await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, 'reading it');
    expect.equal([after.dashboard.shares, after.dashboard.version], [board.shares, board.version], 'nothing changes');
  },
  'reporting.dashboard.share.ac5': async ({ h, expect }) => {
    const board = await sales(h, expect);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, shares: [{ userId: userId(h, KIM), access: 'edit' }] }, 'Sam shares it with Kim to edit');
    const outcome = await rest(h, KIM).call(M.DashboardShare.name, { id: board.id, wholeSubAccount: 'view' });
    forbidden(expect, outcome, 'Kim shares it with the whole of Acme');
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['creator', 'admin'], 'only the creator and Admins change sharing');
  },
  'reporting.dashboard.share.ac6': async ({ h, expect }) => {
    const board = await sales(h, expect);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, wholeSubAccount: 'view' }, 'shared with the whole of Acme');
    await done(expect, rest(h, KIM), M.DefaultSet, { id: null, scope: 'me' }, 'Kim has no default of her own');
    try {
      const page = await dashboardPage(h, ADMIN, board.id);
      await dashboardMenu(page, 'dashboard-default-all');
      expect.ok((await toastSaying(page, 'opens first for everyone')) !== null, "the Admin makes it Acme's default on the web");
      const opened = await done(expect, rest(h, KIM), M.DashboardGet, {}, 'Kim opens her dashboards');
      expect.equal(opened.dashboard.id, board.id, 'it opens first');
    } finally {
      await rest(h, ADMIN).call(M.DefaultSet.name, { id: null, scope: 'sub-account' });
    }
  },
  'reporting.dashboard.share.ac7': async ({ h, expect }) => {
    const board = await sales(h, expect);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, shares: [{ userId: userId(h, KIM), access: 'view' }] }, 'Sam shares it with Kim');
    await done(expect, rest(h, KIM), M.DashboardGet, { id: board.id }, 'Kim can open it');
    await undoLast(h, expect, rest(h, USER), board.id, 'Sam undoes the share');
    expect.refused(await rest(h, KIM).call(M.DashboardGet.name, { id: board.id }), 'not_found', 'Kim can no longer open it');
  },
  'reporting.dashboard.share.ac8': async ({ h, expect }) => {
    const board = await sales(h, expect);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, wholeSubAccount: 'view' }, 'shared with the whole of Acme');
    const list = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.DashboardList, {}, "the Admin of Birch lists Birch's dashboards");
    expect.ok(!list.dashboards.some((d) => d.id === board.id), "Acme's dashboard is not listed");
  },
} satisfies Bindings;
