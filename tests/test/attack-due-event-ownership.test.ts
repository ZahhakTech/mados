// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { holdWrite, type HeldWrite } from '../src/hold.ts';
import { CARD, code, deliver, ok, payAccount, rest, said, usd, visitor } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, passPeriodEnd, person, plan, readSub, saveCard, subscribe, transactionsOf } from './attack-payments-lifecycle.ts';
import { ADMIN, OWNER, contact, linkFor, roomCalendar } from './attack-calendars.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 6 * 60_000;
const TAG = newId().slice(-6);
const owner = () => rest(h);
const admin = () => rest(h, ADMIN);
const acme = () => h.world.subAccount('Acme');
const harbor = () => h.world.account('Harbor').id;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const renewKey = (subscriptionId: string) => `payments.subscription-renew:${subscriptionId}`;
const restKey = (bookingId: string) => `calendar-rest:${bookingId}`;
const REST_DUE = 'calendars.booking.rest-due';
const RENEW_TOOL = 'payments.subscriptions.renew';
const NOBODY_LISTENS = 'due-keys.nobody-listens';
const ACCOUNT_TOOL = 'brands.email-domain.daily-check';

async function poll<T>(check: () => Promise<T | null>, ms = 20_000): Promise<T | null> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null || Date.now() > until) return value;
    await sleep(200);
  }
}

interface DueRow {
  key: string;
  type: string;
  tool: string | null;
  recordKind: string | null;
  recordId: string | null;
  data: Record<string, unknown>;
  runAt: string;
  inMs: number;
  eventId: string | null;
}

async function dueRow(key: string, subAccountId: string | null = acme().id): Promise<DueRow | null> {
  const { rows } = await h.pools.admin.query<{ key: string; type: string; tool: string | null; record_kind: string | null; record_id: string | null; data: Record<string, unknown>; run_at: string; in_ms: number; event_id: string | null }>(
    `SELECT key, type, tool, record_kind, record_id::text, data, to_char(run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS run_at,
            (extract(epoch FROM run_at - now()) * 1000)::float8 AS in_ms, event_id::text
       FROM engine.scheduled_event WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2::uuid AND key = $3`,
    [harbor(), subAccountId, key],
  );
  const r = rows[0];
  return r ? { key: r.key, type: r.type, tool: r.tool, recordKind: r.record_kind, recordId: r.record_id, data: r.data, runAt: r.run_at, inMs: Number(r.in_ms), eventId: r.event_id } : null;
}

async function dueRows(prefix: string, subAccountId: string | null = acme().id): Promise<DueRow[]> {
  const { rows } = await h.pools.admin.query<{ key: string }>(
    'SELECT key FROM engine.scheduled_event WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2::uuid AND starts_with(key, $3) ORDER BY key',
    [harbor(), subAccountId, prefix],
  );
  const out: DueRow[] = [];
  for (const { key } of rows) {
    const row = await dueRow(key, subAccountId);
    if (row) out.push(row);
  }
  return out;
}

async function laterKeys(subAccountId: string | null): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ key: string }>(
    "SELECT key FROM engine.scheduled_event WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2::uuid AND run_at > now() + interval '1 hour' ORDER BY key",
    [harbor(), subAccountId],
  );
  return rows.map((r) => r.key);
}

const kept = (row: DueRow | null) => (row === null ? null : { type: row.type, tool: row.tool, runAt: row.runAt });

async function asOwner(subAccount: 'Acme' | null, sql: string, params: unknown[]): Promise<string> {
  const tenant: TenantContext = await h.tenant(OWNER, subAccount);
  try {
    await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => {
      await c.query(sql, params);
    });
    return 'committed';
  } catch (error) {
    const sqlState = (error as { code?: unknown }).code;
    return `refused ${typeof sqlState === 'string' ? sqlState : 'none'}: ${(error as Error).message}`;
  }
}

const refusedByTheEngine = (attempt: string) => attempt.startsWith('refused 42501:');

const scheduleWithNoTool = (row: DueRow, type: string) =>
  asOwner('Acme', `SELECT engine.schedule_event($1, $2, $3, $4::uuid, $5::jsonb, $6::timestamp AT TIME ZONE 'UTC', NULL)`, [row.key, type, row.recordKind, row.recordId, JSON.stringify(row.data), row.runAt]);

async function paymentsOf(contactId: string, subscriptionId: string): Promise<number> {
  return (await transactionsOf(h, contactId)).filter((t) => t.kind === 'payment' && t.subscriptionId === subscriptionId && t.status === 'succeeded').length;
}

const cancelNow = (id: string) => owner().call('payments.subscriptions.cancel', { id, at: 'now' });

const onTheHour = (ms: number) => new Date(Math.ceil((h.clock.now() + ms) / HOUR) * HOUR).toISOString();

interface DepositCalendar {
  id: string;
  paymentAccountId: string;
}

async function depositCalendar(name: string, reminded: boolean): Promise<DepositCalendar> {
  const account = await payAccount(h);
  const { cal } = await roomCalendar(h, {
    name: `${name} ${TAG}`,
    payment: { price: usd(60), deposit: usd(20), paymentAccountId: account.id, holdSeconds: 600, refundFullHoursBefore: null, chargeRestHoursBefore: 48 },
  });
  if (reminded) {
    ok(await admin().call('calendars.reminders.set', { calendarId: cal.id, reminders: [{ minutesBefore: 60, channel: 'email', body: `Bayside Dental: see you soon, {{contact.firstName}} (${TAG})` }], window: null }), 'the reminder an hour before');
  }
  return { id: cal.id, paymentAccountId: account.id };
}

interface BookingRow {
  status: string;
  payment: { due: { amountMicros: number } | null; paid: { amountMicros: number } | null; status: string } | null;
}

async function bookingRow(id: string): Promise<BookingRow | null> {
  const { rows } = await h.pools.admin.query<BookingRow>('SELECT status, payment FROM bookings WHERE id = $1', [id]);
  return rows[0] ?? null;
}

const bookedContact = async (id: string): Promise<string> => (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM bookings WHERE id = $1', [id])).rows[0]?.contact_id ?? '';
async function depositBooking(cal: DepositCalendar): Promise<{ id: string; contactId: string }> {
  const linkToken = await linkFor(h, cal.id);
  const held = ok<{ id: string; contactId: string; checkout?: { id: string } | null }>(
    await visitor(h).call('calendars.bookings.create', { calendarId: cal.id, linkToken, start: onTheHour(4 * DAY), person: { firstName: 'Vee' }, pay: 'deposit' }),
    'the visitor holds a time on the deposit',
  );
  const checkoutId = held.checkout?.id ?? '';
  const before = h.fakes.payments.sent.length;
  ok(await visitor(h).call('payments.checkouts.complete', { id: checkoutId, card: CARD }), 'paying the deposit');
  const charge = h.fakes.payments.sent[before];
  if (!charge) throw new Error('the fake provider took no charge for the deposit');
  ok(await deliver(h, cal.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency, checkoutId } }), 'the provider reports the deposit');
  const booked = await poll(async () => ((await bookingRow(held.id))?.status === 'booked' ? true : null));
  if (booked === null) throw new Error(`booking ${held.id} never read booked after its deposit`);
  const holder = await bookedContact(held.id);
  await saveCard(h, holder);
  return { id: held.id, contactId: holder };
}

const passRow = (row: DueRow) => h.clock.advance(Math.max(row.inMs, 0) + HOUR);

async function restCharged(id: string): Promise<boolean> {
  return (await poll(async () => ((await bookingRow(id))?.payment?.due ?? null) === null ? true : null, 15_000)) === true;
}

describe('engine.schedule_event with no tool on a key already kept', () => {
  it("regression: on a subscription's renewal it is refused: the key keeps payments.subscriptions.renew, and the renewal is charged at the period's end", async () => {
    const who = await person(h, 'Imogen', 'Achterberg');
    const { subscription: sub } = await subscribe(h, who, 45);
    try {
      const before = await dueRow(renewKey(sub.id));
      if (!before) throw new Error('the subscription keeps no renewal');
      const attempt = await scheduleWithNoTool(before, before.type);
      const after = await dueRow(renewKey(sub.id));
      await passPeriodEnd(h, sub.id);
      const renewals = (await paymentsOf(who.id, sub.id)) - 1;
      expect({ refused: refusedByTheEngine(attempt), row: kept(after), renewals }, `the Owner's schedule_event: ${attempt}`).toEqual({ refused: true, row: kept(before), renewals: 1 });
    } finally {
      await cancelNow(sub.id);
    }
  }, LONG);

  it("regression: on a booking's rest charge with another type it is refused: the key keeps calendars.booking.rest-due, and the rest is charged to the saved card when due", async () => {
    const cal = await depositCalendar('Bayside Dental implant consultation', false);
    const booking = await depositBooking(cal);
    const before = await dueRow(restKey(booking.id));
    if (!before) throw new Error('the booking keeps no rest charge');
    const attempt = await scheduleWithNoTool(before, NOBODY_LISTENS);
    const after = await dueRow(restKey(booking.id));
    await passRow(before);
    expect({ refused: refusedByTheEngine(attempt), row: kept(after), charged: await restCharged(booking.id) }, `the Owner's schedule_event: ${attempt}`).toEqual({
      refused: true,
      row: { type: REST_DUE, tool: null, runAt: before.runAt },
      charged: true,
    });
  }, LONG);
});

describe("engine.cancel_events('%')", () => {
  it("regression: in Acme it is refused and deletes nothing: every due event not yet due stays, and the subscription's renewal is charged at the period's end", async () => {
    const who = await person(h, 'Leopold', 'Nwachukwu');
    const { subscription: sub } = await subscribe(h, who, 33);
    try {
      const before = await laterKeys(acme().id);
      if (!before.includes(renewKey(sub.id))) throw new Error('the subscription keeps no renewal');
      const attempt = await asOwner('Acme', 'SELECT engine.cancel_events($1)', ['%']);
      const after = await laterKeys(acme().id);
      await passPeriodEnd(h, sub.id);
      const renewals = (await paymentsOf(who.id, sub.id)) - 1;
      expect({ refused: refusedByTheEngine(attempt), lost: before.filter((k) => !after.includes(k)), renewals }, `the Owner's cancel_events('%'): ${attempt}`).toEqual({ refused: true, lost: [], renewals: 1 });
    } finally {
      await cancelNow(sub.id);
    }
  }, LONG);

  it("regression: at Account scope it is refused and deletes nothing of the Account's own due events", async () => {
    const planted = `due-keys:${TAG}:check`;
    const plantedBy = await asOwner(null, `SELECT engine.schedule_event($1, $2, NULL, NULL, '{}'::jsonb, '2100-01-01T00:00:00Z', $3)`, [planted, ACCOUNT_TOOL, ACCOUNT_TOOL]);
    expect(plantedBy, 'the Owner plans the Account its own due work').toBe('committed');
    try {
      const before = await laterKeys(null);
      const attempt = await asOwner(null, 'SELECT engine.cancel_events($1)', ['%']);
      const after = await laterKeys(null);
      expect({ planted: before.includes(planted), refused: refusedByTheEngine(attempt), lost: before.filter((k) => !after.includes(k)) }, `the Owner's cancel_events('%') at Account scope: ${attempt}`).toEqual({
        planted: true,
        refused: true,
        lost: [],
      });
    } finally {
      await asOwner(null, 'SELECT engine.cancel_events($1)', [planted]);
    }
  }, LONG);
});

describe('due events the real flows move or drop', () => {
  it("a visitor's self-service move takes the reminders staff's booking planned to the new time, and their cancel drops them", async () => {
    const { cal } = await roomCalendar(h, { name: `Bayside Dental cleaning ${TAG}` });
    ok(await admin().call('calendars.reminders.set', { calendarId: cal.id, reminders: [{ minutesBefore: 60, channel: 'email', body: `Bayside Dental reminder for {{contact.firstName}} (${TAG})` }], window: null }), 'the reminder an hour before');
    const book = async (firstName: string, inMs: number) => {
      const contactId = await contact(h, { firstName, lastName: 'Okafor' });
      const made = ok<{ id: string }>(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId, start: onTheHour(inMs) }), `booking ${firstName}`);
      const token = ok<{ selfService: { token: string } | null }>(await admin().call('calendars.bookings.get', { id: made.id }), 'reading the booking').selfService?.token;
      if (!token) throw new Error(`booking ${made.id} has no self-service link`);
      return { id: made.id, token };
    };
    const moved = await book('Hannah', 5 * DAY);
    const dropped = await book('Tomasz', 6 * DAY);
    const reminders = async (id: string) => dueRows(`calendar-reminder:${id}:`);
    const movedBefore = await reminders(moved.id);
    const droppedBefore = await reminders(dropped.id);
    const start = ok<{ start: string }>(await admin().call('calendars.bookings.get', { id: moved.id }), 'reading the booking').start;
    const move = await visitor(h).call('calendars.bookings.reschedule', { id: moved.id, token: moved.token, start: new Date(Date.parse(start) + 2 * HOUR).toISOString() });
    const cancel = await visitor(h).call('calendars.bookings.cancel', { id: dropped.id, token: dropped.token });
    const movedAfter = await reminders(moved.id);
    const droppedAfter = await reminders(dropped.id);
    const minutesLater = movedAfter.map((r) => Math.round((Date.parse(`${r.runAt}Z`) - Date.parse(`${movedBefore[0]?.runAt ?? ''}Z`)) / 60_000));
    expect(
      { planned: [movedBefore.length, droppedBefore.length], move: code(move), cancel: code(cancel), movedTo: minutesLater, droppedLeft: droppedAfter.length },
      `move: ${said(move)} | cancel: ${said(cancel)}`,
    ).toEqual({ planned: [1, 1], move: 'ok', cancel: 'ok', movedTo: [120], droppedLeft: 0 });
  }, LONG);

  it("the payment provider's event settling a renewal it had not answered re-keeps the renewal at the next period's end, for the same tool", async () => {
    const who = await person(h, 'Benedikt', 'Oyelaran');
    const { subscription: sub } = await subscribe(h, who, 39);
    try {
      const periodEnd = Date.parse(sub.currentPeriodEnd);
      h.fakes.payments.unknownNext();
      await passPeriodEnd(h, sub.id);
      const waiting = await dueRow(renewKey(sub.id));
      const settled = h.fakes.payments.settleUnknown();
      const renewed = await poll(async () => {
        const now = await readSub(h, sub.id);
        return Date.parse(now.currentPeriodEnd) > periodEnd + 20 * DAY ? now : null;
      });
      const after = await dueRow(renewKey(sub.id));
      expect({
        waiting: waiting === null ? null : { tool: waiting.tool, soon: waiting.inMs < HOUR },
        settled: settled.length,
        periodMoved: renewed !== null,
        rekeyed: after === null ? null : { type: after.type, tool: after.tool, inDays: Math.round(after.inMs / DAY) >= 27 && Math.round(after.inMs / DAY) <= 32 },
      }).toEqual({ waiting: { tool: RENEW_TOOL, soon: true }, settled: 1, periodMoved: true, rekeyed: { type: waiting?.type, tool: RENEW_TOOL, inDays: true } });
    } finally {
      await cancelNow(sub.id);
    }
  }, LONG);

  it('a second trash of the same Contact while the Calendars follow job of the first is under way keeps the job: it runs again after, and the booking ends in the trash', async () => {
    const { cal } = await roomCalendar(h, { name: `Bayside Dental check-up ${TAG}` });
    const contactId = await contact(h, { firstName: 'Priya', lastName: 'Natarajan' });
    const booking = ok<{ id: string }>(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId, start: onTheHour(7 * DAY) }), 'booking Priya');
    const key = `calendars.contact-trash:${contactId}`;
    const hold: HeldWrite = await holdWrite(h, 'activity_log', { action: 'calendars.bookings.trash.follow' });
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await hold.release();
    };
    const unheld = async (call: Promise<Outcome>): Promise<Outcome> => {
      const waited = await Promise.race([call.then(() => false), sleep(15_000).then(() => true)]);
      if (waited) await release();
      return call;
    };
    let heldJob = true;
    let between: DueRow | null;
    const calls: Outcome[] = [];
    try {
      const first = owner().call('contacts.delete', { id: contactId });
      await hold.reached('the follow job of the first trash', 20_000).catch(() => (heldJob = false));
      calls.push(await unheld(first));
      calls.push(await unheld(owner().call('contacts.restore', { id: contactId })));
      calls.push(await unheld(owner().call('contacts.delete', { id: contactId })));
      between = await dueRow(key);
    } finally {
      await release();
    }
    await h.engine?.settle();
    const left = await poll(async () => ((await dueRow(key)) === null ? 'gone' : null));
    const { rows } = await h.pools.admin.query<{ trashed: boolean }>('SELECT deleted_at IS NOT NULL AS trashed FROM records WHERE id = $1', [booking.id]);
    expect(
      { held: heldJob, calls: calls.map(code), plannedAgain: between === null ? null : { eventId: between.eventId }, left, bookingTrashed: rows[0]?.trashed },
      `the job was ${heldJob ? 'held' : 'not held (its entry never came)'}; ${calls.map(said).join(' | ')}`,
    ).toEqual({ held: true, calls: ['ok', 'ok', 'ok'], plannedAgain: { eventId: null }, left: 'gone', bookingTrashed: true });
  }, LONG);

  it("an undo of a Payments change cancels the subscription's renewal: a resume undone leaves it paused, with no renewal", async () => {
    const who = await person(h, 'Margarethe', 'Oduya');
    const { subscription: sub } = await subscribe(h, who, 27);
    try {
      ok(await owner().call('payments.subscriptions.pause', { id: sub.id, action: 'pause' }), 'pausing it');
      const paused = await dueRow(renewKey(sub.id));
      const resumed = await owner().call('payments.subscriptions.pause', { id: sub.id, action: 'resume' });
      const afterResume = await dueRow(renewKey(sub.id));
      const entryId = resumed.ok ? (resumed.operation?.entryId ?? '') : '';
      const undone = await owner().call('activity-log.undo', { entryId });
      const afterUndo = await dueRow(renewKey(sub.id));
      expect(
        { paused, resume: code(resumed), afterResume: afterResume === null ? null : afterResume.tool, undo: code(undone), afterUndo, status: (await readSub(h, sub.id)).status },
        `resume: ${said(resumed)} | undo: ${said(undone)}`,
      ).toEqual({ paused: null, resume: 'ok', afterResume: RENEW_TOOL, undo: 'ok', afterUndo: null, status: 'paused' });
    } finally {
      await cancelNow(sub.id);
    }
  }, LONG);

  it("a booking page plans the reminders staff set and the deposit's rest charge, and the rest is charged to the saved card when due", async () => {
    const cal = await depositCalendar('Bayside Dental whitening', true);
    const booking = await depositBooking(cal);
    const reminders = await dueRows(`calendar-reminder:${booking.id}:`);
    const rest = await dueRow(restKey(booking.id));
    if (!rest) throw new Error('the booking keeps no rest charge');
    const planned = { reminders: reminders.map((r) => ({ type: r.type, tool: r.tool })), rest: { type: rest.type, tool: rest.tool } };
    await passRow(rest);
    expect({ planned, charged: await restCharged(booking.id) }).toEqual({
      planned: { reminders: [{ type: 'calendars.reminder.due', tool: null }], rest: { type: REST_DUE, tool: null } },
      charged: true,
    });
  }, LONG);

  it('an order placed to be paid by cash keeps one release due event, and nobody paying, gives its stock back after the week and stays unpaid', async () => {
    ok(await owner().call('payments.manual-methods.update', { methods: [{ method: 'cash', on: true, instructions: 'Pay at the front desk when you collect.' }] }), 'switching cash on');
    const product = await plan(h, [{ amount: usd(58) }], 'Acme', `Copper kettle ${TAG}`);
    const variantId = ok<{ variants: { id: string }[] }>(
      await owner().call('payments.products.update', { id: product.id, options: [{ option: 'Size', values: ['Standard'] }], variants: [{ options: { Size: 'Standard' }, stock: 2 }] }),
      'giving it stock',
    ).variants[0]?.id;
    const stockNow = async () => ok<{ variants: { stock: number | null }[] }>(await owner().call('payments.products.get', { id: product.id }), 'reading its stock').variants[0]?.stock;
    const checkoutId = ok<{ id: string }>(
      await visitor(h).call('payments.checkouts.create', { items: [{ priceId: product.prices[0]?.id ?? '', variantId, quantity: 1 }], customer: { email: `wilhelmina.adeyemi.${TAG}@example.com` } }),
      'starting the checkout',
    ).id;
    const placed = ok<{ order: { id: string } }>(await visitor(h).call('payments.checkouts.complete', { id: checkoutId, method: 'cash' }), 'placing the cash order');
    const release = await dueRow(`payments.order-release:${placed.order.id}`);
    const atOnce = await stockNow();
    await h.clock.advance(8 * DAY);
    for (let i = 0; i < 4; i++) {
      await h.engine?.settle();
      await sleep(150);
    }
    const status = ok<{ orders: { id: string; status: string }[] }>(await owner().call('payments.orders.list', { limit: 200 }), 'listing orders').orders.find((o) => o.id === placed.order.id)?.status;
    expect({ release: release === null ? null : release.tool, atOnce, after: await stockNow(), status, left: await dueRow(`payments.order-release:${placed.order.id}`) }).toEqual({
      release: 'payments.orders.release-unpaid',
      atOnce: 1,
      after: 2,
      status: 'unpaid',
      left: null,
    });
  }, LONG);
});
