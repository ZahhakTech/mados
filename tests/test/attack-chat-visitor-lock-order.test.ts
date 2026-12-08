// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { holdWrite } from '../src/hold.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { ADMIN, OWNER, email, ok, rest } from './attack-calendars.ts';

let h: Harness;
let widgetKey = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const connected = ok<{ connected: { address: string | null }[] }>(
    await rest(h, OWNER).call('channel-accounts.connect', { channel: 'live-chat', name: 'Bayside Dental front desk', credentials: {} }),
    'connecting the chat widget',
  );
  widgetKey = connected.connected[0]?.address ?? '';
  if (widgetKey === '') throw new Error('the chat widget answered no key');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 10 * 60_000;
const ROUNDS = 12;
const PARKED_ROUNDS = 3;
const ROSA = { firstName: 'Rosa', lastName: 'Delgado' };
const ROSIE = { firstName: 'Rosie', lastName: 'Dee' };
const admin = () => rest(h, ADMIN);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const said = (o: Outcome | null) => (o === null ? 'none' : o.ok ? 'ok' : `${o.error.code}: ${o.error.message.slice(0, 160)}`);
const chatVisitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');
let counter = 0;
const mark = () => `${Date.now().toString(36)}-${++counter}`;

type Names = { firstName: string | null; lastName: string | null };

async function namesOf(id: string): Promise<Names & { city: string | null }> {
  const { rows } = await h.pools.admin.query<{ first_name: string | null; last_name: string | null; city: string | null }>('SELECT first_name, last_name, city FROM contacts WHERE id = $1', [id]);
  return { firstName: rows[0]?.first_name ?? null, lastName: rows[0]?.last_name ?? null, city: rows[0]?.city ?? null };
}
const nameOf = async (id: string): Promise<Names> => {
  const n = await namesOf(id);
  return { firstName: n.firstName, lastName: n.lastName };
};

async function staffAdds(names: { firstName?: string; lastName?: string } = {}): Promise<{ id: string; email: string }> {
  const address = email('patient');
  return { id: ok<{ id: string }>(await admin().call('contacts.create', { email: address, ...names }), 'staff adding a patient').id, email: address };
}

interface Chat {
  token: string;
  rowId: string;
  handle: string;
  contactId: string;
  conversationId: string;
}

async function openToken(): Promise<string> {
  return ok<{ visitorToken: string }>(await chatVisitor().call('live-chat.visitor.open', { widgetKey }), 'the visitor opening the widget').visitorToken;
}

async function chatByMessage(withEmail = false): Promise<Chat & { address: string }> {
  const token = await openToken();
  const body = `Do you take new patients on Saturdays? (${mark()})`;
  ok(await chatVisitor().call('live-chat.visitor.write', { widgetKey, visitorToken: token, body }), "the visitor's first message");
  const thread = (
    await h.pools.admin.query<{ contact: string; conversation: string; handle: string }>(
      'SELECT c.contact_id::text AS contact, c.id::text AS conversation, m.from_address AS handle FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE m.body = $1',
      [body],
    )
  ).rows[0];
  if (!thread) throw new Error('the first message opened no conversation');
  const rowId = (await h.pools.admin.query<{ id: string }>('SELECT id::text AS id FROM live_chat_visitors WHERE handle = $1', [thread.handle])).rows[0]?.id;
  if (!rowId) throw new Error('the first message made no chat row');
  const address = email('chat-patient');
  if (withEmail) ok(await admin().call('contacts.update', { id: thread.contact, email: address }), "staff giving the chat's Contact an email");
  return { token, rowId, handle: thread.handle, contactId: thread.contact, conversationId: thread.conversation, address };
}

const details = (token: string, typed: { name?: string; email?: string; phone?: string }) => chatVisitor().call('live-chat.visitor.details', { widgetKey, visitorToken: token, ...typed });
const writes = (token: string, body: string) => chatVisitor().call('live-chat.visitor.write', { widgetKey, visitorToken: token, body });
const replyText = () => `Yes, we do. What time suits you? (${mark()})`;
const replies = (conversationId: string, body: string) => admin().call('conversations.send', { conversationId, body });

async function chatState(chat: { conversationId: string; handle: string }): Promise<{ thread: string | null; handle: string | null; rowName: string | null; firstReply: boolean }> {
  const thread = (await h.pools.admin.query<{ c: string }>('SELECT contact_id::text AS c FROM conversations WHERE id = $1', [chat.conversationId])).rows[0]?.c ?? null;
  const handle = (await h.pools.admin.query<{ c: string }>('SELECT contact_id::text AS c FROM channel_handles WHERE handle = $1', [chat.handle])).rows[0]?.c ?? null;
  const row = (await h.pools.admin.query<{ name: string | null; first_reply_at: Date | null }>('SELECT name, first_reply_at FROM live_chat_visitors WHERE handle = $1', [chat.handle])).rows[0];
  return { thread, handle, rowName: row?.name ?? null, firstReply: row?.first_reply_at !== null && row?.first_reply_at !== undefined };
}

async function messageOn(body: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ c: string }>('SELECT c.contact_id::text AS c FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE m.body = $1', [body]);
  return rows.length === 1 ? (rows[0]?.c ?? null) : `${rows.length} messages`;
}

async function readsInChat(read: () => Promise<Outcome>, body: string): Promise<string[]> {
  const chat = ok<{ messages: { body: string; from: string }[] }>(await read(), 'reading the chat');
  return chat.messages.filter((m) => m.body === body).map((m) => m.from);
}
const visitorReads = (token: string, body: string) => readsInChat(() => chatVisitor().call('live-chat.visitor.read', { widgetKey, visitorToken: token }), body);

async function waiterOn(blocker: number | 'hold'): Promise<number | null> {
  const { rows } = await h.pools.admin.query<{ pid: number }>(
    blocker === 'hold'
      ? `SELECT w.pid FROM pg_stat_activity w WHERE w.datname = current_database() AND w.wait_event_type = 'Lock' AND w.wait_event IS DISTINCT FROM 'advisory'
            AND EXISTS (SELECT 1 FROM pg_stat_activity m WHERE m.pid = ANY (pg_blocking_pids(w.pid)) AND m.wait_event = 'advisory') ORDER BY w.backend_start LIMIT 1`
      : `SELECT w.pid FROM pg_stat_activity w WHERE w.datname = current_database() AND w.wait_event_type = 'Lock' AND $1 = ANY (pg_blocking_pids(w.pid)) ORDER BY w.backend_start LIMIT 1`,
    blocker === 'hold' ? [] : [blocker],
  );
  return rows[0]?.pid ?? null;
}

interface Watched {
  waited: boolean;
  holding: string[];
  waitingIn: string[];
}
const NOT_WATCHED: Watched = { waited: false, holding: [], waitingIn: [] };

async function locksOf(pid: number): Promise<Omit<Watched, 'waited'>> {
  const { rows } = await h.pools.admin.query<{ t: string; tuple: boolean }>(
    `SELECT DISTINCT c.relname AS t, l.locktype = 'tuple' AS tuple FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE l.pid = $1 AND c.relkind IN ('r', 'p') AND ((l.locktype = 'relation' AND l.granted AND l.mode IN ('RowShareLock', 'RowExclusiveLock')) OR l.locktype = 'tuple') ORDER BY 1`,
    [pid],
  );
  return { holding: [...new Set(rows.filter((r) => !r.tuple).map((r) => r.t))].sort(), waitingIn: [...new Set(rows.filter((r) => r.tuple).map((r) => r.t))].sort() };
}

async function watch(blocker: number | 'hold', done: () => boolean, ms = 8_000): Promise<Watched> {
  for (const until = Date.now() + ms; Date.now() < until && !done(); ) {
    const pid = await waiterOn(blocker);
    if (pid !== null) {
      await pause(150);
      return { waited: true, ...(await locksOf(pid)) };
    }
    await pause(20);
  }
  return NOT_WATCHED;
}

const MAY_HOLD = ['records', 'tool_operations'];
const beyond = (w: Watched) => w.holding.filter((t) => !MAY_HOLD.includes(t));
const CHAT_TABLES = ['live_chat_visitors', 'live_chat_uploads', 'channel_handles', 'conversations', 'messages'];
const chatRowsHeld = (w: Watched) => w.holding.filter((t) => CHAT_TABLES.includes(t));
const withoutHolding = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'holding'));

async function whileStaffParked(action: string, staff: () => Promise<Outcome>, chat: () => Promise<Outcome>): Promise<{ staff: string; chat: string; watched: Watched }> {
  await h.engine?.settle();
  const hold = await holdWrite(h, 'activity_log', { action });
  let staffDone: Outcome | null = null;
  let chatDone: Outcome | null = null;
  try {
    const staffCall = staff().then((o) => (staffDone = o));
    await hold.reached(action);
    const chatCall = chat().then((o) => (chatDone = o));
    const watched = await watch('hold', () => chatDone !== null);
    await hold.release();
    await Promise.all([staffCall, chatCall]);
    return { staff: said(staffDone), chat: said(chatDone), watched };
  } finally {
    await hold.release();
  }
}

async function whileHeldBy(sql: string, params: unknown[], chat: () => Promise<Outcome>): Promise<{ chat: string; watched: Watched; wentWhileHeld: boolean }> {
  await h.engine?.settle();
  const client = await h.pools.admin.connect();
  let chatDone: Outcome | null = null;
  try {
    await client.query('BEGIN');
    await client.query(sql, params);
    const holder = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
    const chatCall = chat().then((o) => (chatDone = o));
    const watched = await watch(holder, () => chatDone !== null);
    const wentWhileHeld = await Promise.race([chatCall.then(() => true), pause(1_500).then(() => false)]);
    await client.query('COMMIT');
    await chatCall;
    return { chat: said(chatDone), watched, wentWhileHeld };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

async function interleaved(rowId: string, chat: () => Promise<Outcome>, reply: () => Promise<Outcome>): Promise<[Outcome, Outcome, boolean]> {
  const hold = await holdWrite(h, 'live_chat_visitors', { id: rowId });
  const parked = "the chat call's first write of its chat's row";
  let replied = false;
  const chatCall = chat();
  const replyCall = hold.reached(parked, 30_000).then(async () => {
    const o = await reply();
    replied = true;
    return o;
  });
  replyCall.catch(() => undefined);
  try {
    await hold.reached(parked, 30_000);
    const { waited } = await watch('hold', () => replied);
    await hold.release();
    return [await chatCall, await replyCall, waited];
  } finally {
    await hold.release();
  }
}

type Interleaving = 'fired at once' | 'the reply waited behind the parked chat call' | 'the reply never waited';
async function raced(round: number, rowId: string, chat: () => Promise<Outcome>, reply: () => Promise<Outcome>): Promise<[Outcome, Outcome, Interleaving]> {
  if (round % 2 === 0) {
    const [r, c] = await Promise.all([reply(), chat()]);
    return [c, r, 'fired at once'];
  }
  const [c, r, waited] = await interleaved(rowId, chat, reply);
  return [c, r, waited ? 'the reply waited behind the parked chat call' : 'the reply never waited'];
}
const met = (round: number): Interleaving => (round % 2 === 0 ? 'fired at once' : 'the reply waited behind the parked chat call');

describe('a staff first reply racing a chat call, over rounds (half fired at once, half with the chat call parked at its first write of the chat row)', () => {
  it("regression: the form typing the email of another Contact (blank) against a staff first reply: no deadlock, both go, the chat's thread and handle move to her, she is Rosa Delgado, the chat row keeps the name, and the reply lands once in the visitor's chat and in her thread", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const chat = await chatByMessage();
      const her = await staffAdds();
      const text = replyText();
      const [form, reply, how] = await raced(round, chat.rowId, () => details(chat.token, { name: 'Rosa Delgado', email: her.email }), () => replies(chat.conversationId, text));
      const state = await chatState(chat);
      const where = (id: string | null) => (id === her.id ? 'her' : id === chat.contactId ? 'the chat Contact' : id);
      rounds.push({
        how,
        form: said(form),
        reply: said(reply),
        thread: where(state.thread),
        handle: where(state.handle),
        rowName: state.rowName,
        firstReply: state.firstReply,
        her: await nameOf(her.id),
        replyIn: where(await messageOn(text)),
        visitorReads: await visitorReads(chat.token, text),
      });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER form vs first reply, another Contact ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds }).toEqual({
      deadlocks: 0,
      rounds: rounds.map((_, round) => ({ how: met(round), form: 'ok', reply: 'ok', thread: 'her', handle: 'her', rowName: 'Rosa Delgado', firstReply: true, her: ROSA, replyIn: 'her', visitorReads: ['staff'] })),
    });
  }, SLOW);

  it("regression: the form typing the email staff gave the chat's own Contact (named by its handle) against a staff first reply: no deadlock, both go, the Contact is Rosa Delgado every round, and the reply lands once", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const chat = await chatByMessage(true);
      const text = replyText();
      const [form, reply, how] = await raced(round, chat.rowId, () => details(chat.token, { name: 'Rosa Delgado', email: chat.address }), () => replies(chat.conversationId, text));
      const state = await chatState(chat);
      rounds.push({
        how,
        form: said(form),
        reply: said(reply),
        names: await nameOf(chat.contactId),
        onIt: state.thread === chat.contactId && state.handle === chat.contactId,
        rowName: state.rowName,
        firstReply: state.firstReply,
        visitorReads: await visitorReads(chat.token, text),
      });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER form vs first reply, own Contact ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds }).toEqual({
      deadlocks: 0,
      rounds: rounds.map((_, round) => ({ how: met(round), form: 'ok', reply: 'ok', names: ROSA, onIt: true, rowName: 'Rosa Delgado', firstReply: true, visitorReads: ['staff'] })),
    });
  }, SLOW);

  it("regression: the visitor's second message against a staff first reply: no deadlock, both go, both land in the chat's thread, the visitor reads the reply once, and the first reply is counted", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const chat = await chatByMessage();
      const text = replyText();
      const second = `And are you open on Sundays? (${mark()})`;
      const [wrote, reply, how] = await raced(round, chat.rowId, () => writes(chat.token, second), () => replies(chat.conversationId, text));
      const state = await chatState(chat);
      rounds.push({
        how,
        wrote: said(wrote),
        reply: said(reply),
        secondIn: (await messageOn(second)) === chat.contactId,
        replyIn: (await messageOn(text)) === chat.contactId,
        firstReply: state.firstReply,
        visitorReads: { reply: await visitorReads(chat.token, text), second: await visitorReads(chat.token, second) },
      });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER second message vs first reply ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds }).toEqual({
      deadlocks: 0,
      rounds: rounds.map((_, round) => ({ how: met(round), wrote: 'ok', reply: 'ok', secondIn: true, replyIn: true, firstReply: true, visitorReads: { reply: ['staff'], second: ['visitor'] } })),
    });
  }, SLOW);

  it("regression: a Live AI agent saving the details a visitor gave (a new email) against a staff first reply: no deadlock, both go, the chat's thread and handle are on the Contact it answers, named Rosa Delgado, and the reply lands once", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const chat = await chatByMessage();
      const agent = h.liveAgent('Acme', { tools: ['live-chat.details.save'], talkingTo: chat.contactId }).driver('internal');
      const text = replyText();
      const [saved, reply, how] = await raced(
        round,
        chat.rowId,
        () => agent.call('live-chat.details.save', { conversationId: chat.conversationId, name: 'Rosa Delgado', email: email('agent-told') }),
        () => replies(chat.conversationId, text),
      );
      const on = saved.ok ? (saved.data as { contactId: string }).contactId : null;
      const state = await chatState(chat);
      rounds.push({
        how,
        saved: said(saved),
        reply: said(reply),
        onIt: on !== null && state.thread === on && state.handle === on,
        names: on === null ? null : await nameOf(on),
        rowName: state.rowName,
        firstReply: state.firstReply,
        replyIn: on !== null && (await messageOn(text)) === on,
        visitorReads: await visitorReads(chat.token, text),
      });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER agent details vs first reply ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds }).toEqual({
      deadlocks: 0,
      rounds: rounds.map((_, round) => ({ how: met(round), saved: 'ok', reply: 'ok', onIt: true, names: ROSA, rowName: 'Rosa Delgado', firstReply: true, replyIn: true, visitorReads: ['staff'] })),
    });
  }, SLOW);

  it("regression: a Member's second message against a staff first reply: no deadlock, both go, both land in the Member's own thread, and the Member reads the reply once", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const patient = await staffAdds({ firstName: 'Ines', lastName: `Okafor ${round}` });
      const member = h.member('Acme', patient.id).driver('internal');
      const first = `What do I owe this month? (${mark()})`;
      ok(await member.call('live-chat.member.write', { widgetKey, body: first }), "the Member's first message");
      const conversationId = (await h.pools.admin.query<{ c: string }>('SELECT conversation_id::text AS c FROM messages WHERE body = $1', [first])).rows[0]?.c ?? '';
      const rowId = (await h.pools.admin.query<{ id: string }>('SELECT id::text AS id FROM live_chat_visitors WHERE handle = $1', [`member-${patient.id}`])).rows[0]?.id ?? '';
      const text = replyText();
      const second = `And next month? (${mark()})`;
      const [wrote, reply, how] = await raced(round, rowId, () => member.call('live-chat.member.write', { widgetKey, body: second }), () => replies(conversationId, text));
      const reads = (body: string) => readsInChat(() => member.call('live-chat.member.read', { widgetKey }), body);
      rounds.push({
        how,
        wrote: said(wrote),
        reply: said(reply),
        secondIn: (await messageOn(second)) === patient.id,
        replyIn: (await messageOn(text)) === patient.id,
        memberReads: { reply: await reads(text), second: await reads(second) },
      });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER member message vs first reply ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds }).toEqual({
      deadlocks: 0,
      rounds: rounds.map((_, round) => ({ how: met(round), wrote: 'ok', reply: 'ok', secondIn: true, replyIn: true, memberReads: { reply: ['staff'], second: ['visitor'] } })),
    });
  }, SLOW);
});

describe('a chat call while another call has the Contact, over rounds: it waits holding no row of the chat, then lands', () => {
  it("regression: a staff edit of the chat's own Contact parked while the visitor sends the form: the form waits holding only Records' rows and its operation's, then the Contact is Rosa Delgado in Leiden", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const chat = await chatByMessage(true);
      const out = await whileStaffParked('contacts.update', () => admin().call('contacts.update', { id: chat.contactId, city: 'Leiden' }), () => details(chat.token, { name: 'Rosa Delgado', email: chat.address }));
      rounds.push({ staff: out.staff, form: out.chat, waited: out.watched.waited, beyond: beyond(out.watched), after: await namesOf(chat.contactId), holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER parked staff edit, own Contact ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ staff: 'ok', form: 'ok', waited: true, beyond: [], after: { ...ROSA, city: 'Leiden' } })),
    });
  }, SLOW);

  it("regression: a staff edit of another Contact (blank) parked while the form types her email: the form waits holding only Records' rows and its operation's, then the chat's thread and handle are hers and she is Rosa Delgado in Leiden", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const chat = await chatByMessage();
      const her = await staffAdds();
      const out = await whileStaffParked('contacts.update', () => admin().call('contacts.update', { id: her.id, city: 'Leiden' }), () => details(chat.token, { name: 'Rosa Delgado', email: her.email }));
      const state = await chatState(chat);
      rounds.push({ staff: out.staff, form: out.chat, waited: out.watched.waited, beyond: beyond(out.watched), hers: state.thread === her.id && state.handle === her.id, after: await namesOf(her.id), holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER parked staff edit, another Contact ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ staff: 'ok', form: 'ok', waited: true, beyond: [], hers: true, after: { ...ROSA, city: 'Leiden' } })),
    });
  }, SLOW);

  it("regression: a reader holding the chat's Contact (a share lock on its Record, as a staff reply's hold takes it): the form waits for it holding only Records' rows and its operation's, does not finish while it is held, and the name lands once it lets go", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const chat = await chatByMessage(true);
      const out = await whileHeldBy('SELECT id FROM records WHERE id = $1 FOR SHARE', [chat.contactId], () => details(chat.token, { name: 'Rosa Delgado', email: chat.address }));
      rounds.push({ form: out.chat, waited: out.watched.waited, beyond: beyond(out.watched), wentWhileHeld: out.wentWhileHeld, names: await nameOf(chat.contactId), holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER reader holds the Contact ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ form: 'ok', waited: true, beyond: [], wentWhileHeld: false, names: ROSA })),
    });
  }, SLOW);

  it("regression: another transaction writing the chat Contact's typed row (as the last-activity trigger does): the form waits for it holding no row of the chat, and the name lands once it lets go", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const chat = await chatByMessage(true);
      const out = await whileHeldBy('UPDATE contacts SET last_activity_at = now() WHERE id = $1', [chat.contactId], () => details(chat.token, { name: 'Rosa Delgado', email: chat.address }));
      rounds.push({ form: out.chat, waited: out.watched.waited, chatRows: chatRowsHeld(out.watched), wentWhileHeld: out.wentWhileHeld, names: await nameOf(chat.contactId), holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER typed row held ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ form: 'ok', waited: true, chatRows: [], wentWhileHeld: false, names: ROSA })),
    });
  }, SLOW);

  it("regression: a merge parked holding the Contact whose email the form types (merged away into a blank kept one): the form waits holding only Records' rows and its operation's, then the chat's thread and handle are on the kept Contact, named Rosa Delgado", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const chat = await chatByMessage();
      const kept = await staffAdds();
      const away = await staffAdds();
      const out = await whileStaffParked('contacts.merge.apply', () => rest(h, OWNER).call('contacts.merge.apply', { keepId: kept.id, mergeId: away.id }), () => details(chat.token, { name: 'Rosa Delgado', email: away.email }));
      const state = await chatState(chat);
      const where = (id: string | null) => (id === kept.id ? 'kept' : id === away.id ? 'merged away' : id === chat.contactId ? 'the chat Contact' : id);
      rounds.push({ merge: out.staff, form: out.chat, waited: out.watched.waited, beyond: beyond(out.watched), thread: where(state.thread), handle: where(state.handle), kept: await nameOf(kept.id), holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER parked merge ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ merge: 'ok', form: 'ok', waited: true, beyond: [], thread: 'kept', handle: 'kept', kept: ROSA })),
    });
  }, SLOW);

  it("regression: the form before any message, typing the email of a Contact a parked staff edit holds: it waits holding nothing of the chat (no row made yet), fills her name, and the first message then opens the chat on her", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const her = await staffAdds();
      const token = await openToken();
      const out = await whileStaffParked('contacts.update', () => admin().call('contacts.update', { id: her.id, city: 'Leiden' }), () => details(token, { name: 'Rosa Delgado', email: her.email }));
      const body = `Is a hygienist free on Friday? (${mark()})`;
      const wrote = await writes(token, body);
      rounds.push({ staff: out.staff, form: out.chat, waited: out.watched.waited, beyond: beyond(out.watched), wrote: said(wrote), on: (await messageOn(body)) === her.id, after: await namesOf(her.id), holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER parked staff edit, form first ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ staff: 'ok', form: 'ok', waited: true, beyond: [], wrote: 'ok', on: true, after: { ...ROSA, city: 'Leiden' } })),
    });
  }, SLOW);

  it("regression: a staff edit of the chat's Contact parked while the visitor writes again: the message waits holding only Records' rows and its operation's, then both go and the message lands in the chat's thread", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const chat = await chatByMessage();
      const body = `Are you open on Sunday? (${mark()})`;
      const out = await whileStaffParked('contacts.update', () => admin().call('contacts.update', { id: chat.contactId, city: 'Leiden' }), () => writes(chat.token, body));
      rounds.push({ staff: out.staff, wrote: out.chat, waited: out.watched.waited, beyond: beyond(out.watched), landed: (await messageOn(body)) === chat.contactId, holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER parked staff edit, visitor writes ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ staff: 'ok', wrote: 'ok', waited: true, beyond: [], landed: true })),
    });
  }, SLOW);

  it("regression: a staff edit of the chat's Contact parked while a Live AI agent saves the email it holds: the agent's call waits holding only Records' rows and its operation's, both go, and staff's city stays", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const chat = await chatByMessage(true);
      const agent = h.liveAgent('Acme', { tools: ['live-chat.details.save'], talkingTo: chat.contactId }).driver('internal');
      const out = await whileStaffParked(
        'contacts.update',
        () => admin().call('contacts.update', { id: chat.contactId, city: 'Leiden' }),
        () => agent.call('live-chat.details.save', { conversationId: chat.conversationId, name: 'Rosa Delgado', email: chat.address }),
      );
      const state = await chatState(chat);
      rounds.push({ staff: out.staff, saved: out.chat, waited: out.watched.waited, beyond: beyond(out.watched), city: (await namesOf(chat.contactId)).city, rowName: state.rowName, holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER parked staff edit, agent details ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ staff: 'ok', saved: 'ok', waited: true, beyond: [], city: 'Leiden', rowName: 'Rosa Delgado' })),
    });
  }, SLOW);

  it("regression: a staff edit of a Member's Contact parked while the Member writes in the chat: the message waits holding only Records' rows and its operation's, then both go and it lands in the Member's thread", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const patient = await staffAdds({ firstName: 'Ines', lastName: `Okafor parked ${round}` });
      const member = h.member('Acme', patient.id).driver('internal');
      ok(await member.call('live-chat.member.write', { widgetKey, body: `Hello (${mark()})` }), "the Member's first message");
      const body = `What do I owe? (${mark()})`;
      const out = await whileStaffParked('contacts.update', () => admin().call('contacts.update', { id: patient.id, city: 'Leiden' }), () => member.call('live-chat.member.write', { widgetKey, body }));
      rounds.push({ staff: out.staff, wrote: out.chat, waited: out.watched.waited, beyond: beyond(out.watched), landed: (await messageOn(body)) === patient.id, holding: out.watched.holding });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER parked staff edit, Member writes ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds: rounds.map(withoutHolding) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ staff: 'ok', wrote: 'ok', waited: true, beyond: [], landed: true })),
    });
  }, SLOW);
});

describe("contacts.upsert's holdsNoRows from any caller but the chat's form", () => {
  async function acmeKey(): Promise<Driver> {
    const made = ok<{ key: { id: string }; secret: string }>(
      await rest(h, OWNER, 'Acme').call('keys.create', { name: `Bayside Dental intake ${mark()}`, kind: 'scoped', rights: { contacts: ['view', 'create', 'edit'] } }),
      "Acme's intake key",
    );
    return h.app({ id: made.key.id, secret: made.secret }, { subAccount: 'Acme' }).driver('rest');
  }

  async function workflowUpserts(input: Record<string, unknown>, contactId: string): Promise<Outcome> {
    const step = { id: `upsert${counter + 1}`, kind: 'tool', tool: 'contacts.upsert', input, next: null };
    const owner = rest(h, OWNER);
    const made = await owner.call('workflows.create', { name: `New patient intake ${mark()}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [step], settings: {} } });
    if (!made.ok) return made;
    const published = await owner.call('workflows.publish', { id: (made.data as { id: string }).id });
    if (!published.ok) return published;
    const enrolled = await owner.call('workflows.enrol', { workflowId: (made.data as { id: string }).id, recordIds: [contactId] });
    if (!enrolled.ok) return enrolled;
    for (const until = Date.now() + 30_000; Date.now() < until; await pause(100)) {
      const names = await nameOf(contactId);
      if (names.firstName === input['firstName'] && names.lastName === input['lastName']) break;
    }
    return enrolled;
  }

  async function settledNames(id: string, wanted: Names): Promise<Names> {
    let names = await nameOf(id);
    for (const until = Date.now() + 30_000; Date.now() < until && (names.firstName !== wanted.firstName || names.lastName !== wanted.lastName); ) {
      await h.engine?.settle();
      await pause(200);
      names = await nameOf(id);
    }
    return names;
  }

  it("regression: staff over REST, an API key and a workflow's tool step passing holdsNoRows (with fillBlankName) get the upsert they get without it: the name given replaces Rosie Dee, and with a reader on the Contact the call waits holding what it holds without the flag", async () => {
    const key = await acmeKey();
    const flags = { fillBlankName: true, holdsNoRows: true };
    const callers: Record<string, (input: Record<string, unknown>, contactId: string) => Promise<Outcome>> = {
      'staff over REST': (input) => admin().call('contacts.upsert', input),
      'an API key': (input) => key.call('contacts.upsert', input),
      "a workflow's tool step": (input, contactId) => workflowUpserts(input, contactId),
    };
    const out: Record<string, unknown> = {};
    for (const [who, call] of Object.entries(callers)) {
      const runs: Record<string, unknown> = {};
      for (const [label, extra] of [
        ['with holdsNoRows', flags],
        ['without', {}],
      ] as const) {
        const patient = await staffAdds(ROSIE);
        const held = await whileHeldBy('SELECT id FROM records WHERE id = $1 FOR SHARE', [patient.id], () => call({ email: patient.email, ...ROSA, ...extra }, patient.id));
        runs[label] = { call: held.chat, waited: held.watched.waited, holding: held.watched.holding, names: await settledNames(patient.id, ROSA) };
      }
      out[who] = runs;
    }
    console.log(`CHAT-LOCK-ORDER holdsNoRows from other callers ${JSON.stringify(out)}`);
    const pick = (who: string, label: string) => (out[who] as Record<string, unknown>)[label];
    expect(Object.fromEntries(Object.keys(callers).map((who) => [who, pick(who, 'with holdsNoRows')]))).toEqual(Object.fromEntries(Object.keys(callers).map((who) => [who, pick(who, 'without')])));
    expect(Object.fromEntries(Object.keys(callers).map((who) => [who, { call: (pick(who, 'without') as { call: string }).call, waited: (pick(who, 'without') as { waited: boolean }).waited, names: (pick(who, 'without') as { names: Names }).names }]))).toEqual(
      Object.fromEntries(Object.keys(callers).map((who) => [who, { call: 'ok', waited: true, names: ROSA }])),
    );
  }, SLOW);

  it('regression: a visitor calling contacts.upsert itself with fillBlankName and holdsNoRows is refused, and the blank Contact stays blank', async () => {
    const patient = await staffAdds();
    const tried = await chatVisitor().call('contacts.upsert', { email: patient.email, ...ROSA, fillBlankName: true, holdsNoRows: true });
    expect({ refused: !tried.ok, names: await nameOf(patient.id) }).toEqual({ refused: true, names: { firstName: null, lastName: null } });
  }, SLOW);
});

describe('a form that names no email or phone', () => {
  it("regression: a name-only form on a chat its first message opened fills the chat's own Contact, named by its handle, with Rosa Delgado; one staff named Rosie Dee keeps her name", async () => {
    const out: Record<string, unknown> = {};
    for (const [label, staffNames] of [
      ['named by its handle', null],
      ['staff named', ROSIE],
    ] as const) {
      const chat = await chatByMessage();
      if (staffNames !== null) ok(await admin().call('contacts.update', { id: chat.contactId, ...staffNames }), "staff naming the chat's Contact");
      const sent = await details(chat.token, { name: 'Rosa Delgado' });
      const state = await chatState(chat);
      out[label] = { sent: said(sent), rowName: state.rowName, onIt: state.thread === chat.contactId && state.handle === chat.contactId, names: await nameOf(chat.contactId) };
    }
    console.log(`CHAT-LOCK-ORDER name-only form ${JSON.stringify(out)}`);
    expect(out).toEqual({
      'named by its handle': { sent: 'ok', rowName: 'Rosa Delgado', onIt: true, names: ROSA },
      'staff named': { sent: 'ok', rowName: 'Rosa Delgado', onIt: true, names: ROSIE },
    });
  }, SLOW);

  it("regression: a name-only form against a staff first reply, over rounds (half fired at once, half with the form parked at its first write of the chat row): no deadlock, both go, the chat's own Contact is Rosa Delgado every round, and the reply lands once", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: unknown[] = [];
    for (let round = 0; round < 8; round++) {
      const chat = await chatByMessage();
      const text = replyText();
      const [form, reply, how] = await raced(round, chat.rowId, () => details(chat.token, { name: 'Rosa Delgado' }), () => replies(chat.conversationId, text));
      const state = await chatState(chat);
      rounds.push({
        how,
        form: said(form),
        reply: said(reply),
        names: await nameOf(chat.contactId),
        onIt: state.thread === chat.contactId && state.handle === chat.contactId,
        rowName: state.rowName,
        firstReply: state.firstReply,
        visitorReads: await visitorReads(chat.token, text),
      });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`CHAT-LOCK-ORDER name-only form vs first reply ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds }).toEqual({
      deadlocks: 0,
      rounds: rounds.map((_, round) => ({ how: met(round), form: 'ok', reply: 'ok', names: ROSA, onIt: true, rowName: 'Rosa Delgado', firstReply: true, visitorReads: ['staff'] })),
    });
  }, SLOW);
});
