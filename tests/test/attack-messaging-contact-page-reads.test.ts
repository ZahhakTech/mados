// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { bootBulk, readyToText } from './attack-bulk-send.ts';
import { ok, OWNER, rest } from './attack-workflows.ts';
import { displayPhone } from '@mados/shared/phone';

const people = ['Tessa', 'Sula', 'Nia', 'Bo', 'Lex', 'Noa', 'Sol', 'Ada', 'Em', 'Lee', 'Mei', 'Ivy'];
const unlinked = '+12025550198';
const contactIds: string[] = [];
let firstTicket = '';
let h: Awaited<ReturnType<typeof bootBulk>>;

beforeAll(async () => {
  h = await bootBulk();
  await readyToText(h);
  const staff = rest(h);
  for (const [index, name] of people.entries()) {
    const contact = ok<{ id: string }>(await staff.call('contacts.create', {
      firstName: name, lastName: 'Dayfield', phone: '+120255501' + String(21 + index),
    }), 'create a Contact');
    contactIds.push(contact.id);
    const thread = ok<{ conversationId: string }>(await staff.call('conversations.send', {
      channel: 'sms', contactId: contact.id, body: 'Your collection time is ready.',
    }), 'create the conversation through the fake SMS provider');
    const ticket = ok<{ id: string }>(await staff.call('tickets.create', { conversationId: thread.conversationId }), 'create its ticket');
    if (index === 0) firstTicket = ticket.id;
    ok(await staff.call('calls.log', {
      contactId: contact.id, direction: 'inbound', at: '2026-11-21T15:15:00Z', durationSeconds: 120,
    }), 'log an earlier call');
  }
  const call = ok<{ id: string; contactId: string | null }>(await staff.call('calls.start', { to: unlinked }), 'place a simulated call to an unlinked number');
  expect(call.contactId).toBeNull();
  ok(await staff.call('calls.hangup', { id: call.id }), 'finish the simulated call');
  await h.dispatch?.settle();
}, 180_000);

afterAll(async () => { await h?.close(); });

it.each([
  { screen: 'tickets', row: 'ticket-row', device: 'desktop' },
  { screen: 'tickets', row: 'ticket-row', device: 'phone' },
  { screen: 'calls', row: 'call-row', device: 'desktop' },
  { screen: 'calls', row: 'call-row', device: 'phone' },
])('resolves the distinct Contacts on the $device $screen page together', async ({ screen, row, device }) => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme', ...(device === 'phone' ? { phone: { width: 390, height: 844 } } : {}) });
  try {
    const reads: URL[] = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === '/api/contacts/get' || url.pathname === '/api/contacts/list') reads.push(url);
    });
    await page.goto(browser.path('Acme', 'conversations/' + screen));
    const rows = page.getByTestId(row);
    for (const name of people) await rows.getByText(name + ' Dayfield', { exact: true }).waitFor();
    if (screen === 'calls') await rows.filter({ hasText: displayPhone(unlinked) }).waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads.map(read => read.pathname)).toEqual(['/api/contacts/list']);
    expect(reads[0]?.searchParams.getAll('ids').sort()).toEqual([...contactIds].sort());
    expect(reads[0]?.searchParams.get('count')).toBe('false');

    if (screen === 'tickets') {
      await rows.filter({ hasText: people[0] + ' Dayfield' }).getByRole('link').click();
      await page.getByTestId('ticket-header').waitFor();
      expect(new URL(page.url()).pathname).toBe(browser.path('Acme', 'conversations/tickets/' + firstTicket));
    } else {
      const caller = rows.filter({ hasText: displayPhone(unlinked) });
      expect(await caller.count()).toBe(1);
      await caller.getByTestId('call-back').click();
      await page.getByTestId('dial-number').waitFor();
      expect(await page.getByTestId('dial-number').inputValue()).toBe(unlinked);
    }
  } finally {
    await page.context().close();
  }
}, 180_000);
