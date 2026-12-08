// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, allDay, book, contact, ok, rest, roomCalendar } from './attack-calendars.ts';
import { connectNumber, textIn } from './attack-conversations.ts';
import { asRole } from './attack-records.ts';

const names = ['Willa', 'Rosa', 'Jasper', 'Elena', 'Arlo'];
const viewer = 'Kim';
const people: { id: string; name: string; body: string; thread: string }[] = [];
let h: Harness;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
  const owner = rest(h, OWNER);
  const sender = await connectNumber(h, 'Acme');
  const { cal } = await roomCalendar(h, { name: 'Watercolour studio', timeZone: 'UTC', hours: allDay('UTC'), slotIntervalMinutes: 30, durationMinutes: 30 }, 'UTC');
  const tomorrow = new Date(Date.now() + 2 * 86_400_000);
  tomorrow.setUTCHours(10, 0, 0, 0);
  for (const [i, name] of names.entries()) {
    const phone = '+120255501' + String(i + 10);
    const id = await contact(h, { firstName: name, lastName: 'Hill', phone, ownerId: h.world.user(i === names.length - 1 ? 'Sam' : viewer).id });
    await book(owner, { calendarId: cal.id, contactId: id, start: new Date(tomorrow.getTime() + i * 1_800_000).toISOString() });
    const body = 'Please keep my studio reservation, ' + name;
    expect(await textIn(h, phone, sender.number, body)).toBe(200);
    const list = ok<{ conversations: { id: string }[] }>(await owner.call('conversations.list', { filter: { contactId: id } }), 'find the new thread');
    people.push({ id, name, body, thread: list.conversations[0]!.id });
  }
}, 120_000);
afterAll(async () => { await h?.close(); });

it.each(['upcoming-bookings', 'unread-conversations'] as const)('reads names and avatars together for the %s tile and opens its selected row', async type => {
  const bookings = type === 'upcoming-bookings';
  const owner = rest(h, OWNER);
  const id = ok<{ id: string }>(await owner.call('dashboards.create', { name: 'Studio desk ' + type, widgets: [{ type, layout: { x: 0, y: 0, w: 8, h: 12 } }] }), 'create the studio dashboard').id;
  ok(await owner.call('dashboards.share', { id, shares: [{ userId: h.world.user(viewer).id, access: 'view' }] }), 'share it with the actual viewer');
  await asRole(h, viewer, { onlyAssigned: !bookings, rights: { contacts: ['view'], calendars: ['view'], conversations: ['view'], reporting: ['view'] } }, async () => {
    const browser = await h.browser();
    const place = h.world.subAccount('Acme').id;
    const page = await browser.page({ as: viewer, subAccount: 'Acme' });
    const reads: { url: URL; scope?: string | undefined }[] = [];
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.pathname.endsWith('/api/contacts/get') || (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids'))) reads.push({ url, scope: req.headers()['sub-account-id'] });
    });
    try {
      await page.goto(browser.path('Acme', 'home') + '?dashboard=' + id);
      const tile = page.getByTestId(bookings ? 'home-bookings' : 'home-conversations');
      const visible = bookings ? people : people.slice(0, -1);
      for (const person of visible) {
        const name = person.name + ' Hill';
        const row = tile.getByRole('listitem').filter({ hasText: name });
        await row.getByText(name, { exact: true }).waitFor();
        expect(await row.getByRole('img', { name, exact: true }).innerText()).toBe(person.name[0] + 'H');
        await row.getByText(bookings ? 'Watercolour studio' : person.body, { exact: true }).waitFor();
        const path = bookings ? '/contacts/' + person.id : '/conversations/' + person.thread;
        expect(await row.getByRole('link').getAttribute('href')).toBe('/s/' + place + path);
      }
      expect(await tile.getByRole('listitem').count()).toBe(visible.length);
      expect(reads.filter(r => r.url.pathname.endsWith('/get'))).toHaveLength(0);
      const lists = reads.filter(r => r.url.pathname.endsWith('/list'));
      expect(lists).toHaveLength(1);
      expect(lists[0]!.scope).toBe(place);
      expect(lists[0]!.url.searchParams.get('count')).toBe('false');
      expect(lists[0]!.url.searchParams.getAll('ids').sort()).toEqual(visible.map(person => person.id).sort());

      const first = visible[0]!;
      await tile.getByText(first.name + ' Hill', { exact: true }).click();
      await page.waitForURL(url => bookings ? url.pathname.endsWith('/contacts/' + first.id) : url.pathname.endsWith('/conversations/' + first.thread));
      if (bookings) await page.getByRole('heading', { name: first.name + ' Hill', exact: true }).first().waitFor();
      else await page.getByTestId('thread').getByText(first.body, { exact: true }).waitFor();
    } finally { await page.context().close(); }
  });
}, 120_000);
