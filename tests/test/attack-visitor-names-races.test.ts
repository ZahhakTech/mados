// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { holdWrite } from '../src/hold.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { ADMIN, OWNER, email, freshDay, instant, ok, rest, roomCalendar, visitor } from './attack-calendars.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 6 * 60_000;
const LONDON = 'Europe/London';
const TYPED = { firstName: 'Rosa', lastName: 'Delgado' };
const admin = () => rest(h, ADMIN);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const said = (o: Outcome | null) => (o === null ? 'none' : o.ok ? 'ok' : `${o.error.code}: ${o.error.message.slice(0, 160)}`);

type Names = { firstName: string | null; lastName: string | null };
type Watched = { waited: boolean; holding: string[] };
const NOT_WATCHED: Watched = { waited: false, holding: [] };
const chatVisitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');

async function staffAdds(names: { firstName?: string; lastName?: string }, extra: Record<string, unknown> = {}): Promise<{ id: string; email: string }> {
  const mail = email('patient');
  return { id: ok<{ id: string }>(await admin().call('contacts.create', { email: mail, ...names, ...extra }), 'staff adding a patient').id, email: mail };
}

async function contactOf(id: string): Promise<Names & { city: string | null }> {
  const c = ok<{ firstName: string | null; lastName: string | null; city?: string | null }>(await admin().call('contacts.get', { id }), 'reading the Contact');
  return { firstName: c.firstName, lastName: c.lastName, city: c.city ?? null };
}

async function bookedAs(id: string): Promise<unknown> {
  return ok<{ bookedAs?: unknown }>(await admin().call('calendars.bookings.get', { id }), 'reading the booking').bookedAs;
}

const book = (calendarId: string, start: string, address: string) => visitor(h).call('calendars.bookings.create', { calendarId, start, person: { ...TYPED, email: address } });

async function waiterOnHold(): Promise<number | null> {
  const { rows } = await h.pools.admin.query<{ pid: number }>(
    `SELECT w.pid FROM pg_stat_activity w WHERE w.datname = current_database() AND w.wait_event_type = 'Lock' AND w.wait_event IS DISTINCT FROM 'advisory'
        AND EXISTS (SELECT 1 FROM pg_stat_activity m WHERE m.pid = ANY (pg_blocking_pids(w.pid)) AND m.wait_event = 'advisory') LIMIT 1`,
  );
  return rows[0]?.pid ?? null;
}

async function rowLocksOf(pid: number): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ t: string }>(
    `SELECT DISTINCT c.relname AS t FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE l.pid = $1 AND l.locktype = 'relation' AND l.granted AND l.mode IN ('RowShareLock', 'RowExclusiveLock') AND c.relkind IN ('r', 'p') ORDER BY 1`,
    [pid],
  );
  return rows.map((r) => r.t);
}

const MAY_HOLD_WHILE_WAITING = ['records', 'tool_operations'];
const heldBeyond = (...watched: { holding: string[] }[]) => [...new Set(watched.flatMap((w) => w.holding))].filter((t) => !MAY_HOLD_WHILE_WAITING.includes(t)).sort();

async function watchWait(done: () => boolean, ms = 6_000): Promise<{ waited: boolean; holding: string[] }> {
  for (const until = Date.now() + ms; Date.now() < until && !done(); ) {
    const pid = await waiterOnHold();
    if (pid !== null) return { waited: true, holding: await rowLocksOf(pid) };
    await pause(25);
  }
  return { waited: false, holding: [] };
}

describe('a booking while another call has the blank Contact (the lock at once)', () => {
  it('regression: another call holding the Contact as a reader (FOR SHARE on its Record): the booking goes at once, without waiting, leaves the name blank and keeps the name typed', async () => {
    const { cal } = await roomCalendar(h, { name: 'New patient exam' });
    const blank = await staffAdds({});
    const start = await deadlocksAtStart(h);
    const client = await h.pools.admin.connect();
    let made: Outcome | null = null;
    let whileHeld: boolean | undefined;
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM records WHERE id = $1 FOR SHARE', [blank.id]);
      const booking = book(cal.id, instant(freshDay(1), '10:00', LONDON), blank.email).then((o) => (made = o));
      whileHeld = await Promise.race([booking.then(() => true), pause(15_000).then(() => false)]);
      await client.query('COMMIT');
      await booking;
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    const id = made !== null && (made as Outcome).ok ? ((made as Outcome & { ok: true }).data as { id: string }).id : '';
    const after = await contactOf(blank.id);
    expect({ made: said(made), whileHeld: whileHeld ?? false, names: { firstName: after.firstName, lastName: after.lastName }, bookedAs: id ? await bookedAs(id) : null, deadlocks: (await settledDeadlocks(h)) - start }).toEqual({
      made: 'ok',
      whileHeld: true,
      names: { firstName: null, lastName: null },
      bookedAs: TYPED,
      deadlocks: 0,
    });
  }, SLOW);

  it("regression: another call holding the Contact's own row (as the last-activity trigger's write does): the booking goes once it is let go, leaves the name blank and keeps the name typed", async () => {
    const { cal } = await roomCalendar(h, { name: 'New patient exam' });
    const blank = await staffAdds({});
    const start = await deadlocksAtStart(h);
    const client = await h.pools.admin.connect();
    let made: Outcome | null = null;
    try {
      await client.query('BEGIN');
      await client.query('UPDATE contacts SET last_activity_at = now() WHERE id = $1', [blank.id]);
      const holder = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
      const booking = book(cal.id, instant(freshDay(1), '10:00', LONDON), blank.email).then((o) => (made = o));
      const finished = () => made !== null;
      for (const until = Date.now() + 30_000; !finished() && Date.now() < until; ) {
        const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY (pg_blocking_pids(pid))", [holder]);
        if ((rows[0]?.n ?? 0) > 0) break;
        await pause(25);
      }
      await client.query('COMMIT');
      await booking;
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    const id = made !== null && (made as Outcome).ok ? ((made as Outcome & { ok: true }).data as { id: string }).id : '';
    const after = await contactOf(blank.id);
    expect({ made: said(made), names: { firstName: after.firstName, lastName: after.lastName }, bookedAs: id ? await bookedAs(id) : null, deadlocks: (await settledDeadlocks(h)) - start }).toEqual({
      made: 'ok',
      names: { firstName: null, lastName: null },
      bookedAs: TYPED,
      deadlocks: 0,
    });
  }, SLOW);
});

describe('a booking racing a staff edit of the Contact', () => {
  it("regression: parked: staff's edit held inside its transaction (the Contact locked) while the visitor books: the booking waits holding no row but Records' own, both go, staff's city and a name staff gave stay, a blank name is filled or left blank, never another, and the booking keeps the name typed", async () => {
    const out: Record<string, unknown> = {};
    const start = await deadlocksAtStart(h);
    for (const [label, change] of [['city', { city: 'Leiden' }], ['names', { firstName: 'Rosie', lastName: 'Dee' }]] as const) {
      const { cal } = await roomCalendar(h, { name: `New patient exam (${label})` });
      const blank = await staffAdds({});
      const hold = await holdWrite(h, 'activity_log', { action: 'contacts.update' });
      let edit: Outcome | null = null;
      let made: Outcome | null = null;
      let watched: Watched | undefined;
      try {
        const editing = admin().call('contacts.update', { id: blank.id, ...change }).then((o) => (edit = o));
        await hold.reached('the staff edit');
        const booking = book(cal.id, instant(freshDay(2), '10:00', LONDON), blank.email).then((o) => (made = o));
        watched = await watchWait(() => made !== null);
        await hold.release();
        await Promise.all([editing, booking]);
      } finally {
        await hold.release();
      }
      const id = made !== null && (made as Outcome).ok ? ((made as Outcome & { ok: true }).data as { id: string; contactId: string }).id : '';
      const after = await contactOf(blank.id);
      out[label] = { edit: said(edit), made: said(made), after, bookedAs: id ? await bookedAs(id) : null, watched: watched ?? NOT_WATCHED };
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`VISITOR-NAMES staff edit parked ${JSON.stringify({ deadlocks, out })}`);
    const city = out['city'] as { edit: string; made: string; after: Names & { city: string | null }; bookedAs: unknown; watched: Watched };
    const names = out['names'] as { edit: string; made: string; after: Names & { city: string | null }; bookedAs: unknown; watched: Watched };
    const filledOrBlank = (n: Names) => (n.firstName === null && n.lastName === null) || (n.firstName === 'Rosa' && n.lastName === 'Delgado');
    expect({
      deadlocks,
      heldWhileWaiting: heldBeyond(city.watched, names.watched),
      city: { edit: city.edit, made: city.made, city: city.after.city, filledOrBlank: filledOrBlank(city.after), bookedAs: city.bookedAs },
      names: { edit: names.edit, made: names.made, names: { firstName: names.after.firstName, lastName: names.after.lastName }, bookedAs: names.bookedAs },
    }).toEqual({
      deadlocks: 0,
      heldWhileWaiting: [],
      city: { edit: 'ok', made: 'ok', city: 'Leiden', filledOrBlank: true, bookedAs: TYPED },
      names: { edit: 'ok', made: 'ok', names: { firstName: 'Rosie', lastName: 'Dee' }, bookedAs: TYPED },
    });
  }, SLOW);

  it("regression: fired at once over rounds: a visitor's booking and a staff edit naming the blank Contact break no deadlock, both go, staff's name always stays, and every booking keeps the name typed", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: { edit: string; made: string; names: Names; bookedAs: unknown }[] = [];
    for (let round = 0; round < 6; round++) {
      const { cal } = await roomCalendar(h, { name: `Hygiene visit ${round}` });
      const blank = await staffAdds({});
      const [edit, made] = await Promise.all([admin().call('contacts.update', { id: blank.id, firstName: 'Rosie', lastName: 'Dee' }), book(cal.id, instant(freshDay(3), '10:00', LONDON), blank.email)]);
      const after = await contactOf(blank.id);
      rounds.push({ edit: said(edit), made: said(made), names: { firstName: after.firstName, lastName: after.lastName }, bookedAs: made.ok ? await bookedAs((made.data as { id: string }).id) : null });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`VISITOR-NAMES staff edit at once ${JSON.stringify({ deadlocks, rounds })}`);
    expect({ deadlocks, rounds }).toEqual({ deadlocks: 0, rounds: rounds.map(() => ({ edit: 'ok', made: 'ok', names: { firstName: 'Rosie', lastName: 'Dee' }, bookedAs: TYPED })) });
  }, SLOW);
});

describe('a booking racing a merge of the Contact', () => {
  it('regression: parked: a merge held inside its transaction (both Contacts locked) while the visitor books with the email of the one merged away: both go, the booking lands on the kept Contact, a blank kept one is filled or left blank, a named one keeps her name, and the booking keeps the name typed', async () => {
    const out: Record<string, unknown> = {};
    const start = await deadlocksAtStart(h);
    for (const [label, keptNames] of [['kept blank', {}], ['kept named', { firstName: 'Rosie', lastName: 'Dee' }]] as const) {
      const { cal } = await roomCalendar(h, { name: `New patient exam (${label})` });
      const kept = await staffAdds(keptNames);
      const away = await staffAdds({});
      const hold = await holdWrite(h, 'activity_log', { action: 'contacts.merge.apply' });
      let merge: Outcome | null = null;
      let made: Outcome | null = null;
      let watched: Watched | undefined;
      try {
        const merging = rest(h, OWNER).call('contacts.merge.apply', { keepId: kept.id, mergeId: away.id }).then((o) => (merge = o));
        await hold.reached('the merge');
        const booking = book(cal.id, instant(freshDay(4), '10:00', LONDON), away.email).then((o) => (made = o));
        watched = await watchWait(() => made !== null);
        await hold.release();
        await Promise.all([merging, booking]);
      } finally {
        await hold.release();
      }
      const answered = made !== null && (made as Outcome).ok ? ((made as Outcome & { ok: true }).data as { id: string }) : null;
      const data = answered === null ? null : ok<{ id: string; contactId: string }>(await admin().call('calendars.bookings.get', { id: answered.id }), 'reading the booking');
      const after = await contactOf(kept.id);
      out[label] = { merge: said(merge), made: said(made), on: data === null ? null : data.contactId === kept.id ? 'kept' : data.contactId === away.id ? 'merged away' : data.contactId, names: { firstName: after.firstName, lastName: after.lastName }, bookedAs: data ? await bookedAs(data.id) : null, watched: watched ?? NOT_WATCHED };
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`VISITOR-NAMES merge parked ${JSON.stringify({ deadlocks, out })}`);
    const pick = (label: string) => {
      const o = out[label] as { merge: string; made: string; on: unknown; names: Names; bookedAs: unknown };
      return { merge: o.merge, made: o.made, on: o.on, names: o.names, bookedAs: o.bookedAs };
    };
    const watchedOf = (label: string) => (out[label] as { watched: Watched }).watched;
    const blank = pick('kept blank');
    const filledOrBlank = (blank.names.firstName === null && blank.names.lastName === null) || (blank.names.firstName === 'Rosa' && blank.names.lastName === 'Delgado');
    expect({ deadlocks, heldWhileWaiting: heldBeyond(watchedOf('kept blank'), watchedOf('kept named')), blank: { ...blank, names: filledOrBlank }, named: pick('kept named') }).toEqual({
      deadlocks: 0,
      heldWhileWaiting: [],
      blank: { merge: 'ok', made: 'ok', on: 'kept', names: true, bookedAs: TYPED },
      named: { merge: 'ok', made: 'ok', on: 'kept', names: { firstName: 'Rosie', lastName: 'Dee' }, bookedAs: TYPED },
    });
  }, SLOW);

  it("regression: fired at once over rounds: a visitor's booking and a merge of the Contact holding its email break no deadlock, every merge goes, no booking is refused but to be sent again, each lands on the kept Contact with the name typed, and a name staff gave stays", async () => {
    const start = await deadlocksAtStart(h);
    const rounds: { merge: string; made: string; on: string | null; names: Names; bookedAs: unknown }[] = [];
    for (let round = 0; round < 6; round++) {
      const { cal } = await roomCalendar(h, { name: `Recall visit ${round}` });
      const kept = await staffAdds(round % 2 === 0 ? { firstName: 'Rosie', lastName: 'Dee' } : {});
      const away = await staffAdds({});
      const [merge, made] = await Promise.all([rest(h, OWNER).call('contacts.merge.apply', { keepId: kept.id, mergeId: away.id }), book(cal.id, instant(freshDay(5), '10:00', LONDON), away.email)]);
      const after = await contactOf(kept.id);
      const now = made.ok ? ok<{ id: string; contactId: string; bookedAs?: unknown }>(await admin().call('calendars.bookings.get', { id: (made.data as { id: string }).id }), 'reading the booking') : null;
      rounds.push({ merge: said(merge), made: said(made), on: now === null ? null : now.contactId === kept.id ? 'kept' : now.contactId === away.id ? 'merged away' : now.contactId, names: { firstName: after.firstName, lastName: after.lastName }, bookedAs: now ? now.bookedAs : null });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`VISITOR-NAMES merge at once ${JSON.stringify({ deadlocks, rounds })}`);
    const resent = (r: { made: string }) => r.made.startsWith('operation_in_progress');
    expect({
      deadlocks,
      merges: rounds.map((r) => r.merge),
      refused: rounds.filter((r) => r.made !== 'ok' && !resent(r)).map((r) => r.made),
      landed: rounds.filter((r) => r.made === 'ok').map((r) => ({ on: r.on, bookedAs: r.bookedAs })),
      namedKept: rounds.filter((_, i) => i % 2 === 0).map((r) => r.names),
      blankKept: rounds.filter((r, i) => i % 2 === 1 && r.made === 'ok').every((r) => (r.names.firstName === null && r.names.lastName === null) || (r.names.firstName === 'Rosa' && r.names.lastName === 'Delgado')),
    }).toEqual({
      deadlocks: 0,
      merges: rounds.map(() => 'ok'),
      refused: [],
      landed: rounds.filter((r) => r.made === 'ok').map(() => ({ on: 'kept', bookedAs: TYPED })),
      namedKept: [0, 2, 4].map(() => ({ firstName: 'Rosie', lastName: 'Dee' })),
      blankKept: true,
    });
  }, SLOW);
});

describe("the chat widget's form racing staff on the Contact it fills", () => {
  async function chatWithContact(key: string, round: string): Promise<{ token: string; contactId: string; conversationId: string; address: string }> {
    const opened = ok<{ visitorToken: string }>(await chatVisitor().call('live-chat.visitor.open', { widgetKey: key }), 'the visitor opening the widget');
    const body = `Do you take new patients on Saturdays? (${round}-${Date.now().toString(36)})`;
    ok(await chatVisitor().call('live-chat.visitor.write', { widgetKey: key, visitorToken: opened.visitorToken, body }), 'the first message');
    const thread = (await h.pools.admin.query<{ c: string; conv: string }>('SELECT c.contact_id::text AS c, c.id::text AS conv FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE m.body = $1', [body])).rows[0];
    if (!thread) throw new Error('the first message opened no conversation');
    const address = email('chat-patient');
    ok(await admin().call('contacts.update', { id: thread.c, email: address }), "staff giving the chat's Contact an email");
    return { token: opened.visitorToken, contactId: thread.c, conversationId: thread.conv, address };
  }
  async function widget(): Promise<string> {
    const connected = ok<{ connected: { address: string | null }[] }>(await rest(h, OWNER).call('channel-accounts.connect', { channel: 'live-chat', name: `Front desk chat ${Date.now().toString(36)}`, credentials: {} }), 'connecting a chat widget');
    return connected.connected[0]?.address ?? '';
  }
  const details = (key: string, chat: { token: string; address: string }) => chatVisitor().call('live-chat.visitor.details', { widgetKey: key, visitorToken: chat.token, name: 'Rosa Delgado', email: chat.address });

  it("regression: the visitor's form fired at once with a staff first reply on the chat's Contact, over rounds: no deadlock, both go, the chat's visitor keeps the name typed, and the Contact is named Rosa Delgado every round", async () => {
    const key = await widget();
    const start = await deadlocksAtStart(h);
    const rounds: { reply: string; sent: string; visitorRow: string | null; names: Names }[] = [];
    for (let round = 0; round < 5; round++) {
      const chat = await chatWithContact(key, String(round));
      const [reply, sent] = await Promise.all([admin().call('conversations.send', { conversationId: chat.conversationId, body: 'Yes, we do. What time suits you?' }), details(key, chat)]);
      const { rows } = await h.pools.admin.query<{ name: string | null }>('SELECT name FROM live_chat_visitors WHERE lower(email) = $1', [chat.address]);
      const after = await contactOf(chat.contactId);
      rounds.push({ reply: said(reply), sent: said(sent), visitorRow: rows[0]?.name ?? null, names: { firstName: after.firstName, lastName: after.lastName } });
    }
    const deadlocks = (await settledDeadlocks(h)) - start;
    console.log(`VISITOR-NAMES chat form and staff reply at once ${JSON.stringify({ deadlocks, rounds })}`);
    const nameOk = (v: Names) => v.firstName === 'Rosa' && v.lastName === 'Delgado';
    expect({ deadlocks, rounds: rounds.map((r) => ({ reply: r.reply, sent: r.sent, visitorRow: r.visitorRow, nameOk: nameOk(r.names) })) }).toEqual({
      deadlocks: 0,
      rounds: rounds.map(() => ({ reply: 'ok', sent: 'ok', visitorRow: 'Rosa Delgado', nameOk: true })),
    });
  }, SLOW);

  it("regression: the chat widget's form waits for a Contact a staff edit holds holding no row of the chat (only Records' own and its operation's), then the Contact is Rosa Delgado in Leiden", async () => {
    const key = await widget();
    const chat = await chatWithContact(key, 'parked');
    const hold = await holdWrite(h, 'activity_log', { action: 'contacts.update' });
    let edit: Outcome | null = null;
    let sent: Outcome | null = null;
    let watched: Watched | undefined;
    try {
      const editing = admin().call('contacts.update', { id: chat.contactId, city: 'Leiden' }).then((o) => (edit = o));
      await hold.reached('the staff edit');
      const sending = details(key, chat).then((o) => (sent = o));
      watched = await watchWait(() => sent !== null);
      await hold.release();
      await Promise.all([editing, sending]);
    } finally {
      await hold.release();
    }
    const seen = watched ?? NOT_WATCHED;
    const after = await contactOf(chat.contactId);
    console.log(`VISITOR-NAMES chat form parked ${JSON.stringify({ edit: said(edit), sent: said(sent), seen, after })}`);
    expect({ edit: said(edit), sent: said(sent), waited: seen.waited, heldWhileWaiting: heldBeyond(seen), after }).toEqual({ edit: 'ok', sent: 'ok', waited: true, heldWhileWaiting: [], after: { firstName: 'Rosa', lastName: 'Delgado', city: 'Leiden' } });
  }, SLOW);
});
