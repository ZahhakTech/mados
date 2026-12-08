// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { googleMeet } from '@mados/calendar-providers';

it.fails("BUG: a booking's Meet space whose answer was lost is made again on the retry, leaving two spaces for one booking", async () => {
  let made = 0;
  const driver = googleMeet({
    app: { clientId: 'test-client', clientSecret: 'test-secret' },
    now: Date.now,
    notifyUrl: 'https://hooks.example.test/google',
    channelToken: () => 'test-channel',
    network: {
      lookup: () => Promise.resolve(['8.8.8.8']),
      send: (_address: string, request: Request) => {
        const url = new URL(request.url);
        if (request.method === 'POST' && url.pathname === '/v2/spaces') {
          made++;
          if (made === 1) return Promise.reject(new Error('socket hang up'));
          return Promise.resolve(Response.json({ name: `spaces/space${made}`, meetingUri: `https://meet.google.com/abc-defg-hi${made}` }));
        }
        return Promise.resolve(Response.json({}, { status: 404 }));
      },
    },
  });
  if (!driver.meeting) throw new Error('the Meet driver makes no meetings');
  const booking = { bookingId: 'booking-2041', title: 'Discovery call', start: '2026-12-07T15:00:00Z', end: '2026-12-07T15:30:00Z' };
  await driver.meeting('Bearer test', booking, false).catch(() => undefined);
  await driver.meeting('Bearer test', booking, true);
  expect(made, 'spaces made for one booking').toBe(1);
});
