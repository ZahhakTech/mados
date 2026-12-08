// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { ADMIN, allDay, contact, ok, rest, roomCalendar } from './attack-calendars.ts';

it('keeps the week reply during an email delivery and reads the week again for an appointment edit', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  const release = Promise.withResolvers<void>();
  try {
    const staff = rest(h, ADMIN);
    const { feed } = ok<{ feed: string }>(await staff.call('live-updates.token', {}), 'subscribing the Calendar viewer');
    const { cal } = await roomCalendar(h, { name: 'Lakeview consultations', timeZone: 'UTC', hours: allDay('UTC') }, 'UTC');
    ok(await staff.call('calendars.notifications.update', {
      calendarId: cal.id, confirmations: [{ channel: 'email', subject: 'Your appointment', body: 'We saved your time.' }],
    }), 'enabling the ordinary booking confirmation');
    const email = 'iris-lake@appointments.example';
    const contactId = await contact(h, { firstName: 'Iris', lastName: 'Lake', email });
    const day = new Date();
    day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7 + 9);
    day.setUTCHours(12, 0, 0, 0);
    const { id } = ok<{ id: string }>(await staff.call('calendars.bookings.create', {
      calendarId: cal.id, contactId, start: day.toISOString(), title: 'Lakeview consultation',
    }), 'making the appointment');
    await h.engine!.settle();
    const confirmation = () => h.fakes.email.sent.find(mail => mail.to.includes(email));
    await expect.poll(confirmation, { timeout: 30_000 }).toBeDefined();

    const browser = await h.browser();
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
    const subscribed = Promise.withResolvers<void>();
    let disconnect: (() => Promise<void>) | undefined;
    await page.routeWebSocket('**/connection/websocket', socket => {
      const server = socket.connectToServer();
      disconnect = async () => {
        await Promise.all([server.close(), socket.close()]);
      };
    });
    page.on('websocket', socket => socket.on('framereceived', frame => {
      if (String(frame.payload).includes('"subscribe":')) subscribed.resolve();
    }));
    await page.goto(browser.path('Acme', 'calendars'));
    await page.getByTestId('calendar-grid').waitFor();
    await subscribed.promise;
    let requestedWeek = '';
    let requests = 0;
    const held = Promise.withResolvers<void>();
    await page.route('**/api/calendars/bookings/list?**', async route => {
      const url = new URL(route.request().url());
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      if (!from || !to || day < new Date(from) || day >= new Date(to)) return route.fallback();
      requestedWeek = from;
      requests += 1;
      if (requests > 1) return route.fallback();
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    await page.getByRole('button', { name: 'Next' }).first().click();
    await held.promise;
    const mark = h.fakes.live.published.length;
    const refreshed = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/api/calendars/list'));
    await h.fakes.email.report(confirmation()!.id, 'delivered');
    await refreshed;
    const notice = h.fakes.live.published.slice(mark).find(p => p.feed === feed && p.notice.many.length === 0 &&
      p.notice.changes.every(c => !c.tombstone) &&
      [...new Set(p.notice.changes.map(c => c.kind))].sort().join(',') === 'email,message');
    if (!notice) throw new Error('The booking delivery did not publish the expected Email and Message changes');
    release.resolve();
    await page.getByTestId('booking-event').filter({ hasText: 'Lakeview consultation' }).waitFor();
    expect(requests).toBe(1);
    ok(await staff.call('calendars.bookings.update', { id, title: 'Updated consultation' }), 'renaming the appointment');
    await page.getByTestId('booking-event').filter({ hasText: 'Updated consultation' }).waitFor();
    expect(requests).toBeGreaterThan(1);

    const weekReply = () => page.waitForResponse(reply => {
      const url = new URL(reply.url());
      return url.pathname.endsWith('/api/calendars/bookings/list') && url.searchParams.get('from') === requestedWeek;
    });
    const changes = notice.notice.changes;
    const variants = [
      { changes: changes.filter(c => c.kind === 'message'), many: [] },
      { changes: [...changes, { kind: 'booking', id, version: 2, tombstone: false }], many: [] },
      { changes: changes.map(c => ({ ...c, tombstone: c.kind === 'message' })), many: [] },
      { changes, many: ['email'] },
      { changes: [], many: [] },
    ];
    for (const [i, variant] of variants.entries()) {
      const reply = weekReply();
      await h.fakes.live.publisher.publish([{ feed, notice: variant, key: notice.key + '-other-' + i }]);
      expect((await reply).ok()).toBe(true);
    }
    const reconnected = weekReply();
    if (!disconnect) throw new Error('The Calendar viewer did not connect to the live feed');
    await disconnect();
    expect((await reconnected).ok()).toBe(true);
    const appointment = page.getByTestId('booking-event').filter({ hasText: 'Updated consultation' });
    await appointment.waitFor();
    const cancelled = weekReply();
    ok(await staff.call('calendars.bookings.cancel', { id }), 'cancelling the appointment');
    expect((await cancelled).ok()).toBe(true);
    await appointment.waitFor({ state: 'detached' });
  } finally {
    release.resolve();
    await h.close();
  }
}, 120_000);
