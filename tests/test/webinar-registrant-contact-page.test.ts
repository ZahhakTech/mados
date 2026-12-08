// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-records.ts';
import { minuteAfter, visitorOn, webinar } from './attack-webinar-rooms.ts';

it('loads one Contact page for two webinar occurrences, preserves each seat and uses email for a nameless registrant', async () => {
  const h = await boot();
  try {
    const sessionTimes = [minuteAfter(h, 86_400_000), minuteAfter(h, 172_800_000)];
    const event = await webinar(h, 'Acme', sessionTimes.map(startsAt => ({ mode: 'live', startsAt })));
    const visitor = visitorOn(h, 'Acme');
    const owner = rest(h);
    const people = [];
    for (const [i, firstName] of ['Dina', 'Alan', 'Jo', 'Lina', 'Roy', ''].entries()) {
      const email = 'attendee' + i + '@workshop.example';
      const identity = firstName ? { firstName, lastName: 'Keller' } : {};
      const row = ok<{ id: string }>(await owner.call('contacts.create', { email, ...identity }), 'create the registered attendee');
      people.push({ id: row.id, email, label: firstName ? firstName + ' Keller' : email });
    }
    const roster = [...people, people[0]!];
    for (const [i, person] of roster.entries()) {
      const sessionIndex = i === people.length ? 1 : 0;
      const seat = ok<{ watchUrl: string | null }>(await visitor.call('sites.webinars.register', {
        webinarId: event.id, sessionId: event.sessions[sessionIndex]!.id, startsAt: sessionTimes[sessionIndex], email: person.email,
      }), 'register for the scheduled occurrence');
      expect(seat.watchUrl).toBeTruthy();
    }
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    try {
      const listReads: URL[] = [];
      const pointReads: URL[] = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids')) listReads.push(url);
        if (url.pathname.endsWith('/api/contacts/get')) pointReads.push(url);
      });
      const [names] = await Promise.all([
        page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids');
        }),
        page.goto(browser.path('Acme', 'sites/' + event.id + '?type=webinar&view=webinar')),
      ]);
      expect(names.status()).toBe(200);
      expect(await names.finished()).toBeNull();
      const rows = page.getByTestId('registrant-row');
      const labels = rows.locator('td:first-child');
      await labels.getByText(people[0]!.label, { exact: true }).first().waitFor();
      expect((await labels.allTextContents()).sort()).toEqual(roster.map(p => p.label).sort());
      for (const person of people) {
        const seats = rows.filter({ has: page.getByText(person.email, { exact: true }) });
        expect(await seats.locator('td:first-child').allTextContents()).toEqual(roster.filter(p => p.id === person.id).map(p => p.label));
      }
      const both = rows.filter({ has: page.getByText(people[0]!.email, { exact: true }) });
      expect(new Set(await both.locator('td:nth-child(3)').allTextContents()).size).toBe(2);
      expect(pointReads).toHaveLength(0);
      expect(listReads).toHaveLength(1);
      expect(listReads[0]!.searchParams.get('count')).toBe('false');
      expect(listReads[0]!.searchParams.getAll('ids').sort()).toEqual(people.map(p => p.id).sort());
    } finally { await page.context().close(); }
  } finally { await h.close(); }
}, 180_000);
