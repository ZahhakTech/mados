// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import { BIRCH_ADMIN, loadIn, OWNER, done, forbidden, mentions, poll, refused, rest, userId, withRole } from '../_support/steps.ts';
import { CONTACT_TOOLS, KIM, M, USER, dashboard, dbNow as dbNowOf, newContacts, newContactsWidget, query, shown, stepTag, tagged, window, withoutReporting } from './helpers.ts';

const OPEN = ['dashboards.create', 'dashboards.list', 'dashboards.share'];

export const uses: BindingFile['uses'] = {
  'reporting.dashboard.view.ac1': [...OPEN, ...CONTACT_TOOLS],
  'reporting.dashboard.view.ac2': OPEN,
  'reporting.dashboard.view.ac3': OPEN,
  'reporting.dashboard.view.ac6': [...CONTACT_TOOLS, 'clients.list', 'clients.update'],
  'reporting.dashboard.view.ac7': [...OPEN, 'dashboards.default.set'],
  'reporting.dashboard.view.ac8': [...OPEN, ...CONTACT_TOOLS],
  'reporting.dashboard.view.ac4': [...OPEN, ...CONTACT_TOOLS, 'dashboards.get'],
};

export const pending: BindingFile['pending'] = {
  'reporting.dashboard.view.ac5': loadIn('dashboard.test.ts'),
};

function zone(offset: number): string {
  return offset === 0 ? 'Etc/UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
}

function localDate(at: Date, offset: number): string {
  return new Date(at.getTime() + offset * 3_600_000).toISOString().slice(0, 10);
}

export default {
  'reporting.dashboard.view.ac4': async ({ h, expect }) => {
    const tag = stepTag('live');
    const now = (await dbNowOf(h)).getTime();
    const period = { from: new Date(now - 60_000).toISOString(), to: new Date(now + 3_600_000).toISOString() };
    await newContacts(h, expect, 2, tag);
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(tag, { period })]);
    const widget = board.widgets[0];
    if (!widget) throw new Error('no widget');
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(`${browser.path('Acme', 'home')}?dashboard=${board.id}`);
    const figure = page.getByTestId(`widget-${widget.id}`);
    const number = async () => Number(((await figure.innerText().catch(() => '')).match(/\d[\d,]*/)?.[0] ?? 'NaN').replace(/,/g, ''));
    const before = await poll(async () => ((await number()) === 2 ? 2 : null), 'the widget showing 2', 20_000).catch(number);
    expect.equal(before, 2, "the open widget shows the step's 2 new Contacts");
    await newContacts(h, expect, 1, tag, { who: KIM });
    const added = Date.now();
    const after = await poll(async () => ((await number()) === 3 ? 3 : null), 'the widget showing 3', 5_000).catch(number);
    expect.equal(after, 3, `the widget rises by one within 5 seconds, without a reload (${Date.now() - added} ms)`);
  },
  'reporting.dashboard.view.ac1': async ({ h, expect }) => {
    const tag = stepTag('quick');
    const { period } = await window(h, async () => {
      await newContacts(h, expect, 2, tag, { ownerId: userId(h, USER), source: 'ads' });
      await newContacts(h, expect, 3, tag, { ownerId: userId(h, KIM), source: 'email' });
    });
    const board = await dashboard(h, expect, 'sales', [
      newContactsWidget(tag, { period }),
      newContactsWidget(tag, { type: 'bar', period, breakdowns: ['source'] }),
      newContactsWidget(tag, { type: 'table', period, columns: ['firstName'] }),
    ]);
    const opened = await done(expect, rest(h, USER), M.DashboardGet, { id: board.id, quick: { ownerId: userId(h, USER) } }, 'setting the owner quick filter to Sam');
    expect.equal(board.widgets.map((w) => shown(expect, opened, w.id, w.type)), [2, 2, 2], "all 3 widgets show only Sam's figures");
  },
  'reporting.dashboard.view.ac2': async ({ h, expect }) => {
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())]);
    await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, wholeSubAccount: 'view' }, 'shared with the whole of Acme');
    await withRole(h, KIM, withoutReporting(['view']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.DashboardGet.name, { id: board.id }), 'opening it without view in Reporting');
    });
  },
  'reporting.dashboard.view.ac3': async ({ h, expect }) => {
    const board = await dashboard(h, expect, 'sales', [newContactsWidget(stepTag())]);
    const now = Date.now();
    const backwards = { from: new Date(now).toISOString(), to: new Date(now - 86_400_000).toISOString() };
    const message = refused(expect, await rest(h, USER).call(M.DashboardGet.name, { id: board.id, period: backwards }), 'invalid_input', 'a custom period that ends before it starts', 'period');
    mentions(expect, message, ['period'], 'the error says the period is not valid');
    const still = await done(expect, rest(h, USER), M.DashboardGet, { id: board.id }, 'the dashboard still opens');
    expect.equal(still.figures.every((f) => f.state === 'ok'), true, 'and its widgets keep figures');
  },
  'reporting.dashboard.view.ac6': async ({ h, expect }) => {
    const owner = rest(h, OWNER, null);
    const acme = h.world.subAccount('Acme').id;
    const before = (await done(expect, owner, A.ClientsList, { q: 'Acme' }, 'reading Acme')).clients.find((c) => c.id === acme);
    if (!before) throw new Error('Acme is not listed');
    const tag = stepTag('zone');
    const [contact] = await newContacts(h, expect, 1, tag);
    if (!contact) throw new Error('no Contact');
    const at = new Date(contact.createdAt);
    const acmeOffset = [-12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8].find((o) => {
      const hour = (at.getUTCHours() + o + 24) % 24;
      return hour >= 18 && hour <= 23;
    });
    if (acmeOffset === undefined) throw new Error('no zone puts the Contact in the evening');
    const samOffset = acmeOffset + 6;
    const days = { acme: localDate(at, acmeOffset), sam: localDate(at, samOffset) };
    expect.ok(days.acme !== days.sam, 'the zones put the Contact on two different days');
    const period = { from: new Date(at.getTime() - 2 * 86_400_000).toISOString(), to: new Date(at.getTime() + 2 * 86_400_000).toISOString() };
    await done(expect, owner, A.ClientsUpdate, { id: acme, timeZone: zone(acmeOffset) }, "setting Acme's time zone");
    try {
      const byDay = (result: Awaited<ReturnType<typeof query>>) => Object.fromEntries(result.series.filter((s) => (s.value ?? 0) > 0).map((s) => [s.date, s.value]));
      const inAcme = await query(expect, rest(h, USER), { metric: M.METRICS.newContacts, period, filter: tagged(tag), interval: 'day' }, "Sam views days in Acme's time zone");
      expect.equal(inAcme.timeZone, zone(acmeOffset), "the days follow Acme's time zone");
      expect.equal(byDay(inAcme), { [days.acme]: 1 }, `the Contact counts on ${days.acme} in Acme's time zone`);
      const inSams = await query(expect, rest(h, USER), { metric: M.METRICS.newContacts, period, filter: tagged(tag), interval: 'day', timeZone: zone(samOffset) }, 'Sam switches to his own');
      expect.equal(byDay(inSams), { [days.sam]: 1 }, `and on ${days.sam} in Sam's`);
    } finally {
      await owner.call(A.ClientsUpdate.name, { id: acme, timeZone: before.timeZone });
    }
  },
  'reporting.dashboard.view.ac7': async ({ h, expect }) => {
    const boards = [];
    for (const name of ['sales', 'pipeline', 'calls', 'bookings']) {
      const board = await dashboard(h, expect, name, [newContactsWidget(stepTag())]);
      await done(expect, rest(h, USER), M.DashboardShare, { id: board.id, wholeSubAccount: 'view' }, `sharing ${name} with Acme`);
      boards.push(board);
    }
    const sales = boards[0];
    if (!sales) throw new Error('no dashboard');
    const kimBefore = await done(expect, rest(h, KIM), M.DashboardList, {}, "Kim's list before");
    const kimDefault = await rest(h, KIM).call(M.DashboardGet.name, {});
    await done(expect, rest(h, USER), M.DefaultSet, { id: sales.id, scope: 'me', pinned: [sales.id] }, "Sam pins 'sales' and makes it his default");
    try {
      expect.equal((await done(expect, rest(h, USER), M.DashboardGet, {}, 'Sam opens his dashboards')).dashboard.id, sales.id, "'sales' opens first for him");
      const list = await done(expect, rest(h, USER), M.DashboardList, {}, "Sam's list");
      expect.equal([list.dashboards[0]?.id, list.dashboards[0]?.pinned], [sales.id, true], 'and sits at the top of his list');
      expect.equal(await done(expect, rest(h, KIM), M.DashboardList, {}, "Kim's list after"), kimBefore, "Kim's list is unchanged");
      const kimAfter = await rest(h, KIM).call(M.DashboardGet.name, {});
      expect.equal(kimAfter.ok ? kimAfter.data : kimAfter.error.code, kimDefault.ok ? kimDefault.data : kimDefault.error.code, "and so is the dashboard Kim opens first");
    } finally {
      await rest(h, USER).call(M.DefaultSet.name, { id: null, scope: 'me', pinned: [] });
    }
  },
  'reporting.dashboard.view.ac8': async ({ h, expect }) => {
    const tag = stepTag('own');
    const { period } = await window(h, async () => {
      await newContacts(h, expect, 4, tag);
      await newContacts(h, expect, 2, tag, { subAccount: 'Birch' });
    });
    await dashboard(h, expect, 'sales', [newContactsWidget(tag, { period })]);
    const birch = await dashboard(h, expect, 'sales', [newContactsWidget(tag, { period })], BIRCH_ADMIN, 'Birch');
    const opened = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.DashboardGet, { id: birch.id }, "the Admin of Birch opens Birch's dashboard");
    expect.equal(birch.widgets.map((w) => shown(expect, opened, w.id, 'the widget')), [2], "every figure is Birch's own");
  },
} satisfies Bindings;
