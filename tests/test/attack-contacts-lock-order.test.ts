// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { ADMIN, OWNER, ok, rest } from './attack-calendars.ts';
import { b64 } from './attack-records.ts';

let h: Harness;
let widgetKey = '';
let sub = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const connected = ok<{ connected: { address: string | null }[] }>(
    await rest(h, OWNER).call('channel-accounts.connect', { channel: 'live-chat', name: 'Bayside Dental front desk', credentials: {} }),
    'connecting the chat widget',
  );
  widgetKey = connected.connected[0]?.address ?? '';
  if (widgetKey === '') throw new Error('the chat widget answered no key');
  sub = h.world.subAccount('Acme').id;
  ok(await rest(h, OWNER).call('contacts.settings.update', { duplicates: 'not-allowed' }), 'not allowing duplicates');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 10 * 60_000;
const ROUNDS = 24;
const DRIVEN_ROUNDS = 2;
const PARKED_ROUNDS = 3;
const RUN = Date.now().toString(36);
let counter = 0;
const mail = (word: string) => `${word}-${RUN}-${++counter}@baysidedental.example`;
const tel = () => `+1202${5_100_000 + ++counter}`;
const admin = () => rest(h, ADMIN);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const said = (o: Outcome | null) => (o === null ? 'none' : o.ok ? 'ok' : `${o.error.code}: ${o.error.message.slice(0, 160)}`);
const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const chatVisitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

interface Held {
  names: string;
  city: string | null;
  emails: string[];
  phones: string[];
  trashed: boolean;
}

async function contactOf(id: string): Promise<Held> {
  const { rows } = await h.pools.admin.query<{ first_name: string | null; last_name: string | null; city: string | null; emails: { value: string }[]; phones: { value: string }[]; trashed: boolean }>(
    `SELECT c.first_name, c.last_name, c.city, c.emails, c.phones, r.deleted_at IS NOT NULL AS trashed
       FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.id = c.id WHERE c.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no Contact ${id}`);
  return {
    names: [row.first_name, row.last_name].filter((n) => n !== null && n !== '').join(' '),
    city: row.city,
    emails: row.emails.map((v) => v.value),
    phones: row.phones.map((v) => v.value),
    trashed: row.trashed,
  };
}

async function holdersOf(value: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT c.id::text AS id FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.id = c.id AND r.deleted_at IS NULL
      WHERE c.sub_account_id = $1 AND (c.emails @> $2::jsonb OR c.phones @> $2::jsonb) ORDER BY c.id`,
    [sub, JSON.stringify([{ value }])],
  );
  return rows.map((r) => r.id);
}

async function versionOf(id: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ v: string }>('SELECT version::text AS v FROM records WHERE id = $1', [id]);
  return Number(rows[0]?.v ?? 0);
}

async function writersOf(id: string, from: number): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ action: string }>(
    `SELECT e.action FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
      WHERE l.record_kind = 'contact' AND l.record_id = $1 AND l.version_after > $2 ORDER BY l.version_after`,
    [id, from],
  );
  return rows.map((r) => r.action);
}

async function entryAbout(action: string, recordId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id::text AS id FROM activity_log e
      WHERE e.action = $1 AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
      ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, recordId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry about ${recordId}`);
  return id;
}

async function staffAdds(input: Record<string, unknown>): Promise<string> {
  return ok<{ id: string }>(await admin().call('contacts.create', input), 'staff adding a patient').id;
}

const rolesOf =
  (roles: Record<string, string>) =>
  (id: string | null | undefined): string =>
    id === null || id === undefined ? 'none' : (roles[id] ?? 'new');

type Upserted = { result: string; contact: { id: string }; skipped: { field: string; heldBy: string }[] };
function upsertAnswer(o: Outcome, role: (id: string) => string): { upsert: string; skipped: string[] } {
  if (!o.ok) return { upsert: o.error.code, skipped: [] };
  const u = o.data as Upserted;
  return { upsert: `${u.result} ${role(u.contact.id)}`, skipped: u.skipped.map((s) => `${s.field} held by ${role(s.heldBy)}`) };
}
const undoAnswer = (o: Outcome) => (o.ok ? `ok conflicts ${(o.data as { conflicts: unknown[] }).conflicts.length}` : o.error.code);

type Waiter = { pid: number; blockers: number[]; locktype: string; mode: string; rel: string | null; query: string };
async function catchCycle(done: () => boolean): Promise<string | null> {
  while (!done()) {
    const { rows } = await h.pools.admin.query<Waiter>(
      `SELECT a.pid, pg_blocking_pids(a.pid) AS blockers, l.locktype, l.mode, l.relation::regclass::text AS rel, left(regexp_replace(a.query, '\\s+', ' ', 'g'), 150) AS query
         FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
        WHERE a.datname = current_database() AND a.wait_event_type = 'Lock'`,
    );
    for (const w of rows) {
      const other = rows.find((r) => w.blockers.includes(r.pid) && r.blockers.includes(w.pid));
      if (!other) continue;
      const describe = async (x: Waiter) => {
        const held = await h.pools.admin.query<{ what: string | null }>(
          `SELECT string_agg(DISTINCT CASE WHEN l.locktype = 'advisory' THEN 'advisory ' || l.mode ELSE c.relname || ' ' || l.mode END, ', ') AS what
             FROM pg_locks l LEFT JOIN pg_class c ON c.oid = l.relation
            WHERE l.pid = $1 AND l.granted AND (l.locktype = 'advisory' OR (l.locktype = 'relation' AND l.mode IN ('RowShareLock', 'RowExclusiveLock') AND c.relkind IN ('r', 'p')))`,
          [x.pid],
        );
        return `pid ${x.pid} WAITS ${x.locktype} ${x.mode}${x.rel ? ` on ${x.rel}` : ''} in "${x.query}" HOLDING [${held.rows[0]?.what ?? ''}]`;
      };
      return `${await describe(w)} || ${await describe(other)}`;
    }
    await pause(20);
  }
  return null;
}

function staggerOf(round: number): { late: 0 | 1; ms: number } {
  return { late: Math.floor(round / 6) % 2 === 0 ? 1 : 0, ms: (round % 6) * 15 };
}

async function waiters(): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
  return Number(rows[0]?.n ?? 0);
}
async function untilWaiting(n: number, ms = 8_000): Promise<boolean> {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    if ((await waiters()) >= n) return true;
    await pause(10);
  }
  return false;
}

async function driven(id: string, first: () => Promise<Outcome>, second: () => Promise<Outcome>): Promise<{ out: [Outcome, Outcome]; waited: [boolean, boolean] }> {
  const client = await h.pools.admin.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM records WHERE id = $1 FOR NO KEY UPDATE', [id]);
    const a = first();
    const firstWaited = await untilWaiting(1);
    const b = second();
    const secondWaited = await untilWaiting(2);
    await client.query('COMMIT');
    return { out: await Promise.all([a, b]), waited: [firstWaited, secondWaited] };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

interface Race<S> {
  names: readonly [string, string];
  setup: () => Promise<S>;
  calls: (s: S) => readonly [() => Promise<Outcome>, () => Promise<Outcome>];
  watched: (s: S) => string;
  outcome: (s: S, first: Outcome, second: Outcome) => Promise<Record<string, unknown>>;
}

interface Raced {
  serial: [Record<string, unknown>, Record<string, unknown>];
  deadlocks: number;
  offSerial: unknown[];
  firsts: Record<string, number>;
  cycle: string | null;
  rounds: unknown[];
}

async function raceOver<S>(race: Race<S>): Promise<Raced> {
  const s1 = await race.setup();
  const [a1, b1] = race.calls(s1);
  const x1 = await a1();
  const y1 = await b1();
  const s2 = await race.setup();
  const [a2, b2] = race.calls(s2);
  const y2 = await b2();
  const x2 = await a2();
  const serial: [Record<string, unknown>, Record<string, unknown>] = [await race.outcome(s1, x1, y1), await race.outcome(s2, x2, y2)];
  const ordersDiffer = !same(serial[0], serial[1]);

  const start = await deadlocksAtStart(h);
  const cycles: string[] = [];
  const rounds: { stagger: string; first: string; outcome: Record<string, unknown> }[] = [];
  const firsts: Record<string, number> = {};
  for (let round = 0; round < ROUNDS + DRIVEN_ROUNDS; round++) {
    const s = await race.setup();
    const watched = race.watched(s);
    const from = await versionOf(watched);
    const [a, b] = race.calls(s);
    let x: Outcome;
    let y: Outcome;
    let stagger: string;
    if (round < ROUNDS) {
      const { late, ms } = staggerOf(round);
      let finished = false;
      const both = Promise.all([late === 0 ? pause(ms).then(a) : a(), late === 1 ? pause(ms).then(b) : b()]).finally(() => (finished = true));
      const [answers, cycle] = await Promise.all([both, cycles.length === 0 ? catchCycle(() => finished) : Promise.resolve(null)]);
      if (cycle !== null) cycles.push(cycle);
      [x, y] = answers;
      stagger = `${race.names[late]} held back ${ms} ms`;
    } else {
      const d = await driven(watched, a, b);
      [x, y] = d.out;
      stagger = `driven: ${race.names[0]} queued on the Contact${d.waited[0] ? '' : ' (not seen waiting)'}, then ${race.names[1]}${d.waited[1] ? ' waiting' : ' (not seen waiting)'}`;
    }
    const outcome = await race.outcome(s, x, y);
    const matched = serial.findIndex((o) => same(o, outcome));
    const first = ordersDiffer ? (matched === 0 ? race.names[0] : matched === 1 ? race.names[1] : 'neither order') : ((await writersOf(watched, from))[0] ?? 'no writer');
    firsts[first] = (firsts[first] ?? 0) + 1;
    rounds.push({ stagger, first, outcome });
  }
  const deadlocks = (await settledDeadlocks(h)) - start;
  return { serial, deadlocks, offSerial: rounds.filter((r) => !serial.some((o) => same(o, r.outcome))), firsts, cycle: cycles[0] ?? null, rounds };
}

const judged = (r: Raced) => ({ serial: r.serial, deadlocks: r.deadlocks, offSerial: r.offSerial });

interface Chat {
  token: string;
  contactId: string;
  conversationId: string;
  address: string;
}

async function chatByMessage(): Promise<Chat> {
  const token = ok<{ visitorToken: string }>(await chatVisitor().call('live-chat.visitor.open', { widgetKey }), 'the visitor opening the widget').visitorToken;
  const body = `Do you take new patients on Saturdays? (${RUN}-${++counter})`;
  ok(await chatVisitor().call('live-chat.visitor.write', { widgetKey, visitorToken: token, body }), "the visitor's first message");
  const thread = (
    await h.pools.admin.query<{ contact: string; conversation: string }>(
      'SELECT c.contact_id::text AS contact, c.id::text AS conversation FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE m.body = $1',
      [body],
    )
  ).rows[0];
  if (!thread) throw new Error('the first message opened no conversation');
  return { token, contactId: thread.contact, conversationId: thread.conversation, address: mail('chat-patient') };
}

async function threadOf(conversationId: string): Promise<string | null> {
  return (await h.pools.admin.query<{ c: string }>('SELECT contact_id::text AS c FROM conversations WHERE id = $1', [conversationId])).rows[0]?.c ?? null;
}

describe('contacts racing on one email, duplicates not allowed, over rounds with one call held back 0 to 75 ms', () => {
  it("regression: a staff edit adding an email to Ada against a staff upsert of Ada's phone with that email: no deadlock, both go, the email is Ada's alone, and she keeps her phone and takes the upsert's last name", async () => {
    type S = { id: string; phone: string; address: string };
    const r = await raceOver<S>({
      names: ['contacts.update', 'contacts.upsert'],
      setup: async () => {
        const phone = tel();
        return { id: await staffAdds({ firstName: 'Ada', phone }), phone, address: mail('ada') };
      },
      calls: (s) => [() => admin().call('contacts.update', { id: s.id, email: s.address }), () => admin().call('contacts.upsert', { phone: s.phone, email: s.address, lastName: 'Lovelace' })],
      watched: (s) => s.id,
      outcome: async (s, edit, upsert) => {
        const role = rolesOf({ [s.id]: 'Ada' });
        const ada = await contactOf(s.id);
        return { edit: code(edit), ...upsertAnswer(upsert, role), holders: (await holdersOf(s.address)).map(role), ada: { names: ada.names, email: ada.emails.includes(s.address), phone: ada.phones.includes(s.phone) } };
      },
    });
    console.log(`CONTACTS-LOCK-ORDER edit vs upsert by phone ${JSON.stringify(r)}`);
    const both = { edit: 'ok', upsert: 'updated Ada', skipped: [], holders: ['Ada'], ada: { names: 'Ada Lovelace', email: true, phone: true } };
    expect(judged(r)).toEqual({ serial: [both, both], deadlocks: 0, offSerial: [] });
  }, SLOW);

  it("regression: a staff edit adding an email to a chat's Contact against the chat form typing that email and a name (an upsert matching the Contact by the chat's handle): no deadlock, both go, the email is the chat Contact's alone, she is Rosa Delgado, and the chat stays on her", async () => {
    const r = await raceOver<Chat>({
      names: ['contacts.update', 'live-chat.visitor.details'],
      setup: chatByMessage,
      calls: (c) => [
        () => admin().call('contacts.update', { id: c.contactId, email: c.address }),
        () => chatVisitor().call('live-chat.visitor.details', { widgetKey, visitorToken: c.token, name: 'Rosa Delgado', email: c.address }),
      ],
      watched: (c) => c.contactId,
      outcome: async (c, edit, form) => {
        const role = rolesOf({ [c.contactId]: 'the chat Contact' });
        const her = await contactOf(c.contactId);
        return { edit: code(edit), form: code(form), holders: (await holdersOf(c.address)).map(role), names: her.names, thread: role(await threadOf(c.conversationId)) };
      },
    });
    console.log(`CONTACTS-LOCK-ORDER edit vs chat form ${JSON.stringify(r)}`);
    const both = { edit: 'ok', form: 'ok', holders: ['the chat Contact'], names: 'Rosa Delgado', thread: 'the chat Contact' };
    expect(judged(r)).toEqual({ serial: [both, both], deadlocks: 0, offSerial: [] });
  }, SLOW);

  it('a staff edit adding an email to Ada against an upsert of that email alone (it adds a Contact when the email is free): no deadlock, one holder, and either the edit goes and the upsert updates Ada, or the upsert adds Bea and the edit is refused', async () => {
    type S = { id: string; address: string };
    const r = await raceOver<S>({
      names: ['contacts.update', 'contacts.upsert'],
      setup: async () => ({ id: await staffAdds({ firstName: 'Ada', phone: tel() }), address: mail('ada') }),
      calls: (s) => [() => admin().call('contacts.update', { id: s.id, email: s.address }), () => admin().call('contacts.upsert', { email: s.address, firstName: 'Bea' })],
      watched: (s) => s.id,
      outcome: async (s, edit, upsert) => {
        const role = rolesOf({ [s.id]: 'Ada' });
        const held = await holdersOf(s.address);
        return { edit: code(edit), ...upsertAnswer(upsert, role), holders: held.map(role), holderNames: await Promise.all(held.map(async (id) => (await contactOf(id)).names)) };
      },
    });
    console.log(`CONTACTS-LOCK-ORDER edit vs adding upsert ${JSON.stringify(r)}`);
    expect(judged(r)).toEqual({
      serial: [
        { edit: 'ok', upsert: 'updated Ada', skipped: [], holders: ['Ada'], holderNames: ['Bea'] },
        { edit: 'invalid_input', upsert: 'created new', skipped: [], holders: ['new'], holderNames: ['Bea'] },
      ],
      deadlocks: 0,
      offSerial: [],
    });
  }, SLOW);

  it("regression: an undo of the edit that took Ada's email away against an upsert of her phone with that email: no deadlock, the email is Ada's alone, and she takes the upsert's last name", async () => {
    type S = { id: string; phone: string; address: string; entryId: string };
    const r = await raceOver<S>({
      names: ['activity-log.undo', 'contacts.upsert'],
      setup: async () => {
        const phone = tel();
        const address = mail('ada');
        const id = await staffAdds({ firstName: 'Ada', phone, email: address });
        ok(await admin().call('contacts.update', { id, email: '' }), 'taking her email away');
        return { id, phone, address, entryId: await entryAbout('contacts.update', id) };
      },
      calls: (s) => [() => admin().call('activity-log.undo', { entryId: s.entryId }), () => admin().call('contacts.upsert', { phone: s.phone, email: s.address, lastName: 'Lovelace' })],
      watched: (s) => s.id,
      outcome: async (s, undo, upsert) => {
        const role = rolesOf({ [s.id]: 'Ada' });
        const ada = await contactOf(s.id);
        return { undo: undoAnswer(undo), ...upsertAnswer(upsert, role), holders: (await holdersOf(s.address)).map(role), ada: { names: ada.names, phone: ada.phones.includes(s.phone) } };
      },
    });
    console.log(`CONTACTS-LOCK-ORDER undo of an edit vs upsert ${JSON.stringify(r)}`);
    const ada = { names: 'Ada Lovelace', phone: true };
    expect(judged(r)).toEqual({
      serial: [
        { undo: 'ok conflicts 0', upsert: 'updated Ada', skipped: [], holders: ['Ada'], ada },
        { undo: 'invalid_input', upsert: 'updated Ada', skipped: [], holders: ['Ada'], ada },
      ],
      deadlocks: 0,
      offSerial: [],
    });
  }, SLOW);

  it("regression: an undo of a merge against an upsert of the kept Contact's phone with the merged Contact's email: no deadlock, one holder of the email, and the upsert's city lands on the Contact it answers", async () => {
    type S = { keep: string; merged: string; phone: string; address: string; entryId: string };
    const r = await raceOver<S>({
      names: ['activity-log.undo', 'contacts.upsert'],
      setup: async () => {
        const phone = tel();
        const address = mail('ada-work');
        const keep = await staffAdds({ firstName: 'Ada', phone, email: mail('ada') });
        const merged = await staffAdds({ firstName: 'Ada', lastName: 'L', email: address });
        ok(await admin().call('contacts.merge.apply', { keepId: keep, mergeId: merged, pick: {} }), 'merging the two');
        return { keep, merged, phone, address, entryId: await entryAbout('contacts.merge.apply', merged) };
      },
      calls: (s) => [() => admin().call('activity-log.undo', { entryId: s.entryId }), () => admin().call('contacts.upsert', { phone: s.phone, email: s.address, city: 'Leiden' })],
      watched: (s) => s.keep,
      outcome: async (s, undo, upsert) => {
        const role = rolesOf({ [s.keep]: 'kept', [s.merged]: 'merged' });
        const kept = await contactOf(s.keep);
        const merged = await contactOf(s.merged);
        return {
          undo: undoAnswer(undo),
          ...upsertAnswer(upsert, role),
          holders: (await holdersOf(s.address)).map(role),
          inLeiden: [...(kept.city === 'Leiden' ? ['kept'] : []), ...(merged.city === 'Leiden' ? ['merged'] : [])],
          mergedTrashed: merged.trashed,
          keptPhone: kept.phones.includes(s.phone),
        };
      },
    });
    console.log(`CONTACTS-LOCK-ORDER undo of a merge vs upsert ${JSON.stringify(r)}`);
    expect(judged(r)).toEqual({
      serial: [
        { undo: 'ok conflicts 0', upsert: 'updated merged', skipped: ['phone held by kept'], holders: ['merged'], inLeiden: ['merged'], mergedTrashed: false, keptPhone: true },
        { undo: 'invalid_input', upsert: 'updated kept', skipped: [], holders: ['kept'], inLeiden: ['kept'], mergedTrashed: true, keptPhone: true },
      ],
      deadlocks: 0,
      offSerial: [],
    });
  }, SLOW);

  it('an undo of a move to the trash against an upsert of the email the trashed Contact holds: no deadlock, one holder, and either Ada comes back and the upsert updates her, or the upsert adds Bea and the undo is refused', async () => {
    type S = { id: string; address: string; entryId: string };
    const r = await raceOver<S>({
      names: ['activity-log.undo', 'contacts.upsert'],
      setup: async () => {
        const address = mail('ada');
        const id = await staffAdds({ firstName: 'Ada', email: address });
        ok(await admin().call('contacts.delete', { id }), 'moving her to the trash');
        return { id, address, entryId: await entryAbout('contacts.delete', id) };
      },
      calls: (s) => [() => admin().call('activity-log.undo', { entryId: s.entryId }), () => admin().call('contacts.upsert', { email: s.address, firstName: 'Bea' })],
      watched: (s) => s.id,
      outcome: async (s, undo, upsert) => {
        const role = rolesOf({ [s.id]: 'Ada' });
        return { undo: undoAnswer(undo), ...upsertAnswer(upsert, role), holders: (await holdersOf(s.address)).map(role), adaTrashed: (await contactOf(s.id)).trashed };
      },
    });
    console.log(`CONTACTS-LOCK-ORDER undo of a delete vs upsert ${JSON.stringify(r)}`);
    expect(judged(r)).toEqual({
      serial: [
        { undo: 'ok conflicts 0', upsert: 'updated Ada', skipped: [], holders: ['Ada'], adaTrashed: false },
        { undo: 'invalid_input', upsert: 'created new', skipped: [], holders: ['new'], adaTrashed: true },
      ],
      deadlocks: 0,
      offSerial: [],
    });
  }, SLOW);

  it('a restore of a trashed Contact against an upsert of the email she holds: no deadlock, one holder, and either Ada comes back and the upsert updates her, or the upsert adds Bea and the restore is refused', async () => {
    type S = { id: string; address: string };
    const r = await raceOver<S>({
      names: ['contacts.restore', 'contacts.upsert'],
      setup: async () => {
        const address = mail('ada');
        const id = await staffAdds({ firstName: 'Ada', email: address });
        ok(await admin().call('contacts.delete', { id }), 'moving her to the trash');
        return { id, address };
      },
      calls: (s) => [() => admin().call('contacts.restore', { id: s.id }), () => admin().call('contacts.upsert', { email: s.address, firstName: 'Bea' })],
      watched: (s) => s.id,
      outcome: async (s, restore, upsert) => {
        const role = rolesOf({ [s.id]: 'Ada' });
        return { restore: code(restore), ...upsertAnswer(upsert, role), holders: (await holdersOf(s.address)).map(role), adaTrashed: (await contactOf(s.id)).trashed };
      },
    });
    console.log(`CONTACTS-LOCK-ORDER restore vs upsert ${JSON.stringify(r)}`);
    expect(judged(r)).toEqual({
      serial: [
        { restore: 'ok', upsert: 'updated Ada', skipped: [], holders: ['Ada'], adaTrashed: false },
        { restore: 'invalid_input', upsert: 'created new', skipped: [], holders: ['new'], adaTrashed: true },
      ],
      deadlocks: 0,
      offSerial: [],
    });
  }, SLOW);

  it("regression: an add-update import updating Ada by her phone against a staff edit adding an email to her: no deadlock, both go, and she has the import's first name and the edit's email, hers alone", async () => {
    type S = { id: string; phone: string; address: string };
    const r = await raceOver<S>({
      names: ['contacts.update', 'contacts.import.start'],
      setup: async () => {
        const phone = tel();
        return { id: await staffAdds({ firstName: 'Ada', phone }), phone, address: mail('ada') };
      },
      calls: (s) => [
        () => admin().call('contacts.update', { id: s.id, email: s.address }),
        () =>
          admin().call('contacts.import.start', {
            fileName: 'patients.csv',
            contentBase64: b64(`first,phone\nImogen,${s.phone}\n`),
            mapping: { first: 'firstName', phone: 'phone' },
            mode: 'add-update',
            tags: [],
          }),
      ],
      watched: (s) => s.id,
      outcome: async (s, edit, imported) => {
        const role = rolesOf({ [s.id]: 'Ada' });
        const counts = imported.ok ? (imported.data as { added: number; updated: number; rejected: number }) : null;
        const ada = await contactOf(s.id);
        return {
          edit: code(edit),
          imported: counts === null ? code(imported) : `ok added ${counts.added} updated ${counts.updated} rejected ${counts.rejected}`,
          holders: (await holdersOf(s.address)).map(role),
          ada: { names: ada.names, email: ada.emails.includes(s.address), phone: ada.phones.includes(s.phone) },
        };
      },
    });
    console.log(`CONTACTS-LOCK-ORDER import vs edit ${JSON.stringify(r)}`);
    const both = { edit: 'ok', imported: 'ok added 0 updated 1 rejected 0', holders: ['Ada'], ada: { names: 'Imogen', email: true, phone: true } };
    expect(judged(r)).toEqual({ serial: [both, both], deadlocks: 0, offSerial: [] });
  }, SLOW);
});

async function rowLocksOf(pid: number): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ t: string }>(
    `SELECT DISTINCT c.relname AS t FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE l.pid = $1 AND l.locktype = 'relation' AND l.granted AND l.mode IN ('RowShareLock', 'RowExclusiveLock') AND c.relkind IN ('r', 'p') ORDER BY 1`,
    [pid],
  );
  return rows.map((r) => r.t);
}

interface Watched {
  waited: boolean;
  on: string;
  holding: string[];
}

async function watch(blocker: number, done: () => boolean, ms = 8_000): Promise<Watched> {
  for (const until = Date.now() + ms; Date.now() < until && !done(); ) {
    const { rows } = await h.pools.admin.query<{ pid: number; on: string }>(
      `SELECT w.pid, l.locktype || ' ' || l.mode AS on FROM pg_stat_activity w JOIN pg_locks l ON l.pid = w.pid AND NOT l.granted
        WHERE w.datname = current_database() AND w.wait_event_type = 'Lock' AND $1 = ANY (pg_blocking_pids(w.pid)) LIMIT 1`,
      [blocker],
    );
    const w = rows[0];
    if (w) {
      await pause(200);
      return { waited: true, on: w.on, holding: await rowLocksOf(w.pid) };
    }
    await pause(10);
  }
  return { waited: false, on: '', holding: [] };
}

const RECORD_ROWS = ['records', 'contacts', 'contact_values'];
const recordRows = (w: Watched) => w.holding.filter((t) => RECORD_ROWS.includes(t));

async function whileValuesHeld<T>(locks: (client: PoolClient) => Promise<void>, parked: (holder: number) => Promise<T>): Promise<T> {
  await h.engine?.settle();
  const client = await h.pools.admin.connect();
  try {
    await client.query('BEGIN');
    await locks(client);
    const holder = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
    return await parked(holder);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

describe('a staff edit waiting on a value lock, duplicates not allowed', () => {
  it("regression: another call holds the email's value lock (as an upsert of it does): a staff edit adding it to Ada waits on that lock holding no Record row, then goes, and the email is hers alone", async () => {
    const rounds: unknown[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const id = await staffAdds({ firstName: 'Ada', phone: tel() });
      const address = mail('ada');
      let edit: Outcome | null = null;
      const watched = await whileValuesHeld(
        async (client) => {
          await client.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('contact-values:' || $1, 0))`, [sub]);
          await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('contact-value:' || $1 || ':' || $2, 0))`, [sub, `email:${address}`]);
        },
        async (holder) => {
          const editing = admin().call('contacts.update', { id, email: address }).then((o) => (edit = o));
          const w = await watch(holder, () => edit !== null);
          const wentWhileHeld = edit !== null;
          return { w, wentWhileHeld, editing };
        },
      );
      await watched.editing;
      rounds.push({ edit: said(edit), wentWhileHeld: watched.wentWhileHeld, waited: watched.w.waited, on: watched.w.on, holding: watched.w.holding, recordRows: recordRows(watched.w), holders: (await holdersOf(address)).map(rolesOf({ [id]: 'Ada' })) });
    }
    console.log(`CONTACTS-LOCK-ORDER edit waits on a value ${JSON.stringify(rounds)}`);
    const without = (r: unknown) => Object.fromEntries(Object.entries(r as Record<string, unknown>).filter(([k]) => k !== 'holding'));
    expect(rounds.map(without)).toEqual(rounds.map(() => ({ edit: 'ok', wentWhileHeld: false, waited: true, on: 'advisory ExclusiveLock', recordRows: [], holders: ['Ada'] })));
  }, SLOW);

  it("regression: another call holds every value of the Sub-account (an import's lock): a staff edit resending Ada's own email goes at once and its city lands; one adding a new email waits on that lock holding no Record row, then goes", async () => {
    const rounds: unknown[] = [];
    for (let round = 0; round < PARKED_ROUNDS; round++) {
      const own = mail('ada');
      const id = await staffAdds({ firstName: 'Ada', email: own, phone: tel() });
      const fresh = mail('ada-work');
      let resend: Outcome | null = null;
      let adding: Outcome | null = null;
      const held = await whileValuesHeld(
        async (client) => {
          await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('contact-values:' || $1, 0))`, [sub]);
        },
        async (holder) => {
          const resending = admin().call('contacts.update', { id, email: own, city: 'Leiden' }).then((o) => (resend = o));
          const wentWhileHeld = await Promise.race([resending.then(() => true), pause(4_000).then(() => false)]);
          const cityWhileHeld = (await contactOf(id)).city;
          const addingCall = admin().call('contacts.update', { id, emails: [{ value: own, primary: true }, { value: fresh }] }).then((o) => (adding = o));
          const w = await watch(holder, () => adding !== null);
          return { wentWhileHeld, cityWhileHeld, w, calls: Promise.all([resending, addingCall]) };
        },
      );
      await held.calls;
      const ada = await contactOf(id);
      rounds.push({
        resend: said(resend),
        wentWhileHeld: held.wentWhileHeld,
        cityWhileHeld: held.cityWhileHeld,
        adding: said(adding),
        waited: held.w.waited,
        on: held.w.on,
        holding: held.w.holding,
        recordRows: recordRows(held.w),
        after: { city: ada.city, emails: ada.emails.length, holders: (await holdersOf(fresh)).map(rolesOf({ [id]: 'Ada' })) },
      });
    }
    console.log(`CONTACTS-LOCK-ORDER all values held ${JSON.stringify(rounds)}`);
    const without = (r: unknown) => Object.fromEntries(Object.entries(r as Record<string, unknown>).filter(([k]) => k !== 'holding'));
    expect(rounds.map(without)).toEqual(
      rounds.map(() => ({ resend: 'ok', wentWhileHeld: true, cityWhileHeld: 'Leiden', adding: 'ok', waited: true, on: 'advisory ShareLock', recordRows: [], after: { city: 'Leiden', emails: 2, holders: ['Ada'] } })),
    );
  }, SLOW);
});
