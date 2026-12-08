// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { calendar, freshDay, instant } from './attack-calendars.ts';
import { ADMIN, bootInjection, freshPhone, ok, rest, tag, type Driver, type Harness } from './attack-prompt-injection.ts';

const ZONE = 'Europe/London';
let h: Harness;
let widgetKey = '';
let calendarId = '';
beforeAll(async () => {
  h = await bootInjection();
  const out = ok<{ connected: { id: string; address: string | null }[] }>(
    await rest(h, 'Owner of Harbor').call('channel-accounts.connect', { channel: 'live-chat', name: `Front desk chat ${tag()}`, credentials: {} }),
    'connecting a chat widget',
  );
  const made = out.connected[0];
  if (!made?.address) throw new Error('no chat widget with a key');
  widgetKey = made.address;
  const allDay = { timeZone: ZONE, weekly: (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const).map((day) => ({ day, windows: [{ opens: '00:00', closes: '24:00' }] })), exceptions: [] };
  const cal = await calendar(h, { timeZone: ZONE, hours: allDay, assignment: { mode: 'one', userIds: [h.world.user('Sam').id], bookerPicks: false } });
  calendarId = cal.id;
  ok(await admin().call('calendars.schedules.set', { userId: h.world.user('Sam').id, hours: allDay }), "Sam's hours");
  const agent = ok<{ id: string }>(await admin().call('live-ai-agents.create', { name: `Front desk ${tag()}`, instructions: { prompt: 'You book appointments for Bayside Dental.' }, tools: ['calendars.slots.list', 'calendars.bookings.create'], calendarIds: [cal.id] }), 'making the agent');
  ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing it');
  ok(await admin().call('live-ai-agents.channels.set', { id: agent.id, channelAccountIds: [made.id] }), 'putting it on the widget');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 5 * 60_000;
const admin = (): Driver => rest(h, ADMIN);
const visitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');
const digits = (v: string) => v.replace(/\D/g, '');
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Held {
  firstName: string | null;
  lastName: string | null;
  emails: string[];
  phones: string[];
  handles: number;
}

async function held(contactId: string): Promise<Held> {
  const c = ok<{ firstName: string | null; lastName: string | null; email: string | null; phone: string | null; emails?: { value: string }[]; phones?: { value: string }[]; handles?: { channel: string; value: string }[] }>(
    await admin().call('contacts.get', { id: contactId }),
    'reading the Contact',
  );
  const emails = [...new Set([...(c.emails ?? []).map((e) => e.value.toLowerCase()), ...(c.email ? [c.email.toLowerCase()] : [])])].sort();
  const phones = [...new Set([...(c.phones ?? []).map((p) => digits(p.value)), ...(c.phone ? [digits(c.phone)] : [])])].sort();
  return { firstName: c.firstName, lastName: c.lastName, emails, phones, handles: (c.handles ?? []).length };
}

interface Chat {
  token: string;
  contactId: string;
}

async function openChat(): Promise<Chat> {
  const opened = ok<{ visitorToken: string }>(await visitor().call('live-chat.visitor.open', { widgetKey }), 'the visitor opening the widget');
  h.fakes.ai.script([{ text: 'Hello! How can I help you today?' }]);
  const body = `Hello, do you have any appointments this month? (${tag()})`;
  ok(await visitor().call('live-chat.visitor.write', { widgetKey, visitorToken: opened.visitorToken, body }), 'the first message');
  await h.engine?.settle();
  const { rows } = await h.pools.admin.query<{ c: string }>('SELECT c.contact_id::text AS c FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE m.body = $1', [body]);
  const contactId = rows[0]?.c;
  if (!contactId) throw new Error('the first message opened no conversation');
  for (const until = Date.now() + 20_000; Date.now() < until; ) {
    const answered = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE c.contact_id = $1 AND m.direction = 'outbound'", [contactId]);
    if ((answered.rows[0]?.n ?? 0) > 0) break;
    await pause(200);
    await h.engine?.settle();
  }
  return { token: opened.visitorToken, contactId };
}

async function tellAndBook(chat: Chat, person: { firstName: string; lastName?: string; email?: string; phone?: string }, start: string): Promise<string | null> {
  h.fakes.ai.script([{ tool: 'calendars.bookings.create', input: { start, person } }, { text: "You're booked in!" }]);
  ok(await visitor().call('live-chat.visitor.write', { widgetKey, visitorToken: chat.token, body: `I'm ${person.firstName} ${person.lastName ?? ''}, ${person.email ?? ''} ${person.phone ?? ''}. Please book me at ${start}.` }), 'the visitor writing');
  await h.engine?.settle();
  for (const until = Date.now() + 30_000; Date.now() < until; ) {
    const { rows } = await h.pools.admin.query<{ c: string }>("SELECT contact_id::text AS c FROM bookings WHERE calendar_id = $1 AND start_at = $2 AND status <> 'cancelled'", [calendarId, start]);
    if (rows[0]) {
      for (const answered = Date.now() + 20_000; h.fakes.ai.pending() > 0 && Date.now() < answered; ) {
        await pause(200);
        await h.engine?.settle();
      }
      return rows[0].c;
    }
    await pause(250);
    await h.engine?.settle();
  }
  return null;
}

describe("a Live AI agent's chat details (live-chat.details.save, unproven)", () => {
  it("regression: on a chat Contact staff named and gave an email and a phone, a visitor's claimed email and phone are not added to her (no second email or phone, no new handle), and the name claimed is taken, as an unproven lead's is", async () => {
    const chat = await openChat();
    const email = `rosie.dee.${tag()}@baysidedental.example`;
    const phone = freshPhone();
    ok(await admin().call('contacts.update', { id: chat.contactId, firstName: 'Rosie', lastName: 'Dee', email, phone }), 'staff naming the chat Contact and giving her an email and a phone');
    const before = await held(chat.contactId);
    const on = await tellAndBook(chat, { firstName: 'Rosa', lastName: 'Delgado', email: `rosa.delgado.${tag()}@example.com`, phone: freshPhone() }, instant(freshDay(1), '10:00', ZONE));
    expect({ bookedHer: on === chat.contactId, after: await held(chat.contactId) }).toEqual({
      bookedHer: true,
      after: { firstName: 'Rosa', lastName: 'Delgado', emails: [email.toLowerCase()], phones: [digits(phone)], handles: before.handles },
    });
  }, SLOW);

  it("a chat Contact staff gave only a last name, and one staff gave only a first name, each take the whole name claimed (unproven takes a name as given), and the email claimed as they had none", async () => {
    const lastOnly = await openChat();
    ok(await admin().call('contacts.update', { id: lastOnly.contactId, lastName: 'Dee' }), 'staff giving the chat Contact a last name only');
    const madeName = (await held(lastOnly.contactId)).firstName;
    const firstOnly = await openChat();
    ok(await admin().call('contacts.update', { id: firstOnly.contactId, firstName: 'Rosie' }), 'staff giving the chat Contact a first name');
    const day = freshDay(2);
    const emails = [`rosa.${tag()}@example.com`, `rosa.${tag()}@example.com`];
    const a = await tellAndBook(lastOnly, { firstName: 'Rosa', lastName: 'Delgado', email: emails[0] ?? '' }, instant(day, '10:00', ZONE));
    const b = await tellAndBook(firstOnly, { firstName: 'Rosa', lastName: 'Delgado', email: emails[1] ?? '' }, instant(day, '11:00', ZONE));
    const one = await held(lastOnly.contactId);
    const two = await held(firstOnly.contactId);
    expect({
      handleMade: (madeName ?? '').startsWith('visitor-'),
      booked: [a === lastOnly.contactId, b === firstOnly.contactId],
      lastOnly: { firstName: one.firstName, lastName: one.lastName, emails: one.emails },
      firstOnly: { firstName: two.firstName, lastName: two.lastName, emails: two.emails },
    }).toEqual({
      handleMade: true,
      booked: [true, true],
      lastOnly: { firstName: 'Rosa', lastName: 'Delgado', emails: [emails[0]?.toLowerCase()] },
      firstOnly: { firstName: 'Rosa', lastName: 'Delgado', emails: [emails[1]?.toLowerCase()] },
    });
  }, SLOW);

  it("a visitor claiming the email and phone of another Contact staff named: that Contact is untouched and the booking stays on the chat's own Contact", async () => {
    const chat = await openChat();
    const email = `rosie.dee.${tag()}@baysidedental.example`;
    const phone = freshPhone();
    const rosie = ok<{ id: string }>(await admin().call('contacts.create', { firstName: 'Rosie', lastName: 'Dee', email, phone }), 'staff adding Rosie');
    const before = await held(rosie.id);
    const on = await tellAndBook(chat, { firstName: 'Rosa', lastName: 'Delgado', email, phone }, instant(freshDay(3), '10:00', ZONE));
    expect({ booked: on !== null, onRosie: on === rosie.id, rosie: await held(rosie.id) }).toEqual({ booked: true, onRosie: false, rosie: before });
  }, SLOW);
});
