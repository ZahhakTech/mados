// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import * as P from '../contracts/payments.ts';
import { approved, rest } from '../_support/calendars.ts';
import { castAccount } from '../_support/channels.ts';
import { FAKE_CALENDAR, fakeOf } from '../_support/fakes-workflows.ts';
import { deliver } from '../_support/money.ts';
import { paidCalendar } from '../calendars/helpers-booking.ts';
import { bookingsOf, row, total, utcDays } from '../reporting/helpers.ts';

const num = (v: string | undefined): number | null => (v === undefined || v === '' ? null : Number(v));

export default {
  'paid-calendar': async ({ h, expect, given = {} }) => {
    const hold = num(given['holdSeconds']);
    const refund = num(given['refundFullHoursBefore']);
    const { calendar, paymentAccountId } = await paidCalendar(h, expect, { name: given['name'] ?? 'Bayside Dental deep clean', ...(hold === null ? {} : { holdSeconds: hold }), ...(refund === null ? {} : { refundFullHoursBefore: refund }) });
    return { calendarId: calendar.id, paymentAccountId };
  },
  'checkout-call': async () => ({ tool: P.CheckoutComplete.name, card: P.FAKE_CARD }),
  deliver: async ({ h, given = {} }) => {
    const outcome = await deliver(h, given['paymentAccountId'] ?? '', JSON.parse(given['event'] ?? '{}') as Parameters<typeof deliver>[2]);
    return { ok: outcome.ok };
  },
  'calendar-approval': async ({ h, expect, given = {} }) => approved(expect, rest(h, given['who'] ?? 'Sam'), FAKE_CALENDAR, 'calendar'),
  'outside-event': async ({ h, given = {} }) => {
    await fakeOf(h, 'calendar').addEvent(given['userId'] ?? '', { title: given['title'] ?? 'Busy', start: given['start'] ?? '', end: given['end'] ?? '', busy: true }, { lose: true });
  },
  reconcile: async ({ h }) => {
    await fakeOf(h, 'calendar').reconcile();
  },
  'cast-account': async ({ h, expect, given = {} }) => (await castAccount(h, expect, given['name'] ?? '')).id,
  'bookings-report': async ({ h, expect, given = {} }) => {
    const result = await bookingsOf(expect, rest(h, 'Acme Admin'), given['calendarId'] ?? '', utcDays(given['day'] ?? ''), { dateBy: 'appointment', breakdowns: ['status'] });
    const statuses = (given['statuses'] ?? '').split(',').filter(Boolean);
    return { total: total(result), byStatus: Object.fromEntries(statuses.map((s) => [s, row(result, 'status', s)])) };
  },
} satisfies AttackChecks;
