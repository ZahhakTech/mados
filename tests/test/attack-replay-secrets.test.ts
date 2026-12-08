// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { ADMIN, allDay, contact, email, freshDay, instant, ok, rest, roomCalendar, userId, visitor, type BookingOut } from './attack-calendars.ts';
import { openChat, visitorRead, visitorWrite, widget } from './attack-channels.ts';
import { fund } from './attack-email.ts';
import { OWNER, bootRecords } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
  for (const who of ['Sam', 'Kim']) ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `setting ${who}'s hours`);
  await fund(h);
}, 120_000);
afterAll(async () => {
  await h?.close();
});

type Booked = BookingOut & { selfService: { token: string; link: string } | null };

const operation = (word: string) => `replay-secrets-${word}-${newId()}`;

async function rowsOf(operationId: string): Promise<{ tool: string; result: string }[]> {
  const { rows } = await h.pools.admin.query<{ tool: string; result: string | null }>('SELECT tool, result::text AS result FROM tool_operations WHERE operation_id = $1', [operationId]);
  return rows.map((r) => ({ tool: r.tool, result: r.result ?? '' }));
}

function pathsHolding(value: unknown, text: string, at = ''): string[] {
  if (typeof value === 'string') return value.includes(text) ? [at || '(whole)'] : [];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, v]) => pathsHolding(v, text, at ? `${at}.${key}` : key));
}

async function keptWith(text: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ tool: string; operation_id: string; result: unknown }>("SELECT tool, operation_id, result FROM tool_operations WHERE result::text LIKE '%' || $1 || '%'", [text]);
  return rows.map((r) => `${r.tool} ${r.operation_id} at ${pathsHolding(r.result, text).join(', ')}`);
}

async function stored(operationId: string, value: string) {
  const rows = await rowsOf(operationId);
  return {
    row: rows.map((r) => r.tool),
    rowHoldsIt: rows.some((r) => r.result.includes(value)),
    rowsHoldingIt: await keptWith(value),
  };
}

const at = (weekday: number) => instant(freshDay(weekday), '10:00', 'Europe/London');

describe('a booking answered with its self-service link keeps no token in the replay store', () => {
  it("a staff booking's self-service token is nowhere in its tool_operations row", async () => {
    const { cal } = await roomCalendar(h);
    const operationId = operation('staff');
    const booked = ok<Booked>(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: at(1) }, { operationId }), 'Acme Admin booking Ada');
    const token = booked.selfService?.token ?? '';
    expect(token, 'the booking answers its self-service token').not.toBe('');
    expect(booked.selfService?.link.includes(token), 'the self-service link carries the token').toBe(true);
    expect(await stored(operationId, token)).toEqual({ row: ['calendars.bookings.create'], rowHoldsIt: false, rowsHoldingIt: [] });
  }, 60_000);

  it("a visitor's booking from a Calendar's booking page keeps its self-service token in no replay row", async () => {
    const { cal } = await roomCalendar(h);
    const operationId = operation('visitor');
    const booked = ok<Booked>(
      await visitor(h).call('calendars.bookings.create', { calendarId: cal.id, person: { firstName: 'Vee', email: email('page') }, start: at(2) }, { operationId }),
      'a visitor booking from the booking page',
    );
    const token = booked.selfService?.token ?? '';
    expect(token, "the visitor is answered the booking's self-service token").not.toBe('');
    expect(await stored(operationId, token)).toEqual({ row: ['calendars.bookings.create'], rowHoldsIt: false, rowsHoldingIt: [] });
  }, 60_000);

  it('a replay with the same operation id and input answers the same booking and self-service link', async () => {
    const { cal, room } = await roomCalendar(h);
    const operationId = operation('replay');
    const input = { calendarId: cal.id, contactId: await contact(h), start: at(3) };
    const first = ok<Booked>(await rest(h, ADMIN).call('calendars.bookings.create', input, { operationId }), 'the first call');
    const again = ok<Booked>(await rest(h, ADMIN).call('calendars.bookings.create', input, { operationId }), 'the replay');
    expect(first.selfService, 'the first call answers a self-service link').not.toBeNull();
    expect({ id: again.id, selfService: again.selfService }).toEqual({ id: first.id, selfService: first.selfService });
    expect(again).toEqual(first);
    const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM bookings WHERE $1 = ANY(resource_ids) AND status <> 'cancelled'", [room]);
    expect(Number(rows[0]?.n), 'bookings on the fresh Resource').toBe(1);
  }, 60_000);
});

describe("a sent document's signing links keep no token in the replay store", () => {
  it("payments.documents.send's recipients[].url is nowhere in its tool_operations row, nor in any payments row", async () => {
    const { operationId, token } = await sentLease();
    const own = await stored(operationId, token);
    expect({ row: own.row, rowHoldsIt: own.rowHoldsIt, paymentsRows: own.rowsHoldingIt.filter((r) => r.startsWith('payments.')) }).toEqual({ row: ['payments.documents.send'], rowHoldsIt: false, paymentsRows: [] });
  }, 120_000);

  it('regression: the nested conversations.send that emails a signing link keeps no link in its replay row', async () => {
    const { token } = await sentLease();
    expect(await keptWith(token), 'replay rows holding the signing token').toEqual([]);
  }, 120_000);

  it("regression: a staff reader with Conversations view and no Payments right reads no recipient's signing token in the conversation's messages", async () => {
    const { token, contactId } = await sentLease();
    await asReader(h, INBOX_READER, async (kim) => {
      expect((await kim.call('payments.documents.list', {})).ok, 'the reader has no Payments right').toBe(false);
      expect(pathsHolding(await inboxAnswers(kim, contactId), token), 'where the reader is answered the signing token').toEqual([]);
    });
  }, 120_000);

  it('regression: while the email waits for the dispatcher, its whole signing link is kept only in send_html and send_text', async () => {
    const { token, contactId } = await sentLease();
    const kept = await storedFor(h, contactId);
    expect(kept.emails.map((e) => e['status']), `Carl's email, still queued (its block reason and detail: ${JSON.stringify(kept.emails.map((e) => [e['block_reason'], e['status_detail']]))})`).toEqual(['queued']);
    expect({ email: pathsHolding(kept.emails, token).sort(), messages: pathsHolding(kept.messages, token) }).toEqual({ email: ['0.send_html', '0.send_text'], messages: [] });
  }, 120_000);
});

describe('a signing link goes whole to its person alone, once sent', () => {
  let hd: Harness;
  beforeAll(async () => {
    hd = await bootRecords({ dispatch: true });
    await fund(hd);
  }, 120_000);
  afterAll(async () => {
    await hd?.close();
  });

  it('regression: the provider is handed the signing link whole', async () => {
    const { token, address } = await sentLease(hd);
    const sent = hd.fakes.email.sent.filter((m) => m.to.includes(address));
    expect(sent.length, 'emails handed to the provider for Carl').toBe(1);
    expect(sent.map((m) => ({ text: (m.text ?? '').includes(token), html: (m.html ?? '').includes(token) }))).toEqual([{ text: true, html: true }]);
  }, 120_000);

  it('regression: once the email settles, nothing stored for it or its conversation message holds the signing token', async () => {
    const { token, contactId } = await sentLease(hd);
    const kept = await storedFor(hd, contactId);
    expect(kept.emails.map((e) => e['status']), "Carl's email, handed over").toEqual(['sent']);
    expect({ email: pathsHolding(kept.emails, token), messages: pathsHolding(kept.messages, token) }).toEqual({ email: [], messages: [] });
    expect({
      email: kept.emails.map((e) => [e['send_html'], e['send_text']]),
      messages: kept.messages.map((m) => [m['send_body'], m['send_html']]),
    }).toEqual({ email: [[null, null]], messages: kept.messages.map(() => [null, null]) });
    expect(JSON.stringify(kept.emails), 'the stored email keeps the masked link').toContain(`${token.slice(0, 4)}••••`);
  }, 120_000);

  it("regression: Email's own reads of Carl's sent email answer a reader with Email view and no Payments right no signing token", async () => {
    const { token, address } = await sentLease(hd);
    await asReader(hd, EMAIL_READER, async (kim) => {
      expect((await kim.call('payments.documents.list', {})).ok, 'the reader has no Payments right').toBe(false);
      expect(pathsHolding(await emailAnswers(kim, address), token), 'where Email answers the reader the signing token').toEqual([]);
    });
  }, 120_000);

  it("regression: a live chat's visitor reads a reply's link whole, an inbox reader reads it masked, and the reply keeps send_body once settled", async () => {
    const { url, token } = await sentLease(hd);
    const chat = await widget(hd);
    const visitorToken = await openChat(hd, chat.key);
    const asked = `Where do I sign? ${newId()}`;
    expect((await visitorWrite(hd, chat.key, visitorToken, asked)).ok, 'the visitor writes').toBe(true);
    const { rows: [written] } = await hd.pools.admin.query<{ conversation_id: string; contact_id: string }>('SELECT conversation_id, contact_id FROM messages WHERE body = $1', [asked]);
    if (written === undefined) throw new Error("the visitor's message was not stored");
    const replied = ok<{ id: string }>(await rest(hd, OWNER).call('conversations.send', { conversationId: written.conversation_id, body: `Sign here: ${url}` }), 'the Owner replies with a signing link');
    const read = await visitorRead(hd, chat.key, visitorToken);
    expect(read.messages.some((m) => m.body.includes(url)), 'the visitor reads the link whole').toBe(true);
    await asReader(hd, INBOX_READER, async (kim) => {
      expect(pathsHolding(await inboxAnswers(kim, written.contact_id), token), 'where an inbox reader is answered the token').toEqual([]);
    });
    const { rows } = await hd.pools.admin.query<{ status: string; send_body: string | null }>('SELECT status, send_body FROM messages WHERE id = $1', [replied.id]);
    expect(rows.map((r) => ({ settled: r.status !== 'queued', keeps: (r.send_body ?? '').includes(token) }))).toEqual([{ settled: true, keeps: true }]);
  }, 120_000);

  it("regression: a reader with Email view and no Payments right reads no signing token in a tracked click's url", async () => {
    const { url, token, address } = await sentLease(hd);
    const taken = hd.fakes.email.sent.find((m) => m.to.includes(address));
    if (taken === undefined) throw new Error("Carl's email was not handed to the provider");
    const clicked = await hd.fakes.email.report(taken.id, 'clicked', { url });
    expect(clicked.status, 'the click is taken').toBe(200);
    await asReader(hd, EMAIL_READER, async (kim) => {
      expect(pathsHolding(await emailAnswers(kim, address), token), 'where Email answers the reader the signing token').toEqual([]);
    });
  }, 120_000);
});

describe('a signing link in what a Contact writes back, or in a subject', () => {
  async function eventsHolding(type: string, text: string): Promise<number> {
    const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM outbox_events WHERE kind = 'business' AND event_type = $1 AND data::text LIKE '%' || $2 || '%'", [type, text]);
    return Number(rows[0]?.n ?? 0);
  }

  it("regression: a Contact's reply quoting their signing link gives an inbox reader no token, in the messages or in the received event", async () => {
    const { url, token, contactId, address } = await sentLease();
    const { rows } = await h.pools.admin.query<{ reply_to: string | null }>('SELECT reply_to FROM email_messages WHERE $1 = ANY(to_addresses) ORDER BY created_at DESC LIMIT 1', [address]);
    const replyTo = rows[0]?.reply_to ?? '';
    expect(replyTo, "the signing email's Reply-To").not.toBe('');
    const reply = await h.fakes.email.receive({
      from: address,
      to: [replyTo],
      subject: 'Re: Please sign',
      text: `Done, I think? The link was:\n> Please sign Lease: ${url}`,
      html: `<p>Done, I think?</p><blockquote>Please sign Lease: <a href="${url}">${url}</a></blockquote>`,
    });
    expect(reply.status, JSON.stringify(reply)).toBe(200);
    await asReader(h, INBOX_READER, async (kim) => {
      const answers = await inboxAnswers(kim, contactId);
      expect({ holding: pathsHolding(answers, token), masked: JSON.stringify(answers).includes(`${token.slice(0, 4)}••••`) }, 'where the reader is answered the token').toEqual({ holding: [], masked: true });
    });
    expect(await eventsHolding('conversations.message.received', token), 'received events carrying the token').toBe(0);
  }, 120_000);

  it('regression: a signing link in a sent email\'s subject reaches an inbox reader masked', async () => {
    const { url, token, contactId } = await sentLease();
    ok(await rest(h, OWNER).call('conversations.send', { contactId, channel: 'email', subject: `Your lease: ${url}`, body: 'The link is in the subject.' }), 'sending the link in a subject');
    await asReader(h, INBOX_READER, async (kim) => {
      const answers = await inboxAnswers(kim, contactId);
      expect({ holding: pathsHolding(answers, token), masked: JSON.stringify(answers).includes(`Your lease: `) && JSON.stringify(answers).includes(`${token.slice(0, 4)}••••`) }, 'where the reader is answered the token').toEqual({ holding: [], masked: true });
    });
  }, 120_000);
});

const INBOX_READER = { conversations: ['view'], contacts: ['view'] };
const EMAIL_READER = { conversations: ['view'], contacts: ['view'], email: ['view'] };

async function asReader(on: Harness, rights: Record<string, string[]>, fn: (kim: ReturnType<typeof rest>) => Promise<void>): Promise<void> {
  const owner = await on.tenant(OWNER, null);
  const role = await on.roles.create(owner, { name: `Reader ${newId().slice(-6)}`, rights });
  await on.roles.assign(owner, on.world.user('Kim').id, { roleId: role.id ?? '' });
  try {
    await fn(rest(on, 'Kim'));
  } finally {
    await on.roles.assign(await on.tenant(OWNER, null), on.world.user('Kim').id, { builtIn: 'user' });
  }
}

async function inboxAnswers(reader: ReturnType<typeof rest>, contactId: string): Promise<Record<string, unknown>> {
  const answers: Record<string, unknown> = {};
  const listed = ok<{ conversations: { id: string }[] }>(await reader.call('conversations.list', { filter: { contactId } }), "the reader lists the Contact's conversations");
  answers['conversations.list'] = listed;
  expect(listed.conversations.length, "the reader sees the Contact's conversation").toBeGreaterThan(0);
  for (const c of listed.conversations) {
    answers[`conversations.get ${c.id}`] = ok(await reader.call('conversations.get', { id: c.id, markRead: false }), 'the reader opens it');
    const messages = ok<{ messages: { id: string }[] }>(await reader.call('conversations.messages.list', { conversationId: c.id }), 'the reader reads its messages');
    answers[`conversations.messages.list ${c.id}`] = messages;
    for (const m of messages.messages) answers[`conversations.messages.get ${m.id}`] = ok(await reader.call('conversations.messages.get', { id: m.id }), 'the reader reads a message');
  }
  return answers;
}

async function emailAnswers(reader: ReturnType<typeof rest>, address: string): Promise<Record<string, unknown>> {
  const answers: Record<string, unknown> = {};
  const listed = ok<{ emails: { id: string }[] }>(await reader.call('email-logs.list', { recipient: address }), "the reader searches the email log for Carl's address");
  answers['email-logs.list'] = listed;
  expect(listed.emails.length, "the reader sees Carl's email").toBe(1);
  for (const e of listed.emails) {
    answers[`email-logs.get ${e.id}`] = ok(await reader.call('email-logs.get', { id: e.id }), 'the reader reads the email');
    answers[`email-events.list ${e.id}`] = ok(await reader.call('email-events.list', { emailId: e.id }), "the reader reads the email's events");
  }
  return answers;
}

async function storedFor(on: Harness, contactId: string): Promise<{ emails: Record<string, unknown>[]; messages: Record<string, unknown>[] }> {
  const emails = await on.pools.admin.query<{ row: Record<string, unknown> }>('SELECT to_jsonb(e) AS row FROM email_messages e WHERE contact_id = $1', [contactId]);
  const messages = await on.pools.admin.query<{ row: Record<string, unknown> }>("SELECT to_jsonb(m) AS row FROM messages m WHERE contact_id = $1 AND direction = 'outbound'", [contactId]);
  return { emails: emails.rows.map((r) => r.row), messages: messages.rows.map((r) => r.row) };
}

async function sentLease(on: Harness = h): Promise<{ operationId: string; url: string; token: string; contactId: string; address: string }> {
  const owner = rest(on, OWNER);
  const address = email('carl');
  const carl = ok<{ id: string }>(await owner.call('contacts.create', { firstName: 'Carl', email: address }), 'Carl');
  const body = { format: 1, kind: 'print', body: [{ type: 'heading', props: { text: 'Lease' } }, { type: 'signature', props: { signer: 'Client' } }] };
  const template = ok<{ id: string }>(await owner.call('payments.documents.templates.create', { title: `Lease ${newId().slice(-6)}`, body }), 'a lease template');
  const made = ok<{ id: string }>(await owner.call('payments.documents.create', { templateId: template.id, contactId: carl.id }, { operationId: operation('doc-create') }), "Carl's lease");
  const operationId = operation('doc-send');
  const sent = ok<{ documents: { recipients: { url: string | null }[] }[] }>(await owner.call('payments.documents.send', { ids: [made.id], channels: ['email'] }, { operationId }), 'sending it');
  const url = sent.documents[0]?.recipients[0]?.url ?? '';
  expect(url, "send answers Carl's signing link").not.toBe('');
  const token = new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
  expect(token.length, 'the signing token').toBeGreaterThan(8);
  return { operationId, url, token, contactId: carl.id, address };
}
