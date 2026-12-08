// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { WEEKDAYS, book, calendar, hours, oneUser, workHours } from '../_support/calendars.ts';
import { OWNER } from '../_support/money.ts';
import { C, done, rest } from '../_support/steps.ts';
import * as M from '../contracts/reporting.ts';
import type { In } from '../contracts/shared.ts';

export const ZONE = 'Europe/London';

function bookedOver(preset: 'this-month' | 'last-30-days'): In<typeof M.ReportCreate>['sections'] {
  return [{ kind: 'figure', title: 'Booked appointments', widget: { type: 'number', title: 'Booked appointments', metric: M.METRICS.bookings, period: { preset } } }];
}

export const BOOKED = bookedOver('this-month');

export const BOOKED_LATELY = bookedOver('last-30-days');

const STAFF: Record<string, { user: string; admin: string }> = { Acme: { user: 'Sam', admin: 'Acme Admin' }, Birch: { user: 'Birch User', admin: 'Birch Admin' }, Cedar: { user: 'Cedar User', admin: 'Cedar Admin' } };

export function staffOf(sub: string): { user: string; admin: string } {
  const found = STAFF[sub];
  if (!found) throw new Error(`no staff for ${sub}`);
  return found;
}

function laterWeekday(): string {
  const now = new Date();
  const weekdays = (from: Date): string[] => {
    const days: string[] = [];
    for (const d = new Date(from); d.getUTCMonth() === from.getUTCMonth(); d.setUTCDate(d.getUTCDate() + 1)) {
      if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5) days.push(d.toISOString().slice(0, 10));
    }
    return days;
  };
  const left = weekdays(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)));
  const days = left.length > 0 ? left : weekdays(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)));
  const day = days[Math.floor(Math.random() * days.length)];
  if (!day) throw new Error('no weekday is left to book');
  return day;
}

export async function bookings(h: Harness, expect: Expect, sub: string, n: number): Promise<void> {
  const { user, admin } = staffOf(sub);
  await workHours(h, expect, user, hours(ZONE, WEEKDAYS, [['09:00', '17:00']]), sub);
  const cal = await calendar(h, expect, `Rollup ${sub} ${Date.now()}`, { timeZone: ZONE, assignment: oneUser(h, user) }, { subAccount: sub });
  const day = laterWeekday();
  for (let i = 0; i < n; i++) {
    const c = await done(expect, rest(h, OWNER, sub), C.ContactCreate, { firstName: `Booker${i}`, email: `booker-${sub.toLowerCase()}-${Date.now()}-${i}@example.com` }, `a Contact in ${sub}`);
    await book(h, expect, { calendarId: cal.id, contactId: c.id, local: { date: day, time: `${10 + i}:00` }, timeZone: ZONE }, `a booking in ${sub}`, { subAccount: sub, who: admin });
  }
}
