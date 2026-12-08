// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as K from '../contracts/calendars.ts';
import type { In, Out, z } from '../contracts/shared.ts';
import type { BusinessHours as Hours, Weekday as Day } from '../contracts/shared-stage3.ts';
import { ADMIN, call, done, rest, userId } from './steps.ts';

export { K };
export * from './steps.ts';

export type Calendar = Out<typeof K.CalendarGet>;
export type Booking = Out<typeof K.BookingGet>;
export type Slot = Out<typeof K.SlotsList>['slots'][number];
export type Resource = Out<typeof K.ResourceCreate>;
export type BusinessHours = z.input<typeof Hours>;
export type Weekday = z.infer<typeof Day>;

export const USER = 'Sam';
export const KIM = 'Kim';
export const LEE = 'Lee';
export const BIRCH_USER = 'Birch User';
export const BIRCH_ADMIN_NAME = 'Birch Admin';
export { ADMIN };

const EVERY = ['view', 'create', 'edit', 'delete', 'export', 'send', 'publish', 'refund', 'manage-settings'] as const;
const MODULES = ['calendars', 'contacts', 'notes', 'conversations', 'payments', 'workflows'] as const;

export function role(set: Record<string, readonly string[]> = {}): { rights: Record<string, readonly string[]> } {
  const rights: Record<string, readonly string[]> = {};
  for (const m of MODULES) rights[m] = EVERY;
  for (const [m, actions] of Object.entries(set)) rights[m] = actions;
  for (const [m, actions] of Object.entries(rights)) if (actions.length === 0) delete rights[m];
  return { rights };
}

export const NO_SETTINGS = role({ calendars: EVERY.filter((a) => a !== 'manage-settings') });
export const NO_CREATE = role({ calendars: ['view'] });
export const NO_EDIT = role({ calendars: ['view', 'create'] });
export const NO_PAYMENT_SETTINGS = role({ payments: EVERY.filter((a) => a !== 'manage-settings') });

export const WEEKDAYS: Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri'];
export const EVERY_DAY: Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export function hours(timeZone: string, days: readonly Weekday[], windows: readonly (readonly [string, string])[], exceptions: { date: string; windows: { opens: string; closes: string }[] }[] = []): BusinessHours {
  return { timeZone, weekly: days.map((day) => ({ day, windows: windows.map(([opens, closes]) => ({ opens, closes })) })), exceptions };
}

export function allDay(timeZone: string): BusinessHours {
  return hours(timeZone, EVERY_DAY, [['00:00', '24:00']]);
}

export function offsetAt(timeZone: string, at: number): number {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(new Date(at)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(part);
  if (!m?.[1]) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

export function instant(date: string, time: string, timeZone: string): string {
  const [y = 0, mo = 1, d = 1] = date.split('-').map(Number);
  const [hh = 0, mm = 0] = time.split(':').map(Number);
  const wall = Date.UTC(y, mo - 1, d, hh, mm);
  const before = offsetAt(timeZone, wall - 36 * 3_600_000);
  const after = offsetAt(timeZone, wall + 36 * 3_600_000);
  for (const off of [before, after]) {
    const t = wall - off * 60_000;
    if (offsetAt(timeZone, t) === off) return new Date(t).toISOString();
  }
  return new Date(wall - before * 60_000).toISOString();
}

export function local(at: string, timeZone: string): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  const at_ = (k: string): string => parts[k] ?? '';
  return { date: `${at_('year')}-${at_('month')}-${at_('day')}`, time: `${at_('hour')}:${at_('minute')}` };
}

export function same(a: string | null | undefined, b: string): boolean {
  return a !== null && a !== undefined && Date.parse(a) === Date.parse(b);
}

export function sameAt(expect: Expect, actual: string | null | undefined, expected: string, what: string): void {
  expect.ok(same(actual, expected), `${what}: expected ${expected}, got ${actual}`);
}

export function addDays(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

let days = 0;
const DAY = 86_400_000;
export const WINDOW_DAYS = 1500;
const BASE = (() => {
  const start = Math.floor(Date.now() / DAY) * DAY + 120 * DAY;
  const toMonday = (8 - new Date(start).getUTCDay()) % 7;
  return start + toMonday * DAY + Math.floor(Math.random() * 100) * 7 * DAY;
})();

export function freshDay(weekday = 0): string {
  return new Date(BASE + (++days * 7 + weekday) * 86_400_000).toISOString().slice(0, 10);
}

export interface As {
  who?: string;
  subAccount?: string;
  d?: Driver;
}

const driverOf = (h: Harness, as: As, fallback: string): Driver => as.d ?? rest(h, as.who ?? fallback, as.subAccount ?? 'Acme');

export async function calendar(h: Harness, expect: Expect, name: string, options: Partial<In<typeof K.CalendarCreate>> = {}, as: As = {}): Promise<Calendar> {
  const input: In<typeof K.CalendarCreate> = { name, timeZone: 'Europe/London', durationMinutes: 30, slotIntervalMinutes: 30, noticeMinutes: 0, windowDays: WINDOW_DAYS, ...options };
  return done(expect, driverOf(h, as, as.subAccount && as.subAccount !== 'Acme' ? `${as.subAccount} Admin` : ADMIN), K.CalendarCreate, input, `creating the Calendar '${name}'`);
}

export function oneUser(h: Harness, who: string): In<typeof K.CalendarCreate>['assignment'] {
  return { mode: 'one', userIds: [userId(h, who)], bookerPicks: false };
}

export async function approved(expect: Expect, who: Driver, provider: string, kind: 'calendar' | 'video'): Promise<{ code: string; state: string }> {
  const asked = await done(expect, who, K.ConnectionApproval, { provider, kind }, `opening ${provider}'s approval screen`);
  const code = new URL(asked.url).searchParams.get('code');
  expect.ok(code !== null && code !== '', `the approval screen hands back a code: ${asked.url}`);
  return { code: code ?? '', state: asked.state };
}

export async function workHours(h: Harness, expect: Expect, who: string, weekly: BusinessHours, subAccount = 'Acme'): Promise<void> {
  const admin = subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`;
  await done(expect, rest(h, admin, subAccount), K.ScheduleSet, { userId: userId(h, who), hours: weekly }, `setting ${who}'s weekly hours`);
}

export async function resource(h: Harness, expect: Expect, name: string, timeZone: string, weekly: BusinessHours, as: As = {}): Promise<Resource> {
  return done(expect, driverOf(h, as, ADMIN), K.ResourceCreate, { name, timeZone, hours: weekly }, `adding the Resource '${name}'`);
}

export async function getCalendar(h: Harness, expect: Expect, id: string, who = ADMIN, subAccount = 'Acme'): Promise<Calendar> {
  return done(expect, rest(h, who, subAccount), K.CalendarGet, { id }, 'reading the Calendar');
}

export function visitor(h: Harness, subAccount = 'Acme', brand = 'Harbor Digital'): Driver {
  return h.anonymous(brand, subAccount).driver('rest');
}

export async function slotsOn(h: Harness, expect: Expect, calendarId: string, date: string, options: Partial<In<typeof K.SlotsList>> = {}, d: Driver = rest(h, USER)): Promise<Slot[]> {
  const out = await done(expect, d, K.SlotsList, { calendarId, from: date, to: date, ...options }, `listing slots on ${date}`);
  return out.slots;
}

export function offers(list: readonly Slot[], at: string): boolean {
  return list.some((slot) => same(slot.start, at));
}

const made = new Set<string>();

export function track<T extends { id: string }>(booking: T): T {
  made.add(booking.id);
  return booking;
}

export async function asStaffReads(h: Harness, expect: Expect, booking: { id: string }, subAccount = 'Acme'): Promise<Booking> {
  return done(expect, rest(h, subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount), K.BookingGet, { id: booking.id }, 'reading the booking as staff');
}

export async function book(h: Harness, expect: Expect, input: In<typeof K.BookingCreate>, what = 'booking', as: As = {}): Promise<Out<typeof K.BookingCreate>> {
  return track(await done(expect, driverOf(h, as, USER), K.BookingCreate, input, what));
}

export async function release(h: Harness, subAccounts: readonly string[] = ['Acme']): Promise<void> {
  for (const id of [...made]) {
    for (const sub of subAccounts) {
      const outcome = await call(rest(h, sub === 'Acme' ? ADMIN : `${sub} Admin`, sub), K.BookingCancel, { id });
      if (outcome.ok || (outcome.error.code !== 'not_found')) break;
    }
    made.delete(id);
  }
}

export async function getBooking(h: Harness, expect: Expect, id: string, who = USER, subAccount = 'Acme'): Promise<Booking> {
  return done(expect, rest(h, who, subAccount), K.BookingGet, { id }, 'reading the booking');
}

export async function busyWith(h: Harness, expect: Expect, who: string, date: string, timeZone = 'UTC'): Promise<Out<typeof K.BookingList>['bookings']> {
  const list = await done(expect, rest(h, ADMIN), K.BookingList, { filter: 'upcoming', from: addDays(date, -1), to: addDays(date, 1), userIds: [userId(h, who)], timeZone, view: 'list' }, `listing ${who}'s bookings`);
  return list.bookings.filter((b) => b.status !== 'cancelled');
}

export const SETUP_TOOLS = ['calendars.create', 'calendars.schedules.set'] as const;
export const SLOT_TOOLS = [...SETUP_TOOLS, 'calendars.slots.list'] as const;
export const BOOK_TOOLS = [...SLOT_TOOLS, 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'] as const;
export const READ_TOOLS = ['calendars.get', 'calendars.bookings.get', 'calendars.bookings.list'] as const;
