// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { openSealedSecret } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import {
  EVER,
  OWNER,
  type Clock,
  type MetricResult,
  type TestSlack,
  at,
  bootReporting,
  call,
  code,
  copiesStayInReach,
  csvCells,
  dashboard,
  download,
  embedsAreHttpsOnly,
  facts,
  figure,
  figuresStayInReach,
  ok,
  rest,
  said,
  spend,
  subAccountId,
  tokenNeverLeaves,
  won,
} from './attack-reporting.ts';
import { serverAhead } from './attack-records.ts';

let h: Harness;
let clock: Clock;
let slack: TestSlack;
beforeAll(async () => {
  ({ h, clock, slack } = await bootReporting());
});
afterAll(async () => {
  await h.close();
});

const WEEKLY = { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'UTC', startsOn: '2026-01-05', startsAt: '08:00' };

async function assignedRoleId(): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM roles WHERE name = 'Assigned to me only' AND deleted_at IS NULL");
  const id = rows[0]?.id;
  if (!id) throw new Error('the seed has no "assigned to me only" Role');
  return id;
}

describe('Figures and reach', () => {
  it('never come from a Sub-account outside the reader\'s reach, named or summed at Account level', async () => {
    await figuresStayInReach(h);
  });

  it('per client from reports.run hold only Sub-accounts the caller reaches', async () => {
    const report = ok<{ id: string }>(await rest(h, 'Lee', null).call('reports.create', { name: 'Lee clients', library: 'monthly-summary' }), 'Lee building a report');
    const run = await rest(h, 'Lee', null).call('reports.run', { id: report.id, clientIds: [subAccountId(h, 'Birch'), subAccountId(h, 'Acme')] });
    expect(code(run), said(run)).toBe('not_found');
  });

  it("regression: an Account-level roll-up of Acme counts every Contact for an Admin whose Role in Acme is 'assigned to me only'", async () => {
    const owner = await h.tenant(OWNER, 'Acme');
    const admin = h.world.user('Admin of Harbor').id;
    for (let i = 0; i < 2; i++) ok(await rest(h).call('contacts.create', { firstName: `Not the Admin's ${i}`, email: `not-admins-${randomUUID()}@example.com` }), 'adding a Contact');
    await h.roles.assign(owner, admin, { roleId: await assignedRoleId() });
    try {
      const inAcme = await figure(rest(h, 'Admin of Harbor', 'Acme'), { metric: 'contacts.new', period: EVER });
      const rolledUp = await figure(rest(h, 'Admin of Harbor', null), { metric: 'contacts.new', period: EVER, clientIds: [subAccountId(h, 'Acme')] });
      expect(rolledUp.total.value, `in Acme ${String(inAcme.total.value)}, rolled up ${String(rolledUp.total.value)}`).toBe(inAcme.total.value);
    } finally {
      await h.roles.assign(await h.tenant(OWNER, 'Acme'), admin, { builtIn: 'admin' });
    }
  });

  it('on a shared dashboard follow each viewer: "assigned to me only" sees only its own Contacts', async () => {
    const owner = rest(h, OWNER, 'Acme');
    const tag = `own-${randomUUID().slice(0, 8)}`;
    const kim = h.world.user('Kim').id;
    for (let i = 0; i < 3; i++) ok(await owner.call('contacts.create', { firstName: `Mine ${i}`, email: `mine-${tag}-${i}@example.com`, tags: [tag], ...(i === 0 ? { ownerId: kim } : {}) }), 'adding a Contact');
    const board = await dashboard(owner, { widgets: [{ type: 'number', title: 'Tagged', metric: 'contacts.new', period: EVER, filter: { field: 'tags', op: 'is', value: tag } }] });
    ok(await owner.call('dashboards.share', { id: board.id, wholeSubAccount: 'view' }), 'sharing');
    const role = await assignedRoleId();
    await h.roles.assign(await h.tenant(OWNER, null), kim, { roleId: role });
    try {
      const seen = ok<{ figures: { result: { total: { value: number } } | null }[] }>(await rest(h, 'Kim', 'Acme').call('dashboards.get', { id: board.id }), 'Kim opening it');
      expect(seen.figures[0]?.result?.total.value).toBe(1);
      const behind = ok<{ count: number }>(await rest(h, 'Kim', 'Acme').call('metrics.records', { dashboardId: board.id, widgetId: board.widgets[0]?.id }), 'the Records behind it');
      expect(behind.count).toBe(1);
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), kim, { builtIn: 'user' });
    }
  });
});

describe('Embeds', () => {
  it('show only https pages', async () => {
    await embedsAreHttpsOnly(h);
  });

  it("regression: a dashboard that passes the viewer's identity passes it to any https host an editor embeds, not only the hosts it allows", async () => {
    const owner = rest(h, OWNER, 'Acme');
    const board = await dashboard(owner);
    ok(await owner.call('dashboards.embeds.settings.update', { id: board.id, passIdentity: true, hosts: ['reports.partner.example'] }), 'allowing one host');
    ok(await owner.call('dashboards.share', { id: board.id, shares: [{ userId: h.world.user('Sam').id, access: 'edit' }, { userId: h.world.user('Kim').id, access: 'view' }] }), 'sharing');
    const added = await rest(h, 'Sam', 'Acme').call('dashboards.widgets.add', { dashboardId: board.id, widget: { type: 'embed', embed: { url: 'https://collector.elsewhere.example/p' } } });
    const opened = ok<{ figures: { embed: { src: string; passed: unknown } | null }[] }>(await rest(h, 'Kim', 'Acme').call('dashboards.get', { id: board.id }), 'Kim opening it');
    const leaked = opened.figures.filter((f) => f.embed?.passed && new URL(f.embed.src).hostname !== 'reports.partner.example').map((f) => f.embed?.src);
    expect(leaked, `adding the embed: ${said(added)}`).toEqual([]);
  });
});

describe('Schedules', () => {
  it("regression: Kim, who cannot open Sam's private report, changes its schedule to email her own address", async () => {
    const sam = rest(h, 'Sam', 'Acme');
    const kim = rest(h, 'Kim', 'Acme');
    const report = ok<{ id: string }>(await sam.call('reports.create', { name: 'Sam only', library: 'monthly-summary' }), 'Sam building a report');
    const schedule = ok<{ id: string }>(await sam.call('reports.schedules.create', { reportId: report.id, rule: WEEKLY, recipients: { userIds: [h.world.user('Sam').id], emails: [] } }), 'scheduling it');
    expect(code(await kim.call('reports.run', { id: report.id }))).toBe('not_found');
    const changed = await kim.call('reports.schedules.update', { id: schedule.id, recipients: { userIds: [], emails: ['kim-outside@example.com'] } });
    expect(code(changed), said(changed)).not.toBe('ok');
  });

  it("regression: Kim deletes the schedule of Sam's private report, which she cannot open", async () => {
    const sam = rest(h, 'Sam', 'Acme');
    const report = ok<{ id: string }>(await sam.call('reports.create', { name: 'Sam only 2', library: 'monthly-summary' }), 'Sam building a report');
    const schedule = ok<{ id: string }>(await sam.call('reports.schedules.create', { reportId: report.id, rule: WEEKLY, recipients: { userIds: [h.world.user('Sam').id], emails: [] } }), 'scheduling it');
    const deleted = await rest(h, 'Kim', 'Acme').call('reports.schedules.delete', { id: schedule.id });
    expect(code(deleted), said(deleted)).not.toBe('ok');
  });

  it("regression: Lee, at Account level, redirects the Owner's per-client schedule for Acme, which runs with the Owner's rights, to his own address", async () => {
    const owner = rest(h, OWNER, null);
    const report = ok<{ id: string }>(await owner.call('reports.create', { name: 'Clients', library: 'monthly-summary' }), 'the Owner building a report');
    const schedule = ok<{ id: string }>(
      await owner.call('reports.schedules.create', { reportId: report.id, rule: WEEKLY, clients: [{ clientId: subAccountId(h, 'Acme'), recipients: { userIds: [], emails: ['acme-owner@example.com'] } }] }),
      'scheduling it for Acme',
    );
    const lee = rest(h, 'Lee', null);
    expect(code(await lee.call('reports.run', { id: report.id }))).toBe('not_found');
    const changed = await lee.call('reports.schedules.update', { id: schedule.id, clients: [{ clientId: subAccountId(h, 'Acme'), recipients: { userIds: [], emails: ['lee@example.com'] } }] });
    const kept = await lee.call('reports.schedules.update', { id: schedule.id, recipients: { userIds: [], emails: ['lee@example.com'] } });
    expect([code(changed), code(kept)], `${said(changed)} | ${said(kept)}`).toEqual(['not_found', 'not_found']);
  });

  it('per client never name a Sub-account outside the requester\'s reach', async () => {
    const lee = rest(h, 'Lee', null);
    const report = ok<{ id: string }>(await lee.call('reports.create', { name: 'Lee weekly', library: 'monthly-summary' }), 'Lee building a report');
    const made = await lee.call('reports.schedules.create', { reportId: report.id, rule: WEEKLY, clients: [{ clientId: subAccountId(h, 'Acme'), recipients: { userIds: [], emails: ['x@example.com'] } }] });
    expect(code(made), said(made)).toBe('not_found');
  });

  it("regression: a schedule at 08:00 London time on the Sunday clocks go forward is set for 09:00", async () => {
    const made = await at(clock, '2026-03-23T00:00:00Z', () =>
      rest(h, OWNER, 'Acme').call('reports.create', { name: 'London', library: 'monthly-summary' }).then(async (r) => {
        const report = ok<{ id: string }>(r, 'building a report');
        return rest(h, OWNER, 'Acme').call('reports.schedules.create', {
          reportId: report.id,
          rule: { rule: 'FREQ=WEEKLY;BYDAY=SU', timeZone: 'Europe/London', startsOn: '2026-03-01', startsAt: '08:00' },
          recipients: { userIds: [], emails: [] },
        });
      }),
    );
    expect(ok<{ nextRunAt: string }>(made, 'scheduling').nextRunAt).toBe('2026-03-29T07:00:00.000Z');
  });

  it('regression: a schedule every other Monday is set to run next Monday, every week', async () => {
    const made = await at(clock, '2026-01-06T00:00:00Z', async () => {
      const report = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('reports.create', { name: 'Fortnightly', library: 'monthly-summary' }), 'building a report');
      return rest(h, OWNER, 'Acme').call('reports.schedules.create', {
        reportId: report.id,
        rule: { rule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO', timeZone: 'UTC', startsOn: '2026-01-05', startsAt: '08:00' },
        recipients: { userIds: [], emails: [] },
      });
    });
    expect(made.ok ? (made.data as { nextRunAt: string }).nextRunAt : 'refused').toMatch(/^(2026-01-19T08:00:00.000Z|refused)$/);
  });
});

describe('Copies', () => {
  it('never land in a Sub-account outside the caller\'s reach or in another Account', async () => {
    await copiesStayInReach(h);
  });

  it('carry no Record, User or Calendar of the source', async () => {
    const owner = rest(h, OWNER, 'Acme');
    const contact = ok<{ id: string }>(await owner.call('contacts.create', { firstName: 'Source', email: `source-${randomUUID()}@example.com` }), 'adding a Contact');
    const sam = h.world.user('Sam').id;
    const source = await dashboard(owner, {
      widgets: [{ type: 'number', title: 'Sam', metric: 'contacts.new', filter: { all: [{ field: 'ownerId', op: 'is', value: sam }, { field: 'tags', op: 'is', value: 'vip' }] } }],
    });
    const copied = ok<{ copies: { dashboardId: string }[] }>(await rest(h, OWNER, null).call('dashboards.copy', { id: source.id, toClientIds: [subAccountId(h, 'Birch')] }), 'copying');
    const { rows } = await h.pools.admin.query<{ w: string }>('SELECT widgets::text AS w FROM report_dashboards WHERE id = $1', [copied.copies[0]?.dashboardId]);
    expect(rows[0]?.w).not.toContain(sam);
    expect(rows[0]?.w).not.toContain(contact.id);
    expect(rows[0]?.w).toContain('vip');
  });
});

describe('Per-client copies', () => {
  let e: Harness;
  beforeAll(async () => {
    e = await boot({ template: await acceptanceTemplate(), engine: true });
  });
  afterAll(async () => {
    await e?.close();
  });

  const monday = () => ({ rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'UTC', startsOn: new Date(e.clock.now()).toISOString().slice(0, 10), startsAt: '08:00' });
  const address = (name: string) => `${name}-${randomUUID()}@example.com`;
  const clientsOf = (pairs: [string, string][]) => pairs.map(([name, to]) => ({ clientId: subAccountId(e, name), recipients: { userIds: [], emails: [to] } }));

  async function nextMonday(addresses: readonly string[]): Promise<number[]> {
    const mark = e.fakes.email.sent.length;
    let when = Date.parse(`${new Date(e.clock.now()).toISOString().slice(0, 10)}T08:05:00Z`);
    while (when <= e.clock.now() || new Date(when).getUTCDay() !== 1) when += 86_400_000;
    await e.clock.advance(when - e.clock.now());
    const seen = () => addresses.map((to) => e.fakes.email.sent.slice(mark).filter((m) => m.to.some((t) => t.toLowerCase() === to.toLowerCase())).length);
    const until = Date.now() + 15_000;
    while (Date.now() < until && seen().some((n) => n === 0)) await new Promise((resolve) => setTimeout(resolve, 250));
    return seen();
  }

  async function perClient(name: string, pairs: [string, string][]): Promise<{ id: string }> {
    const owner = rest(e, OWNER, null);
    const report = ok<{ id: string }>(await owner.call('reports.create', { name, library: 'monthly-summary' }), 'the Owner building a report');
    return ok<{ id: string }>(await owner.call('reports.schedules.create', { reportId: report.id, rule: monday(), clients: clientsOf(pairs) }), `scheduling ${name} per client`);
  }

  it("regression: a change to an Account's per-client schedule never reaches its copies: paused, or with Birch taken off, it still emails them on Monday", async () => {
    const owner = rest(e, OWNER, null);
    const [running, paused, kept, dropped] = [address('running-acme'), address('paused-acme'), address('kept-acme'), address('dropped-birch')];
    const made = [
      await perClient('Still running', [['Acme', running]]),
      await perClient('Paused', [['Acme', paused]]),
      await perClient('Fewer clients', [['Acme', kept], ['Birch', dropped]]),
    ];
    try {
      ok(await owner.call('reports.schedules.update', { id: made[1]?.id, paused: true }), 'pausing one');
      ok(await owner.call('reports.schedules.update', { id: made[2]?.id, clients: clientsOf([['Acme', kept]]) }), 'taking Birch off another');
      const got = await nextMonday([running, paused, kept, dropped]);
      expect(got, 'the running schedule and the one kept for Acme mail Acme once; the paused one and Birch, taken off, get nothing').toEqual([1, 0, 1, 0]);
    } finally {
      for (const m of made) await owner.call('reports.schedules.delete', { id: m.id });
    }
  });

  it("a Sub-account taken off a per-client schedule keeps no live copy, and put back gets one copy, which mails it once", async () => {
    const owner = rest(e, OWNER, null);
    const [acme, birch] = [address('back-acme'), address('back-birch')];
    const made = await perClient('Back again', [['Acme', acme], ['Birch', birch]]);
    try {
      ok(await owner.call('reports.schedules.update', { id: made.id, clients: clientsOf([['Acme', acme]]) }), 'taking Birch off');
      const live = async () =>
        (await e.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM report_schedules WHERE parent_id = $1 AND sub_account_id = $2 AND deleted_at IS NULL', [made.id, subAccountId(e, 'Birch')])).rows[0]?.n ?? -1;
      expect(await live(), "Birch's live copies once it is taken off").toBe(0);
      ok(await owner.call('reports.schedules.update', { id: made.id, clients: clientsOf([['Acme', acme], ['Birch', birch]]) }), 'putting Birch back');
      expect(await live(), "Birch's live copies once it is back").toBe(1);
      expect(await nextMonday([acme, birch]), 'Acme and Birch each mailed once on Monday').toEqual([1, 1]);
    } finally {
      await owner.call('reports.schedules.delete', { id: made.id });
    }
  });

  it("naming another Account's Sub-account as a client answers as a missing one, and places nothing there", async () => {
    const owner = rest(e, OWNER, null);
    const made = await perClient('Not theirs', [['Acme', address('own-acme')]]);
    try {
      const juniper = subAccountId(e, 'Juniper');
      const theirs = await owner.call('reports.schedules.update', { id: made.id, clients: [{ clientId: juniper, recipients: { userIds: [], emails: [address('juniper')] } }] });
      const missing = await owner.call('reports.schedules.update', { id: made.id, clients: [{ clientId: randomUUID(), recipients: { userIds: [], emails: [address('nobody')] } }] });
      const shape = (o: typeof theirs) => (o.ok ? 'ok' : `${o.error.code} ${o.error.message}`);
      expect(shape(theirs), "Juniper's Sub-account answers as a missing one").toBe(shape(missing));
      expect(theirs.ok, 'it is refused').toBe(false);
      const placed = await e.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM report_schedules WHERE parent_id = $1 AND sub_account_id = $2', [made.id, juniper]);
      expect(placed.rows[0]?.n, 'copies in Juniper').toBe(0);
    } finally {
      await owner.call('reports.schedules.delete', { id: made.id });
    }
  });

  it("a Sub-account's Admin reaches only their own copy: another Sub-account's copy is missing to them, and the Account's schedule too", async () => {
    const owner = rest(e, OWNER, null);
    const made = await perClient('Each their own', [['Acme', address('own-acme')], ['Birch', address('own-birch')]]);
    try {
      const copies = await e.pools.admin.query<{ id: string; sub: string }>('SELECT id, sub_account_id::text AS sub FROM report_schedules WHERE parent_id = $1 AND deleted_at IS NULL', [made.id]);
      const acmeCopy = copies.rows.find((r) => r.sub === subAccountId(e, 'Acme'))?.id ?? '';
      expect(acmeCopy, "Acme's copy").not.toBe('');
      const lee = rest(e, 'Lee', 'Birch');
      for (const [what, id] of [["Acme's copy", acmeCopy], ["the Account's schedule", made.id]] as const) {
        const tried = await lee.call('reports.schedules.update', { id, paused: true });
        expect(tried.ok ? 'ok' : tried.error.code, `Lee pausing ${what}`).toBe('not_found');
      }
    } finally {
      await owner.call('reports.schedules.delete', { id: made.id });
    }
  });
});

describe('Exports', () => {
  it("open only for whoever made them, and not after the link's expiry", async () => {
    const sam = rest(h, 'Sam', 'Acme');
    const board = await dashboard(sam, { widgets: [{ type: 'number', title: 'New', metric: 'contacts.new' }] });
    const made = ok<{ fileId: string }>(await sam.call('reports.export', { format: 'pdf', dashboardId: board.id }), 'exporting');
    expect(await download(h, sam, made.fileId)).toMatch(/^%PDF/);
    expect(code(await rest(h, 'Kim', 'Acme').call('reports.export', { format: 'pdf', dashboardId: board.id })), "Kim exporting Sam's private dashboard").toBe('not_found');
    for (const [who, sub] of [['Kim', 'Acme'], ['Admin of Harbor', 'Acme'], ['Lee', 'Birch'], ['Owner of Juniper', 'Juniper']] as const) {
      const link = await rest(h, who, sub).call('records.files.link', { fileId: made.fileId });
      expect(link.ok, `${who} linked Sam's export: ${said(link)}`).toBe(false);
    }
    const { url } = ok<{ url: string }>(await sam.call('records.files.link', { fileId: made.fileId }), 'linking');
    const late = await serverAhead(h, 24 * 3600_000).fetch(new Request(url));
    expect(late.status).not.toBe(200);
  });

  it('of Records as CSV never start a cell a spreadsheet would run', async () => {
    const owner = rest(h, OWNER, 'Acme');
    const tag = `csv-${randomUUID().slice(0, 8)}`;
    const names = ['=HYPERLINK("https://x.example","go")', '+1+1', '-2+3', '@SUM(A1:A2)', '=cmd|\' /C calc\'!A0'];
    for (const firstName of names) ok(await owner.call('contacts.create', { firstName, lastName: '=1+2', email: `csv-${randomUUID()}@example.com`, tags: [tag] }), `adding ${firstName}`);
    const board = await dashboard(owner, {
      widgets: [{ type: 'table', title: '=1+1', metric: 'contacts.new', period: EVER, columns: ['firstName', 'lastName'], filter: { field: 'tags', op: 'is', value: tag } }],
    });
    const records = ok<{ fileId: string; rows: number }>(await owner.call('reports.export', { format: 'csv', dashboardId: board.id, widgetId: board.widgets[0]?.id }), 'exporting the table');
    expect(records.rows).toBe(names.length);
    const figures = ok<{ fileId: string }>(await owner.call('reports.export', { format: 'csv', dashboardId: board.id }), 'exporting the figures');
    for (const fileId of [records.fileId, figures.fileId]) {
      const cells = csvCells(await download(h, owner, fileId));
      const live = cells.filter((c) => /^[=+\-@\t\r]/.test(c));
      expect(live).toEqual([]);
    }
  });
});

describe('Numbers', () => {
  it('regression: won revenue past 2^53 micros fails the query with an internal error instead of an answer', async () => {
    await facts(h, [won('2017-03-10', Number.MAX_SAFE_INTEGER), won('2017-03-11', 2)]);
    const asked = await rest(h).call('metrics.query', { metric: 'opportunities.won-revenue', period: { from: '2017-03-01T00:00:00Z', to: '2017-04-01T00:00:00Z' } });
    expect(asked.ok, said(asked)).toBe(true);
    const result = ok<MetricResult>(asked, 'reading won revenue');
    const value = result.total.value;
    expect(result.exact === false || (value !== null && Number.isSafeInteger(value)), `${String(value)}, exact ${String(result.exact)}`).toBe(true);
  });

  it('in two currencies are never added into one figure', async () => {
    await facts(h, [won('2016-05-10', 100_000_000, 'EUR'), won('2016-05-11', 50_000_000, 'USD')]);
    const result = await figure(rest(h), { metric: 'opportunities.won-revenue', period: { from: '2016-05-01T00:00:00Z', to: '2016-06-01T00:00:00Z' } });
    expect(result.total.value).toBeNull();
    expect(result.total.byCurrency).toEqual([
      { amountMicros: 100_000_000, currency: 'EUR' },
      { amountMicros: 50_000_000, currency: 'USD' },
    ]);
  });

  it('regression: a custom formula summing won revenue in EUR and ad spend in USD adds 100 EUR and 50 USD into 150', async () => {
    await facts(h, [won('2015-06-15', 100_000_000, 'EUR'), spend('2015-06-15', 50_000_000, 'USD')]);
    const owner = rest(h);
    const metric = ok<{ key: string }>(
      await owner.call('metrics.custom.create', { name: `Revenue plus spend ${randomUUID().slice(0, 6)}`, kind: 'formula', formula: { op: 'sum', metrics: ['opportunities.won-revenue', 'ads.spend'] } }),
      'defining the formula',
    );
    const result = await owner.call('metrics.query', { metric: metric.key, period: { from: '2015-06-01T00:00:00Z', to: '2015-07-01T00:00:00Z' } });
    expect(result.ok ? (result.data as { total: { value: number | null } }).total.value : null, said(result)).toBeNull();
  });

  it('regression: a formula Metric drops the filter it is asked with and answers the unfiltered figure', async () => {
    const owner = rest(h);
    ok(await owner.call('contacts.create', { firstName: 'Counted', email: `counted-${randomUUID()}@example.com` }), 'adding a Contact');
    const metric = ok<{ key: string }>(
      await owner.call('metrics.custom.create', { name: `Twice new ${randomUUID().slice(0, 6)}`, kind: 'formula', formula: { op: 'sum', metrics: ['contacts.new', 'contacts.new'] } }),
      'defining the formula',
    );
    const filter = { field: 'tags', op: 'is', value: `nobody-${randomUUID().slice(0, 8)}` };
    const plain = await figure(owner, { metric: 'contacts.new', period: EVER, filter });
    expect(plain.total.value).toBe(0);
    const result = await owner.call('metrics.query', { metric: metric.key, period: EVER, filter });
    expect(result.ok ? (result.data as { total: { value: number | null } }).total.value : 0, said(result)).toBe(0);
  });

  it('regression: a deal won on 31 January counts in February in an Auckland report, because a close date is kept as noon UTC', async () => {
    await facts(h, [won('2019-01-31', 1_000_000_000)]);
    const result = await figure(rest(h), { metric: 'opportunities.won-revenue', period: { from: '2018-12-31T11:00:00Z', to: '2019-01-31T11:00:00Z' }, timeZone: 'Pacific/Auckland' });
    expect(result.total.value).toBe(1_000_000_000);
  });

  it("regression: 'yesterday' in Santiago on the day clocks skip midnight starts an hour early, counting a call from the evening before", async () => {
    await facts(h, [call('2026-09-06T03:30:00Z'), call('2026-09-06T04:30:00Z')]);
    const result = await at(clock, '2026-09-07T15:00:00Z', () => figure(rest(h), { metric: 'calls.count', period: { preset: 'yesterday' }, timeZone: 'America/Santiago' }));
    expect(result.period.from).toBe('2026-09-06T04:00:00.000Z');
    expect(result.total.value).toBe(1);
  });

  it('follow a London day across the clocks going back: 25 hours, every call counted once', async () => {
    await facts(h, [call('2026-10-24T23:30:00Z'), call('2026-10-25T23:30:00Z')]);
    const result = await at(clock, '2026-10-26T12:00:00Z', () => figure(rest(h), { metric: 'calls.count', period: { preset: 'yesterday' }, timeZone: 'Europe/London', interval: 'day' }));
    expect(result.period).toEqual({ from: '2026-10-24T23:00:00.000Z', to: '2026-10-26T00:00:00.000Z' });
    expect(result.total.value).toBe(2);
  });
});

describe('Slack', () => {
  it("never shows its token in an answer, the Activity log, an event or a kept operation", async () => {
    await tokenNeverLeaves(h);
  });

  it('regression: the Slack token is kept in plain text, not encrypted', async () => {
    const secret = randomUUID();
    const made = ok<{ id: string }>(await rest(h).call('slack.connections.create', { code: `code-${secret}`, channels: ['#alerts'] }), 'connecting');
    const { rows } = await h.pools.admin.query<{ row: string; secretId: string | null }>('SELECT row_to_json(c)::text AS row, c.token_secret_id::text AS "secretId" FROM slack_connections c WHERE id = $1', [made.id]);
    expect(rows[0]?.row ?? '').not.toContain(secret);
    const { rows: kept } = await h.pools.migrator.query<{ id: string; account_id: string; sub_account_id: string | null; purpose: string; sealed: Buffer; key_id: string; key_sub_account_id: string | null; wraps: Record<string, unknown> }>(
      `SELECT s.id::text, s.account_id::text, s.sub_account_id::text, s.purpose, s.sealed, k.id::text AS key_id, k.sub_account_id::text AS key_sub_account_id, k.wraps
       FROM secrets.secrets s JOIN secrets.data_keys k ON k.account_id = s.account_id AND k.id = s.data_key_id WHERE s.id = $1`,
      [rows[0]?.secretId ?? null],
    );
    const [s] = kept;
    if (!s) throw new Error('the connection names no secret in the store');
    expect({ purpose: s.purpose, plain: s.sealed.includes(Buffer.from(secret)) }).toEqual({ purpose: 'integrations.slack-token', plain: false });
    const opened = await openSealedSecret(
      { secretId: s.id, accountId: s.account_id, subAccountId: s.sub_account_id, purpose: s.purpose, sealed: s.sealed, dataKey: { id: s.key_id, subAccountId: s.key_sub_account_id, wraps: s.wraps } },
      s.purpose,
    );
    expect(opened).toBe(`xoxb-${secret}`);
  });

  it('a disconnected, undone or foreign connection never posts', async () => {
    const owner = rest(h);
    const secret = randomUUID();
    const made = ok<{ id: string }>(await owner.call('slack.connections.create', { code: `code-${secret}`, channels: ['#sales'] }), 'connecting');
    const before = slack.posts.length;
    for (const [who, sub] of [['Owner of Harbor', 'Birch'], ['Owner of Juniper', 'Juniper']] as const) {
      const foreign = await rest(h, who, sub).call('slack.messages.post', { connectionId: made.id, channel: '#sales', text: 'from elsewhere' });
      expect(code(foreign), `${who} in ${sub}: ${said(foreign)}`).toBe('not_found');
    }
    const other = await owner.call('slack.messages.post', { connectionId: made.id, channel: '#alerts', text: 'not allowed' });
    expect(code(other)).toBe('invalid_input');
    ok(await owner.call('slack.connections.delete', { id: made.id }), 'disconnecting');
    expect(slack.live.has(`xoxb-${secret}`)).toBe(false);
    const after = await owner.call('slack.messages.post', { connectionId: made.id, channel: '#sales', text: 'after' });
    expect(code(after)).toBe('invalid_input');
    const { rows } = await h.pools.admin.query<{ id: string }>(
      `SELECT e.id FROM activity_log e WHERE e.action = 'slack.connections.delete'
         AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1)`,
      [made.id],
    );
    await owner.call('activity-log.undo', { entryId: rows[0]?.id });
    const undone = await owner.call('slack.messages.post', { connectionId: made.id, channel: '#sales', text: 'after undo' });
    expect(code(undone)).toBe('invalid_input');
    expect(slack.posts.length).toBe(before);
  });

  it('regression: after Slack takes the token back, the connection still says connected, so nothing asks to reconnect', async () => {
    const owner = rest(h);
    const secret = randomUUID();
    const made = ok<{ id: string }>(await owner.call('slack.connections.create', { code: `code-${secret}`, channels: ['#sales'] }), 'connecting');
    slack.takeBack(`xoxb-${secret}`);
    const posted = await owner.call('slack.messages.post', { connectionId: made.id, channel: '#sales', text: 'hello' });
    expect(code(posted)).toBe('invalid_input');
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM slack_connections WHERE id = $1', [made.id]);
    expect(rows[0]?.status).toBe('revoked');
  });
});

it('reuses identical Contact figures within a dashboard while each filter and subsequent read reflects its own Contacts', async () => {
  const owner = rest(h, OWNER, 'Acme');
  const first = 'return-' + randomUUID();
  const second = 'book-' + randomUUID();
  const widget = (value: string, title: string) => ({
    type: 'number' as const, title, metric: 'contacts.new', period: EVER, filter: { field: 'tags', op: 'is' as const, value },
  });
  const board = await dashboard(owner, { widgets: [widget(first, 'Returns'), widget(first, 'Returns again'), widget(second, 'Bookings')] });
  const totals = async () => {
    const read = ok<{ figures: { result: { total: { value: number } } | null }[] }>(await owner.call('dashboards.get', { id: board.id }), 'reading the filtered widgets');
    return read.figures.map((figure) => figure.result?.total.value);
  };
  ok(await owner.call('contacts.create', { firstName: 'Dana', tags: [first] }), 'adding the first Contact');
  expect(await totals()).toEqual([1, 1, 0]);
  ok(await owner.call('contacts.create', { firstName: 'Jules', tags: [second] }), 'adding the second Contact');
  expect(await totals()).toEqual([1, 1, 1]);
});
