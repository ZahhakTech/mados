// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { calendar, freshDay, instant } from './attack-calendars.ts';
import { ADMIN, bootInjection, ok, rest, tag, type Driver, type Harness } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, ADMIN);
const visitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');
const ZONE = 'Europe/London';

async function widget(): Promise<{ id: string; key: string }> {
  const out = ok<{ connected: { id: string; address: string | null }[] }>(
    await rest(h, 'Owner of Harbor').call('channel-accounts.connect', { channel: 'live-chat', name: `Details widget ${tag()}`, credentials: {} }),
    'connecting a chat widget',
  );
  const made = out.connected[0];
  if (!made?.address) throw new Error('no chat widget with a key');
  return { id: made.id, key: made.address };
}

it('regression: a chat visitor who books with the agent has the name, email and phone they typed saved to their Contact', async () => {
  const chat = await widget();
  const cal = await calendar(h, { timeZone: ZONE, hours: { timeZone: ZONE, weekly: (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const).map((day) => ({ day, windows: [{ opens: '00:00', closes: '24:00' }] })), exceptions: [] }, assignment: { mode: 'one', userIds: [h.world.user('Sam').id], bookerPicks: false } });
  ok(await admin().call('calendars.schedules.set', { userId: h.world.user('Sam').id, hours: { timeZone: ZONE, weekly: (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const).map((day) => ({ day, windows: [{ opens: '00:00', closes: '24:00' }] })), exceptions: [] } }), "Sam's hours");
  const agent = ok<{ id: string }>(await admin().call('live-ai-agents.create', { name: `Web chat ${tag()}`, instructions: { prompt: 'You book consultations for Acme.' }, tools: ['calendars.slots.list', 'calendars.bookings.create'], calendarIds: [cal.id] }), 'making the agent');
  ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing it');
  ok(await admin().call('live-ai-agents.channels.set', { id: agent.id, channelAccountIds: [chat.id] }), 'putting it on the widget');

  const email = `kay.${tag()}@example.com`;
  const phone = '+14155550142';
  const day = freshDay(3);
  const start = instant(day, '10:00', ZONE);
  const opened = ok<{ visitorToken: string }>(await visitor().call('live-chat.visitor.open', { widgetKey: chat.key }), 'the visitor opening the widget');
  h.fakes.ai.script([{ tool: 'calendars.bookings.create', input: { start, person: { firstName: 'Kay', lastName: 'Twowell', email, phone } } }, { text: "You're booked, Kay!" }]);
  ok(await visitor().call('live-chat.visitor.write', { widgetKey: chat.key, visitorToken: opened.visitorToken, body: `I'm Kay Twowell, ${email}, ${phone}. Please book me at ${start}.` }), 'the visitor writing');
  await h.engine?.settle();

  type Entry = { toolCalls: { tool: string; outcome: string; result: { id?: string } | null }[] };
  const read = async () => ok<{ entries: Entry[] }>(await admin().call('live-ai-agents.log.list', { id: agent.id, limit: 5 }), "the agent's log").entries;
  let entries = await read();
  for (const end = Date.now() + 20_000; !entries.some((e) => e.toolCalls.length > 0) && Date.now() < end; entries = await read()) await new Promise((done) => setTimeout(done, 250));
  const made = entries.flatMap((e) => e.toolCalls).find((c) => c.tool === 'calendars.bookings.create' && c.outcome === 'done');
  expect(made?.result?.id, `the agent booked; its log: ${JSON.stringify(entries).slice(0, 1500)}`).toBeTruthy();
  const booking = ok<{ contactId: string }>(await admin().call('calendars.bookings.get', { id: made?.result?.id ?? '' }), 'the booking');
  const who = ok<{ firstName: string | null; lastName: string | null; email: string | null; phone: string | null }>(await admin().call('contacts.get', { id: booking.contactId }), "the booking's Contact");
  expect({ firstName: who.firstName, lastName: who.lastName, email: who.email, phone: who.phone }).toEqual({ firstName: 'Kay', lastName: 'Twowell', email, phone });
}, 5 * 60_000);
