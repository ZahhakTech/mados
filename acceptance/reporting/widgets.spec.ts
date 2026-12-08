// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, R, done, forbidden, mentions, poll, rest, slug, userId, withRole } from '../_support/steps.ts';
import {
  ASSIGNED_REPORTING, CONTACT_TOOLS, KIM, M, USER, VIEW_ONLY_REPORTING, dashboard, dbNow, figureOf, newContacts, newContactsWidget, shown, stepTag, twoPeriods, window,
} from './helpers.ts';
import { NEW_YORK as VISITOR_PLACE, addressOf, contactOf, submit, visitorFrom } from '../_support/sites.ts';
import { acmeWithForm } from '../sites/tracking-support.ts';
import { dashboardPage, shows, widgetMenu } from './web.ts';
import { A, leadAd, fakeAds, micros } from '../marketing/ads-support.ts';
import { NEW_YORK, newLeads, nyDay } from './ad-results.ts';
import { instant } from '../_support/calendars.ts';

const OPEN = ['dashboards.create', 'dashboards.get'];

export const uses: BindingFile['uses'] = {
  'reporting.dashboard.widget.ac1': [...CONTACT_TOOLS, ...OPEN],
  'reporting.dashboard.widget.ac2': [...OPEN, 'ad-accounts.connect', 'ads.create', 'ads.publish', 'ads.sync', 'ad-leads.mapping.update', 'ad-leads.sync', 'contacts.list'],
  'reporting.dashboard.widget.ac3': [...CONTACT_TOOLS, ...OPEN],
  'reporting.dashboard.widget.ac4': [...CONTACT_TOOLS, ...OPEN, 'dashboards.share'],
  'reporting.dashboard.widget.ac5': [...OPEN, 'dashboards.share'],
  'reporting.dashboard.widget.ac6': [...OPEN, 'custom-fields.create', 'custom-fields.delete'],
  'reporting.dashboard.widget.ac7': [...OPEN, 'sites.forms.create', 'sites.forms.update', 'sites.projects.create', 'sites.pages.update', 'sites.projects.publish', 'sites.forms.submit', 'sites.submissions.get'],
  'reporting.dashboard.widget.ac8': [...CONTACT_TOOLS, ...OPEN],
};

const DAY = 86_400_000;

export default {
  'reporting.dashboard.widget.ac2': async ({ h, expect }) => {
    const lead = await leadAd(h, expect);
    const tag = stepTag('cost');
    const days: { day: string; spendMicros: number; impressions: number; clicks: number; results: number }[] = [];
    const week = async (n: number, part: string) => {
      expect.equal(await newLeads(h, expect, lead, n, `${tag}-${part}`), n, `${n} new Contacts from the ad`);
      days.push({ day: nyDay(h), spendMicros: micros(100), impressions: 1_000, clicks: 40, results: n });
      fakeAds(h).setDays(lead.ref, lead.adRef, days);
      await done(expect, rest(h, USER), A.AdSync, { adAccountId: lead.accountId }, 'syncing the ad account');
      return days.at(-1)?.day ?? '';
    };
    await week(5, 'before');
    await h.clock.advance(7 * DAY);
    const second = await week(2, 'after');
    const next = new Date(Date.parse(`${second}T12:00:00Z`) + DAY).toISOString().slice(0, 10);
    const period = { from: new Date(Date.parse(instant(next, '00:00', NEW_YORK)) - 7 * DAY).toISOString(), to: instant(next, '00:00', NEW_YORK) };
    const widget = { type: 'number' as const, title: 'Cost per new Contact', metric: M.METRICS.costPerNewContact, filter: { all: [{ field: 'adId', op: 'is' as const, value: lead.ad.id }] }, period, compare: true, riseIsGood: false };
    const board = await dashboard(h, expect, 'sales', [widget]);
    const id = board.widgets[0]?.id ?? '';
    const figure = figureOf(await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, 'opening the dashboard'), id);
    expect.equal([figure.result?.total.value, figure.result?.previous?.total.value], [micros(50), micros(20)], 'the cost rises from 20 to 50 per new Contact');
    expect.equal([figure.result?.previous?.trend, figure.good], ['up', false], 'the change is marked as bad');
  },
  'reporting.dashboard.widget.ac1': async ({ h, expect }) => {
    const tag = stepTag('week');
    const { current } = await twoPeriods(
      h,
      () => newContacts(h, expect, 10, tag),
      () => newContacts(h, expect, 12, tag),
      { ownData: true },
    );
    const board = await dashboard(h, expect, 'sales', []);
    const added = await done(expect, rest(h, USER), M.WidgetAdd, { dashboardId: board.id, widget: newContactsWidget(tag, { period: current, compare: true }) }, 'adding a number widget');
    const widget = added.widgets.at(-1);
    if (!widget) throw new Error('no widget');
    const opened = await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, 'opening the dashboard');
    expect.equal(shown(expect, opened, widget.id, 'this week'), 12, 'it shows 12');
    const figure = figureOf(opened, widget.id);
    expect.equal(figure.result?.previous?.total.value, 10, 'beside 10 the week before');
    expect.ok(Math.abs((figure.result?.previous?.change ?? 0) - 0.2) < 1e-9, 'a rise of 20%');
    expect.equal([figure.result?.previous?.trend, figure.good], ['up', true], 'marked as good');
  },
  'reporting.dashboard.widget.ac3': async ({ h, expect }) => {
    const tag = stepTag('click');
    const { period, value } = await window(h, () => newContacts(h, expect, 12, tag));
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(tag, { period })]);
    const widget = board.widgets[0];
    if (!widget) throw new Error('no widget');
    expect.equal(shown(expect, await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, 'opening it'), widget.id, 'the widget'), 12, 'the widget shows 12');
    const behind = await done(expect, rest(h, USER), M.MetricRecords, { dashboardId: board.id, widgetId: widget.id, limit: 500 }, 'clicking the figure');
    expect.equal(behind.records.map((r) => r.id).sort(), value.map((c) => c.id).sort(), 'a list of exactly those 12 Contacts opens');
    expect.equal(behind.count, 12, 'and says 12');
    const page = await dashboardPage(h, USER, board.id);
    await widgetMenu(page, widget.id, 'widget-records');
    const dialog = page.getByTestId('widget-records-dialog');
    expect.ok(await shows(dialog.getByTestId('widget-records-count')), 'the list of Records opens on the web');
    const named = await dialog.getByTestId('widget-record').allTextContents();
    expect.equal([named.length, (await dialog.getByTestId('widget-records-count').textContent())?.startsWith('12 ')], [12, true], `the web list holds those 12 and says 12 (${named.length})`);
  },
  'reporting.dashboard.widget.ac4': async ({ h, expect }) => {
    const tag = stepTag('shared');
    const { period, value } = await window(h, async () => [...(await newContacts(h, expect, 3, tag, { ownerId: userId(h, KIM) })), ...(await newContacts(h, expect, 9, tag))]);
    const mine = value.slice(0, 3).map((c) => c.id).sort();
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(tag, { period })]);
    const widget = board.widgets[0];
    if (!widget) throw new Error('no widget');
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, wholeSubAccount: 'view' }, 'Sam shares it with Acme');
    await withRole(h, KIM, ASSIGNED_REPORTING, async () => {
      const opened = await done(expect, rest(h, KIM), M.DashboardGet, { id: board.id }, 'Kim opens it');
      expect.equal(shown(expect, opened, widget.id, 'the shared widget'), 3, 'the figure shows 3');
      const behind = await done(expect, rest(h, KIM), M.MetricRecords, { dashboardId: board.id, widgetId: widget.id, limit: 500 }, 'Kim clicks the figure');
      expect.equal(behind.records.map((r) => r.id).sort(), mine, 'the list holds only those 3');
    });
  },
  'reporting.dashboard.widget.ac5': async ({ h, expect }) => {
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())]);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, shares: [{ userId: userId(h, KIM), access: 'view' }] }, 'Sam shares it with Kim');
    await withRole(h, KIM, VIEW_ONLY_REPORTING, async () => {
      await done(expect, rest(h, KIM), M.DashboardGet, { id: board.id }, 'Kim may open it');
      forbidden(expect, await rest(h, KIM).call(M.WidgetAdd.name, { dashboardId: board.id, widget: newContactsWidget(stepTag()) }), 'Kim adds a widget');
    });
  },
  'reporting.dashboard.widget.ac6': async ({ h, expect }) => {
    const name = `Preferred day ${stepTag('field')}`;
    const made = await done(expect, rest(h, ADMIN), R.CustomFieldCreate, { kind: 'contact', name, type: 'single-choice', options: ['Monday', 'Tuesday'] }, 'adding the Preferred day field');
    const key = made.key ?? slug(name);
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag(), { filter: { field: key, op: 'is', value: 'Monday' } })]);
    const widget = board.widgets[0];
    if (!widget) throw new Error('no widget');
    await done(expect, rest(h, ADMIN), R.CustomFieldDelete, { ids: [made.id] }, 'the field is deleted');
    const figure = figureOf(await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, 'opening the dashboard'), widget.id);
    expect.equal([figure.state, figure.result], ['broken', null], 'the widget shows no figure, never one without the filter');
    mentions(expect, figure.problem ?? '', [key], 'it shows the broken filter');
  },
  'reporting.dashboard.widget.ac8': async ({ h, expect }) => {
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())]);
    const widget = board.widgets[0];
    if (!widget) throw new Error('no widget');
    const outcome = await rest(h, BIRCH_ADMIN, 'Birch').call(M.MetricRecords.name, { dashboardId: board.id, widgetId: widget.id });
    expect.refused(outcome, 'not_found', "the Admin of Birch asks for the Records behind Acme's widget");
  },
  'reporting.dashboard.widget.ac7': async ({ h, expect }) => {
    const { site, quote } = await acmeWithForm(h, expect);
    const tag = stepTag('utm');
    const clocks = async () => [(await dbNow(h)).getTime(), h.clock.now()];
    const from = Math.min(...(await clocks())) - 1_000;
    const made: string[] = [];
    for (const [i, campaign] of ['spring', 'spring', 'spring', 'spring', 'spring', 'autumn', 'autumn'].entries()) {
      const pageUrl = `${addressOf(site)}?utm_source=ads&utm_campaign=${campaign}`;
      const out = expect.done<{ submissionId: string | null }>(await submit(visitorFrom(h, { ...VISITOR_PLACE, address: `72.229.28.${20 + i}` }).driver, quote.id, { email: `${tag}-${i + 1}@example.com`, name: `Visitor ${i + 1}` }, { pageUrl }), `a visitor from the ${campaign} campaign submitting the form`);
      const contactId = await contactOf(h, expect, out.submissionId);
      if (contactId !== null) made.push(contactId);
    }
    expect.equal(made.length, 7, 'each submission makes a new Contact');
    const period = { from: new Date(from).toISOString(), to: new Date(Math.max(...(await clocks())) + 60_000).toISOString() };
    const widget = { type: 'number' as const, title: 'Spring sign-ups', metric: M.METRICS.newContacts, filter: { field: 'utmCampaign', op: 'is' as const, value: 'spring' }, period };
    const board = await dashboard(h, expect, 'sales', [widget]);
    const id = board.widgets[0]?.id ?? '';
    const figure = async () => figureOf(await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, 'opening the dashboard'), id).result?.total.value ?? 0;
    let last = 0;
    const shownNow = await poll(async () => ((last = await figure()) >= 5 ? last : null), 'the widget to count the spring Contacts', 20_000).catch(() => last);
    expect.equal(shownNow, 5, "the widget filtered on the UTM campaign 'spring' shows 5");
  },
} satisfies Bindings;
