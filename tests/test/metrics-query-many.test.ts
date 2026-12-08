// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { ADMIN, book, calendar, freshDay, resource } from './attack-calendars.ts';
import { asRole, bootRecords, code, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => { h = await bootRecords(); }, 600_000);
afterAll(async () => { await h?.close(); });

function figure(result: Outcome) {
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

it('returns the individual REST figures and refusals in request order, including repeated Metrics, with one date range and Calendar filter', async () => {
  const admin = rest(h, ADMIN);
  const chair = async (name: string) => calendar(h, { name, timeZone: 'UTC', resources: { pick: 'all', resourceIds: [await resource(h, 'UTC')] } });
  const selected = await chair('Bayside consultation calendar');
  const other = await chair('Bayside follow-up calendar');
  const { id: contactId } = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Mira', email: 'mira.metrics@example.com' }), 'create Contact');
  const day = freshDay();
  const later = freshDay();
  for (const [id, date, time] of [[selected.id, day, '10:00'], [other.id, day, '14:00'], [selected.id, later, '09:00']] as const) {
    await book(admin, { calendarId: id, contactId, start: `${date}T${time}:00Z` }, 'book appointment');
  }
  const options = {
    period: { from: `${day}T00:00:00Z`, to: `${day}T23:59:59.999Z` },
    dateBy: 'appointment', timeZone: 'UTC', filter: { field: 'calendarId', op: 'is', value: selected.id },
    interval: 'day', compare: 'previous-period',
  };
  const metrics = ['calendars.bookings', 'calendars.unknown-figure', 'calendars.reschedules', 'calendars.bookings'];
  await expect.poll(async () => ok<{ total: { value: number | null } }>(await admin.call('metrics.query', { ...options, metric: metrics[0] }), 'read booked appointments').total.value, { timeout: 15_000 }).toBe(1);
  const single = await Promise.all(metrics.map((metric) => admin.call('metrics.query', { ...options, metric })));
  expect(single.map(code)).toEqual(['ok', 'invalid_input', 'ok', 'ok']);
  const result = ok<{ figures: unknown[] }>(await admin.call('metrics.query-many', { ...options, metrics }), 'read Calendar figures together');
  expect(result.figures).toEqual(single.map(figure));
}, 120_000);

it('keeps the ordinary viewer rights per Metric and the outer Reporting right', async () => {
  const metrics = ['contacts.new', 'calendars.bookings', 'contacts.new'];
  const options = { period: { preset: 'last-week' }, timeZone: 'Europe/London' };
  await asRole(h, 'Kim', { rights: { reporting: ['view'], contacts: ['view'] } }, async () => {
    const reader = rest(h, 'Kim');
    const single = await Promise.all(metrics.map((metric) => reader.call('metrics.query', { ...options, metric })));
    expect(single.map(code)).toEqual(['ok', 'forbidden', 'ok']);
    const result = ok<{ figures: unknown[] }>(await reader.call('metrics.query-many', { ...options, metrics }), 'read as the limited viewer');
    expect(result.figures).toEqual(single.map(figure));
  });
  await asRole(h, 'Kim', { rights: { contacts: ['view'] } }, async () => {
    expect(code(await rest(h, 'Kim').call('metrics.query-many', { ...options, metrics }))).toBe('forbidden');
  });
}, 120_000);
