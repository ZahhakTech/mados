// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { googleCalendar } from '@mados/calendar-providers';

it('includes the booking’s Meet link on new and moved Google events and omits it for private copies', async () => {
  const writes: { method: string; body: Record<string, unknown> }[] = [];
  const ids = new Set<string>();
  const driver = googleCalendar({
    app: { clientId: 'test-client', clientSecret: 'test-secret' },
    now: Date.now, notifyUrl: 'https://hooks.example.test/google', channelToken: () => 'test-channel',
    network: {
      lookup: () => Promise.resolve(['8.8.8.8']),
      send: async (_address, request) => {
        const body = await request.json() as Record<string, unknown>;
        const id = String(body['id']);
        writes.push({ method: request.method, body });
        if (request.method === 'POST' && ids.has(id)) return Response.json({}, { status: 409 });
        ids.add(id);
        return Response.json({ id });
      },
    },
  });
  if (!driver.push) throw new Error('the Google driver makes no calendar copies');
  const event = { ourId: 'test-booking', title: 'Appointment', start: '2026-12-07T15:00:00Z', end: '2026-12-07T15:30:00Z' };
  const videoUrl = 'https://meet.google.com/abc-defg-hij';
  await driver.push('Bearer test', 'primary', { ...event, videoUrl }, false);
  await driver.push('Bearer test', 'primary', { ...event, start: '2026-12-07T16:00:00Z', end: '2026-12-07T16:30:00Z', videoUrl }, true);
  await driver.push('Bearer test', 'primary', { ...event, ourId: 'private-booking', title: 'Busy' }, false);
  expect(writes.map(w => [w.method, w.body['location']])).toEqual([['POST', videoUrl], ['POST', videoUrl], ['PATCH', videoUrl], ['POST', undefined]]);
  expect(Object.keys(writes[2]?.body ?? {}).sort()).toEqual(['end', 'extendedProperties', 'location', 'start', 'status', 'summary', 'transparency']);
});
