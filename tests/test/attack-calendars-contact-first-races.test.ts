// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { newId, type TenantContext } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { holdWrite, type HeldWrite } from '../src/hold.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, BRAND, OWNER, allDay, code, freshDay, instant, must, ok, rest, said, userId } from './attack-calendars.ts';
import { fund } from './attack-email.ts';

const LONG = 8 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const LONDON = 'Europe/London';
const REST_DUE = 'calendars.booking.rest-due';

const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

let h: Harness;
let payTool = 'payments.checkouts.complete';
let card = 'tok_fake_visa';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
  await fund(h);
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "setting Kim's hours");
  const how = await check<{ tool: string; card: string }>('checkout-call');
  payTool = how.tool;
  card = how.card;
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`CALENDARS-CONTACT-FIRST ${JSON.stringify(tally)}`);
  await h?.close();
});

const check = <T = void>(name: string, given: Record<string, string> = {}) => attackCheck<T>('calendars-top-tier.ts', name, { h, expect: acceptanceExpect, given });
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Send = () => Promise<Outcome>;
const as = (who: string): Driver => rest(h, who);
const visitorOn = (): Driver => h.anonymous(BRAND, 'Acme').driver('rest');
const send = (who: string, tool: string, input: Record<string, unknown>): Send => () => as(who).call(tool, input);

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
  firstName: string;
  lastName: string;
  email: string;
}

async function patient(): Promise<Patient> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const made = ok<{ id: string }>(await as(OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`);
  return { id: made.id, firstName, lastName, email };
}

async function patients(n: number): Promise<Patient[]> {
  const out: Patient[] = [];
  for (let i = 0; i < n; i++) out.push(await patient());
  return out;
}

const person = (p: Patient) => ({ firstName: p.firstName, lastName: p.lastName, email: p.email });

let day = '';
let hour = 24;
function nextStart(): string {
  if (hour > 19) {
    day = freshDay();
    hour = 8;
  }
  return instant(day, `${String(hour++).padStart(2, '0')}:00`, LONDON);
}

interface Chair {
  id: string;
  paymentAccountId: string;
}

async function paidChair(name: string, given: Record<string, string> = {}): Promise<Chair> {
  const out = await check<{ calendarId: string; paymentAccountId: string }>('paid-calendar', { name, ...given });
  return { id: out.calendarId, paymentAccountId: out.paymentAccountId };
}

let refundChair: Chair | null = null;
async function refunding(): Promise<Chair> {
  refundChair ??= await paidChair(`Bayside Dental crown fitting ${TAG}`, { refundFullHoursBefore: '48' });
  return refundChair;
}

let depositChair: Chair | null = null;
async function deposits(): Promise<Chair> {
  if (depositChair) return depositChair;
  const chair = await paidChair(`Bayside Dental implant consultation ${TAG}`);
  const gbp = (units: number) => ({ amountMicros: units * 1_000_000, currency: 'GBP' });
  ok(
    await as(ADMIN).call('calendars.update', {
      id: chair.id,
      payment: { price: gbp(60), deposit: gbp(20), paymentAccountId: chair.paymentAccountId, holdSeconds: 600, refundFullHoursBefore: null, chargeRestHoursBefore: 48 },
    }),
    'the consultation takes a deposit and charges the rest',
  );
  depositChair = chair;
  return chair;
}

interface Paid {
  id: string;
  contactId: string;
  paymentId: string;
  paidMicros: number;
  dueMicros: number;
}

const bookedContact = async (id: string): Promise<string> => (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM bookings WHERE id = $1', [id])).rows[0]?.contact_id ?? '';
async function paidBooking(chair: Chair, p: Patient, deposit = false): Promise<Paid> {
  const token = ok<{ token: string }>(await as(ADMIN).call('calendars.links.create', { calendarId: chair.id, contactId: p.id }), 'a booking link for the patient').token;
  const held = ok<{ id: string; contactId: string; checkout?: { id: string } | null }>(
    await visitorOn().call('calendars.bookings.create', { calendarId: chair.id, linkToken: token, start: nextStart(), person: person(p), ...(deposit ? { pay: 'deposit' } : {}) }),
    `${p.firstName} holds a time`,
  );
  const holder = await bookedContact(held.id);
  must(holder === p.id, `the booking is ${p.firstName}'s: ${holder}`);
  const checkoutId = held.checkout?.id ?? '';
  const before = h.fakes.payments.sent.length;
  ok(await visitorOn().call(payTool, { id: checkoutId, card }), 'paying the checkout');
  const c = h.fakes.payments.sent[before];
  must(c !== undefined, 'no charge captured for the checkout');
  await check('deliver', { paymentAccountId: chair.paymentAccountId, event: JSON.stringify({ type: 'payment.succeeded', data: { paymentId: c.id, amountMicros: c.amountMicros, currency: c.currency, checkoutId } }) });
  if (deposit) ok(await as(OWNER).call('payments.cards.save', { contactId: p.id, card, agreement: 'I agree that the practice may charge this card for the rest of my treatment.' }), 'saving the card');
  for (let i = 0; i < 80; i++) {
    const row = await bookingRow(held.id);
    const paymentId = row.payment.paymentIds[0];
    if (row.status === 'booked' && paymentId !== undefined) return { id: held.id, contactId: p.id, paymentId, paidMicros: row.payment.paid?.amountMicros ?? 0, dueMicros: row.payment.due?.amountMicros ?? 0 };
    await pause(250);
  }
  throw new Error(`booking ${held.id} never read booked after its payment`);
}

const merge = (keepId: string, mergeId: string): Send => send(OWNER, 'contacts.merge.apply', { keepId, mergeId });
const trash = (id: string): Send => send(OWNER, 'contacts.delete', { id });
const erase = (id: string): Send => send(OWNER, 'contacts.erase', { id });
const cancel = (id: string): Send => send(ADMIN, 'calendars.bookings.cancel', { id });

type Operation = Extract<Outcome, { ok: true }>['operation'];

async function asOutcome(result: ReturnType<Harness['runtime']['run']>): Promise<Outcome> {
  const r = await result;
  return r.ok ? { ok: true, data: r.data, operation: (r as { operation?: Operation }).operation ?? null } : { ok: false, status: 400, error: r.error };
}

const acmeSystem = (id: string): TenantContext => {
  const acme = h.world.subAccount('Acme');
  return { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'system', id }, permissionVersion: 1 };
};

function chargeOnce(bookingId: string, eventId: string, operationId: string): Promise<Outcome> {
  tally.calls += 1;
  return asOutcome(
    h.runtime.run('calendars.rest.charge', { eventId, type: REST_DUE, recordKind: 'booking', recordId: bookingId }, { tenant: acmeSystem('calendars.rest.charge'), surface: 'workflow', operationId }),
  );
}

const charge =
  (bookingId: string): Send =>
  async () => {
    const eventId = newId();
    const operationId = randomUUID();
    let out = await chargeOnce(bookingId, eventId, operationId);
    for (let i = 0; i < 5 && !out.ok && out.error.code === 'operation_in_progress'; i++) {
      tally.gaveWay += 1;
      await pause(300);
      out = await chargeOnce(bookingId, eventId, operationId);
    }
    return out;
  };

async function sentOnce(who: string, tool: string, input: Record<string, unknown>, operationId: string): Promise<Outcome> {
  const session = h.as(who, { subAccount: 'Acme' });
  const client = h.client.createToolClient({
    baseUrl: `https://${session.host}`,
    fetch: h.fetch,
    headers: async () => {
      const token = await session.token('rest');
      return token === null ? {} : { authorization: `Bearer ${token}` };
    },
    subAccountId: session.subAccountId,
    retries: 0,
  });
  tally.calls += 1;
  try {
    const result = await client.callByName(tool, input, { operationId });
    return { ok: true, data: result.data, operation: result.operation };
  } catch (error) {
    if (error instanceof h.client.ToolCallError) return { ok: false, status: error.status, error: error.error };
    throw error;
  }
}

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
const ROUNDS = 4;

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
  return deadlocksAtStart(h);
}

async function deadlocksSince(before: number): Promise<number> {
  return (await deadlocksSettled(h)) - before;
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

async function adminClient(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-calendars-contact-first' });
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

interface Met {
  first: Outcome;
  second: Outcome;
  waited: boolean;
}

async function parked(at: { table: string; match: Record<string, unknown> }, first: Send, second: Send): Promise<Met> {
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
    const until = Date.now() + 20_000;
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

interface Money {
  amountMicros: number;
  currency?: string;
}
interface BookingRow {
  contactId: string;
  status: string;
  trashed: boolean;
  payment: { status: string; paymentIds: string[]; paid: Money | null; due: Money | null; refunded: Money | null };
}

async function bookingRow(id: string): Promise<BookingRow> {
  const row = (
    await h.pools.admin.query<{ contact_id: string; status: string; payment: BookingRow['payment']; deleted_at: Date | null }>(
      'SELECT b.contact_id, b.status, b.payment, r.deleted_at FROM bookings b JOIN records r ON r.sub_account_id = b.sub_account_id AND r.id = b.id WHERE b.id = $1',
      [id],
    )
  ).rows[0];
  if (!row) throw new Error(`no booking ${id}`);
  return { contactId: row.contact_id, status: row.status, trashed: row.deleted_at !== null, payment: { ...row.payment, paymentIds: row.payment.paymentIds ?? [] } };
}

async function trashed(id: string): Promise<boolean> {
  return (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0]?.deleted_at != null;
}

async function erased(id: string): Promise<boolean> {
  return (await h.pools.admin.query<{ erased_at: Date | null }>('SELECT erased_at FROM contacts WHERE id = $1', [id])).rows[0]?.erased_at != null;
}

async function ledger(contactIds: readonly string[]): Promise<{ payments: number; takenMicros: number; refundedMicros: number }> {
  const row = (
    await h.pools.admin.query<{ n: number; taken: string; refunded: string }>(
      "SELECT count(*)::int AS n, coalesce(sum(amount_micros), 0)::text AS taken, coalesce(sum(refunded_micros), 0)::text AS refunded FROM payments.payments WHERE contact_id = ANY ($1::uuid[]) AND status = 'succeeded'",
      [[...contactIds]],
    )
  ).rows[0];
  return { payments: row?.n ?? 0, takenMicros: Number(row?.taken ?? 0), refundedMicros: Number(row?.refunded ?? 0) };
}

async function refundsOf(paymentId: string): Promise<{ refunds: number; micros: number }> {
  const row = (await h.pools.admin.query<{ n: number; total: string }>('SELECT count(*)::int AS n, coalesce(sum(amount_micros), 0)::text AS total FROM payments.refunds WHERE payment_id = $1', [paymentId])).rows[0];
  return { refunds: row?.n ?? 0, micros: Number(row?.total ?? 0) };
}

async function cardCharges(contactIds: readonly string[]): Promise<number> {
  return (
    (await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM payments.payments WHERE contact_id = ANY ($1::uuid[]) AND checkout_id IS NULL AND status = 'succeeded'", [[...contactIds]])).rows[0]?.n ?? 0
  );
}

const NAMING = ['bookings', 'payments.payments', 'payments.cards', 'payments.invoices', 'payments.checkouts', 'payments.orders'] as const;

async function naming(contactId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of NAMING) {
    const n = (await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE contact_id = $1`, [contactId])).rows[0]?.n ?? 0;
    if (n > 0) out[table] = n;
  }
  return out;
}

const money = () => ({ refunds: h.fakes.payments.refunds.length, charges: h.fakes.payments.sent.length });
const since = (mark: { refunds: number; charges: number }) => {
  const now = money();
  return { refunds: now.refunds - mark.refunds, charges: now.charges - mark.charges };
};

const idOf = (o: Outcome): string | null => (o.ok ? ((o.data as { id?: string }).id ?? null) : null);
const busyOf = (o: Outcome): string => (o.ok ? '' : o.error.message);
const chargedOf = (o: Outcome): boolean | null => (o.ok ? ((o.data as { charged?: boolean }).charged ?? null) : null);

async function cancelShape(b: Paid, mark: { refunds: number; charges: number }) {
  const row = await bookingRow(b.id);
  return { status: row.status, payment: row.payment.status, trashed: row.trashed, refunds: (await refundsOf(b.paymentId)).refunds, provider: since(mark) };
}

describe("calendars.bookings.cancel of a paid booking, which refunds it, against a merge, a move to the trash or an erasure of the booking's Contact", () => {
  it('with no race: the cancel alone refunds the payment once at the provider and the booking reads cancelled and refunded (the check every round reads against)', async () => {
    const chair = await refunding();
    const p = await patient();
    const b = await paidBooking(chair, p);
    const mark = money();
    const out = await cancel(b.id)();
    expect({ cancel: code(out), shape: await cancelShape(b, mark) }, said(out)).toEqual({
      cancel: 'ok',
      shape: { status: 'cancelled', payment: 'refunded', trashed: false, refunds: 1, provider: { refunds: 1, charges: 0 } },
    });
  }, LONG);

  it('fired at once with a merge, over rounds (the booking’s Contact merged away, then another merged into it): both answer ok; the booking, cancelled and refunded once, and its payment are on the kept Contact; nothing names the merged-away Contact; the money the two hold is unchanged; no deadlock broken', async () => {
    const chair = await refunding();
    const before = await deadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const p = await patient();
      const other = await patient();
      const b = await paidBooking(chair, p);
      const [keep, gone] = round % 2 === 0 ? [other, p] : [p, other];
      const held = await ledger([p.id, other.id]);
      const mark = money();
      const [a = 0, c = 0] = offsets(round);
      const [merged, cancelled] = (await burst([merge(keep.id, gone.id), cancel(b.id)], [a, c])) as [Outcome, Outcome];
      const row = await bookingRow(b.id);
      expect(
        {
          round,
          merged: code(merged),
          cancelled: code(cancelled),
          booking: { on: row.contactId === keep.id, status: row.status, payment: row.payment.status },
          refunds: await refundsOf(b.paymentId),
          provider: since(mark),
          onMerged: await naming(gone.id),
          held: await ledger([keep.id]),
        },
        `${said(merged)} / ${said(cancelled)}`,
      ).toEqual({
        round,
        merged: 'ok',
        cancelled: 'ok',
        booking: { on: true, status: 'cancelled', payment: 'refunded' },
        refunds: { refunds: 1, micros: b.paidMicros },
        provider: { refunds: 1, charges: 0 },
        onMerged: {},
        held: { payments: held.payments, takenMicros: held.takenMicros, refundedMicros: held.refundedMicros + b.paidMicros },
      });
    }
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('fired at once with a move to the trash, over rounds: the trash applies; the cancel refunds once, or is refused (not_found, as for any Record in the trash, saying nothing of the trash) with nothing refunded; the booking follows its Contact into the trash; no deadlock broken', async () => {
    const chair = await refunding();
    const p0 = await patient();
    const b0 = await paidBooking(chair, p0);
    let mark = money();
    ok(await cancel(b0.id)(), 'cancelling first');
    ok(await trash(p0.id)(), 'then moving the patient to the trash');
    const cancelFirst = await cancelShape(b0, mark);
    const p1 = await patient();
    const b1 = await paidBooking(chair, p1);
    mark = money();
    ok(await trash(p1.id)(), 'moving the patient to the trash first');
    const late = await cancel(b1.id)();
    const trashFirst = { code: code(late), shape: await cancelShape(b1, mark) };
    tally.natural['cancel and trash with no race'] = JSON.stringify({ cancelFirst, trashFirst });
    const before = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const p = await patient();
      const b = await paidBooking(chair, p);
      mark = money();
      const [a = 0, c = 0] = offsets(round);
      const [gone, cancelled] = (await burst([trash(p.id), cancel(b.id)], [a, c])) as [Outcome, Outcome];
      seen.push(code(cancelled));
      expect(code(gone), said(gone)).toBe('ok');
      expect(['ok', trashFirst.code], said(cancelled)).toContain(code(cancelled));
      expect({ round, shape: await cancelShape(b, mark) }).toEqual({ round, shape: cancelled.ok ? cancelFirst : trashFirst.shape });
    }
    tally.natural['cancel against a trash move'] = JSON.stringify(seen);
    expect({ trashFirst: trashFirst.code, namesTheTrash: /trash/i.test(late.ok ? '' : late.error.message), deadlocks: await deadlocksSince(before) }).toEqual({ trashFirst: 'not_found', namesTheTrash: false, deadlocks: 0 });
  }, LONG);

  it('fired at once with an erasure, over rounds: the erasure applies; the cancel lands as it does with no race in one order or the other, refunding once or not at all; no deadlock broken', async () => {
    const chair = await refunding();
    const p0 = await patient();
    const b0 = await paidBooking(chair, p0);
    let mark = money();
    ok(await cancel(b0.id)(), 'cancelling first');
    ok(await erase(p0.id)(), 'then erasing the patient');
    const cancelFirst = { code: 'ok', shape: await cancelShape(b0, mark) };
    const p1 = await patient();
    const b1 = await paidBooking(chair, p1);
    mark = money();
    ok(await erase(p1.id)(), 'erasing the patient first');
    const late = await cancel(b1.id)();
    expect(code(late), said(late)).not.toBe('internal');
    const eraseFirst = { code: code(late), shape: await cancelShape(b1, mark) };
    tally.natural['cancel and erase with no race'] = JSON.stringify({ cancelFirst, eraseFirst });
    const before = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const p = await patient();
      const b = await paidBooking(chair, p);
      mark = money();
      const [a = 0, c = 0] = offsets(round);
      const [gone, cancelled] = (await burst([erase(p.id), cancel(b.id)], [a, c])) as [Outcome, Outcome];
      seen.push(code(cancelled));
      expect(code(gone), said(gone)).toBe('ok');
      const shape = await cancelShape(b, mark);
      const allowed = [cancelFirst, eraseFirst].filter((o) => o.code === code(cancelled)).map((o) => o.shape);
      expect({ round, erased: await erased(p.id), shape: allowed.some((s) => JSON.stringify(s) === JSON.stringify(shape)) ? 'as with no race' : shape }).toEqual({ round, erased: true, shape: 'as with no race' });
    }
    tally.natural['cancel against an erasure'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven: the merge, trash or erasure queued on the booking’s Contact and the cancel queued behind it: the merge moves the booking and the cancel then refunds it once on the kept Contact; behind the trash the cancel is refused (not_found) with nothing refunded; no deadlock broken', async () => {
    const chair = await refunding();
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    {
      const keep = await patient();
      const p = await patient();
      const b = await paidBooking(chair, p);
      const mark = money();
      const met = await queuedOnContact(p.id, merge(keep.id, p.id), cancel(b.id));
      const row = await bookingRow(b.id);
      out['merge'] = { waited: met.waited, merged: code(met.first), cancelled: code(met.second), on: row.contactId === keep.id, status: row.status, provider: since(mark), onMerged: await naming(p.id) };
    }
    {
      const p = await patient();
      const b = await paidBooking(chair, p);
      const mark = money();
      const met = await queuedOnContact(p.id, trash(p.id), cancel(b.id));
      out['trash'] = { waited: met.waited, trashed: code(met.first), cancelled: code(met.second), shape: await cancelShape(b, mark) };
    }
    {
      const p = await patient();
      const b = await paidBooking(chair, p);
      const mark = money();
      const met = await queuedOnContact(p.id, erase(p.id), cancel(b.id));
      const shape = await cancelShape(b, mark);
      out['erase'] = { waited: met.waited, erased: code(met.first), refundsMatch: shape.provider.refunds === (met.second.ok ? 1 : 0) && shape.refunds === (met.second.ok ? 1 : 0) };
      tally.natural['cancel queued behind an erasure'] = JSON.stringify({ cancelled: code(met.second), shape });
    }
    const broken = await deadlocksSince(before);
    expect({ ...out, deadlocks: broken }).toEqual({
      merge: { waited: true, merged: 'ok', cancelled: 'ok', on: true, status: 'cancelled', provider: { refunds: 1, charges: 0 }, onMerged: {} },
      trash: { waited: true, trashed: 'ok', cancelled: 'not_found', shape: { status: 'booked', payment: 'paid', trashed: true, refunds: 0, provider: { refunds: 0, charges: 0 } } },
      erase: { waited: true, erased: 'ok', refundsMatch: true },
      deadlocks: 0,
    });
  }, LONG);

  it('driven: a cancel parked at its refund, holding the Contact and the booking: the merge, trash or erasure waits for it; the refund is made once; the merge then carries the cancelled booking and its payment to the kept Contact, and the trash takes it with its Contact; no deadlock broken', async () => {
    const chair = await refunding();
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    for (const gone of ['merge', 'trash', 'erase'] as const) {
      const keep = await patient();
      const p = await patient();
      const b = await paidBooking(chair, p);
      const mark = money();
      const other = gone === 'merge' ? merge(keep.id, p.id) : gone === 'trash' ? trash(p.id) : erase(p.id);
      const met = await parked({ table: 'payments.refunds', match: { payment_id: b.paymentId } }, cancel(b.id), other);
      const row = await bookingRow(b.id);
      out[gone] = { waited: met.waited, cancelled: code(met.first), other: code(met.second), status: row.status, payment: row.payment.status, on: row.contactId === (gone === 'merge' ? keep.id : p.id), trashed: row.trashed, provider: since(mark) };
      if (gone === 'merge') out['onMerged'] = await naming(p.id);
    }
    const done = { cancelled: 'ok', other: 'ok', status: 'cancelled', payment: 'refunded', on: true, provider: { refunds: 1, charges: 0 } };
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({
      merge: { waited: true, ...done, trashed: false },
      onMerged: {},
      trash: { waited: true, ...done, trashed: true },
      erase: { waited: true, ...done, trashed: false },
      deadlocks: 0,
    });
  }, LONG);
});

async function restBooking(p: Patient): Promise<Paid> {
  return paidBooking(await deposits(), p, true);
}

async function restShape(b: Paid, contactIds: readonly string[], mark: { refunds: number; charges: number }) {
  const row = await bookingRow(b.id);
  return { payment: row.payment.status, due: row.payment.due?.amountMicros ?? 0, paid: row.payment.paid?.amountMicros ?? 0, restCharges: await cardCharges(contactIds), provider: since(mark) };
}

describe("the rest-due job (calendars.rest.charge), charging a booking's rest to the saved card, against a merge, a move to the trash or an erasure of the booking's Contact", () => {
  it('with no race: the job alone charges the rest once and the booking reads paid; run again it charges nothing more (the check every round reads against)', async () => {
    const p = await patient();
    const b = await restBooking(p);
    const mark = money();
    const out = await charge(b.id)();
    const again = await charge(b.id)();
    expect({ charged: chargedOf(out), again: chargedOf(again), due: b.dueMicros > 0, shape: await restShape(b, [p.id], mark) }, `${said(out)} / ${said(again)}`).toEqual({
      charged: true,
      again: false,
      due: true,
      shape: { payment: 'paid', due: 0, paid: b.paidMicros + b.dueMicros, restCharges: 1, provider: { refunds: 0, charges: 1 } },
    });
  }, LONG);

  it('fired at once with a merge, over rounds (the booking’s Contact merged away, then another merged into it): the merge applies and the job charges the rest once, its payment and the booking on the kept Contact; nothing names the merged-away Contact; the two Contacts hold exactly the rest more; no deadlock broken', async () => {
    const before = await deadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const p = await patient();
      const other = await patient();
      const b = await restBooking(p);
      const [keep, gone] = round % 2 === 0 ? [other, p] : [p, other];
      const held = await ledger([p.id, other.id]);
      const mark = money();
      const [a = 0, c = 0] = offsets(round);
      const [merged, charged] = (await burst([merge(keep.id, gone.id), charge(b.id)], [a, c])) as [Outcome, Outcome];
      const row = await bookingRow(b.id);
      expect(
        {
          round,
          merged: code(merged),
          charged: chargedOf(charged),
          on: row.contactId === keep.id,
          shape: await restShape(b, [keep.id], mark),
          onMerged: await naming(gone.id),
          held: await ledger([keep.id]),
        },
        `${said(merged)} / ${said(charged)}`,
      ).toEqual({
        round,
        merged: 'ok',
        charged: true,
        on: true,
        shape: { payment: 'paid', due: 0, paid: b.paidMicros + b.dueMicros, restCharges: 1, provider: { refunds: 0, charges: 1 } },
        onMerged: {},
        held: { payments: held.payments + 1, takenMicros: held.takenMicros + b.dueMicros, refundedMicros: held.refundedMicros },
      });
    }
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('fired at once with a move to the trash or an erasure, over rounds: the trash or erasure applies; the job charges the rest once or charges nothing, as with no race in one order or the other; no deadlock broken', async () => {
    const baseline: Record<string, { charged: boolean | null; shape: unknown }[]> = {};
    for (const gone of ['trash', 'erase'] as const) {
      const away = (id: string) => (gone === 'trash' ? trash(id) : erase(id));
      const p0 = await patient();
      const b0 = await restBooking(p0);
      let mark = money();
      const first = await charge(b0.id)();
      ok(await away(p0.id)(), `then the ${gone}`);
      const jobFirst = { charged: chargedOf(first), shape: await restShape(b0, [p0.id], mark) };
      const p1 = await patient();
      const b1 = await restBooking(p1);
      mark = money();
      ok(await away(p1.id)(), `the ${gone} first`);
      const late = await charge(b1.id)();
      expect(code(late), said(late)).toBe('ok');
      baseline[gone] = [jobFirst, { charged: chargedOf(late), shape: await restShape(b1, [p1.id], mark) }];
    }
    tally.natural['rest job and trash or erasure with no race'] = JSON.stringify(baseline);
    const before = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      for (const gone of ['trash', 'erase'] as const) {
        const p = await patient();
        const b = await restBooking(p);
        const mark = money();
        const [a = 0, c = 0] = offsets(round);
        const [away, charged] = (await burst([gone === 'trash' ? trash(p.id) : erase(p.id), charge(b.id)], [a, c])) as [Outcome, Outcome];
        seen.push(`${gone}:${String(chargedOf(charged))}`);
        expect(code(away), said(away)).toBe('ok');
        expect(code(charged), said(charged)).toBe('ok');
        const shape = await restShape(b, [p.id], mark);
        const allowed = (baseline[gone] ?? []).filter((o) => o.charged === chargedOf(charged)).map((o) => JSON.stringify(o.shape));
        expect({ round, gone, shape: allowed.includes(JSON.stringify(shape)) ? 'as with no race' : shape }).toEqual({ round, gone, shape: 'as with no race' });
      }
    }
    tally.natural['rest job against trash and erasure'] = JSON.stringify(seen);
    expect({ trashFirst: baseline['trash']?.[1]?.charged, deadlocks: await deadlocksSince(before) }).toEqual({ trashFirst: false, deadlocks: 0 });
  }, LONG);

  it('driven: the merge, trash or erasure queued on the booking’s Contact and the job queued behind it: answered at once (no operation_in_progress); after the merge it charges the kept Contact’s card once, after the trash nothing; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    const once = (id: string): Send => () => chargeOnce(id, newId(), randomUUID());
    {
      const keep = await patient();
      const p = await patient();
      const b = await restBooking(p);
      const mark = money();
      const met = await queuedOnContact(p.id, merge(keep.id, p.id), once(b.id));
      const row = await bookingRow(b.id);
      out['merge'] = { waited: met.waited, merged: code(met.first), job: code(met.second), charged: chargedOf(met.second), on: row.contactId === keep.id, shape: await restShape(b, [keep.id], mark), onMerged: await naming(p.id) };
    }
    {
      const p = await patient();
      const b = await restBooking(p);
      const mark = money();
      const met = await queuedOnContact(p.id, trash(p.id), once(b.id));
      out['trash'] = { waited: met.waited, trashed: code(met.first), job: code(met.second), charged: chargedOf(met.second), provider: since(mark) };
    }
    {
      const p = await patient();
      const b = await restBooking(p);
      const mark = money();
      const met = await queuedOnContact(p.id, erase(p.id), once(b.id));
      const charges = since(mark).charges;
      out['erase'] = { waited: met.waited, erased: code(met.first), job: code(met.second), chargesMatch: charges === (chargedOf(met.second) === true ? 1 : 0) };
      tally.natural['rest job queued behind an erasure'] = JSON.stringify({ job: said(met.second).slice(0, 200), charges });
    }
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({
      merge: { waited: true, merged: 'ok', job: 'ok', charged: true, on: true, shape: { payment: 'paid', due: 0, paid: expect.any(Number) as number, restCharges: 1, provider: { refunds: 0, charges: 1 } }, onMerged: {} },
      trash: { waited: true, trashed: 'ok', job: 'ok', charged: false, provider: { refunds: 0, charges: 0 } },
      erase: { waited: true, erased: 'ok', job: 'ok', chargesMatch: true },
      deadlocks: 0,
    });
  }, LONG);

  it('driven: the job parked at its charge, holding the Contact and the booking: the merge, trash or erasure waits for it; the rest is charged once; the merge then carries the booking, the card and the new payment to the kept Contact; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    for (const gone of ['merge', 'trash', 'erase'] as const) {
      const keep = await patient();
      const p = await patient();
      const b = await restBooking(p);
      const mark = money();
      const other = gone === 'merge' ? merge(keep.id, p.id) : gone === 'trash' ? trash(p.id) : erase(p.id);
      const met = await parked({ table: 'payments.payments', match: { contact_id: p.id, checkout_id: null } }, charge(b.id), other);
      const on = gone === 'merge' ? keep.id : p.id;
      const row = await bookingRow(b.id);
      out[gone] = { waited: met.waited, job: code(met.first), charged: chargedOf(met.first), other: code(met.second), on: row.contactId === on, shape: await restShape(b, [on], mark) };
      if (gone === 'merge') out['onMerged'] = await naming(p.id);
    }
    const done = { job: 'ok', charged: true, other: 'ok', on: true, shape: { payment: 'paid', due: 0, paid: expect.any(Number) as number, restCharges: 1, provider: { refunds: 0, charges: 1 } } };
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({ merge: { waited: true, ...done }, onMerged: {}, trash: { waited: true, ...done }, erase: { waited: true, ...done }, deadlocks: 0 });
  }, LONG);
});

interface Ladder {
  waited: boolean[];
  answer: Outcome;
  merges: string[];
  booking: Paid;
  chain: string[];
  mark: { refunds: number; charges: number };
  deadlocks: number;
}

async function ladder(moves: number, what: 'cancel' | 'charge', operationId: string, eventId = newId()): Promise<Ladder> {
  const made = await patients(moves + 1);
  const chain = made.map((p) => p.id).sort().reverse();
  const at = (i: number): string => chain[i] ?? '';
  const first = made.find((p) => p.id === at(0)) ?? made[0];
  if (first === undefined) throw new Error('no patients made');
  const booking = what === 'cancel' ? await paidBooking(await refunding(), first) : await restBooking(first);
  ok(await as(ADMIN).call('records.notes.create', { recordIds: [first.id], body: `Prefers morning appointments (${TAG}).` }), 'a note on the patient');
  const holds: HeldWrite[] = [];
  for (const id of chain.slice(1)) holds.push(await holdWrite(h, 'record_note_records', { record_id: id }));
  const before = await deadlocks();
  const mark = money();
  const merges: Promise<Outcome>[] = [];
  const waited: boolean[] = [];
  let called: ReturnType<typeof inFlight>;
  try {
    merges.push(merge(at(1), at(0))());
    await holds[0]?.reached('the first merge');
    const firstPid = await parkedPid();
    called = inFlight(what === 'cancel' ? sentOnce(ADMIN, 'calendars.bookings.cancel', { id: booking.id }, operationId) : chargeOnce(booking.id, eventId, operationId));
    await keepsWaiting(firstPid, 1);
    const base = await lockWaits();
    for (let i = 2; i <= moves; i++) {
      merges.push(merge(at(i), at(i - 1))());
      await reach(lockWaits, base + i - 1);
    }
    for (let i = 1; i <= moves; i++) {
      const pid = i === 1 ? firstPid : await parkedPid();
      const seen = !called.answered() && (await keepsWaiting(pid, i < moves ? 2 : 1));
      waited.push(seen && !called.answered());
      await holds[i - 1]?.release();
      if (i < moves) await holds[i]?.reached(`merge ${i + 1}`);
    }
  } finally {
    for (const held of holds) await held.release();
  }
  const answer = await called.call;
  tally.calls += merges.length;
  const outcomes = await Promise.all(merges);
  return { waited, answer, merges: outcomes.map(code), booking, chain, mark, deadlocks: await deadlocksSince(before) };
}

describe('takeAgain under the cancel and the rest-due job, driven run by run: three merges moving the booking while the call waits, and four', () => {
  it('a cancel whose booking three merges in a chain move while it waits: its take runs four times and it refunds once, answered ok at once, the booking and its payment on the last kept Contact; no deadlock broken', async () => {
    const run = await ladder(3, 'cancel', randomUUID());
    const last = run.chain[3] ?? '';
    const row = await bookingRow(run.booking.id);
    tally.natural['cancel ladder of 3'] = JSON.stringify({ waited: run.waited, answer: said(run.answer).slice(0, 160), merges: run.merges, deadlocks: run.deadlocks });
    expect(
      {
        waited: run.waited,
        answer: code(run.answer),
        merges: run.merges,
        booking: { on: row.contactId === last, status: row.status, payment: row.payment.status },
        provider: since(run.mark),
        payments: await ledger([last]),
        mergedAway: await Promise.all(run.chain.slice(0, 3).map(trashed)),
        named: await Promise.all(run.chain.slice(0, 3).map(naming)),
        deadlocks: run.deadlocks,
      },
      said(run.answer),
    ).toEqual({
      waited: [true, true, true],
      answer: 'ok',
      merges: ['ok', 'ok', 'ok'],
      booking: { on: true, status: 'cancelled', payment: 'refunded' },
      provider: { refunds: 1, charges: 0 },
      payments: { payments: 1, takenMicros: run.booking.paidMicros, refundedMicros: run.booking.paidMicros },
      mergedAway: [true, true, true],
      named: [{}, {}, {}],
      deadlocks: 0,
    });
  }, LONG);

  it('a cancel whose booking four merges in a chain move while it waits: after four runs that each found it moved it gives way (operation_in_progress), refunding nothing and cancelling nothing; sent again with the same operation id it refunds once, and a third time answers that cancel again with nothing more refunded; no deadlock broken', async () => {
    const operationId = randomUUID();
    const run = await ladder(4, 'cancel', operationId);
    const last = run.chain[4] ?? '';
    const afterGiveWay = { status: (await bookingRow(run.booking.id)).status, provider: since(run.mark) };
    const again = await sentOnce(ADMIN, 'calendars.bookings.cancel', { id: run.booking.id }, operationId);
    const third = await sentOnce(ADMIN, 'calendars.bookings.cancel', { id: run.booking.id }, operationId);
    const row = await bookingRow(run.booking.id);
    tally.natural['cancel ladder of 4'] = JSON.stringify({ waited: run.waited, answer: said(run.answer).slice(0, 200), again: said(again).slice(0, 120), deadlocks: run.deadlocks });
    expect(
      {
        waited: run.waited,
        answer: code(run.answer),
        busy: /being merged/.test(busyOf(run.answer)),
        merges: run.merges,
        afterGiveWay,
        again: code(again),
        booking: { on: row.contactId === last, status: row.status, payment: row.payment.status },
        refunds: await refundsOf(run.booking.paymentId),
        provider: since(run.mark),
        third: { code: code(third), same: idOf(third) !== null && idOf(third) === idOf(again), replayed: third.ok ? third.operation?.replayed : null },
        deadlocks: run.deadlocks,
      },
      `${said(run.answer)} / ${said(again)} / ${said(third)}`,
    ).toEqual({
      waited: [true, true, true, true],
      answer: 'operation_in_progress',
      busy: true,
      merges: ['ok', 'ok', 'ok', 'ok'],
      afterGiveWay: { status: 'booked', provider: { refunds: 0, charges: 0 } },
      again: 'ok',
      booking: { on: true, status: 'cancelled', payment: 'refunded' },
      refunds: { refunds: 1, micros: run.booking.paidMicros },
      provider: { refunds: 1, charges: 0 },
      third: { code: 'ok', same: true, replayed: true },
      deadlocks: 0,
    });
  }, LONG);

  it('the rest-due job whose booking four merges in a chain move while it runs: after four moved runs it gives way (operation_in_progress), charging nothing; handed again under the same operation id it charges the last kept Contact’s card once, and a third time answers that charge again with nothing more charged; no deadlock broken', async () => {
    const operationId = randomUUID();
    const eventId = newId();
    const run = await ladder(4, 'charge', operationId, eventId);
    const last = run.chain[4] ?? '';
    const afterGiveWay = since(run.mark);
    const again = await chargeOnce(run.booking.id, eventId, operationId);
    const third = await chargeOnce(run.booking.id, eventId, operationId);
    const row = await bookingRow(run.booking.id);
    tally.natural['rest job ladder of 4'] = JSON.stringify({ waited: run.waited, answer: said(run.answer).slice(0, 200), again: said(again).slice(0, 120), third: said(third).slice(0, 120), deadlocks: run.deadlocks });
    expect(
      {
        waited: run.waited,
        answer: code(run.answer),
        busy: /being merged/.test(busyOf(run.answer)),
        merges: run.merges,
        afterGiveWay,
        again: { code: code(again), charged: chargedOf(again) },
        booking: { on: row.contactId === last, payment: row.payment.status, due: row.payment.due?.amountMicros ?? 0 },
        restCharges: await cardCharges(run.chain),
        provider: since(run.mark),
        third: { code: code(third), charged: chargedOf(third), replayed: third.ok ? (third.operation as { replayed?: boolean } | null)?.replayed : null },
        named: await Promise.all(run.chain.slice(0, 4).map(naming)),
        deadlocks: run.deadlocks,
      },
      `${said(run.answer)} / ${said(again)} / ${said(third)}`,
    ).toEqual({
      waited: [true, true, true, true],
      answer: 'operation_in_progress',
      busy: true,
      merges: ['ok', 'ok', 'ok', 'ok'],
      afterGiveWay: { refunds: 0, charges: 0 },
      again: { code: 'ok', charged: true },
      booking: { on: true, payment: 'paid', due: 0 },
      restCharges: 1,
      provider: { refunds: 0, charges: 1 },
      third: { code: 'ok', charged: true, replayed: true },
      named: [{}, {}, {}, {}],
      deadlocks: 0,
    });
  }, LONG);
});
