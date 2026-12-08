// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { BIRCH_ADMIN, done, forbidden, loggedBy, mentions, poll, refused, rest, userId, withRole } from '../_support/steps.ts';
import { CONTACT_TOOLS, KIM, M, UNDO_TOOLS, USER, dashboard, newContactsWidget, shown, stepTag, threeWidgets, widgetIds, withoutReporting } from './helpers.ts';
import { dashboardPage, shows, undoInToast, widgetMenu } from './web.ts';
import { ASK_TOOLS, aiUsage, askFor, callsOf, charged, logged, loggedByInApp, newSince, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

export const uses: BindingFile['uses'] = {
  'reporting.dashboard.create.ac1': [...CONTACT_TOOLS, 'dashboards.get'],
  'reporting.dashboard.create.ac3': ['dashboards.widgets.add', 'dashboards.get'],
  'reporting.dashboard.create.ac4': ['dashboards.share', 'dashboards.get', 'dashboards.widgets.update'],
  'reporting.dashboard.create.ac7': [...UNDO_TOOLS, 'dashboards.get', 'contacts.create'],
  'reporting.dashboard.create.ac8': ['dashboards.get'],
  'reporting.dashboard.create.ac5': [...ASK_TOOLS, 'dashboards.create', 'dashboards.get', 'wallet.usage.list'],
  'reporting.dashboard.create.ac6': [...CONTACT_TOOLS, 'dashboards.get', 'dashboards.update'],
};

export default {
  'reporting.dashboard.create.ac1': async ({ h, expect }) => {
    const { counts, widgets } = await threeWidgets(h, expect);
    const sales = await dashboard(h, expect, 'sales', widgets);
    expect.equal(sales.widgets.length, 3, "'sales' has 3 widgets");
    const opened = await done(expect, rest(h, USER), M.DashboardGet, { id: sales.id }, "Sam opens 'sales'");
    expect.equal(widgetIds(opened.dashboard), widgetIds(sales), 'the dashboard shows the 3 widgets');
    expect.equal(widgetIds(sales).map((id) => shown(expect, opened, id, 'a widget')), [...counts], 'each with its figure');
    await loggedBy(h, expect, sales.id, USER, 'creating the dashboard');
  },
  'reporting.dashboard.create.ac6': async ({ h, expect }) => {
    const { widgets } = await threeWidgets(h, expect);
    const sales = await dashboard(h, expect, 'sales', widgets);
    const [first, second, third] = sales.widgets;
    if (!first || !second || !third) throw new Error("'sales' has no 3 widgets");
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(`${browser.path('Acme', 'home')}?dashboard=${sales.id}`);
    const order = () => page.getByTestId('arrangeable-widget').evaluateAll((els) => els.map((el) => (el as unknown as { getAttribute(name: string): string | null }).getAttribute('data-widget-id')));
    const moved = page.locator(`[data-testid="arrangeable-widget"][data-widget-id="${first.id}"]`);
    await moved.waitFor({ state: 'visible', timeout: 20_000 });
    await moved.focus();
    for (const [n, want] of [[1, [second.id, first.id, third.id]], [2, [second.id, third.id, first.id]]] as const) {
      await page.keyboard.press('Alt+ArrowRight');
      const shown = await poll(async () => {
        const ids = await order();
        return JSON.stringify(ids) === JSON.stringify(want) ? ids : null;
      }, `the widget one place later after Alt+ArrowRight ${n}`, 10_000).catch(async () => order());
      expect.equal(shown, [...want], `Alt+ArrowRight ${n} moves it one place later`);
    }
    const before = Number(await moved.getAttribute('data-width'));
    await page.keyboard.press('Alt+Shift+ArrowRight');
    const width = await poll(async () => {
      const w = Number(await moved.getAttribute('data-width'));
      return w > before ? w : null;
    }, 'the widget wider after Alt+Shift+ArrowRight', 10_000).catch(() => before);
    expect.ok(width > before, `Alt+Shift+ArrowRight widens it (${before} to ${width})`);
    const want = [second.id, third.id, first.id];
    const read = async () => (await done(expect, rest(h, USER), M.DashboardGet, { id: sales.id }, 'reading the saved layout')).dashboard;
    const saved = await poll(async () => {
      const now = await read();
      const w = now.widgets.find((x) => x.id === first.id)?.layout.w ?? 0;
      return JSON.stringify(widgetIds(now)) === JSON.stringify(want) && w > first.layout.w ? now : null;
    }, 'the saved layout to hold both moves and the widening', 15_000).catch(read);
    expect.equal(widgetIds(saved), want, 'the saved layout has it last');
    const kept = saved.widgets.find((w) => w.id === first.id);
    expect.ok((kept?.layout.w ?? 0) > first.layout.w, `and wider (${first.layout.w} to ${kept?.layout.w})`);
  },
  'reporting.dashboard.create.ac2': async ({ h, expect }) => {
    await withRole(h, KIM, withoutReporting(['create']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.DashboardCreate.name, { name: 'sales' }), 'creating a dashboard without create in Reporting');
    });
  },
  'reporting.dashboard.create.ac3': async ({ h, expect }) => {
    const sales = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())]);
    const outcome = await rest(h, USER).call(M.WidgetAdd.name, { dashboardId: sales.id, widget: { type: 'number', metric: 'contacts.no-such-metric' } });
    const message = refused(expect, outcome, 'invalid_input', 'adding a widget naming a Metric that does not exist', 'widget.metric');
    mentions(expect, message, ['contacts.no-such-metric'], 'the refusal names the Metric');
    const after = await done(expect, rest(h, USER), M.DashboardGet, { id: sales.id }, 'reading the dashboard');
    expect.equal([after.dashboard.version, widgetIds(after.dashboard)], [sales.version, widgetIds(sales)], 'the dashboard is unchanged');
  },
  'reporting.dashboard.create.ac4': async ({ h, expect }) => {
    const sales = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag(), { title: 'New Contacts' })]);
    await done(expect, rest(h, USER), M.DashboardShare, { id: sales.id, shares: [{ userId: userId(h, KIM), access: 'edit' }] }, 'Sam shares it with Kim to edit');
    const seen = (await done(expect, rest(h, KIM), M.DashboardGet, { id: sales.id }, 'Kim opens it')).dashboard;
    const widget = seen.widgets[0];
    if (!widget) throw new Error('no widget');
    await done(expect, rest(h, USER), M.WidgetUpdate, { dashboardId: sales.id, widgetId: widget.id, version: seen.version, title: 'Leads by Sam' }, 'Sam saves a change');
    const outcome = await rest(h, KIM).call(M.WidgetUpdate.name, { dashboardId: sales.id, widgetId: widget.id, version: seen.version, title: 'Leads by Kim' });
    const message = refused(expect, outcome, 'invalid_input', 'Kim saves her change on the older version', 'version');
    mentions(expect, message, ['Leads by Sam'], "the conflict shows Sam's change");
    const now = (await done(expect, rest(h, USER), M.DashboardGet, { id: sales.id }, 'reading it')).dashboard;
    expect.equal(now.widgets[0]?.title, 'Leads by Sam', 'nothing is overwritten');
  },
  'reporting.dashboard.create.ac7': async ({ h, expect }) => {
    const { widgets } = await threeWidgets(h, expect);
    const sales = await dashboard(h, expect, 'sales', widgets);
    const [first, second, third] = sales.widgets;
    if (!first || !second || !third) throw new Error('three widgets expected');
    const page = await dashboardPage(h, USER, sales.id);
    await widgetMenu(page, second.id, 'widget-remove');
    expect.ok(await shows(page.getByTestId('toast').filter({ hasText: 'removed' })), 'removing the middle widget on the web');
    const removed = (await done(expect, rest(h, USER), M.DashboardGet, { id: sales.id }, 'reading it')).dashboard;
    expect.equal(widgetIds(removed), [first.id, third.id], 'the widget is gone');
    expect.ok(await undoInToast(page, 'removed'), 'Sam undoes the removal from the toast');
    await poll(async () => {
      const now = await rest(h, USER).call(M.DashboardGet.name, { id: sales.id });
      return now.ok && (now.data as { dashboard: { widgets: unknown[] } }).dashboard.widgets.length === 3 ? true : null;
    }, 'the undo lands', 10_000).catch(() => null);
    const back = (await done(expect, rest(h, USER), M.DashboardGet, { id: sales.id }, 'reading it')).dashboard;
    expect.equal(widgetIds(back), widgetIds(sales), 'the widget is back where it was');
    expect.equal(back.widgets[1]?.layout, second.layout, 'with its layout');
  },
  'reporting.dashboard.create.ac8': async ({ h, expect }) => {
    const sales = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())]);
    expect.refused(await rest(h, BIRCH_ADMIN, 'Birch').call(M.DashboardGet.name, { id: sales.id }), 'not_found', "the Admin of Birch opens Acme's 'sales' by id");
  },
  'reporting.dashboard.create.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const before = await aiUsage(h, expect);
    const name = `New Contacts by source ${stepTag()}`;
    const widget = { type: 'bar' as const, title: 'New Contacts by source', metric: M.METRICS.newContacts, breakdowns: ['source'], period: { preset: 'this-month' } };
    const asked = await askFor(h, expect, USER, 'Make me a dashboard of new Contacts by source this month', [{ tool: 'dashboards.create', input: { name, widgets: [widget] } }]);
    const made = callsOf(asked, 'dashboards.create')[0];
    expect.equal(made?.ok, true, `a dashboard is saved: ${JSON.stringify({ calls: asked.message.toolCalls, cards: asked.message.previews.map((c) => c.summary) }).slice(0, 600)}`);
    const id = (made?.result as { id?: string } | null | undefined)?.id ?? '';
    const saved = await done(expect, rest(h, USER), M.DashboardGet, { id }, 'opening the dashboard');
    expect.ok(saved.dashboard.widgets.some((w) => w.metric === M.METRICS.newContacts && (w.breakdowns ?? []).includes('source')), 'with that widget');
    await loggedByInApp(h, expect, id, USER, 'saving the dashboard');
    await settleUsage();
    expect.ok(charged(newSince(await aiUsage(h, expect), before)).length > 0, 'the AI cost is charged to the Wallet');
    const turn = (await logged(h, 'assistant.messages.send')).at(-1);
    expect.ok(turn?.text.includes('ai-call'), 'and shown in the Activity log');
  },
} satisfies Bindings;
