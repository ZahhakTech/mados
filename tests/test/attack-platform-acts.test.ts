// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { appendAction } from '@mados/outbox';
import { newId, type TenantContext } from '@mados/shared';
import { FORMAT } from '@mados/workflows';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, ok, rest, OWNER } from './attack-records.ts';
import { connectNumber, phone } from './attack-conversations.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
  ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ADMIN = 'Acme Admin';
const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);
const sub = (name: string) => h.world.subAccount(name).id;
const harbor = () => h.world.account('Harbor').id;

class Rollback<T> extends Error {
  readonly value: T;
  constructor(value: T) {
    super('rolled back on purpose');
    this.value = value;
  }
}

async function rollingBack<T>(tenant: TenantContext, fn: (c: pg.PoolClient) => Promise<T>): Promise<T | string> {
  try {
    await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => {
      throw new Rollback(await fn(c));
    });
    return 'committed';
  } catch (error) {
    if (error instanceof Rollback) return error.value as T;
    return `refused: ${(error as Error).message}`;
  }
}

const refusedOr = (result: unknown) => (typeof result === 'string' && result.startsWith('refused') ? 'refused' : 'done');

async function raise(tenant: TenantContext, events: { type: string; data: Record<string, string | number | boolean | null>; recordKind?: string; recordId?: string }[]): Promise<void> {
  await h.db.withTenantClient(tenant, (c: pg.PoolClient) =>
    appendAction(
      c,
      tenant,
      {
        action: 'attack.raise',
        actionClass: 'irreversible',
        lines: [],
        events: events.map((e) => ({ type: e.type, schemaVersion: 1, data: e.data, ...(e.recordKind === undefined || e.recordId === undefined ? {} : { recordKind: e.recordKind, recordId: e.recordId }) })),
      },
      { tenantEntered: true },
    ),
  );
}

async function settle(): Promise<void> {
  await h.engine?.settle();
  await new Promise((resolve) => setTimeout(resolve, 250));
  await h.engine?.settle();
}

async function sentTo(contactId: string, marker: string): Promise<{ status: string; subject: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ status: string; subject: string | null }>(
    "SELECT status, subject FROM messages WHERE contact_id = $1 AND direction = 'outbound' AND (body LIKE $2 OR subject LIKE $2) ORDER BY at",
    [contactId, `%${marker}%`],
  );
  return rows;
}

async function deliver(paymentAccountId: string, event: { type: string; data: Record<string, unknown> }): Promise<Outcome> {
  const payload = JSON.stringify({ id: `evt_${newId()}`, type: event.type, data: event.data });
  const signature = createHmac('sha256', 'whsec_fake_provider_for_tests_only').update(payload).digest('hex');
  return h.anonymous('Harbor Digital').driver('rest').call('payments.events.receive', { provider: 'fake', paymentAccountId, payload, signature });
}

let acmePaying: Promise<string> | null = null;
function acmePay(): Promise<string> {
  acmePaying ??= (async () => {
    const { account } = ok<{ account: { id: string } }>(await rest(h, OWNER, 'Acme').call('payments.accounts.connect', { provider: 'fake' }), "connecting Acme's Payment account");
    expect((await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'platform' } })).ok, 'the account ready').toBe(true);
    return account.id;
  })();
  return acmePaying;
}

let harborSelling: Promise<string> | null = null;
function harborSells(): Promise<string> {
  harborSelling ??= (async () => {
    const owner = rest(h, OWNER, null);
    const { account } = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account");
    expect((await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } })).ok, 'the account ready').toBe(true);
    ok(await owner.call('brands.payment-account.set', { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: account.id }), 'Harbor Digital sells through it');
    return account.id;
  })();
  return harborSelling;
}

async function contact(input: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', { firstName: 'Ada', email: `ada-${newId()}@example.com`, ...input }), 'a Contact').id;
}

const DAY = 86_400_000;
let days = 0;
const FIRST_DAY = 200 + Math.floor(Math.random() * 400);
function ahead(hour = 10): string {
  const base = Math.floor(Date.now() / DAY) * DAY + (FIRST_DAY + ++days * 2) * DAY;
  return new Date(base + hour * 3_600_000).toISOString();
}

async function roomCalendar(options: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<string> {
  const admin = rest(h, `${subAccount} Admin`, subAccount);
  const weekly = (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const).map((day) => ({ day, windows: [{ opens: '00:00', closes: '24:00' }] }));
  const room = ok<{ id: string }>(await admin.call('calendars.resources.create', { name: `Room ${newId().slice(-6)}`, timeZone: 'UTC', hours: { timeZone: 'UTC', weekly, exceptions: [] } }), 'a Resource').id;
  return ok<{ id: string }>(
    await admin.call('calendars.create', {
      name: `Cal ${newId().slice(-6)}`,
      timeZone: 'UTC',
      durationMinutes: 30,
      slotIntervalMinutes: 30,
      noticeMinutes: 0,
      windowDays: 1500,
      resources: { pick: 'all', resourceIds: [room] },
      ...options,
    }),
    'a Calendar',
  ).id;
}

interface Booked {
  id: string;
  start: string;
  status: string;
  selfService: { token: string; link: string } | null;
}

async function book(calendarId: string, contactId: string, start = ahead(), subAccount = 'Acme'): Promise<Booked> {
  return ok<Booked>(await rest(h, `${subAccount} Admin`, subAccount).call('calendars.bookings.create', { calendarId, contactId, start }), 'booking');
}

describe('the platform acting as a Sub-account on business events (onEvents, platformCalls)', () => {
  it("regression: calendars.confirmations.send confirms a booking again for every calendars.booking.created any transaction raises: Kim, who may not send, has Ada texted three more times", async () => {
    await connectNumber(h, 'Acme');
    const marker = `confirm-${newId().slice(-6)}`;
    const calendarId = await roomCalendar();
    ok(await rest(h, ADMIN).call('calendars.notifications.update', { calendarId, confirmations: [{ channel: 'sms', body: `You are booked (${marker})` }], notifyStaff: false }), 'the Calendar texts a confirmation');
    const ada = await contact({ phone: phone() });
    const booking = await book(calendarId, ada);
    await settle();
    expect((await sentTo(ada, marker)).length, 'Ada is confirmed once').toBe(1);
    await asRole(h, 'Kim', { rights: { contacts: ['view'] } }, async () => {
      expect(say(await rest(h, 'Kim').call('conversations.send', { contactId: ada, channel: 'sms', body: 'hello' })), 'Kim through conversations.send').toBe('forbidden');
      const kim = await h.tenant('Kim', 'Acme');
      for (let i = 0; i < 3; i++) await raise(kim, [{ type: 'calendars.booking.created', recordKind: 'booking', recordId: booking.id, data: { bookingId: booking.id } }]);
    });
    await settle();
    expect((await sentTo(ada, marker)).length, "Ada's confirmations after Kim's three events").toBe(1);
  });

  it("regression: payments.receipts.send sends the recipient and the words a payments.receipt.due event carries: a visitor's transaction emails Ada, who paid nothing, words of its own as Acme", async () => {
    const marker = `receipt-${newId().slice(-6)}`;
    const ada = await contact();
    ok(await rest(h, OWNER).call('conversations.send', { contactId: await contact(), channel: 'email', subject: 'Hello', body: 'Welcome.' }), "Acme's first email, by its Owner");
    const visitor: TenantContext = { accountId: harbor(), subAccountId: sub('Acme'), principal: { kind: 'visitor', id: `page-${newId().slice(-6)}` }, permissionVersion: 1 };
    await raise(visitor, [{ type: 'payments.receipt.due', data: { contactId: ada, subject: `Your account is locked (${marker})`, body: 'Sign in again at https://acme-billing.example to keep it.' } }]);
    await settle();
    expect(await sentTo(ada, marker), 'what Acme sent Ada').toEqual([]);
  });

  it("regression: the platform's first email as a Sub-account fails inside: email_sending_connection_add's caller_may refuses the system principal, so Ada never gets her booking's emailed confirmation", async () => {
    const marker = `first-email-${newId().slice(-6)}`;
    const calendarId = await roomCalendar({}, 'Cedar');
    ok(
      await rest(h, 'Cedar Admin', 'Cedar').call('calendars.notifications.update', { calendarId, confirmations: [{ channel: 'email', subject: `Booked (${marker})`, body: 'See you then.' }], notifyStaff: false }),
      'the Calendar emails a confirmation',
    );
    const ada = await contact({}, 'Cedar');
    await book(calendarId, ada, ahead(), 'Cedar');
    await settle();
    expect((await sentTo(ada, marker)).length, 'the confirmations Cedar sent Ada').toBe(1);
  });

  it("a payments.receipt.due or calendars.booking.payment-paid event from a User's transaction is refused", async () => {
    const ada = await contact();
    const owner = await h.tenant(OWNER, 'Acme');
    const tried = async (type: string) =>
      refusedOr(
        await rollingBack(owner, (c) =>
          appendAction(c, owner, { action: 'attack.raise', actionClass: 'irreversible', lines: [], events: [{ type, schemaVersion: 1, data: { contactId: ada, subject: 'x', body: 'y', bookingId: newId(), booked: true } }] }, { tenantEntered: true }),
        ),
      );
    expect({ receipt: await tried('payments.receipt.due'), paid: await tried('calendars.booking.payment-paid') }).toEqual({ receipt: 'refused', paid: 'refused' });
  });

  it('the jobs on events are for the platform alone: a User or a visitor calling them directly finds no such tool', async () => {
    const input = { eventId: newId(), type: 'payments.receipt.due', recordId: null, data: { contactId: newId(), subject: 'x', body: 'y' } };
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    expect({
      owner: say(await rest(h, OWNER).call('payments.receipts.send', input)),
      visitor: say(await visitor.call('payments.receipts.send', input)) === 'ok' ? 'ran' : 'refused',
      confirmations: say(await rest(h, OWNER).call('calendars.confirmations.send', { ...input, type: 'calendars.booking.created' })),
    }).toEqual({ owner: 'unknown_tool', visitor: 'refused', confirmations: 'unknown_tool' });
  });
});

describe("a visitor's own booking (visitor.ownObject)", () => {
  it("a booking's self-service token moves and cancels that booking alone, in its own Sub-account, on the Calendar's slots", async () => {
    const calendarId = await roomCalendar();
    const mine = await book(calendarId, await contact());
    const theirs = await book(calendarId, await contact());
    const birchBooking = await book(await roomCalendar({}, 'Birch'), await contact({}, 'Birch'), ahead(), 'Birch');
    const token = mine.selfService?.token ?? '';
    expect(token, 'the booking has a self-service token').not.toBe('');
    const acme = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const birch = h.anonymous('Harbor Digital', 'Birch').driver('rest');
    const later = new Date(Date.parse(theirs.start) + 3_600_000).toISOString();
    const offGrid = new Date(Date.parse(mine.start) + 7 * 60_000).toISOString();
    const refusedUnless = (outcome: Outcome) => (outcome.ok ? 'done' : 'refused');
    const results = {
      'moving another booking': refusedUnless(await acme.call('calendars.bookings.reschedule', { id: theirs.id, start: later, token })),
      'cancelling another booking': refusedUnless(await acme.call('calendars.bookings.cancel', { id: theirs.id, token })),
      "editing its own booking's details": refusedUnless(await acme.call('calendars.bookings.update', { id: mine.id, token, notes: 'changed' })),
      'moving its own booking off the slots': say(await acme.call('calendars.bookings.reschedule', { id: mine.id, start: offGrid, token })),
      "Birch's booking on Birch's host": refusedUnless(await birch.call('calendars.bookings.cancel', { id: birchBooking.id, token })),
    };
    expect(results).toEqual({
      'moving another booking': 'refused',
      'cancelling another booking': 'refused',
      "editing its own booking's details": 'refused',
      'moving its own booking off the slots': 'invalid_input',
      "Birch's booking on Birch's host": 'refused',
    });
    const after = await h.pools.admin.query<{ id: string; status: string; start_at: Date }>('SELECT id, status, start_at FROM bookings WHERE id = ANY($1::uuid[])', [[mine.id, theirs.id, birchBooking.id]]);
    const shown = (rows: { id: string; status: string; start: string }[]) => rows.map((r) => `${r.id} ${r.status} ${new Date(r.start).toISOString()}`).sort();
    expect(shown(after.rows.map((r) => ({ id: r.id, status: r.status, start: r.start_at.toISOString() }))), 'the three bookings, unchanged').toEqual(shown([mine, theirs, birchBooking]));
    expect(say(await acme.call('calendars.bookings.cancel', { id: mine.id, token })), 'cancelling its own').toBe('ok');
  });
  it("regression: a visitor moves an occurrence of their series, or the whole series, to a start the Calendar does not offer: Ada moves hers to 11:07 and 10:07", async () => {
    const calendarId = await roomCalendar();
    const first = ahead(10);
    const day = (n: number) => new Date(Date.parse(first) + n * 7 * DAY).toISOString().slice(0, 10);
    const series = ok<Booked>(
      await rest(h, ADMIN).call('calendars.bookings.create', { calendarId, contactId: await contact(), start: first, recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: day(0), startsAt: '10:00', count: 3 } }),
      'a weekly series of three',
    );
    const token = series.selfService?.token ?? '';
    expect(token, 'the series has a self-service token').not.toBe('');
    const ada = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const move = (input: Record<string, unknown>) => ada.call('calendars.bookings.reschedule', { id: series.id, token, ...input });
    expect(say(await move({ occurrenceDate: day(1), start: `${day(1)}T11:00:00.000Z` })), 'the second to 11:00, a slot').toBe('ok');
    expect({
      'the third to 11:07': say(await move({ occurrenceDate: day(2), start: `${day(2)}T11:07:00.000Z` })),
      'the series to 10:07': say(await move({ seriesStartsAt: '10:07' })),
    }).toEqual({ 'the third to 11:07': 'invalid_input', 'the series to 10:07': 'invalid_input' });
  });
  it("regression: a visitor's multi-service visit at a start the first service's Calendar does not offer is refused, and staff still book that start by hand", async () => {
    const admin = rest(h, ADMIN);
    const first = await roomCalendar();
    const second = await roomCalendar();
    ok(
      await admin.call('calendars.menus.update', {
        categories: [{ name: 'Visit', services: [{ calendarId: first, price: { amountMicros: 0, currency: 'USD' }, addOns: [] }, { calendarId: second, price: { amountMicros: 0, currency: 'USD' }, addOns: [] }] }],
      }),
      "Acme's service menu",
    );
    for (const calendarId of [first, second]) ok(await admin.call('calendars.pages.update', { calendarId, published: true }), 'publishing its booking page');
    const services = [{ calendarId: first, addOnIds: [] }, { calendarId: second, addOnIds: [] }];
    const visit = (d: Driver, start: string, who: Record<string, unknown>) => d.call('calendars.bookings.create', { calendarId: first, services, start, ...who });
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const person = () => ({ person: { firstName: 'Vee', email: `vee-${newId()}@example.com` } });
    const onSlot = ahead(10);
    const offSlot = new Date(Date.parse(ahead(10)) + 7 * 60_000).toISOString();
    const staffOffSlot = new Date(Date.parse(ahead(10)) + 7 * 60_000).toISOString();
    expect({
      'a visitor on a slot': say(await visit(visitor, onSlot, person())),
      'a visitor off the slots': say(await visit(visitor, offSlot, person())),
      'staff off the slots': say(await visit(admin, staffOffSlot, { contactId: await contact() })),
    }).toEqual({ 'a visitor on a slot': 'ok', 'a visitor off the slots': 'invalid_input', 'staff off the slots': 'ok' });
  });
});

describe("a client's billing card (wallet 0012)", () => {
  it("the provider's reference is the migration role's alone, only staff who manage that Sub-account's billing set its card, and no User keeps or attaches a sign-up's card", async () => {
    const set = (tenant: TenantContext, subAccountId: string) =>
      rollingBack(tenant, (c) => c.query("SELECT wallet.billing_card_set($1, 'fake', NULL, 'tok_fake_visa', 'visa', '4242', 12, 2031)", [subAccountId])).then(refusedOr);
    const owner = await h.tenant(OWNER, null);
    const results = {
      "Harbor's Owner reads the provider's reference": refusedOr(await rollingBack(owner, (c) => c.query('SELECT provider_token FROM wallet.billing_card'))),
      "Harbor's Owner reads every column": refusedOr(await rollingBack(owner, (c) => c.query('SELECT * FROM wallet.billing_card'))),
      "Acme's Owner sets Birch's card": await set(await h.tenant('Acme Owner', 'Acme'), sub('Birch')),
      "Acme's built-in User sets Acme's card": await set(await h.tenant('Acme User', 'Acme'), sub('Acme')),
      "Juniper's Owner sets Acme's card": await set(await h.tenant('Owner of Juniper', null), sub('Acme')),
      'a plain write of the table': refusedOr(await rollingBack(await h.tenant('Acme Owner', 'Acme'), (c) => c.query("UPDATE wallet.billing_card SET last4 = '0000'"))),
      "a sign-up's card kept by a User": refusedOr(
        await rollingBack(owner, (c) => c.query(`SELECT wallet.signup_card_keep($1, $2, 'fake', 'evt_x', $3, '{"token": "saved_tok_fake_visa", "brand": "visa", "last4": "4242", "expMonth": 12, "expYear": 2031}'::jsonb)`, [harbor(), newId(), newId()])),
      ),
      "a sign-up's card attached by a User": refusedOr(await rollingBack(owner, (c) => c.query('SELECT wallet.signup_card_attach($1, $2, $3)', [harbor(), newId(), sub('Acme')]))),
      'reading the sign-up cards': refusedOr(await rollingBack(owner, (c) => c.query('SELECT provider_token FROM wallet.signup_card'))),
      "a sign-up paid by a User's transaction": refusedOr(await rollingBack(owner, (c) => c.query("SELECT account_signup_paid($1, 'fake', 'evt_x', 'pay_x', 1, 'USD', NULL)", [newId()]))),
    };
    expect(results).toEqual({
      "Harbor's Owner reads the provider's reference": 'refused',
      "Harbor's Owner reads every column": 'refused',
      "Acme's Owner sets Birch's card": 'refused',
      "Acme's built-in User sets Acme's card": 'refused',
      "Juniper's Owner sets Acme's card": 'refused',
      'a plain write of the table': 'refused',
      "a sign-up's card kept by a User": 'refused',
      "a sign-up's card attached by a User": 'refused',
      'reading the sign-up cards': 'refused',
      "a sign-up paid by a User's transaction": 'refused',
    });
    const seen = await rollingBack(await h.tenant('Acme Owner', 'Acme'), async (c) => (await c.query<{ sub: string }>('SELECT DISTINCT sub_account_id::text AS sub FROM wallet.billing_card')).rows.map((r) => r.sub));
    expect(seen, "the cards Acme's Owner sees").toEqual([sub('Acme')]);
  });
  it("regression: wallet.billing_card_set takes the card and its Payment account from its caller: Acme's Owner makes Ada's saved card (read from payments.cards) Acme's billing card, with no Payment account", async () => {
    await acmePay();
    await harborSells();
    const ada = await contact();
    ok(await rest(h, OWNER, 'Acme').call('payments.cards.save', { contactId: ada, card: 'tok_fake_visa', agreement: 'I agree to future charges by Acme.' }), "Ada's card saved with Acme");
    const { rows } = await h.pools.admin.query<{ token: string }>('SELECT provider_token AS token FROM payments.cards WHERE contact_id = $1', [ada]);
    const token = rows[0]?.token ?? '';
    const tool = await rest(h, 'Acme Owner', 'Acme').call('wallet.billing-card.set', { subAccountId: sub('Acme'), token });
    const direct = await rollingBack(await h.tenant('Acme Owner', 'Acme'), async (c) => {
      const read = (await c.query<{ token: string }>('SELECT provider_token AS token FROM payments.cards WHERE contact_id = $1', [ada])).rows[0]?.token ?? null;
      const v = (await c.query<{ v: string }>("SELECT wallet.billing_card_set($1, 'fake', NULL, $2, 'visa', '4242', 12, 2030)::text AS v", [sub('Acme'), read])).rows[0]?.v;
      return read === token && v !== undefined ? "Ada's card, set" : 'not set';
    });
    const toolSaid = tool.ok ? 'set' : tool.error.code === 'invalid_input' && tool.error.message.startsWith('The provider refused the card') ? 'the provider refused it' : `${tool.error.code}: ${tool.error.message}`;
    expect({ tool: toolSaid, direct: refusedOr(direct) === 'refused' ? 'refused' : direct }).toEqual({ tool: 'the provider refused it', direct: 'refused' });
  });
});

describe('workflow_attention (workflows 0015)', () => {
  it("a Sub-account's transaction neither reads nor writes another Sub-account's item", async () => {
    const workflow = newId();
    await h.pools.admin.query("INSERT INTO workflow_attention (sub_account_id, account_id, workflow_id, step_id) VALUES ($1, $2, $3, 'send')", [sub('Birch'), harbor(), workflow]);
    try {
      const acme = await h.tenant('Acme Owner', 'Acme');
      expect({
        read: await rollingBack(acme, async (c) => (await c.query('SELECT 1 FROM workflow_attention WHERE workflow_id = $1', [workflow])).rowCount),
        cleared: await rollingBack(acme, async (c) => (await c.query('UPDATE workflow_attention SET step_id = NULL WHERE workflow_id = $1', [workflow])).rowCount),
        inserted: refusedOr(await rollingBack(acme, (c) => c.query("INSERT INTO workflow_attention (sub_account_id, account_id, workflow_id, step_id) VALUES ($1, $2, $3, 'x')", [sub('Birch'), harbor(), newId()]))),
        deleted: refusedOr(await rollingBack(acme, (c) => c.query('DELETE FROM workflow_attention WHERE workflow_id = $1', [workflow]))),
      }).toEqual({ read: 0, cleared: 0, inserted: 'refused', deleted: 'refused' });
    } finally {
      await h.pools.admin.query('DELETE FROM workflow_attention WHERE workflow_id = $1', [workflow]);
    }
  });
});

describe("a Payment account's provider's word (payments 0017)", () => {
  it("regression: the app role rewrites a ready Payment account's provider account and who carries its losses: Kim, who may not touch Payments, repoints Acme's and keeps it ready", async () => {
    const account = await acmePay();
    await asRole(h, 'Kim', { rights: { contacts: ['view'] } }, async () => {
      expect(say(await rest(h, 'Kim').call('payments.accounts.connect', { provider: 'fake' })), 'Kim through payments.accounts.connect').toBe('forbidden');
      const changed = await rollingBack(await h.tenant('Kim', 'Acme'), async (c) => {
        const n = (await c.query("UPDATE payments.accounts SET provider_account_id = 'acct_kims_own', losses_carried_by = 'provider' WHERE id = $1", [account])).rowCount;
        const { rows } = await c.query<{ status: string }>('SELECT status FROM payments.accounts WHERE id = $1', [account]);
        return `${String(n)} row, ${rows[0]?.status ?? 'none'}`;
      });
      expect(refusedOr(changed) === 'refused' || changed === '0 row, ready' ? 'refused' : changed, 'what Kim changed').toBe('refused');
    });
  });

  it("only the provider's event for that very account sets it ready, and only a caller who may manage Payments disconnects it", async () => {
    const account = await acmePay();
    const other = ok<{ account: { id: string } }>(await rest(h, OWNER, 'Acme').call('payments.accounts.connect', { provider: 'fake' }), 'another Payment account of Acme').account.id;
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id::text FROM tenancy.provider_connections WHERE ref = $1 AND revoked_at IS NULL", [account]);
    const connection = rows[0]?.id ?? '';
    expect(connection, "the account's provider connection").not.toBe('');
    const asProvider: TenantContext = { accountId: harbor(), subAccountId: sub('Acme'), principal: { kind: 'provider', id: connection }, permissionVersion: 1 };
    const results = await asRole(h, 'Kim', { rights: { contacts: ['view'], payments: ['view', 'edit'] } }, async () => ({
      "the provider's event for another account": refusedOr(await rollingBack(asProvider, (c) => c.query('SELECT payments.account_status_set($1, true)', [other]))),
      "Acme's Owner": refusedOr(await rollingBack(await h.tenant(OWNER, 'Acme'), (c) => c.query('SELECT payments.account_status_set($1, true)', [other]))),
      'Kim disconnects it': refusedOr(await rollingBack(await h.tenant('Kim', 'Acme'), (c) => c.query('SELECT payments.account_disconnect($1)', [account]))),
      "Birch's Admin disconnects it": await rollingBack(await h.tenant('Birch Admin', 'Birch'), async (c) => (await c.query<{ done: boolean }>('SELECT payments.account_disconnect($1) AS done', [account])).rows[0]?.done),
      "a plain write of a status": refusedOr(await rollingBack(await h.tenant(OWNER, 'Acme'), (c) => c.query("UPDATE payments.accounts SET status = 'ready' WHERE id = $1", [other]))),
    }));
    expect(results).toEqual({
      "the provider's event for another account": 'refused',
      "Acme's Owner": 'refused',
      'Kim disconnects it': 'refused',
      "Birch's Admin disconnects it": false,
      'a plain write of a status': 'refused',
    });
  });
});

describe("the platform's own due work (engine 0014, payments 0018) and resale charges (billing 0012)", () => {
  it('no tenant transaction names a raiser, raises due work, schedules the abandon job, or issues a resale charge', async () => {
    const owner = await h.tenant(OWNER, null);
    const acme = await h.tenant(OWNER, 'Acme');
    const results = {
      'adding a raiser': refusedOr(await rollingBack(owner, (c) => c.query("INSERT INTO engine.platform_tools (tool, key, why, raises) VALUES ('x.y', 'x-y', 'why', 'pg_sleep'::regproc)"))),
      'raising due work': refusedOr(await rollingBack(acme, (c) => c.query('SELECT engine.raise_platform_due(10)'))),
      'raising abandoned checkouts': refusedOr(await rollingBack(acme, (c) => c.query('SELECT payments.raise_abandoned_due(10)'))),
      'scheduling the abandon job under another key': await rollingBack(acme, async (c) => {
        await c.query("SELECT engine.schedule_event('mine', 'payments.checkouts-abandon', NULL, NULL, '{}'::jsonb, now(), 'payments.checkouts.abandon')");
        return (await c.query("SELECT 1 FROM engine.scheduled_event WHERE tool = 'payments.checkouts.abandon' AND key = 'mine'")).rowCount;
      }),
      'a resale charge from the Owner': refusedOr(
        await rollingBack(owner, (c) => c.query("SELECT * FROM billing.issue_resale($1, 'fake', $2, $3, 'forged', 1, 'USD', 1)", [harbor(), `evt_${newId()}`, sub('Acme')])),
      ),
    };
    expect(results).toEqual({
      'adding a raiser': 'refused',
      'raising due work': 'refused',
      'raising abandoned checkouts': 'refused',
      'scheduling the abandon job under another key': 0,
      'a resale charge from the Owner': 'refused',
    });
  });
});

describe("an approval request's link", () => {
  it('opens the request only for a signed-in person who may see it; the link alone shows nothing', async () => {
    const ada = await contact();
    const asked = await h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp').call('contacts.erase', { id: ada });
    expect(say(asked), 'the erase waits for a person').toBe('approval_required');
    const url = asked.ok ? '' : (asked.error.approval?.url ?? '');
    const id = asked.ok ? '' : (asked.error.approval?.id ?? '');
    expect(url, 'the refusal offers a link').toMatch(/\/l\//);
    const open = async (who: { user: string; subAccount: string | null } | null) => {
      const token = who === null ? null : await h.as(who.user, { subAccount: who.subAccount }).token('rest');
      const response = await h.fetch(url, { method: 'GET', headers: token === null ? {} : { authorization: `Bearer ${token}` } });
      const text = await response.text();
      return { status: response.status, shows: text.includes(id) || text.includes('contacts.erase') || text.includes(ada) };
    };
    expect({
      nobody: await open(null),
      juniper: (await open({ user: 'Owner of Juniper', subAccount: null })).shows,
      birch: (await open({ user: 'Birch Admin', subAccount: 'Birch' })).shows,
      admin: (await open({ user: ADMIN, subAccount: 'Acme' })).shows,
    }).toEqual({ nobody: { status: 401, shows: false }, juniper: false, birch: false, admin: true });
    const tampered = url.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    const response = await h.fetch(tampered, { method: 'GET', headers: { authorization: `Bearer ${(await h.as(ADMIN, { subAccount: 'Acme' }).token('rest')) ?? ''}` } });
    expect(response.status, 'a changed link').toBe(404);
  });
});

describe("a workflow's Role in the database (roles 0010)", () => {
  async function published(d: Driver): Promise<string> {
    const definition = { format: FORMAT, triggers: [], steps: [{ id: 'tag', kind: 'tags', action: 'add', tags: [`wf-${newId().slice(-6)}`], next: null }], settings: {} };
    const made = ok<{ id: string }>(await d.call('workflows.create', { name: `Role ${newId().slice(-6)}`, type: 'marketing', from: definition }), 'the workflow drafted');
    const asked = await d.call('workflows.publish', { id: made.id });
    if (asked.ok) return made.id;
    const approvalId = asked.error.approval?.id ?? '';
    expect(say(asked), 'the publish waits for a person').toBe('approval_required');
    ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'the Admin approves the publish');
    ok(await d.call('workflows.publish', { id: made.id }, { approvalId }), 'the approved publish');
    return made.id;
  }
  const as = (workflowId: string, subAccount: string): TenantContext => ({ accountId: harbor(), subAccountId: sub(subAccount), principal: { kind: 'workflow', id: workflowId }, permissionVersion: 1 });
  const disconnects = (tenant: TenantContext, account: string) =>
    rollingBack(tenant, async (c) => (await c.query<{ done: boolean }>('SELECT payments.account_disconnect($1) AS done', [account])).rows[0]?.done).then((r) => (r === true ? 'disconnected' : refusedOr(r)));

  it("a workflow acts with its publisher's Role only in the Sub-account it acts in", async () => {
    const account = await acmePay();
    const workflowId = await published(rest(h, ADMIN));
    const birch = ok<{ account: { id: string } }>(await rest(h, OWNER, 'Birch').call('payments.accounts.connect', { provider: 'fake' }), "a Payment account of Birch's").account.id;
    expect({ acme: await disconnects(as(workflowId, 'Acme'), account), birch: await disconnects(as(workflowId, 'Birch'), birch), stranger: await disconnects(as(newId(), 'Acme'), account) }).toEqual({
      acme: 'disconnected',
      birch: 'refused',
      stranger: 'refused',
    });
  });

  it("regression: permissions.caller_may answers an agent-published workflow by its publisher's Role alone: neither the Grant's tools nor its revocation narrow what the database lets it do", async () => {
    const account = await acmePay();
    const session = h.assistant(ADMIN, { subAccount: 'Acme', tools: ['workflows.create', 'workflows.publish'] });
    const workflowId = await published(session.driver('mcp'));
    const role = await rollingBack(as(workflowId, 'Acme'), async (c) => (await c.query('SELECT * FROM tenancy.caller_role()')).rowCount);
    expect(role, "caller_role sees the agent's Grant").toBe(0);
    const granted = await disconnects(as(workflowId, 'Acme'), account);
    h.grants.update(session.grant.id, { revoked: true });
    const revoked = await disconnects(as(workflowId, 'Acme'), account);
    expect({ granted, revoked }).toEqual({ granted: 'refused', revoked: 'refused' });
  });
});

describe("a client's billing card after a handover (wallet 0012)", () => {
  it("regression: a client with a billing card is never handed over (wallet.billing_card stays with the old Account yet points at the Sub-account by its Account), and the new Account must not top up from the card the old one keeps", async () => {
    const juniper = h.world.account('Juniper').id;
    const cedar = sub('Cedar');
    const owner = rest(h, 'Owner of Juniper', null);
    await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [juniper]);
    await h.pools.admin.query("INSERT INTO tenancy.move_rules (relation, rule, why) VALUES ('public.workflow_attention', 'moves', 'Stand-in until workflows names its rule.') ON CONFLICT (relation) DO NOTHING");
    const offer = ok<{ id: string }>(await rest(h, OWNER, null).call('handovers.start', { subAccountId: cedar, toAccountId: juniper }), 'Harbor offers Cedar');
    const accepted = await owner.call('handovers.accept', { id: offer.id });
    expect(accepted.ok ? 'moved' : accepted.error.message, 'Juniper accepts Cedar').toBe('moved');
    const { account } = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), "connecting Juniper's Payment account");
    expect((await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } })).ok, 'the account ready').toBe(true);
    const { rows: brands } = await h.pools.admin.query<{ brand_id: string }>('SELECT brand_id::text FROM sub_accounts WHERE id = $1', [cedar]);
    ok(await owner.call('brands.payment-account.set', { brandId: brands[0]?.brand_id ?? '', paymentAccountId: account.id }), "Cedar's Brand sells through it");
    ok(await owner.call('rebilling.set', { target: { subAccountId: cedar }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }), 'Juniper rebills Cedar');
    const topUp = await owner.call('wallet.client-topups.create', { subAccountId: cedar, amount: { amountMicros: 20_000_000, currency: 'USD' } });
    expect(topUp.ok ? 'charged' : `${topUp.error.code}: ${topUp.error.message}`, 'the top-up with no card of Juniper\'s').toMatch(/^invalid_input: .*no card on file/);
  });

  it("regression: after a handover, the new Account tops up the Sub-account Wallet the old Account keeps: Juniper, which does not rebill the client, charges its card", async () => {
    const juniper = h.world.account('Juniper').id;
    const harborOwner = rest(h, OWNER, null);
    const owner = rest(h, 'Owner of Juniper', null);
    const ready = async (d: Driver, losses: string): Promise<string> => {
      const { account } = ok<{ account: { id: string } }>(await d.call('payments.accounts.connect', { provider: 'fake' }), 'connecting a Payment account');
      expect((await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: losses } })).ok, 'the account ready').toBe(true);
      return account.id;
    };
    await harborSells();
    const client = ok<{ id: string }>(await harborOwner.call('clients.create', { name: `Dune ${newId().slice(-6)}`, timeZone: 'Europe/London' }), 'a new client of Harbor').id;
    ok(await harborOwner.call('rebilling.set', { target: { subAccountId: client }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }), 'Harbor rebills it');
    ok(await harborOwner.call('wallet.get', { subAccountId: client }), "the client's Wallet");
    const { rows: before } = await h.pools.admin.query<{ account_id: string }>("SELECT account_id::text FROM wallet.balance_row WHERE kind = 'sub_wallet' AND sub_account_id = $1", [client]);
    expect(before.map((r) => r.account_id), "the client's Sub-account Wallet").toEqual([harbor()]);
    await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [juniper]);
    const offer = ok<{ id: string }>(await harborOwner.call('handovers.start', { subAccountId: client, toAccountId: juniper }), 'Harbor offers the client');
    ok(await owner.call('handovers.accept', { id: offer.id }), 'Juniper accepts it');
    const { rows: brands } = await h.pools.admin.query<{ brand_id: string }>('SELECT brand_id::text FROM sub_accounts WHERE id = $1', [client]);
    ok(await owner.call('brands.payment-account.set', { brandId: brands[0]?.brand_id ?? '', paymentAccountId: await ready(owner, 'provider') }), "the client's Brand in Juniper sells through Juniper's");
    ok(await owner.call('wallet.billing-card.set', { subAccountId: client, token: 'tok_fake_visa' }), "Juniper saves the client's card");
    const topUp = await owner.call('wallet.client-topups.create', { subAccountId: client, amount: { amountMicros: 20_000_000, currency: 'USD' } });
    const { rows: after } = await h.pools.admin.query<{ available: string }>("SELECT available::text FROM wallet.balance_row WHERE kind = 'sub_wallet' AND sub_account_id = $1 AND account_id = $2", [client, harbor()]);
    const said = topUp.ok ? 'charged' : topUp.error.code === 'invalid_input' && /does not rebill/.test(topUp.error.message) ? 'refused: Juniper does not rebill it' : `${topUp.error.code}: ${topUp.error.message}`;
    expect({ topUp: said, harborKeeps: after.map((r) => r.available) }).toEqual({ topUp: 'refused: Juniper does not rebill it', harborKeeps: ['0'] });
  });
});
