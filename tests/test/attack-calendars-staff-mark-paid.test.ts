// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { EmailMessage } from '../src/fakes.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, BRAND, OWNER, allDay, code, freshDay, instant, must, ok, rest, said, userId } from './attack-calendars.ts';
import { fund } from './attack-email.ts';

const LONG = 5 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const LONDON = 'Europe/London';
const MARKER = `bayside-${TAG}`;
const CONFIRM = 'calendars.confirmations.send';
const STAFF_PRINCIPALS = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app'];

let h: Harness;
let payTool = 'payments.checkouts.complete';
let card = 'tok_fake_visa';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "setting Kim's hours");
  ok(await rest(h, OWNER).call('payments.manual-methods.update', { methods: [{ method: 'cash', on: true, instructions: 'Pay at the front desk on the day.' }] }), 'switching cash on');
  const how = await check<{ tool: string; card: string }>('checkout-call');
  payTool = how.tool;
  card = how.card;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T = void>(name: string, given: Record<string, string> = {}) => attackCheck<T>('calendars-top-tier.ts', name, { h, expect: acceptanceExpect, given });
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const admin = (): Driver => rest(h, ADMIN);
const visitorOn = (): Driver => h.anonymous(BRAND, 'Acme').driver('rest');
const gbp = (units: number) => ({ amountMicros: units * 1_000_000, currency: 'GBP' });

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
];
let met = 0;
function person(): { firstName: string; lastName: string; email: string } {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  return { firstName, lastName, email: `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase() };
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

interface Paid {
  calendarId: string;
  paymentAccountId: string;
}

async function paidCalendar(name: string): Promise<Paid> {
  const cal = await check<Paid>('paid-calendar', { name: `${name} ${TAG}`, holdSeconds: '3600' });
  ok(
    await admin().call('calendars.notifications.update', { calendarId: cal.calendarId, confirmations: [{ channel: 'email', subject: `Booked at Bayside Dental (${MARKER})`, body: 'See you then.' }], notifyStaff: false }),
    `${name} confirms by email`,
  );
  return cal;
}

let single: Paid | null = null;
const checkUp = async (): Promise<Paid> => (single ??= await paidCalendar('Bayside Dental check-up'));

let menu: { clean: string; polish: string } | null = null;
async function paidMenu(): Promise<{ clean: string; polish: string }> {
  if (menu) return menu;
  const clean = await paidCalendar('Bayside Dental deep clean');
  const polish = await paidCalendar('Bayside Dental polish');
  ok(
    await admin().call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: clean.calendarId, price: gbp(60), addOns: [] }, { calendarId: polish.calendarId, price: gbp(40), addOns: [] }] }] }),
    'setting the paid menu',
  );
  menu = { clean: clean.calendarId, polish: polish.calendarId };
  return menu;
}

interface Held {
  ids: string[];
  checkoutId: string;
  email: string;
}

async function held(): Promise<Held> {
  const cal = await checkUp();
  const p = person();
  const out = ok<{ id: string; status: string; checkout: { id: string } | null }>(await visitorOn().call('calendars.bookings.create', { calendarId: cal.calendarId, start: nextStart(), person: p }), `${p.firstName} holds a check-up`);
  must(out.status === 'held' && out.checkout !== null, `the booking is held with a checkout: ${out.status}`);
  return { ids: [out.id], checkoutId: out.checkout.id, email: p.email };
}

async function cashVisit(): Promise<Held & { orderId: string }> {
  const m = await paidMenu();
  const p = person();
  const out = ok<{ id: string; visit: { id: string }[]; checkout: { id: string } | null }>(
    await visitorOn().call('calendars.bookings.create', {
      calendarId: m.clean,
      start: nextStart(),
      person: p,
      services: [
        { calendarId: m.clean, addOnIds: [] },
        { calendarId: m.polish, addOnIds: [] },
      ],
    }),
    `${p.firstName} holds the visit`,
  );
  must(out.visit.length === 1 && out.checkout !== null, 'the visit has two bookings and a checkout');
  const placed = ok<{ order: { id: string } }>(await visitorOn().call(payTool, { id: out.checkout.id, method: 'cash' }), 'choosing to pay in cash');
  return { ids: [out.id, ...out.visit.map((b) => b.id)], checkoutId: out.checkout.id, email: p.email, orderId: placed.order.id };
}

let products = 0;
async function plainCashOrder(): Promise<{ checkoutId: string; orderId: string }> {
  const n = products++;
  const product = ok<{ prices: { id: string }[] }>(await rest(h, OWNER).call('payments.products.create', { name: `Whitening kit ${TAG} ${n}`, prices: [{ amount: gbp(25) }] }), 'adding a whitening kit');
  const started = ok<{ id: string }>(await visitorOn().call('payments.checkouts.create', { items: [{ priceId: product.prices[0]?.id ?? '', quantity: 1 }], customer: { email: `kit.${TAG}${n}@baysidedental.example` } }), 'starting a checkout');
  const placed = ok<{ order: { id: string } }>(await visitorOn().call(payTool, { id: started.id, method: 'cash' }), 'choosing to pay the kit in cash');
  return { checkoutId: started.id, orderId: placed.order.id };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await pause(300);
  }
}

const recipients = (m: EmailMessage) => [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.toLowerCase());
const confirmationsTo = (email: string) => h.fakes.email.sent.filter((m) => recipients(m).includes(email.toLowerCase()) && m.subject.includes(MARKER)).length;

async function bookings(ids: readonly string[]): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ status: string; payment: { status: string } }>('SELECT status, payment FROM bookings WHERE id = ANY ($1::uuid[]) ORDER BY start_at', [ids]);
  return rows.map((r) => `${r.status}/${r.payment.status}`);
}

async function paymentOf(checkoutId: string): Promise<{ status: string; method: string; provider: boolean } | null> {
  const row = (await h.pools.admin.query<{ status: string; method: string; provider_payment_id: string | null }>('SELECT status, method, provider_payment_id FROM payments.payments WHERE checkout_id = $1 ORDER BY id LIMIT 1', [checkoutId])).rows[0];
  return row ? { status: row.status, method: row.method, provider: row.provider_payment_id !== null } : null;
}

const checkoutStatus = async (id: string) => (await h.pools.admin.query<{ status: string }>('SELECT status FROM payments.checkouts WHERE id = $1', [id])).rows[0]?.status ?? 'missing';

const dbNow = async () => (await h.pools.admin.query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0]?.t ?? '';

async function entriesSince(since: string, ids: readonly string[], checkoutId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ action: string; principal_kind: string; principal_id: string }>(
    `SELECT DISTINCT e.id, e.action, e.principal_kind, e.principal_id FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE e.at > $1::timestamptz AND (l.record_id = ANY ($2::uuid[]) OR l.record_id IN (SELECT id FROM payments.payments WHERE checkout_id = $3::uuid) OR l.record_id = $3::uuid)
      ORDER BY e.action`,
    [since, ids, checkoutId],
  );
  return rows.map((r) => `${r.action} by ${r.principal_kind}${r.principal_kind === 'user' && r.principal_id === userId(h, ADMIN) ? ' (Acme Admin)' : ''}`);
}

const acmeTenant = (principal: TenantContext['principal']): TenantContext => {
  const acme = h.world.subAccount('Acme');
  return { accountId: acme.accountId, subAccountId: acme.id, principal, permissionVersion: 1 };
};

async function asOutcome(result: ReturnType<Harness['runtime']['run']>): Promise<Outcome> {
  const r = await result;
  return r.ok ? { ok: true, data: r.data, operation: null } : { ok: false, status: 400, error: r.error };
}

const wake = (bookingId: string, type: string): Promise<Outcome> =>
  asOutcome(h.runtime.run(CONFIRM, { eventId: newId(), type, recordKind: 'booking', recordId: bookingId }, { tenant: acmeTenant({ kind: 'system', id: CONFIRM }), surface: 'workflow' }));

const lastUnexpected = (): string => {
  const last = h.unexpectedErrors.at(-1);
  return last ? `${last.tool}: ${last.error instanceof Error ? last.error.message : String(last.error)}`.slice(0, 600) : '';
};

describe('a confirmation wake-up', () => {
  it('for a booking still held and unpaid sends nothing, whichever event wakes it (a payment-paid event, a confirmation that waited), and the booking stays held', async () => {
    const b = await held();
    const bookingId = b.ids[0] ?? '';
    const woken = [await wake(bookingId, 'calendars.booking.payment-paid'), await wake(bookingId, 'calendars.booking.confirm-again')];
    await settle();
    expect(
      { woken: woken.map((o) => (o.ok ? (o.data as { sent: number }).sent : said(o))), confirmations: confirmationsTo(b.email), booking: await bookings(b.ids) },
      woken.map(said).join(' / '),
    ).toEqual({ woken: [0, 0], confirmations: 0, booking: ['held/pending'] });
  }, LONG);

  it('woken more than once (its payment by card, then two more wake-ups fired at once) confirms a booking once', async () => {
    const b = await held();
    const bookingId = b.ids[0] ?? '';
    ok(await visitorOn().call(payTool, { id: b.checkoutId, card }), 'the patient pays by card');
    await settle();
    const afterPaid = confirmationsTo(b.email);
    const again = await Promise.all([wake(bookingId, 'calendars.booking.confirm-again'), wake(bookingId, 'calendars.booking.confirm-again')]);
    await settle();
    expect({ afterPaid, again: again.map(code), confirmations: confirmationsTo(b.email), booking: await bookings(b.ids) }, again.map(said).join(' / ')).toEqual({
      afterPaid: 1,
      again: ['ok', 'ok'],
      confirmations: 1,
      booking: ['booked/paid'],
    });
  }, LONG);
});

describe('staff paying a held booking by hand', () => {
  it("regression: a staff mark-paid of a held visit's cash order books every booking of it and sends exactly one confirmation; the payment stays cash, and every entry about it names the staff User, none the provider", async () => {
    const v = await cashVisit();
    const since = await dbNow();
    const marked = await admin().call('payments.orders.mark-paid', { id: v.orderId, note: 'Paid in cash at the front desk' });
    const fault = lastUnexpected();
    await settle();
    const entries = await entriesSince(since, v.ids, v.checkoutId);
    expect(
      {
        marked: code(marked),
        bookings: await bookings(v.ids),
        confirmations: confirmationsTo(v.email),
        payment: await paymentOf(v.checkoutId),
        byStaff: entries.length > 0 && entries.every((e) => e.endsWith('by user (Acme Admin)')),
        byProvider: entries.filter((e) => e.includes('by provider')),
      },
      `${said(marked)} ${fault} ${JSON.stringify(entries)}`,
    ).toEqual({
      marked: 'ok',
      bookings: ['booked/paid', 'booked/paid'],
      confirmations: 1,
      payment: { status: 'succeeded', method: 'cash', provider: false },
      byStaff: true,
      byProvider: [],
    });
  }, LONG);

  it("a staff mark-unpaid of a held visit's cash order calls it off on the same route: its payment and checkout fail, the bookings stay held to run out, nothing is confirmed, and the entry names the staff User", async () => {
    const v = await cashVisit();
    const since = await dbNow();
    const unpaid = await admin().call('payments.orders.mark-unpaid', { id: v.orderId, reason: 'The patient never came to pay.' });
    await settle();
    const entries = await entriesSince(since, v.ids, v.checkoutId);
    expect(
      { unpaid: code(unpaid), payment: (await paymentOf(v.checkoutId))?.status, checkout: await checkoutStatus(v.checkoutId), bookings: await bookings(v.ids), confirmations: confirmationsTo(v.email), entries },
      `${said(unpaid)} ${lastUnexpected()}`,
    ).toEqual({
      unpaid: 'ok',
      payment: 'failed',
      checkout: 'failed',
      bookings: ['held/pending', 'held/pending'],
      confirmations: 0,
      entries: ['payments.orders.mark-unpaid by user (Acme Admin)'],
    });
  }, LONG);

  it("regression: staff completing a held booking's checkout at the desk (payments.checkouts.complete, by card) book it and confirm it once, with every entry about it naming the staff User", async () => {
    const b = await held();
    const since = await dbNow();
    const paid = await admin().call(payTool, { id: b.checkoutId, card });
    const fault = lastUnexpected();
    await settle();
    const entries = await entriesSince(since, b.ids, b.checkoutId);
    expect(
      { paid: code(paid), booking: await bookings(b.ids), confirmations: confirmationsTo(b.email), byStaff: entries.length > 0 && entries.every((e) => e.endsWith('by user (Acme Admin)')) },
      `${said(paid)} ${fault} ${JSON.stringify(entries)}`,
    ).toEqual({ paid: 'ok', booking: ['booked/paid'], confirmations: 1, byStaff: true });
  }, LONG);
});

async function appKey(): Promise<Driver> {
  const made = ok<{ key: { id: string }; secret: string }>(
    await rest(h, OWNER, null).call('keys.create', { name: `front desk app ${TAG} ${newId().slice(-4)}`, kind: 'scoped', rights: { contacts: ['view'], payments: ['view', 'edit'], calendars: ['view'] } }),
    "the Owner's key",
  );
  return h.app({ id: made.key.id, secret: made.secret }, { subAccount: 'Acme' }).driver('rest');
}

let flows = 0;
async function workflowMarksPaid(order: { checkoutId: string; orderId: string }): Promise<{ code: string; said: string }> {
  const n = flows++;
  const runner = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: 'Front', lastName: `Desk ${n}`, email: `desk.${TAG}${n}@baysidedental.example` }), 'a Contact to run it on');
  const step = { id: `paid${n}`, kind: 'tool', tool: 'payments.orders.mark-paid', input: { id: order.orderId }, next: null };
  const wf = ok<{ id: string }>(await admin().call('workflows.create', { name: `Mark the cash paid ${TAG} ${n}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'creating the workflow');
  ok(await admin().call('workflows.publish', { id: wf.id }), 'publishing it');
  const started = ok<{ enrollments: { id: string }[] }>(await admin().call('workflows.enrol', { workflowId: wf.id, recordIds: [runner.id] }), 'enrolling the Contact');
  let rested = '';
  for (let i = 0; i < 60; i++) {
    await settle();
    const e = ok<{ status: string; waitingOn: unknown; log: unknown[] }>(await admin().call('workflows.enrollments.get', { id: started.enrollments[0]?.id ?? '' }), 'reading the Enrollment');
    rested = JSON.stringify({ status: e.status, waitingOn: e.waitingOn, last: e.log.at(-1) }).slice(0, 300);
    if (e.status !== 'active' || e.waitingOn !== null) break;
  }
  const paid = (await paymentOf(order.checkoutId))?.status === 'succeeded';
  return { code: paid ? 'ok' : 'not paid', said: rested };
}

describe('agents, workflows and Apps marking a visit’s cash order paid', () => {
  it('mark-paid still lists exactly the staff principals, none more', () => {
    expect([...(h.registry.get('payments.orders.mark-paid')?.principals ?? [])]).toEqual(STAFF_PRINCIPALS);
  });

  it("regression: a Connected assistant, the in-app assistant, a Routine, a workflow step and an App marking a held visit's cash order paid get what each gets marking any other cash order paid, and where that is done the visit is booked", async () => {
    const direct =
      (driver: () => Driver | Promise<Driver>) =>
      async (order: { orderId: string }): Promise<{ code: string; said: string }> => {
        const out = await (await driver()).call('payments.orders.mark-paid', { id: order.orderId });
        return { code: code(out), said: said(out).slice(0, 160) };
      };
    const callers: Record<string, (order: { checkoutId: string; orderId: string }) => Promise<{ code: string; said: string }>> = {
      'a Connected assistant': direct(() => h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp')),
      'the in-app assistant': direct(() => h.inAppAssistant(ADMIN, { subAccount: 'Acme' }).driver('internal')),
      'a Routine': direct(() => h.routine(ADMIN, { subAccount: 'Acme' }).driver('internal')),
      'a workflow step': workflowMarksPaid,
      'an App': direct(appKey),
    };
    const seen: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    const why: string[] = [];
    for (const [who, call] of Object.entries(callers)) {
      const onPlain = await call(await plainCashOrder());
      const v = await cashVisit();
      const onVisit = await call(v);
      await settle();
      seen[who] = { onVisit: onVisit.code, bookings: await bookings(v.ids) };
      want[who] = { onVisit: onPlain.code, bookings: onPlain.code === 'ok' ? ['booked/paid', 'booked/paid'] : ['held/pending', 'held/pending'] };
      why.push(`${who}: plain ${onPlain.code} ${onPlain.said} / visit ${onVisit.code} ${onVisit.said}`);
    }
    expect(seen, `${why.join(' | ')} ${lastUnexpected()}`).toEqual(want);
  }, 2 * LONG);
});
