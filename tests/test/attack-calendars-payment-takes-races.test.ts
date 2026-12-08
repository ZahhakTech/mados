// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { holdWrite } from '../src/hold.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, BRAND, OWNER, allDay, code, freshDay, instant, must, ok, rest, said, userId } from './attack-calendars.ts';
import { fund } from './attack-email.ts';

const LONG = 8 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const SETTLE_MS = 10_000;
const LONDON = 'Europe/London';
const TAKES = 'calendars.bookings.payment.takes';
const FOUND_TAKES = 'calendars.bookings.payment.found-takes';

const tally = { calls: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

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
  console.log(`CALENDARS-PAYMENT-TAKES ${JSON.stringify(tally)}`);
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

let day = '';
let hour = 24;
function nextStart(): string {
  if (hour > 17) {
    day = freshDay();
    hour = 8;
  }
  const at = instant(day, `${String(hour).padStart(2, '0')}:00`, LONDON);
  hour += 2;
  return at;
}

interface Menu {
  clean: string;
  polish: string;
  paymentAccountId: string;
}
let menu: Menu | null = null;
async function paidMenu(): Promise<Menu> {
  if (menu) return menu;
  const clean = await check<{ calendarId: string; paymentAccountId: string }>('paid-calendar', { name: `Bayside Dental deep clean ${TAG}`, refundFullHoursBefore: '48' });
  const polish = await check<{ calendarId: string; paymentAccountId: string }>('paid-calendar', { name: `Bayside Dental polish ${TAG}`, refundFullHoursBefore: '48' });
  const gbp = (units: number) => ({ amountMicros: units * 1_000_000, currency: 'GBP' });
  ok(
    await as(ADMIN).call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: clean.calendarId, price: gbp(60), addOns: [] }, { calendarId: polish.calendarId, price: gbp(40), addOns: [] }] }] }),
    'setting the paid menu',
  );
  menu = { clean: clean.calendarId, polish: polish.calendarId, paymentAccountId: clean.paymentAccountId };
  return menu;
}

interface Visit {
  ids: string[];
  checkoutId: string;
  contactId: string;
}

const bookedContact = async (id: string): Promise<string> => (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM bookings WHERE id = $1', [id])).rows[0]?.contact_id ?? '';

async function heldVisit(p: Patient): Promise<Visit> {
  const m = await paidMenu();
  const held = ok<{ id: string; contactId: string; visit: { id: string }[]; checkout?: { id: string } | null }>(
    await visitorOn().call('calendars.bookings.create', {
      calendarId: m.clean,
      start: nextStart(),
      person: { firstName: p.firstName, lastName: p.lastName, email: p.email },
      services: [
        { calendarId: m.clean, addOnIds: [] },
        { calendarId: m.polish, addOnIds: [] },
      ],
    }),
    `${p.firstName} holds the visit`,
  );
  const holder = await bookedContact(held.id);
  must(holder === p.id, `the visit is ${p.firstName}'s: ${holder}`);
  must(held.visit.length === 1, 'the visit has two bookings');
  return { ids: [held.id, ...held.visit.map((b) => b.id)], checkoutId: held.checkout?.id ?? '', contactId: holder };
}

const pay = (v: Visit): Send => () => visitorOn().call(payTool, { id: v.checkoutId, card });

async function deliverSince(v: Visit, from: number): Promise<void> {
  const m = await paidMenu();
  for (const c of h.fakes.payments.sent.slice(from)) {
    await check('deliver', { paymentAccountId: m.paymentAccountId, event: JSON.stringify({ type: 'payment.succeeded', data: { paymentId: c.id, amountMicros: c.amountMicros, currency: c.currency, checkoutId: v.checkoutId } }) });
  }
}

async function paidVisit(p: Patient): Promise<Visit> {
  const v = await heldVisit(p);
  const from = h.fakes.payments.sent.length;
  ok(await pay(v)(), 'paying the visit');
  await deliverSince(v, from);
  for (let i = 0; i < 80; i++) {
    if ((await visitRows(v)).every((r) => r.status === 'booked')) return v;
    await pause(250);
  }
  throw new Error(`visit ${v.ids[0] ?? ''} never read booked after its payment`);
}

const cancel = (id: string): Send => send(ADMIN, 'calendars.bookings.cancel', { id });
const merge = (keepId: string, mergeId: string): Send => send(OWNER, 'contacts.merge.apply', { keepId, mergeId });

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

async function visitRows(v: Visit): Promise<{ id: string; contactId: string; status: string; payment: string }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; contact_id: string; status: string; payment: { status: string } }>('SELECT id, contact_id, status, payment FROM bookings WHERE id = ANY ($1::uuid[]) ORDER BY start_at', [v.ids]);
  return rows.map((r) => ({ id: r.id, contactId: r.contact_id, status: r.status, payment: r.payment.status }));
}

async function money(v: Visit): Promise<{ payments: number; takenMicros: number; refundedMicros: number; refunds: number }> {
  const row = (
    await h.pools.admin.query<{ n: number; taken: string; refunded: string; refunds: number }>(
      `SELECT count(*)::int AS n, coalesce(sum(p.amount_micros), 0)::text AS taken, coalesce(sum(p.refunded_micros), 0)::text AS refunded,
              (SELECT count(*)::int FROM payments.refunds r JOIN payments.payments q ON q.id = r.payment_id WHERE q.checkout_id = $1) AS refunds
         FROM payments.payments p WHERE p.checkout_id = $1 AND p.status = 'succeeded'`,
      [v.checkoutId],
    )
  ).rows[0];
  return { payments: row?.n ?? 0, takenMicros: Number(row?.taken ?? 0), refundedMicros: Number(row?.refunded ?? 0), refunds: row?.refunds ?? 0 };
}

const provider = () => ({ charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length });
const since = (mark: { charges: number; refunds: number }) => {
  const now = provider();
  return { charges: now.charges - mark.charges, refunds: now.refunds - mark.refunds };
};

const NAMING = ['bookings', 'payments.payments', 'payments.checkouts', 'payments.orders'] as const;
async function naming(contactId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of NAMING) {
    const n = (await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE contact_id = $1`, [contactId])).rows[0]?.n ?? 0;
    if (n > 0) out[table] = n;
  }
  return out;
}

async function settledOnce(v: Visit, mark: { charges: number; refunds: number }) {
  const m = await money(v);
  const p = since(mark);
  return {
    statuses: (await visitRows(v)).map((r) => r.status),
    once: m.payments <= 1 && m.refunds <= m.payments && p.charges === m.payments && p.refunds === m.refunds,
    kept: m.takenMicros - m.refundedMicros,
    seen: { ...m, provider: p },
  };
}

describe('a service menu visit’s refunding cancel against the paying call that reports the visit', () => {
  it('with no race: paying the visit books both bookings once; cancelling it then refunds the payment once and cancels both (the check every round reads against)', async () => {
    const p = await patient();
    const mark = provider();
    const v = await paidVisit(p);
    const paid = { rows: (await visitRows(v)).map((r) => [r.status, r.payment]), money: await money(v), provider: since(mark) };
    const out = await cancel(v.ids[1] ?? '')();
    expect({ paid, cancelled: code(out), after: await settledOnce(v, mark) }, said(out)).toEqual({
      paid: { rows: [['booked', 'paid'], ['booked', 'paid']], money: { payments: 1, takenMicros: 100_000_000, refundedMicros: 0, refunds: 0 }, provider: { charges: 1, refunds: 0 } },
      cancelled: 'ok',
      after: { statuses: ['cancelled', 'cancelled'], once: true, kept: 0, seen: { payments: 1, takenMicros: 100_000_000, refundedMicros: 100_000_000, refunds: 1, provider: { charges: 1, refunds: 1 } } },
    });
  }, LONG);

  it('fired at once, over rounds (the cancel naming the later booking, then the payer): the cancel answers ok and the payment ok or refused; the visit ends cancelled, its payment taken once at most and refunded no more than once; no deadlock broken', async () => {
    const before = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < 6; round++) {
      const p = await patient();
      const v = await heldVisit(p);
      const mark = provider();
      const [a = 0, b = 0] = offsets(round);
      const named = round % 2 === 0 ? (v.ids[1] ?? '') : (v.ids[0] ?? '');
      const [cancelled, paid] = (await burst([cancel(named), pay(v)], [a, b])) as [Outcome, Outcome];
      await deliverSince(v, mark.charges);
      const after = await settledOnce(v, mark);
      seen.push(`${code(cancelled)}/${code(paid)}:paid ${after.seen.payments}, refunded ${after.seen.refunds}, kept ${after.kept}`);
      expect({ round, cancelled: code(cancelled), paid: ['ok', 'invalid_input', 'not_found'].includes(code(paid)) ? 'answered' : said(paid), statuses: after.statuses, once: after.once }, `${said(cancelled)} / ${said(paid)} / ${JSON.stringify(after.seen)}`).toEqual({
        round,
        cancelled: 'ok',
        paid: 'answered',
        statuses: ['cancelled', 'cancelled'],
        once: true,
      });
    }
    tally.natural['cancel against the paying call'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven: the paying call parked at its payment, holding the visit’s payer, makes the cancel wait; the cancel then refunds the payment once and cancels both bookings; nothing kept; no deadlock broken', async () => {
    const before = await deadlocks();
    const p = await patient();
    const v = await heldVisit(p);
    const mark = provider();
    const met = await parked({ table: 'payments.payments', match: { checkout_id: v.checkoutId } }, pay(v), cancel(v.ids[1] ?? ''));
    await deliverSince(v, mark.charges);
    const after = await settledOnce(v, mark);
    expect({ waited: met.waited, paid: code(met.first), cancelled: code(met.second), statuses: after.statuses, payments: after.seen.payments, refunds: after.seen.refunds, once: after.once, kept: after.kept, deadlocks: await deadlocksSince(before) }, `${said(met.first)} / ${said(met.second)}`).toEqual({
      waited: true,
      paid: 'ok',
      cancelled: 'ok',
      statuses: ['cancelled', 'cancelled'],
      payments: 1,
      refunds: 1,
      once: true,
      kept: 0,
      deadlocks: 0,
    });
  }, LONG);

  it('driven: the cancel parked at its write of the visit, holding its bookings, makes the paying call wait; no deadlock broken, the visit stays cancelled, and the payment, if taken, is taken once', async () => {
    const before = await deadlocks();
    const p = await patient();
    const v = await heldVisit(p);
    const mark = provider();
    const met = await parked({ table: 'bookings', match: { id: v.ids[0] ?? '', status: 'cancelled' } }, cancel(v.ids[1] ?? ''), pay(v));
    await deliverSince(v, mark.charges);
    const after = await settledOnce(v, mark);
    tally.natural['paying call behind a cancel'] = JSON.stringify({ paid: said(met.second).slice(0, 200), seen: after.seen, kept: after.kept });
    expect({ waited: met.waited, cancelled: code(met.first), paid: ['ok', 'invalid_input', 'not_found'].includes(code(met.second)) ? 'answered' : said(met.second), statuses: after.statuses, once: after.once, deadlocks: await deadlocksSince(before) }).toEqual({
      waited: true,
      cancelled: 'ok',
      paid: 'answered',
      statuses: ['cancelled', 'cancelled'],
      once: true,
      deadlocks: 0,
    });
  }, LONG);

  it('regression: a visit staff cancelled while it was held, then its checkout paid by the visitor: no money is kept against the cancelled visit, as the cancel closed its checkout', async () => {
    const p = await patient();
    const v = await heldVisit(p);
    const mark = provider();
    const cancelled = await cancel(v.ids[1] ?? '')();
    const paid = await pay(v)();
    await deliverSince(v, mark.charges);
    const after = await settledOnce(v, mark);
    tally.natural['a held visit cancelled, then paid'] = JSON.stringify({ cancelled: code(cancelled), paid: said(paid).slice(0, 200), rows: await visitRows(v), seen: after.seen, kept: after.kept });
    expect({ cancelled: code(cancelled), statuses: after.statuses, once: after.once, kept: after.kept }, said(paid)).toEqual({ cancelled: 'ok', statuses: ['cancelled', 'cancelled'], once: true, kept: 0 });
  }, LONG);
});

describe('a merge of the visit’s Contact while the visit is being paid', () => {
  it('fired at once, over rounds (the visit’s Contact merged away, then another merged into it): the merge applies, the payment lands once and books the visit on the kept Contact, its checkout and payment with it; nothing names the merged-away Contact; no deadlock broken', async () => {
    const before = await deadlocks();
    for (let round = 0; round < 6; round++) {
      const p = await patient();
      const other = await patient();
      const v = await heldVisit(p);
      const [keep, gone] = round % 2 === 0 ? [other, p] : [p, other];
      const mark = provider();
      const [a = 0, b = 0] = offsets(round);
      const [merged, paid] = (await burst([merge(keep.id, gone.id), pay(v)], [a, b])) as [Outcome, Outcome];
      await deliverSince(v, mark.charges);
      const rows = await visitRows(v);
      expect(
        { round, merged: code(merged), paid: code(paid), rows: rows.map((r) => [r.contactId === keep.id, r.status, r.payment]), money: await money(v), provider: since(mark), onMerged: await naming(gone.id) },
        `${said(merged)} / ${said(paid)}`,
      ).toEqual({
        round,
        merged: 'ok',
        paid: 'ok',
        rows: [
          [true, 'booked', 'paid'],
          [true, 'booked', 'paid'],
        ],
        money: { payments: 1, takenMicros: 100_000_000, refundedMicros: 0, refunds: 0 },
        provider: { charges: 1, refunds: 0 },
        onMerged: {},
      });
    }
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven both ways: the paying call parked at its payment, holding the Contact, makes the merge wait, which then carries the paid visit; a merge parked at its write of the merged Contact makes the paying call wait, which then pays the visit on the kept Contact once; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    for (const first of ['pay', 'merge'] as const) {
      const keep = await patient();
      const p = await patient();
      const v = await heldVisit(p);
      const mark = provider();
      const met =
        first === 'pay'
          ? await parked({ table: 'payments.payments', match: { checkout_id: v.checkoutId } }, pay(v), merge(keep.id, p.id))
          : await parked({ table: 'records', match: { id: p.id } }, merge(keep.id, p.id), pay(v));
      await deliverSince(v, mark.charges);
      const [paid, merged] = first === 'pay' ? [met.first, met.second] : [met.second, met.first];
      out[first] = {
        waited: met.waited,
        paid: code(paid),
        merged: code(merged),
        rows: (await visitRows(v)).map((r) => [r.contactId === keep.id, r.status, r.payment]),
        money: await money(v),
        provider: since(mark),
        onMerged: await naming(p.id),
      };
    }
    const done = {
      waited: true,
      paid: 'ok',
      merged: 'ok',
      rows: [
        [true, 'booked', 'paid'],
        [true, 'booked', 'paid'],
      ],
      money: { payments: 1, takenMicros: 100_000_000, refundedMicros: 0, refunds: 0 },
      provider: { charges: 1, refunds: 0 },
      onMerged: {},
    };
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({ pay: done, merge: done, deadlocks: 0 });
  }, LONG);
});

const acmeSystem = (id: string): TenantContext => {
  const acme = h.world.subAccount('Acme');
  return { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'system', id }, permissionVersion: 1 };
};

async function asOutcome(result: ReturnType<Harness['runtime']['run']>): Promise<Outcome> {
  const r = await result;
  return r.ok ? { ok: true, data: r.data, operation: null } : { ok: false, status: 400, error: r.error };
}

function foundTakes(bookingId: string, startedBy: string | null): Promise<Outcome> {
  return asOutcome(
    h.runtime.run(FOUND_TAKES, { bookingId }, { tenant: acmeSystem('payments.charges.look'), surface: 'workflow', ...(startedBy === null ? {} : { job: { entryId: newId(), startedBy } }) }),
  );
}

async function cedarBooking(): Promise<string> {
  const d = rest(h, OWNER, 'Cedar');
  const room = ok<{ id: string }>(await d.call('calendars.resources.create', { name: `Cedar chair ${TAG}`, timeZone: 'UTC', hours: allDay('UTC') }), 'a chair in Cedar').id;
  const cal = ok<{ id: string }>(
    await d.call('calendars.create', { name: `Cedar check-up ${TAG}`, timeZone: 'UTC', durationMinutes: 30, slotIntervalMinutes: 30, noticeMinutes: 0, windowDays: 1500, resources: { pick: 'all', resourceIds: [room] } }),
    'a Calendar in Cedar',
  ).id;
  const contact = ok<{ id: string }>(await d.call('contacts.create', { firstName: 'Nora', lastName: 'Lindqvist', email: `nora.${TAG}@baysidedental.example` }), 'a patient in Cedar').id;
  return ok<{ id: string }>(await d.call('calendars.bookings.create', { calendarId: cal, contactId: contact, start: instant(freshDay(), '09:00', 'UTC') }), 'a booking in Cedar').id;
}

describe('calendars.bookings.payment.takes and .found-takes, the reads naming what the report locks', () => {
  it('each answers ids alone (bookingIds and contactIds), reads, writes no table, and runs only inside Payments’ own calls (.takes inside the paying calls for staff and their agents, a visitor or a provider, .found-takes inside the platform’s looks at pending charges and refunds, settling)', () => {
    const shape = (name: string) => {
      const t = h.registry.get(name);
      const output = t?.output as { shape?: Record<string, unknown> } | undefined;
      return { keys: Object.keys(output?.shape ?? {}).sort(), actionClass: t?.actionClass, tables: t?.tables, principals: t?.principals, nestedIn: t?.nestedIn, settles: t?.settles ?? false };
    };
    expect({ takes: shape(TAKES), found: shape(FOUND_TAKES) }).toEqual({
      takes: {
        keys: ['bookingIds', 'contactIds'],
        actionClass: 'read',
        tables: [],
        principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app', 'visitor', 'provider'],
        nestedIn: ['payments.checkouts.complete', 'payments.checkout-pages.checked', 'payments.events.receive', 'payments.orders.mark-paid', 'payments.orders.mark-unpaid'],
        settles: false,
      },
      found: { keys: ['bookingIds', 'contactIds'], actionClass: 'read', tables: [], principals: ['system'], nestedIn: ['payments.charges.look', 'payments.refunds.look'], settles: true },
    });
  });

  it('.found-takes run inside the look names a visit’s bookings and its Contact as ids alone, and changes nothing; another Sub-account’s booking names nothing, as an id naming no booking; called with nothing around it, or inside another call, it is not found; .takes called straight by the visitor or by staff is refused', async () => {
    const p = await patient();
    const v = await heldVisit(p);
    const versions = async () => (await h.pools.admin.query<{ version: string }>('SELECT version FROM records WHERE id = ANY ($1::uuid[]) ORDER BY id', [[...v.ids, v.contactId]])).rows.map((r) => r.version);
    const versionsBefore = await versions();
    const inLook = await foundTakes(v.ids[1] ?? '', 'payments.charges.look');
    const cedar = await foundTakes(await cedarBooking(), 'payments.charges.look');
    const missing = await foundTakes(newId(), 'payments.charges.look');
    const alone = await foundTakes(v.ids[0] ?? '', null);
    const elsewhere = await foundTakes(v.ids[0] ?? '', 'payments.checkouts.complete');
    const byVisitor = await visitorOn().call(TAKES, { bookingId: v.ids[0] ?? '' });
    const byStaff = await as(ADMIN).call(TAKES, { bookingId: v.ids[0] ?? '' });
    const answered = (o: Outcome) => (o.ok ? Object.keys(o.data as object) : []);
    tally.natural['the reads called'] = JSON.stringify({ inLook: said(inLook), alone: said(alone), byVisitor: said(byVisitor), byStaff: said(byStaff) });
    expect(
      {
        inLook: inLook.ok ? inLook.data : said(inLook),
        unchanged: JSON.stringify(await versions()) === JSON.stringify(versionsBefore),
        cedar: cedar.ok ? cedar.data : said(cedar),
        missing: missing.ok ? missing.data : said(missing),
        alone: code(alone),
        elsewhere: code(elsewhere),
        byVisitor: ['not_found', 'unauthenticated', 'forbidden', 'unknown_tool'].includes(code(byVisitor)) ? 'refused' : said(byVisitor),
        byStaff: ['not_found', 'unknown_tool', 'forbidden'].includes(code(byStaff)) ? 'refused' : said(byStaff),
        keys: answered(inLook).sort(),
      },
    ).toEqual({
      inLook: { bookingIds: [...v.ids].sort(), contactIds: [v.contactId] },
      unchanged: true,
      cedar: { bookingIds: [], contactIds: [] },
      missing: { bookingIds: [], contactIds: [] },
      alone: 'not_found',
      elsewhere: 'not_found',
      byVisitor: 'refused',
      byStaff: 'refused',
      keys: ['bookingIds', 'contactIds'],
    });
  }, LONG);
});

const REFUND_LOOK = 'payments.refunds.look';
const gbp = (units: number) => ({ amountMicros: units * 1_000_000, currency: 'GBP' });

interface Pending {
  v: Visit;
  p: Patient;
  paymentId: string;
  refundId: string;
}

async function pendingRefund(p: Patient): Promise<Pending> {
  const v = await paidVisit(p);
  const paymentId = (await h.pools.admin.query<{ id: string }>("SELECT id::text FROM payments.payments WHERE checkout_id = $1 AND status = 'succeeded'", [v.checkoutId])).rows[0]?.id;
  must(paymentId !== undefined, 'the visit has no payment');
  h.fakes.payments.behaveNextRefund('timeout-after-accept');
  const asked = ok<{ refund: { id: string; status: string } }>(await as(ADMIN).call('payments.refunds.create', { paymentId, amount: gbp(10), reason: 'A goodwill discount for the wait.' }), 'refunding £10, its answer lost');
  must(asked.refund.status === 'pending', `the refund is ${asked.refund.status}, not pending`);
  await h.pools.admin.query(
    `INSERT INTO payments.refund_looks (sub_account_id, account_id, refund_id, first_seen, next_at, raised_at, looks, pending_then)
     SELECT sub_account_id, account_id, id, now() - interval '3 minutes', now() + interval '1 hour', now(), 1, interval '3 minutes' FROM payments.refunds WHERE id = $1`,
    [asked.refund.id],
  );
  return { v, p, paymentId, refundId: asked.refund.id };
}

const look = (): Send => () =>
  asOutcome(
    h.runtime.run(REFUND_LOOK, { eventId: newId(), type: 'payments.refunds-look', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: new Date().toISOString() }, { tenant: acmeSystem(REFUND_LOOK), surface: 'workflow' }),
  );

async function refundNow(r: Pending): Promise<{ refund: string; refundedMicros: number }> {
  const row = (await h.pools.admin.query<{ status: string; refunded: string }>('SELECT r.status, p.refunded_micros::text AS refunded FROM payments.refunds r JOIN payments.payments p ON p.id = r.payment_id WHERE r.id = $1', [r.refundId])).rows[0];
  return { refund: row?.status ?? 'missing', refundedMicros: Number(row?.refunded ?? 0) };
}

async function heldNow(ids: readonly string[]): Promise<boolean[]> {
  const out: boolean[] = [];
  for (const id of ids) {
    try {
      await h.pools.admin.query('SELECT 1 FROM records WHERE id = $1 FOR UPDATE NOWAIT', [id]);
      out.push(false);
    } catch (error) {
      out.push((error as { code?: string }).code === '55P03');
    }
  }
  return out;
}

const looked = (o: Outcome) => (o.ok ? (o.data as { looked: number }).looked : said(o));

const CANCELLED = { statuses: ['cancelled', 'cancelled'], refund: 'succeeded', refundedMicros: 100_000_000, provider: { charges: 0, refunds: 1 } };

describe('the platform’s look at pending refunds settling a visit’s refund, against a cancel and a merge', () => {
  it('parked at its settle of the visit’s pending refund, the look holds every booking of the visit and the visit’s Contact (none can be taken meanwhile); let go, it settles the refund once, with nothing more asked of the provider', async () => {
    const r = await pendingRefund(await patient());
    const mark = provider();
    const held = await holdWrite(h, 'payments.refunds', { id: r.refundId, status: 'succeeded' });
    const looking = look()();
    let holds: boolean[];
    try {
      await held.reached('the look');
      holds = await heldNow([...r.v.ids, r.v.contactId]);
    } finally {
      await held.release();
    }
    const out = await looking;
    expect({ holds, looked: looked(out), after: await refundNow(r), provider: since(mark) }, said(out)).toEqual({
      holds: [true, true, true],
      looked: 1,
      after: { refund: 'succeeded', refundedMicros: 10_000_000 },
      provider: { charges: 0, refunds: 0 },
    });
  }, LONG);

  it('fired at once, over rounds, against a cancel of the visit (naming the later booking, then the payer) and a merge of its Contact (merged away, then another merged into it): each answers, the refund settles once, the cancel refunds the rest once or the merge carries the visit; no deadlock broken', async () => {
    const before = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < 4; round++) {
      const [a = 0, b = 0] = offsets(round);
      if (round < 2) {
        const r = await pendingRefund(await patient());
        const mark = provider();
        const named = round % 2 === 0 ? (r.v.ids[1] ?? '') : (r.v.ids[0] ?? '');
        const [lookOut, cancelled] = (await burst([look(), cancel(named)], [a, b])) as [Outcome, Outcome];
        seen.push(`cancel ${round}: ${code(lookOut)}/${code(cancelled)}`);
        expect({ round, looked: looked(lookOut), cancelled: code(cancelled), statuses: (await visitRows(r.v)).map((x) => x.status), ...(await refundNow(r)), provider: since(mark) }, `${said(lookOut)} / ${said(cancelled)}`).toEqual({
          round,
          looked: 1,
          cancelled: 'ok',
          ...CANCELLED,
        });
      } else {
        const p = await patient();
        const other = await patient();
        const r = await pendingRefund(p);
        const [keep, gone] = round % 2 === 0 ? [other, p] : [p, other];
        const mark = provider();
        const [lookOut, merged] = (await burst([look(), merge(keep.id, gone.id)], [a, b])) as [Outcome, Outcome];
        seen.push(`merge ${round}: ${code(lookOut)}/${code(merged)}`);
        expect(
          { round, looked: looked(lookOut), merged: code(merged), rows: (await visitRows(r.v)).map((x) => [x.contactId === keep.id, x.status]), ...(await refundNow(r)), provider: since(mark), onMerged: await naming(gone.id) },
          `${said(lookOut)} / ${said(merged)}`,
        ).toEqual({
          round,
          looked: 1,
          merged: 'ok',
          rows: [
            [true, 'booked'],
            [true, 'booked'],
          ],
          refund: 'succeeded',
          refundedMicros: 10_000_000,
          provider: { charges: 0, refunds: 0 },
          onMerged: {},
        });
      }
    }
    tally.natural['the refund look against a cancel or a merge'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven both ways: the look parked at its settle makes a cancel of the visit and a merge of its Contact wait; a cancel parked at its write of the visit, and a merge parked at its write of the merged Contact, make the look wait; each ends as fired at once; no deadlock broken', async () => {
    const before = await deadlocks();
    const out: Record<string, unknown> = {};
    for (const first of ['look', 'cancel'] as const) {
      const r = await pendingRefund(await patient());
      const mark = provider();
      const met =
        first === 'look'
          ? await parked({ table: 'payments.refunds', match: { id: r.refundId, status: 'succeeded' } }, look(), cancel(r.v.ids[1] ?? ''))
          : await parked({ table: 'bookings', match: { id: r.v.ids[0] ?? '', status: 'cancelled' } }, cancel(r.v.ids[1] ?? ''), look());
      const [lookOut, cancelled] = first === 'look' ? [met.first, met.second] : [met.second, met.first];
      out[`${first} first, against a cancel`] = { waited: met.waited, looked: looked(lookOut), cancelled: code(cancelled), statuses: (await visitRows(r.v)).map((x) => x.status), ...(await refundNow(r)), provider: since(mark) };
    }
    for (const first of ['look', 'merge'] as const) {
      const keep = await patient();
      const p = await patient();
      const r = await pendingRefund(p);
      const mark = provider();
      const met =
        first === 'look'
          ? await parked({ table: 'payments.refunds', match: { id: r.refundId, status: 'succeeded' } }, look(), merge(keep.id, p.id))
          : await parked({ table: 'records', match: { id: p.id } }, merge(keep.id, p.id), look());
      const [lookOut, merged] = first === 'look' ? [met.first, met.second] : [met.second, met.first];
      out[`${first} first, against a merge`] = {
        waited: met.waited,
        looked: looked(lookOut),
        merged: code(merged),
        rows: (await visitRows(r.v)).map((x) => [x.contactId === keep.id, x.status]),
        ...(await refundNow(r)),
        provider: since(mark),
        onMerged: await naming(p.id),
      };
    }
    const cancelDone = { waited: true, looked: 1, cancelled: 'ok', ...CANCELLED };
    const mergeDone = { waited: true, looked: 1, merged: 'ok', rows: [[true, 'booked'], [true, 'booked']], refund: 'succeeded', refundedMicros: 10_000_000, provider: { charges: 0, refunds: 0 }, onMerged: {} };
    expect({ ...out, deadlocks: await deadlocksSince(before) }).toEqual({
      'look first, against a cancel': cancelDone,
      'cancel first, against a cancel': cancelDone,
      'look first, against a merge': mergeDone,
      'merge first, against a merge': mergeDone,
      deadlocks: 0,
    });
  }, LONG);
});
