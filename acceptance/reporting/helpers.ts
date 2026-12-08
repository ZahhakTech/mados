// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as M from '../contracts/reporting.ts';
import type { Filter, In, Out } from '../contracts/shared.ts';
import { C, OWNER, clock, contactRights, done, passTo, poll, rest, type RoleSpec } from '../_support/steps.ts';
import { addDays, allDay, book, calendar, instant, oneUser, workHours } from '../_support/calendars.ts';

export { M };

export const USER = 'Sam';
export const KIM = 'Kim';
export const LEE = 'Lee';

const EVERY = ['view', 'create', 'edit', 'delete', 'export', 'send'] as const;

export function reportingRights(without: readonly string[] = [], settings = false): RoleSpec['rights'] {
  const reporting = [...EVERY, ...(settings ? ['manage-settings'] : [])].filter((a) => !without.includes(a));
  return { ...contactRights(), opportunities: EVERY, phone: EVERY, calendars: EVERY, reporting };
}

export function withoutReporting(actions: readonly string[], settings = false): RoleSpec {
  return { rights: reportingRights(actions, settings) };
}

export const VIEW_ONLY_REPORTING: RoleSpec = { rights: reportingRights(['create', 'edit', 'delete', 'export', 'send']) };

export const ASSIGNED_REPORTING = 'assigned' as const;

export const HIDES_BUDGET_REPORTING: RoleSpec = { rights: reportingRights(), hiddenFields: ['budget'] };

export async function dbNow(h: Harness): Promise<Date> {
  const { rows } = await h.pools.migrator.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const now = rows[0]?.now;
  if (!now) throw new Error('the database gave no clock');
  return new Date(now);
}

export type Period = In<typeof M.MetricQuery>['period'];

export async function window<T>(h: Harness, fn: () => Promise<T>): Promise<{ period: { from: string; to: string }; value: T }> {
  const from = new Date((await dbNow(h)).getTime() - 1);
  const value = await fn();
  const to = new Date((await dbNow(h)).getTime() + 1000);
  return { period: { from: from.toISOString(), to: to.toISOString() }, value };
}

const GUARD_MS = 2_000;

const SLACK_MS = 3_000;

export async function twoPeriods<A, B>(h: Harness, before: () => Promise<A>, after: () => Promise<B>, { ownData = false } = {}) {
  if (!ownData) await new Promise((resolve) => setTimeout(resolve, GUARD_MS));
  const start = (await dbNow(h)).getTime() - 1;
  const a = await before();
  await new Promise((resolve) => setTimeout(resolve, ownData ? 10 : SLACK_MS));
  const middle = (await dbNow(h)).getTime();
  const b = await after();
  const end = (await dbNow(h)).getTime() + 1000;
  const length = Math.max(middle - start, end - middle);
  if (!ownData && middle - length < start - GUARD_MS) throw new Error('the second period took too long to keep the first clear of earlier steps');
  return {
    current: { from: new Date(middle).toISOString(), to: new Date(middle + length).toISOString() },
    previous: { from: new Date(middle - length).toISOString(), to: new Date(middle).toISOString() },
    a,
    b,
  };
}

let tags = 0;
const RUN = Date.now().toString(36);

export function stepTag(prefix = 'step'): string {
  return `${prefix}-${RUN}-${++tags}`;
}

export function tagged(tag: string): Filter {
  return { field: 'tags', op: 'is', value: tag };
}

export type Contact = Out<typeof C.ContactGet>;

let people = 0;

export async function newContacts(
  h: Harness,
  expect: Expect,
  n: number,
  tag: string,
  options: { source?: string; ownerId?: string; fields?: Record<string, unknown>; subAccount?: string; who?: string; phone?: boolean } = {},
): Promise<Contact[]> {
  const subAccount = options.subAccount ?? 'Acme';
  const d = rest(h, options.who ?? OWNER, subAccount);
  const made: Contact[] = [];
  for (let i = 0; i < n; i++) {
    const k = ++people;
    const input: In<typeof C.ContactCreate> = {
      firstName: `Rep${RUN}x${k}`,
      email: `rep-${RUN}-${k}@example.com`,
      ...(options.phone ? { phone: phoneFor(k) } : {}),
      tags: [tag],
      ...(options.ownerId ? { ownerId: options.ownerId } : {}),
      ...(options.fields ? { fields: options.fields } : {}),
      ...(options.source ? { source: options.source } : {}),
    };
    made.push(await done(expect, d, C.ContactCreate, input, `adding Contact ${i + 1} of ${n} tagged ${tag}`));
  }
  return made;
}

function phoneFor(k: number): string {
  const n = (Number.parseInt(RUN.slice(-3), 36) * 7 + k) % 9000;
  return `+1312555${String(1000 + n).padStart(4, '0')}`;
}

export type Result = Out<typeof M.MetricQuery>;

export function query(expect: Expect, d: Driver, input: In<typeof M.MetricQuery>, what: string): Promise<Result> {
  return done(expect, d, M.MetricQuery, input, what);
}

export function row(result: Result, field: string, value: string): number {
  return result.rows.find((r) => r.key[field] === value)?.value ?? 0;
}

export function total(result: Result): number {
  if (result.total.value === null) throw new Error(`${result.metric} has no single total: ${JSON.stringify(result.total)}`);
  return result.total.value;
}

export async function newCount(expect: Expect, d: Driver, tag: string, period: Period, what: string, extra: Partial<In<typeof M.MetricQuery>> = {}): Promise<Result> {
  return query(expect, d, { metric: M.METRICS.newContacts, period, filter: tagged(tag), ...extra }, what);
}

export async function settles(read: () => Promise<number>, until: (value: number) => boolean, what: string, ms = 60_000): Promise<number> {
  let last = Number.NaN;
  try {
    return await poll(async () => {
      last = await read();
      return until(last) ? last : null;
    }, what, ms);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} (last figure ${last})`);
  }
}

export type Dashboard = Out<typeof M.DashboardCreate>;
export type WidgetInput = In<typeof M.DashboardCreate>['widgets'] extends (infer W)[] | undefined ? W : never;

export function newContactsWidget(tag: string, extra: Partial<WidgetInput> = {}): WidgetInput {
  return { type: 'number', title: 'New Contacts', metric: M.METRICS.newContacts, filter: tagged(tag), ...extra };
}

export async function dashboard(h: Harness, expect: Expect, name: string, widgets: WidgetInput[], who = USER, subAccount = 'Acme'): Promise<Dashboard> {
  return done(expect, rest(h, who, subAccount), M.DashboardCreate, { name, widgets }, `${who} creating the dashboard ${name}`);
}

export type Opened = Out<typeof M.DashboardGet>;

export function figureOf(opened: Opened, widgetId: string): Out<typeof M.DashboardGet>['figures'][number] {
  const found = opened.figures.find((f) => f.widgetId === widgetId);
  if (!found) throw new Error(`the dashboard shows no figure for widget ${widgetId}`);
  return found;
}

export function shown(expect: Expect, opened: Opened, widgetId: string, what: string): number {
  const figure = figureOf(opened, widgetId);
  expect.equal(figure.state, 'ok', `${what}: the widget shows a figure`);
  if (!figure.result) throw new Error(`${what}: no figure`);
  return total(figure.result);
}

export function widgetIds(d: Dashboard): string[] {
  return d.widgets.map((w) => w.id);
}

export async function threeWidgets(h: Harness, expect: Expect) {
  const tags = [stepTag('a'), stepTag('b'), stepTag('c')] as const;
  const counts = [2, 3, 1] as const;
  const { period } = await window(h, async () => {
    for (const [i, tag] of tags.entries()) await newContacts(h, expect, counts[i] ?? 0, tag);
  });
  return { tags, counts, period, widgets: tags.map((tag, i) => newContactsWidget(tag, { title: `widget ${i + 1}`, period })) };
}

export function isRefused(outcome: Outcome, code: string): boolean {
  return !outcome.ok && outcome.error.code === code;
}

export function mondays(): In<typeof M.ScheduleCreate>['rule'] {
  return { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'America/New_York', startsOn: new Date().toISOString().slice(0, 10), startsAt: '08:00' };
}

export const CONTACT_TOOLS = ['contacts.create'] as const;
export const UNDO_TOOLS = ['activity-log.undo'] as const;
export const DASHBOARD_TOOLS = ['dashboards.create', 'dashboards.get'] as const;

export const BOOKING_TOOLS = ['calendars.create', 'calendars.schedules.set', 'calendars.bookings.create', 'contacts.create'] as const;

export async function bookingCalendar(h: Harness, expect: Expect, name: string, staff = USER) {
  await workHours(h, expect, staff, allDay('UTC'));
  return calendar(h, expect, name, { timeZone: 'UTC', assignment: oneUser(h, staff) });
}

export async function bookAt(h: Harness, expect: Expect, calendarId: string, contactId: string, date: string, time: string, who = USER) {
  return book(h, expect, { calendarId, contactId, local: { date, time }, timeZone: 'UTC' }, `booking ${date} ${time}`, { who });
}

export function utcDays(date: string, days = 1): { from: string; to: string } {
  return { from: `${date}T00:00:00.000Z`, to: `${addDays(date, days)}T00:00:00.000Z` };
}

export function bookingsOf(expect: Expect, d: Driver, calendarId: string, period: Period, extra: Partial<In<typeof M.MetricQuery>> = {}, what = 'the appointment report') {
  return query(expect, d, { metric: M.METRICS.bookings, period, timeZone: 'UTC', filter: { field: 'calendarId', op: 'is', value: calendarId }, ...extra }, what);
}

export async function toMonday(h: Harness, zone = 'America/New_York'): Promise<void> {
  const now = clock(h);
  for (let d = 0; d < 9; d++) {
    const date = new Date(now + d * 86_400_000).toISOString().slice(0, 10);
    if (new Date(`${date}T12:00:00Z`).getUTCDay() !== 1) continue;
    const at = Date.parse(instant(date, '08:05', zone));
    if (at > now) return passTo(h, at);
  }
  throw new Error('no Monday ahead');
}

export async function mailTo(h: Harness, mark: number, address: string, least = 1, ms = 15_000) {
  const seen = () => h.fakes.email.sent.slice(mark).filter((m) => m.to.some((to) => to.toLowerCase() === address.toLowerCase()));
  try {
    await poll(() => Promise.resolve(seen().length >= least ? true : null), `${least} email(s) to ${address}`, ms);
  } catch {
  }
  return seen();
}

export function emailOf(h: Harness, who: string): string {
  const found = h.world.users.find((u) => u.name === who);
  if (!found) throw new Error(`the seed has no User ${who}`);
  return found.email;
}
