// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { newId, type TenantContext } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { holdWrite, type HeldWrite } from '../src/hold.ts';
import { bootConversations, code, connectNumber, ok, phone, rest, said } from './attack-conversations.ts';

const LONG = 8 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const SETTLE_MS = 10_000;
const OWNER = 'Owner of Harbor';
const ADMIN = 'Acme Admin';

const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

let h: Harness;
beforeAll(async () => {
  h = await bootConversations();
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`HOLDS-RACES ${JSON.stringify(tally)}`);
  await h?.close();
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Send = () => Promise<Outcome>;
const as = (who: string): Driver => rest(h, who);
const send = (who: string, tool: string, input: Record<string, unknown>): Send => () => as(who).call(tool, input);
type Operation = Extract<Outcome, { ok: true }>['operation'];

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
  ['Omar', 'Haddad'],
  ['Ingrid', 'Larsen'],
];
let met = 0;

interface Patient {
  id: string;
  email: string;
  phone: string;
}

async function patient(): Promise<Patient> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const number = phone();
  const made = ok<{ id: string }>(await as(OWNER).call('contacts.create', { firstName, lastName, email, phone: number }), `adding ${firstName} ${lastName}`);
  return { id: made.id, email, phone: number };
}

async function patients(n: number): Promise<Patient[]> {
  const out: Patient[] = [];
  for (let i = 0; i < n; i++) out.push(await patient());
  return out;
}

const merge = (keepId: string, mergeId: string): Send => send(OWNER, 'contacts.merge.apply', { keepId, mergeId });
const trash = (id: string): Send => send(OWNER, 'contacts.delete', { id });
const erase = (id: string): Send => send(OWNER, 'contacts.erase', { id });
const away = (how: 'trash' | 'erase', id: string): Send => (how === 'trash' ? trash(id) : erase(id));

async function asOutcome(result: ReturnType<Harness['runtime']['run']>): Promise<Outcome> {
  const r = await result;
  return r.ok ? { ok: true, data: r.data, operation: (r as { operation?: Operation }).operation ?? null } : { ok: false, status: 400, error: r.error };
}

async function untilAnswered(once: () => Promise<Outcome>): Promise<Outcome> {
  let out = await once();
  for (let i = 0; i < 5 && !out.ok && out.error.code === 'operation_in_progress'; i++) {
    tally.gaveWay += 1;
    await pause(300);
    out = await once();
  }
  return out;
}

const members = new Map<string, Driver>();
function memberOf(contactId: string): Driver {
  let d = members.get(contactId);
  if (!d) {
    d = h.member('Acme', contactId).driver('internal');
    members.set(contactId, d);
  }
  return d;
}

const byMember =
  (contactId: string, tool: string, input: Record<string, unknown>): Send =>
  () => {
    const operationId = randomUUID();
    return untilAnswered(() => memberOf(contactId).call(tool, input, { operationId }));
  };

async function burst(sends: readonly Send[], after: readonly number[] = []): Promise<Outcome[]> {
  tally.calls += sends.length;
  const out = await Promise.all(sends.map((s, i) => ((after[i] ?? 0) > 0 ? pause(after[i] ?? 0).then(s) : s())));
  for (const o of out) {
    expect(code(o), said(o)).not.toBe('internal');
    expect(code(o), `a caller is told to try again: ${said(o)}`).not.toBe('operation_in_progress');
    if (!o.ok) tally.refused[o.error.code] = (tally.refused[o.error.code] ?? 0) + 1;
  }
  return out;
}

const OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 12],
  [12, 0],
  [0, 4],
  [4, 0],
  [0, 25],
];
const offsets = (round: number): readonly number[] => OFFSETS[round % OFFSETS.length] ?? [0, 0];

async function lockWaits(): Promise<number> {
  return Number(
    (
      await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`,
      )
    ).rows[0]?.n ?? 0,
  );
}

async function reach(count: () => Promise<number>, n: number, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await count()) >= n) return true;
    await pause(20);
  }
  return false;
}

async function deadlocks(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? 0);
}

async function deadlocksSince(before: number): Promise<number> {
  const until = Date.now() + SETTLE_MS;
  let now = await deadlocks();
  while (now === before && Date.now() < until) {
    await pause(250);
    now = await deadlocks();
  }
  return now - before;
}

interface Met {
  first: Outcome;
  second: Outcome;
  waited: boolean;
}

async function parked(at: { table: string; match: Record<string, unknown> }, first: Send, second: Send, patience = 8_000): Promise<Met> {
  const held = await holdWrite(h, at.table, at.match);
  let one: Promise<Outcome>;
  let two: Promise<Outcome>;
  let waited = false;
  try {
    one = first();
    await held.reached('the first call');
    const answered = { yet: false };
    two = second();
    const done = () => {
      answered.yet = true;
    };
    void two.then(done, done);
    const until = Date.now() + patience;
    while (!answered.yet && Date.now() < until) {
      if ((await lockWaits()) > 0) {
        waited = !answered.yet;
        break;
      }
      await pause(20);
    }
  } finally {
    await held.release();
  }
  tally.calls += 2;
  const out = { first: await one, second: await two, waited };
  for (const o of [out.first, out.second]) expect(code(o), said(o)).not.toBe('internal');
  return out;
}

async function adminClient(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-holds-races' });
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

async function queuedOnContact(contactId: string, first: Send, second: Send): Promise<Met> {
  const admin = await adminClient();
  let one: Promise<Outcome>;
  let two: Promise<Outcome>;
  let waited: boolean;
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT id FROM records WHERE id = $1 FOR NO KEY UPDATE', [contactId]);
    const base = await lockWaits();
    one = first();
    const firstWaits = await reach(lockWaits, base + 1);
    two = second();
    waited = firstWaits && (await reach(lockWaits, base + 2));
  } finally {
    await admin.query('COMMIT').catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  tally.calls += 2;
  const out = { first: await one, second: await two, waited };
  for (const o of [out.first, out.second]) expect(code(o), said(o)).not.toBe('internal');
  return out;
}

const HOLD_LOCK_CLASS = 70420;

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 20_000): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > end) return null;
    await pause(25);
  }
}

async function parkedPids(): Promise<number[]> {
  const { rows } = await h.pools.admin.query<{ pid: number }>(
    `SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND l.locktype = 'advisory' AND l.classid = $1 AND l.objsubid = 2 AND NOT l.granted`,
    [HOLD_LOCK_CLASS],
  );
  return rows.map((r) => r.pid);
}

async function parkedPid(ms = 20_000): Promise<number | null> {
  return (await waitFor(parkedPids, (pids) => pids.length === 1, ms))?.[0] ?? null;
}

async function blockedBy(pid: number): Promise<number[]> {
  const { rows } = await h.pools.admin.query<{ pid: number }>('SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY (pg_blocking_pids(pid))', [pid]);
  return rows.map((r) => r.pid);
}

async function keepsWaiting(pid: number | null, n: number, ms = 10_000): Promise<boolean> {
  return pid !== null && (await waitFor(() => blockedBy(pid), (pids) => pids.length >= n, ms)) !== null;
}

function inFlight(call: Promise<Outcome>): { call: Promise<Outcome>; answered: () => boolean } {
  let done = false;
  const mark = () => {
    done = true;
  };
  void call.then(mark, mark);
  return { call, answered: () => done };
}

async function trashed(id: string): Promise<boolean> {
  return (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0]?.deleted_at != null;
}

async function count(sql: string, args: unknown[]): Promise<number> {
  return (await h.pools.admin.query<{ n: number }>(sql, args)).rows[0]?.n ?? 0;
}

const acmeSystem = (id: string): TenantContext => {
  const acme = h.world.subAccount('Acme');
  return { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'system', id }, permissionVersion: 1 };
};

let reviewsReady = false;
async function readyToAsk(): Promise<void> {
  if (reviewsReady) return;
  await connectNumber(h, 'Acme');
  const made = h.fakes.marketing.reviews.profile({ reviews: [] });
  ok(await as(ADMIN).call('review-sources.connect', { site: 'fake-reviews', code: made.code }), 'connecting the practice’s review site');
  ok(await as(ADMIN).call('review-requests.settings.update', { sms: { enabled: true, repeat: { every: 1, unit: 'days' }, maxRetries: 3 } }), 'review requests by text, repeated daily');
  reviewsReady = true;
}

async function asked(p: Patient): Promise<string> {
  await readyToAsk();
  ok(await as(ADMIN).call('consent.record', { contactId: p.id, destination: { phone: p.phone }, channel: 'sms', purpose: 'marketing', source: 'attack', wording: 'Yes, text me about my visits.' }), 'recording consent to texts');
  const out = ok<{ status: string; statusDetail: string | null; request: { id: string } | null }>(await as(ADMIN).call('review-requests.send', { contactId: p.id, channel: 'sms' }), 'asking for a review');
  if (out.status !== 'sent' || !out.request) throw new Error(`the review request was not sent: ${out.status} ${out.statusDetail ?? ''}`);
  return out.request.id;
}

const dueAt = new Map<string, string>();

async function dueNow(requestId: string): Promise<string> {
  const eventId = newId();
  dueAt.set(eventId, new Date().toISOString());
  const { rows } = await h.pools.admin.query<{ event_id: string }>(
    "UPDATE engine.scheduled_event SET event_id = $2, run_at = now() - interval '1 second' WHERE key = $1 RETURNING event_id::text",
    [`review-requests.repeat:${requestId}`, eventId],
  );
  if (rows.length !== 1) throw new Error(`no reminder planned for request ${requestId}`);
  return eventId;
}

function repeatOnce(requestId: string, eventId: string, operationId: string): Promise<Outcome> {
  tally.calls += 1;
  return asOutcome(
    h.runtime.run(
      'review-requests.repeat',
      { eventId, type: 'review-requests.repeat-due', recordKind: null, recordId: null, data: { requestId }, activityId: null, occurredAt: dueAt.get(eventId) ?? new Date(0).toISOString() },
      { tenant: acmeSystem('review-requests.repeat'), surface: 'workflow', operationId },
    ),
  );
}

const repeat =
  (requestId: string, eventId: string): Send =>
  () => {
    const operationId = randomUUID();
    return untilAnswered(() => repeatOnce(requestId, eventId, operationId));
  };

interface RequestRow {
  contactId: string;
  repeats: number;
}

async function requestRow(id: string): Promise<RequestRow> {
  const row = (await h.pools.admin.query<{ contact_id: string; repeats: number }>('SELECT contact_id, repeats FROM review_requests WHERE id = $1', [id])).rows[0];
  if (!row) throw new Error(`no request ${id}`);
  return { contactId: row.contact_id, repeats: Number(row.repeats) };
}

const messagesOf = (ids: readonly string[]) => count('SELECT count(*)::int AS n FROM messages WHERE contact_id = ANY ($1::uuid[])', [[...ids]]);
const requestsOn = (id: string) => count('SELECT count(*)::int AS n FROM review_requests WHERE contact_id = $1', [id]);
const statusOf = (o: Outcome): string => (o.ok ? String((o.data as { status?: string }).status) : code(o));

describe('review-requests.repeat against a merge, a move to the trash or an erasure of the request’s Contact', () => {
  it('with no race: the reminder goes once (sent), the request counts one repeat, and the same due event handed again sends nothing more (the check every round reads against)', async () => {
    const p = await patient();
    const id = await asked(p);
    const eventId = await dueNow(id);
    const before = await messagesOf([p.id]);
    const first = await repeat(id, eventId)();
    const again = await repeat(id, eventId)();
    expect({ first: statusOf(first), again: statusOf(again), repeats: (await requestRow(id)).repeats, messages: (await messagesOf([p.id])) - before }, `${said(first)} / ${said(again)}`).toEqual({
      first: 'sent',
      again: 'stopped',
      repeats: 1,
      messages: 1,
    });
  }, LONG);

  it('fired at once with a merge, over rounds (the request’s Contact merged away, then another merged into it): the merge applies; the reminder goes once, to the kept Contact, with the request on it; nothing names the merged-away Contact; no deadlock broken', async () => {
    const before = await deadlocks();
    for (let round = 0; round < 4; round++) {
      const p = await patient();
      const other = await patient();
      const id = await asked(p);
      const eventId = await dueNow(id);
      const [keep, gone] = round % 2 === 0 ? [other, p] : [p, other];
      const held = await messagesOf([p.id, other.id]);
      const [a = 0, b = 0] = offsets(round);
      const [merged, repeated] = (await burst([merge(keep.id, gone.id), repeat(id, eventId)], [a, b])) as [Outcome, Outcome];
      expect(
        { round, merged: code(merged), repeated: statusOf(repeated), request: await requestRow(id), messages: (await messagesOf([keep.id])) - held, onMerged: { requests: await requestsOn(gone.id), messages: await messagesOf([gone.id]) } },
        `${said(merged)} / ${said(repeated)}`,
      ).toEqual({ round, merged: 'ok', repeated: 'sent', request: { contactId: keep.id, repeats: 1 }, messages: 1, onMerged: { requests: 0, messages: 0 } });
    }
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('fired at once with a move to the trash or an erasure, over rounds: it applies; the reminder ends as it does with no race in one order or the other, never sent twice; no deadlock broken', async () => {
    const baseline: Record<string, { status: string; messages: number; repeats: number }[]> = {};
    for (const how of ['trash', 'erase'] as const) {
      const shapes: { status: string; messages: number; repeats: number }[] = [];
      for (const repeatFirst of [true, false]) {
        const p = await patient();
        const id = await asked(p);
        const eventId = await dueNow(id);
        const held = await messagesOf([p.id]);
        let out: Outcome;
        if (repeatFirst) {
          out = await repeat(id, eventId)();
          ok(await away(how, p.id)(), `then the ${how}`);
        } else {
          ok(await away(how, p.id)(), `the ${how} first`);
          out = await repeat(id, eventId)();
        }
        expect(code(out), said(out)).toBe('ok');
        shapes.push({ status: statusOf(out), messages: (await messagesOf([p.id])) - held, repeats: (await requestRow(id)).repeats });
      }
      baseline[how] = shapes;
    }
    tally.natural['reminder and trash or erasure with no race'] = JSON.stringify(baseline);
    const before = await deadlocks();
    for (let round = 0; round < 4; round++) {
      for (const how of ['trash', 'erase'] as const) {
        const p = await patient();
        const id = await asked(p);
        const eventId = await dueNow(id);
        const held = await messagesOf([p.id]);
        const [a = 0, b = 0] = offsets(round);
        const [gone, repeated] = (await burst([away(how, p.id), repeat(id, eventId)], [a, b])) as [Outcome, Outcome];
        expect(code(gone), said(gone)).toBe('ok');
        const shape = { status: statusOf(repeated), messages: (await messagesOf([p.id])) - held, repeats: (await requestRow(id)).repeats };
        expect({ round, how, shape: (baseline[how] ?? []).some((s) => JSON.stringify(s) === JSON.stringify(shape)) ? 'as with no race' : shape }).toEqual({ round, how, shape: 'as with no race' });
      }
    }
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven: a merge or a trash move queued on the request’s Contact and the reminder queued behind it: answered at once; after the merge it goes to the kept Contact, after the trash it sends nothing; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    {
      const keep = await patient();
      const p = await patient();
      const id = await asked(p);
      const eventId = await dueNow(id);
      const held = await messagesOf([keep.id, p.id]);
      const met = await queuedOnContact(p.id, merge(keep.id, p.id), () => repeatOnce(id, eventId, randomUUID()));
      out['merge'] = { waited: met.waited, merged: code(met.first), repeated: statusOf(met.second), request: await requestRow(id), messages: (await messagesOf([keep.id])) - held, onMerged: await messagesOf([p.id]) };
    }
    {
      const p = await patient();
      const id = await asked(p);
      const eventId = await dueNow(id);
      const sent = h.fakes.sms.sent.length;
      const met = await queuedOnContact(p.id, trash(p.id), () => repeatOnce(id, eventId, randomUUID()));
      out['trash'] = { waited: met.waited, trashed: code(met.first), repeated: code(met.second), texts: h.fakes.sms.sent.slice(sent).filter((m) => m.to === p.phone).length };
      tally.natural['reminder queued behind a trash move'] = said(met.second).slice(0, 200);
    }
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({
      merge: { waited: true, merged: 'ok', repeated: 'sent', request: { contactId: expect.any(String) as string, repeats: 1 }, messages: 1, onMerged: 0 },
      trash: { waited: true, trashed: 'ok', repeated: 'ok', texts: 0 },
      deadlocks: 0,
    });
  }, LONG);

  it('driven: the reminder parked at its message, holding the Contact and the request: a merge, trash move or erasure waits for it; the reminder goes once; the merge then moves the request and the message to the kept Contact; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    for (const gone of ['merge', 'trash', 'erase'] as const) {
      const keep = await patient();
      const p = await patient();
      const id = await asked(p);
      const eventId = await dueNow(id);
      const held = await messagesOf([keep.id, p.id]);
      const other = gone === 'merge' ? merge(keep.id, p.id) : away(gone, p.id);
      const met = await parked({ table: 'messages', match: { contact_id: p.id } }, repeat(id, eventId), other);
      const on = gone === 'merge' ? keep.id : p.id;
      out[gone] = { waited: met.waited, repeated: statusOf(met.first), other: code(met.second), request: (await requestRow(id)).contactId === on, messages: (await messagesOf([keep.id, p.id])) - held };
    }
    const done = { waited: true, repeated: 'sent', other: 'ok', request: true, messages: 1 };
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({ merge: done, trash: done, erase: done, deadlocks: 0 });
  }, LONG);

  it('driven run by run: a reminder whose request four merges in a chain move while it waits gives way after four moved runs (operation_in_progress), sending nothing; handed again under the same operation id it goes once, to the last kept Contact, and a third time answers the same; no deadlock broken', async () => {
    const made = await patients(5);
    const chain = made.map((p) => p.id).sort().reverse();
    const at = (i: number): string => chain[i] ?? '';
    const first = made.find((p) => p.id === at(0)) ?? made[0];
    if (first === undefined) throw new Error('no patients made');
    const id = await asked(first);
    const eventId = await dueNow(id);
    ok(await as(ADMIN).call('records.notes.create', { recordIds: [first.id], body: `Asked about whitening (${TAG}).` }), 'a note on the patient');
    const holds: HeldWrite[] = [];
    for (const contact of chain.slice(1)) holds.push(await holdWrite(h, 'record_note_records', { record_id: contact }));
    const held = await messagesOf(chain);
    const before = await deadlocks();
    const operationId = randomUUID();
    const merges: Promise<Outcome>[] = [];
    const waited: boolean[] = [];
    let called: ReturnType<typeof inFlight>;
    try {
      merges.push(merge(at(1), at(0))());
      await holds[0]?.reached('the first merge');
      const firstPid = await parkedPid();
      called = inFlight(repeatOnce(id, eventId, operationId));
      await keepsWaiting(firstPid, 1);
      const base = await lockWaits();
      for (let i = 2; i <= 4; i++) {
        merges.push(merge(at(i), at(i - 1))());
        await reach(lockWaits, base + i - 1);
      }
      for (let i = 1; i <= 4; i++) {
        const pid = i === 1 ? firstPid : await parkedPid();
        const seen = !called.answered() && (await keepsWaiting(pid, i < 4 ? 2 : 1));
        waited.push(seen && !called.answered());
        await holds[i - 1]?.release();
        if (i < 4) await holds[i]?.reached(`merge ${i + 1}`);
      }
    } finally {
      for (const hold of holds) await hold.release();
    }
    const answer = await called.call;
    tally.calls += merges.length;
    const mergesDone = (await Promise.all(merges)).map(code);
    const afterGiveWay = { messages: (await messagesOf(chain)) - held, repeats: (await requestRow(id)).repeats };
    const again = await repeatOnce(id, eventId, operationId);
    const third = await repeatOnce(id, eventId, operationId);
    const broken = await deadlocksSince(before);
    tally.natural['reminder ladder of 4'] = JSON.stringify({ waited, answer: said(answer).slice(0, 200), again: said(again).slice(0, 120), deadlocks: broken });
    expect(
      {
        waited,
        answer: code(answer),
        busy: /being merged/.test(answer.ok ? '' : answer.error.message),
        merges: mergesDone,
        afterGiveWay,
        again: statusOf(again),
        request: await requestRow(id),
        messages: (await messagesOf([at(4)])) - held,
        third: { status: statusOf(third), replayed: third.ok ? third.operation?.replayed : null },
        deadlocks: broken,
      },
      `${said(answer)} / ${said(again)} / ${said(third)}`,
    ).toEqual({
      waited: [true, true, true, true],
      answer: 'operation_in_progress',
      busy: true,
      merges: ['ok', 'ok', 'ok', 'ok'],
      afterGiveWay: { messages: 0, repeats: 0 },
      again: 'sent',
      request: { contactId: at(4), repeats: 1 },
      messages: 1,
      third: { status: 'sent', replayed: true },
      deadlocks: 0,
    });
  }, LONG);
});

let portalReady = false;
let aftercare = '';
let template = '';
let badge = '';
let community = '';
async function openPortal(): Promise<void> {
  if (portalReady) return;
  ok(await as(ADMIN).call('memberships.portal.update', { enabled: true, parts: { courses: true, communities: true, files: true } }), 'opening the patient portal');
  ok(await as(ADMIN).call('memberships.portal.publish', {}), 'publishing the patient portal');
  const course = ok<{ id: string }>(
    await as(ADMIN).call('memberships.courses.create', { name: `Brushing at home ${TAG}`, modules: [{ name: 'Start here', lessons: [{ name: 'Two minutes twice a day', kind: 'text', body: 'How to brush well.' }] }] }),
    'the aftercare course',
  ).id;
  ok(await as(ADMIN).call('memberships.courses.publish', { id: course }), 'publishing the course');
  aftercare = ok<{ id: string }>(await as(ADMIN).call('memberships.offers.create', { name: `Aftercare ${TAG}`, items: [{ kind: 'course', id: course }] }), 'the aftercare Offer').id;
  ok(await as(ADMIN).call('memberships.offers.publish', { id: aftercare }), 'publishing the Offer');
  template = ok<{ id: string }>(
    await as(ADMIN).call('memberships.certificates.templates.update', { name: `Aftercare graduate ${TAG}`, title: 'Aftercare graduate', body: 'This certifies that {{ contact.first_name }} finished the aftercare course.' }),
    'the certificate template',
  ).id;
  badge = ok<{ id: string }>(await as(ADMIN).call('memberships.badges.create', { name: `Bright smile ${TAG}` }), 'the badge').id;
  community = ok<{ id: string }>(await as(ADMIN).call('memberships.communities.create', { name: `Patients' corner ${TAG}`, joinPolicy: 'open' }), 'the patients’ group').id;
  portalReady = true;
}

async function member(): Promise<Patient> {
  await openPortal();
  const p = await patient();
  ok(await as(ADMIN).call('memberships.members.invite', { contactIds: [p.id] }), 'inviting the patient to the portal');
  return p;
}

async function grouped(): Promise<Patient> {
  const p = await member();
  ok(await memberOf(p.id).call('memberships.communities.join', { id: community }), 'joining the patients’ group');
  return p;
}

async function xray(p: Patient): Promise<string> {
  return ok<{ id: string }>(await as(ADMIN).call('records.files.upload', { recordId: p.id, name: `xray-${TAG}-${met}.pdf`, contentType: 'application/pdf', contentBase64: 'JVBERi0xLjQK' }), 'uploading the X-ray').id;
}

let channels = 0;

interface Ready {
  target: Patient;
  write: Send;
  at: { table: string; match: Record<string, unknown> };
  rows: () => Promise<number>;
}

interface Case {
  name: string;
  memberFirst: boolean;
  ready: () => Promise<Ready>;
}

const entitlementsOn = (id: string, ended: boolean) =>
  count(`SELECT count(*)::int AS n FROM membership_entitlements WHERE contact_id = $1 AND offer_id = $2 AND ended_at IS ${ended ? 'NOT ' : ''}NULL`, [id, aftercare]);
const channelsNaming = (id: string, channelId?: string) =>
  count(`SELECT count(*)::int AS n FROM membership_objects WHERE kind = 'channel' AND data -> 'memberIds' ? $1 ${channelId === undefined ? '' : 'AND id = $2'}`, channelId === undefined ? [id] : [id, channelId]);

const HELD: readonly Case[] = [
  {
    name: 'memberships.entitlements.grant',
    memberFirst: false,
    async ready() {
      await openPortal();
      const target = await patient();
      return {
        target,
        write: send(ADMIN, 'memberships.entitlements.grant', { offerId: aftercare, contactIds: [target.id] }),
        at: { table: 'membership_entitlements', match: { contact_id: target.id } },
        rows: () => entitlementsOn(target.id, false),
      };
    },
  },
  {
    name: 'memberships.entitlements.revoke',
    memberFirst: true,
    async ready() {
      await openPortal();
      const target = await patient();
      ok(await as(ADMIN).call('memberships.entitlements.grant', { offerId: aftercare, contactIds: [target.id] }), 'granting the Offer');
      return {
        target,
        write: send(ADMIN, 'memberships.entitlements.revoke', { offerId: aftercare, contactIds: [target.id] }),
        at: { table: 'membership_entitlements', match: { contact_id: target.id } },
        rows: () => entitlementsOn(target.id, true),
      };
    },
  },
  {
    name: 'memberships.certificates.issue',
    memberFirst: true,
    async ready() {
      const target = await member();
      return {
        target,
        write: send(ADMIN, 'memberships.certificates.issue', { templateId: template, contactIds: [target.id] }),
        at: { table: 'membership_certificates', match: { contact_id: target.id } },
        rows: () => count('SELECT count(*)::int AS n FROM membership_certificates WHERE contact_id = $1', [target.id]),
      };
    },
  },
  {
    name: 'memberships.badges.award',
    memberFirst: true,
    async ready() {
      const target = await member();
      return {
        target,
        write: send(ADMIN, 'memberships.badges.award', { badgeId: badge, contactIds: [target.id] }),
        at: { table: 'membership_badge_awards', match: { contact_id: target.id } },
        rows: () => count('SELECT count(*)::int AS n FROM membership_badge_awards WHERE contact_id = $1', [target.id]),
      };
    },
  },
  {
    name: 'memberships.channels.create',
    memberFirst: true,
    async ready() {
      const target = await member();
      const name = `Implant patients ${TAG} ${++channels}`;
      return {
        target,
        write: send(ADMIN, 'memberships.channels.create', { communityId: community, name, kind: 'private', memberIds: [target.id] }),
        at: { table: 'membership_objects', match: { kind: 'channel', name } },
        rows: () => channelsNaming(target.id),
      };
    },
  },
  {
    name: 'memberships.channels.update',
    memberFirst: true,
    async ready() {
      const target = await member();
      const channel = ok<{ id: string }>(await as(ADMIN).call('memberships.channels.create', { communityId: community, name: `Braces club ${TAG} ${++channels}`, kind: 'private' }), 'a private channel').id;
      return {
        target,
        write: send(ADMIN, 'memberships.channels.update', { id: channel, addMemberIds: [target.id] }),
        at: { table: 'membership_objects', match: { id: channel } },
        rows: () => channelsNaming(target.id, channel),
      };
    },
  },
  {
    name: 'memberships.portal.files.share',
    memberFirst: true,
    async ready() {
      const target = await member();
      const file = await xray(target);
      return {
        target,
        write: send(ADMIN, 'memberships.portal.files.share', { contactId: target.id, fileIds: [file] }),
        at: { table: 'membership_file_shares', match: { contact_id: target.id } },
        rows: () => count('SELECT count(*)::int AS n FROM membership_file_shares WHERE contact_id = $1 AND deleted_at IS NULL', [target.id]),
      };
    },
  },
  {
    name: 'memberships.portal.files.unshare',
    memberFirst: true,
    async ready() {
      const target = await member();
      const file = await xray(target);
      ok(await as(ADMIN).call('memberships.portal.files.share', { contactId: target.id, fileIds: [file] }), 'sharing the X-ray');
      return {
        target,
        write: send(ADMIN, 'memberships.portal.files.unshare', { contactId: target.id, fileIds: [file] }),
        at: { table: 'membership_file_shares', match: { contact_id: target.id } },
        rows: () => count('SELECT count(*)::int AS n FROM membership_file_shares WHERE contact_id = $1 AND deleted_at IS NOT NULL', [target.id]),
      };
    },
  },
  {
    name: 'memberships.dms.send (a Member’s own)',
    memberFirst: true,
    async ready() {
      const sender = await grouped();
      const target = await grouped();
      return {
        target,
        write: byMember(sender.id, 'memberships.dms.send', { toContactId: target.id, body: 'Did your crown feel tight at first too?' }),
        at: { table: 'membership_dms', match: { to_contact_id: target.id } },
        rows: () => count('SELECT count(*)::int AS n FROM membership_dms WHERE to_contact_id = $1', [target.id]),
      };
    },
  },
  {
    name: 'memberships.reports.create (a Member’s own, of a Member)',
    memberFirst: true,
    async ready() {
      const reporter = await grouped();
      const target = await grouped();
      return {
        target,
        write: byMember(reporter.id, 'memberships.reports.create', { contactId: target.id, reason: 'spam' }),
        at: { table: 'membership_reports', match: { target_id: target.id } },
        rows: () => count('SELECT count(*)::int AS n FROM membership_reports WHERE target_id = $1', [target.id]),
      };
    },
  },
  {
    name: 'memberships.blocks.create (a Member’s own)',
    memberFirst: true,
    async ready() {
      const blocker = await grouped();
      const target = await grouped();
      return {
        target,
        write: byMember(blocker.id, 'memberships.blocks.create', { contactId: target.id }),
        at: { table: 'membership_blocks', match: { blocked_id: target.id } },
        rows: () => count('SELECT count(*)::int AS n FROM membership_blocks WHERE blocked_id = $1', [target.id]),
      };
    },
  },
];

const UNHELD: readonly Case[] = [
  {
    name: 'memberships.points.adjust',
    memberFirst: true,
    async ready() {
      const target = await member();
      return {
        target,
        write: send(ADMIN, 'memberships.points.adjust', { contactId: target.id, points: 50, note: 'Came to every check-up this year' }),
        at: { table: 'membership_points', match: { contact_id: target.id } },
        rows: () => count('SELECT count(*)::int AS n FROM membership_points WHERE contact_id = $1', [target.id]),
      };
    },
  },
  {
    name: 'memberships.bans.create',
    memberFirst: true,
    async ready() {
      const target = await grouped();
      return {
        target,
        write: send(ADMIN, 'memberships.bans.create', { communityId: community, contactId: target.id }),
        at: { table: 'membership_group_members', match: { contact_id: target.id } },
        rows: () => count("SELECT count(*)::int AS n FROM membership_group_members WHERE contact_id = $1 AND status = 'banned'", [target.id]),
      };
    },
  },
];

async function membershipsNaming(id: string): Promise<Record<string, number>> {
  const checks: [string, string][] = [
    ['members', 'SELECT count(*)::int AS n FROM membership_members WHERE contact_id = $1'],
    ['entitlements', 'SELECT count(*)::int AS n FROM membership_entitlements WHERE contact_id = $1'],
    ['certificates', 'SELECT count(*)::int AS n FROM membership_certificates WHERE contact_id = $1'],
    ['badges', 'SELECT count(*)::int AS n FROM membership_badge_awards WHERE contact_id = $1'],
    ['points', 'SELECT count(*)::int AS n FROM membership_points WHERE contact_id = $1'],
    ['groups', 'SELECT count(*)::int AS n FROM membership_group_members WHERE contact_id = $1'],
    ['shares', 'SELECT count(*)::int AS n FROM membership_file_shares WHERE contact_id = $1'],
    ['messages', 'SELECT count(*)::int AS n FROM membership_dms WHERE from_contact_id = $1 OR to_contact_id = $1'],
    ['reports', 'SELECT count(*)::int AS n FROM membership_reports WHERE reporter_id = $1 OR target_id = $1'],
    ['blocks', 'SELECT count(*)::int AS n FROM membership_blocks WHERE blocker_id = $1 OR blocked_id = $1'],
    ['channels', "SELECT count(*)::int AS n FROM membership_objects WHERE kind = 'channel' AND data -> 'memberIds' ? $1::text"],
  ];
  const out: Record<string, number> = {};
  for (const [name, sql] of checks) {
    const n = await count(sql, [id]);
    if (n > 0) out[name] = n;
  }
  return out;
}

describe('Memberships’ writes that keep a Contact’s id against a merge, a move to the trash or an erasure of the Contact', () => {
  it('with no race: each write lands and leaves its row on the Contact (the check every round reads against)', async () => {
    const out: Record<string, unknown> = {};
    for (const c of [...HELD, ...UNHELD]) {
      const r = await c.ready();
      const done = await r.write();
      out[c.name] = { code: code(done), rows: await r.rows() };
    }
    expect(out).toEqual(Object.fromEntries([...HELD, ...UNHELD].map((c) => [c.name, { code: 'ok', rows: 1 }])));
  }, LONG);

  it('fired at once with a move to the trash or an erasure, over rounds: it applies; each write lands or is refused (not_found) and leaves its row or none; no deadlock broken', async () => {
    const before = await deadlocks();
    const seen: Record<string, string[]> = {};
    for (let round = 0; round < 2; round++) {
      for (const how of ['trash', 'erase'] as const) {
        for (const c of [...HELD, ...UNHELD]) {
          const r = await c.ready();
          const [a = 0, b = 0] = offsets(round + (how === 'erase' ? 2 : 0));
          const [gone, wrote] = (await burst([away(how, r.target.id), r.write], [a, b])) as [Outcome, Outcome];
          (seen[c.name] ??= []).push(`${how}:${code(wrote)}`);
          expect({ round, how, write: c.name, gone: code(gone), wrote: ['ok', 'not_found'].includes(code(wrote)) ? 'ok or not_found' : said(wrote), rows: await r.rows() }).toEqual({
            round,
            how,
            write: c.name,
            gone: 'ok',
            wrote: 'ok or not_found',
            rows: wrote.ok ? 1 : 0,
          });
        }
      }
    }
    tally.natural['writes against trash and erasure'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('fired at once with a merge, over rounds (the Contact merged away, then another merged into it): a Member is never merged away (refused, the write lands); a grant meets the merge in one order or the other; merged into the Contact, both land; nothing names the merged-away Contact; no deadlock broken', async () => {
    const before = await deadlocks();
    const seen: Record<string, string[]> = {};
    for (let round = 0; round < 2; round++) {
      for (const c of [...HELD, ...UNHELD]) {
        const r = await c.ready();
        const other = await patient();
        const mergedAway = round === 0;
        const [keep, gone] = mergedAway ? [other, r.target] : [r.target, other];
        const [a = 0, b = 0] = offsets(round + 1);
        const [merged, wrote] = (await burst([merge(keep.id, gone.id), r.write], [a, b])) as [Outcome, Outcome];
        (seen[c.name] ??= []).push(`${code(merged)}/${code(wrote)}`);
        const pair = [code(merged), code(wrote)];
        const allowed = !mergedAway ? [['ok', 'ok']] : c.memberFirst ? [['invalid_input', 'ok']] : [['invalid_input', 'ok'], ['ok', 'not_found']];
        expect({ round, write: c.name, pair: allowed.some((p) => p[0] === pair[0] && p[1] === pair[1]) ? 'allowed' : pair, onMerged: merged.ok ? await membershipsNaming(gone.id) : {}, rows: await r.rows() }, `${said(merged)} / ${said(wrote)}`).toEqual({
          round,
          write: c.name,
          pair: 'allowed',
          onMerged: {},
          rows: wrote.ok ? 1 : 0,
        });
      }
    }
    tally.natural['writes against merges'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven: each write meeting a trash move or an erasure of its Contact under way waits for it, then is refused (not_found) with nothing written; a grant meeting a merge under way waits and is refused alike; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const c of HELD) {
      for (const how of ['trash', 'erase'] as const) {
        const r = await c.ready();
        const met = await parked({ table: 'records', match: { id: r.target.id } }, away(how, r.target.id), r.write);
        out[`${c.name} / ${how}`] = { waited: met.waited, gone: code(met.first), wrote: code(met.second), rows: await r.rows() };
        want[`${c.name} / ${how}`] = { waited: true, gone: 'ok', wrote: 'not_found', rows: 0 };
      }
    }
    {
      const grant = HELD.find((c) => !c.memberFirst);
      if (!grant) throw new Error('no grant case');
      const r = await grant.ready();
      const keep = await patient();
      const met = await parked({ table: 'records', match: { id: r.target.id } }, merge(keep.id, r.target.id), r.write);
      out['grant / merge'] = { waited: met.waited, merged: code(met.first), wrote: code(met.second), onMerged: await membershipsNaming(r.target.id), onKept: await membershipsNaming(keep.id) };
      want['grant / merge'] = { waited: true, merged: 'ok', wrote: 'not_found', onMerged: {}, onKept: {} };
    }
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({ ...want, deadlocks: 0 });
  }, LONG);

  it('driven: each write parked at its own row, holding the Contact: a trash move or an erasure waits for it; the write lands; then the Contact goes; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const c of HELD) {
      for (const how of ['trash', 'erase'] as const) {
        const r = await c.ready();
        const met = await parked(r.at, r.write, away(how, r.target.id));
        out[`${c.name} / ${how}`] = { waited: met.waited, wrote: code(met.first), gone: code(met.second), rows: await r.rows(), trashed: await trashed(r.target.id) };
        want[`${c.name} / ${how}`] = { waited: true, wrote: 'ok', gone: 'ok', rows: 1, trashed: true };
      }
    }
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({ ...want, deadlocks: 0 });
  }, LONG);

  it('driven: two shares of one file, and an unshare with a share of another, queued on the Member’s Contact behind the administrator: each runs in turn, the file shared once (the second kept), no deadlock broken', async () => {
    const before = await deadlocks();
    const target = await member();
    const file = await xray(target);
    const share = (fileIds: string[]) => send(ADMIN, 'memberships.portal.files.share', { contactId: target.id, fileIds });
    const twice = await queuedOnContact(target.id, share([file]), share([file]));
    const shares = await count('SELECT count(*)::int AS n FROM membership_file_shares WHERE contact_id = $1 AND target_id = $2 AND deleted_at IS NULL', [target.id, file]);
    const other = await xray(target);
    const mixed = await queuedOnContact(target.id, send(ADMIN, 'memberships.portal.files.unshare', { contactId: target.id, fileIds: [file] }), share([other]));
    const live = await count('SELECT count(*)::int AS n FROM membership_file_shares WHERE contact_id = $1 AND deleted_at IS NULL', [target.id]);
    expect(
      { twice: { waited: twice.waited, first: code(twice.first), second: code(twice.second), shares }, mixed: { waited: mixed.waited, unshared: code(mixed.first), shared: code(mixed.second), live }, deadlocks: await deadlocksSince(before) },
      `${said(twice.first)} / ${said(twice.second)}`,
    ).toEqual({ twice: { waited: true, first: 'ok', second: 'ok', shares: 1 }, mixed: { waited: true, unshared: 'ok', shared: 'ok', live: 1 }, deadlocks: 0 });
  }, LONG);
});

describe('holds left by an earlier run', () => {
  it('regression: memberships.points.adjust meeting a move to the trash of the Member under way waits for it, then is refused (not_found) with no points written', async () => {
    const c = UNHELD.find((u) => u.name === 'memberships.points.adjust');
    if (!c) throw new Error('no case');
    const r = await c.ready();
    const met = await parked({ table: 'records', match: { id: r.target.id } }, trash(r.target.id), r.write);
    tally.natural['points.adjust under a trash move'] = JSON.stringify({ waited: met.waited, wrote: code(met.second), rows: await r.rows() });
    expect({ waited: met.waited, trashed: code(met.first), wrote: code(met.second), rows: await r.rows() }).toEqual({ waited: true, trashed: 'ok', wrote: 'not_found', rows: 0 });
  }, LONG);

  it('regression: memberships.bans.create meeting a move to the trash of the Member under way waits for it, then is refused (not_found) with no ban written', async () => {
    const c = UNHELD.find((u) => u.name === 'memberships.bans.create');
    if (!c) throw new Error('no case');
    const r = await c.ready();
    const met = await parked({ table: 'records', match: { id: r.target.id } }, trash(r.target.id), r.write);
    tally.natural['bans.create under a trash move'] = JSON.stringify({ waited: met.waited, wrote: code(met.second), rows: await r.rows() });
    expect({ waited: met.waited, trashed: code(met.first), wrote: code(met.second), rows: await r.rows() }).toEqual({ waited: true, trashed: 'ok', wrote: 'not_found', rows: 0 });
  }, LONG);

  it('regression: a Member’s own message, report and block, meeting a move to the trash of that Member under way, wait for it and are refused (not_found), with nothing written', async () => {
    const out: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [tool, input, table, column] of [
      ['memberships.dms.send', (to: string) => ({ toContactId: to, body: 'Is the new hygienist nice?' }), 'membership_dms', 'from_contact_id'],
      ['memberships.reports.create', (to: string) => ({ contactId: to, reason: 'harassment' }), 'membership_reports', 'reporter_id'],
      ['memberships.blocks.create', (to: string) => ({ contactId: to }), 'membership_blocks', 'blocker_id'],
    ] as const) {
      const actor = await grouped();
      const other = await grouped();
      const met = await parked({ table: 'records', match: { id: actor.id } }, trash(actor.id), byMember(actor.id, tool, input(other.id)));
      out[tool] = { waited: met.waited, trashed: code(met.first), wrote: code(met.second), rows: await count(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [actor.id]) };
      want[tool] = { waited: true, trashed: 'ok', wrote: 'not_found', rows: 0 };
    }
    tally.natural['a Member’s own writes under a trash move of that Member'] = JSON.stringify(out);
    expect(out).toEqual(want);
  }, LONG);

  it('regression: a private channel naming a Contact who is no Member, then that Contact merged into another: the channel names the kept Contact, not the one merged away', async () => {
    await openPortal();
    const named = await patient();
    const keep = await patient();
    const channel = ok<{ id: string }>(await as(ADMIN).call('memberships.channels.create', { communityId: community, name: `Night guards ${TAG} ${++channels}`, kind: 'private', memberIds: [named.id] }), 'a private channel').id;
    ok(await merge(keep.id, named.id)(), 'merging the patient into their other record');
    const onMerged = await channelsNaming(named.id, channel);
    const onKept = await channelsNaming(keep.id, channel);
    tally.natural['channel after a merge'] = JSON.stringify({ onMerged, onKept });
    expect({ onMerged, onKept }).toEqual({ onMerged: 0, onKept: 1 });
  }, LONG);
});

async function memberIdsOf(channelId: string): Promise<string[]> {
  const row = (await h.pools.admin.query<{ ids: string[] | null }>("SELECT data -> 'memberIds' AS ids FROM membership_objects WHERE id = $1", [channelId])).rows[0];
  return row?.ids ?? [];
}

async function channelState(channelId: string): Promise<{ version: number; trashed: boolean }> {
  const row = (await h.pools.admin.query<{ version: string; deleted_at: Date | null }>('SELECT version, deleted_at FROM membership_objects WHERE id = $1', [channelId])).rows[0];
  return { version: Number(row?.version ?? 0), trashed: row?.deleted_at != null };
}

async function channelWith(memberIds: readonly string[], name = 'Recovery tips'): Promise<string> {
  await openPortal();
  return ok<{ id: string }>(await as(ADMIN).call('memberships.channels.create', { communityId: community, name: `${name} ${TAG} ${++channels}`, kind: 'private', memberIds: [...memberIds] }), 'a private channel').id;
}

const sorted = (ids: readonly string[]) => [...ids].sort();
const addTo = (channelId: string, add: readonly string[], extra: Record<string, unknown> = {}): Send => send(ADMIN, 'memberships.channels.update', { id: channelId, addMemberIds: [...add], ...extra });

describe('followChannelMerge: a Contact’s merge moves it in every channel naming it', () => {
  it('a merge moves the merged-away Contact to the kept one in every channel naming it, once, live or in the trash, and leaves the others as they were; undoing the merge puts each channel back', async () => {
    const merged = await patient();
    const keep = await patient();
    const other = await patient();
    const withOther = await channelWith([merged.id, other.id]);
    const withBoth = await channelWith([merged.id, keep.id]);
    const trashedOne = await channelWith([merged.id]);
    ok(await as(ADMIN).call('memberships.channels.delete', { id: trashedOne }), 'the channel to the trash');
    const untouched = await channelWith([other.id]);
    const untouchedBefore = await channelState(untouched);
    const applied = await merge(keep.id, merged.id)();
    const entryId = applied.ok ? (applied.operation?.entryId ?? '') : '';
    const after = { withOther: await memberIdsOf(withOther), withBoth: await memberIdsOf(withBoth), trashedOne: await memberIdsOf(trashedOne), untouched: await memberIdsOf(untouched), untouchedVersion: (await channelState(untouched)).version };
    const undone = await as(OWNER).call('activity-log.undo', { entryId });
    const back = {
      withOther: await memberIdsOf(withOther),
      withBoth: await memberIdsOf(withBoth),
      trashedOne: await memberIdsOf(trashedOne),
      stillInTheTrash: (await channelState(trashedOne)).trashed,
      untouched: await memberIdsOf(untouched),
      mergedBack: !(await trashed(merged.id)),
    };
    expect({ merged: code(applied), after, undone: code(undone), back }, `${said(applied)} / ${said(undone)}`).toEqual({
      merged: 'ok',
      after: { withOther: [keep.id, other.id], withBoth: [keep.id], trashedOne: [keep.id], untouched: [other.id], untouchedVersion: untouchedBefore.version },
      undone: 'ok',
      back: { withOther: [merged.id, other.id], withBoth: [merged.id, keep.id], trashedOne: [merged.id], stillInTheTrash: true, untouched: [other.id], mergedBack: true },
    });
  }, LONG);

  it('regression: the merge preview counts the channels the merge moves: two channels naming the merged-away Contact show as moves.channels 2', async () => {
    const merged = await patient();
    const keep = await patient();
    await channelWith([merged.id]);
    await channelWith([merged.id, keep.id]);
    const preview = ok<{ moves: Record<string, number> }>(await as(OWNER).call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge');
    tally.natural['merge preview moves'] = JSON.stringify(preview.moves);
    expect(preview.moves['channels']).toBe(2);
  }, LONG);

  it('fired at once, over rounds: memberships.channels.update (adding the kept Contact, adding another with a new name, or adding the merged-away one) and a merge into the kept Contact: the channel ends naming the kept Contact, never the merged-away one; an add of the merged-away one answers ok or not_found; no deadlock broken', async () => {
    const before = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < 6; round++) {
      const merged = await patient();
      const keep = await patient();
      const other = await patient();
      const way = round % 3;
      const channel = way === 2 ? await channelWith([other.id]) : await channelWith([merged.id]);
      const update = way === 0 ? addTo(channel, [keep.id]) : way === 1 ? addTo(channel, [other.id], { name: `Recovery tips renamed ${TAG} ${round}` }) : addTo(channel, [merged.id]);
      const [a = 0, b = 0] = offsets(round);
      const [applied, updated] = (await burst([merge(keep.id, merged.id), update], [a, b])) as [Outcome, Outcome];
      seen.push(`${way}:${code(updated)}`);
      const want = way === 0 ? [keep.id] : way === 1 ? [keep.id, other.id] : updated.ok ? [other.id, keep.id] : [other.id];
      expect({ round, way, merged: code(applied), updated: way === 2 ? (['ok', 'not_found'].includes(code(updated)) ? 'ok or not_found' : said(updated)) : code(updated), members: sorted(await memberIdsOf(channel)) }, `${said(applied)} / ${said(updated)}`).toEqual({
        round,
        way,
        merged: 'ok',
        updated: way === 2 ? 'ok or not_found' : 'ok',
        members: sorted(want),
      });
    }
    tally.natural['channels.update against a merge'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven: a merge queued on the kept Contact and a channel update adding the kept Contact queued behind it, on a channel naming the merged-away one: both answer ok, the channel names the kept Contact once; the update parked at its write makes the merge wait, and a merge parked at its write makes an update wait; each lands on the kept Contact; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    {
      const merged = await patient();
      const keep = await patient();
      const channel = await channelWith([merged.id]);
      const met = await queuedOnContact(keep.id, merge(keep.id, merged.id), addTo(channel, [keep.id]));
      out['queued'] = { waited: met.waited, merged: code(met.first), updated: code(met.second), members: await memberIdsOf(channel) };
      out['queuedKeep'] = keep.id;
    }
    {
      const merged = await patient();
      const keep = await patient();
      const channel = await channelWith([merged.id]);
      const met = await parked({ table: 'membership_objects', match: { id: channel } }, addTo(channel, [keep.id]), merge(keep.id, merged.id));
      out['updateFirst'] = { waited: met.waited, updated: code(met.first), merged: code(met.second), members: sameAs(await memberIdsOf(channel), [keep.id]) };
    }
    {
      const merged = await patient();
      const keep = await patient();
      const other = await patient();
      const channel = await channelWith([merged.id]);
      const met = await parked({ table: 'records', match: { id: merged.id } }, merge(keep.id, merged.id), addTo(channel, [other.id]));
      out['mergeFirst'] = { waited: met.waited, merged: code(met.first), updated: code(met.second), members: sameAs(sorted(await memberIdsOf(channel)), sorted([keep.id, other.id])) };
    }
    const keepId = String(out['queuedKeep']);
    delete out['queuedKeep'];
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({
      queued: { waited: true, merged: 'ok', updated: 'ok', members: [keepId] },
      updateFirst: { waited: true, updated: 'ok', merged: 'ok', members: true },
      mergeFirst: { waited: true, merged: 'ok', updated: 'ok', members: true },
      deadlocks: 0,
    });
  }, LONG);
});

function sameAs(a: readonly string[], b: readonly string[]): boolean | string[] {
  return a.length === b.length && a.every((x, i) => x === b[i]) ? true : [...a];
}
