// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { replayAudit, rowCheck } from '@mados/wallet';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restDriver, type ClientFetch, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { BRAND, CARD, OWNER, code, monthly, ok, oneTime, rest, signed, tokenOf, topUp, usd, visitor } from './attack-payments.ts';
import { AGREEMENT, DAY, bootLifecycle, everyMonth, plan } from './attack-payments-lifecycle.ts';

const LONG = 9 * 60_000;
const TAG = randomUUID().slice(0, 6);
const WAIT_MS = 8_000;
const SETTLE_MS = 12_000;

let h: Harness;
let kit = '';
let tuneUp = '';
let pipeline: { id: string; stageId: string } = { id: '', stageId: '' };
let drivers: Record<Who, Driver>;
const tally = { runs: 0, gaveWay: 0, deadlocks: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

beforeAll(async () => {
  h = await bootLifecycle();
  ok(await topUp(h, usd(300)), 'topping up the Wallet for the emails');
  kit = oneTime(await plan(h, [{ amount: usd(49) }], 'Acme', 'Brake service kit')).id;
  tuneUp = monthly(await plan(h, [everyMonth(usd(30))], 'Acme', 'Monthly tune-up plan')).id;
  const made = ok<{ id: string; stages: { id: string }[] }>(
    await rest(h).call('pipelines.create', { name: `Fleet servicing ${TAG}`, stages: [{ name: 'Quoted' }, { name: 'Booked in' }] }),
    'making the fleet pipeline',
  );
  pipeline = { id: made.id, stageId: made.stages[0]?.id ?? '' };
  const watched = watching(h.fetch);
  const staff = h.as(OWNER, { subAccount: 'Acme' });
  const page = h.anonymous(BRAND, 'Acme');
  const hook = h.anonymous(BRAND);
  drivers = {
    staff: restDriver({ registry: h.registry, client: h.client, fetch: watched, host: staff.host, subAccountId: staff.subAccountId, token: () => staff.token('rest') }),
    payer: restDriver({ registry: h.registry, client: h.client, fetch: watched, host: page.host, subAccountId: page.subAccountId, token: () => Promise.resolve(null) }),
    provider: restDriver({ registry: h.registry, client: h.client, fetch: watched, host: hook.host, subAccountId: hook.subAccountId, token: () => Promise.resolve(null) }),
  };
}, 10 * 60_000);

afterAll(async () => {
  console.log(`PAYMENTS-RECORD-RACES ${JSON.stringify(tally)}`);
  await h?.close();
});

type Who = 'staff' | 'payer' | 'provider';

interface Call {
  who: Who;
  tool: string;
  input: Record<string, unknown>;
}

interface Attempt {
  status: number;
  code: string | null;
  retryAfter: unknown;
}

const attempts = new Map<string, Attempt[]>();

function watching(fetch: ClientFetch): ClientFetch {
  return async (url, init) => {
    const response = await fetch(url, init);
    const operationId = Object.entries(init.headers).find(([name]) => name.toLowerCase() === 'operation-id')?.[1];
    if (operationId !== undefined) {
      const body = (await response.clone().json().catch(() => ({}))) as { error?: { code?: unknown; retryAfterSeconds?: unknown } };
      const seen = attempts.get(operationId) ?? [];
      seen.push({ status: response.status, code: typeof body.error?.code === 'string' ? body.error.code : null, retryAfter: body.error?.retryAfterSeconds ?? null });
      attempts.set(operationId, seen);
    }
    return response;
  };
}

interface Sent {
  call: Call;
  operationId: string;
  outcome: Outcome;
  tries: Attempt[];
}

async function send(c: Call, operationId: string = randomUUID()): Promise<Sent> {
  const outcome = await drivers[c.who].call(c.tool, c.input, { operationId });
  return { call: c, operationId, outcome, tries: [...(attempts.get(operationId) ?? [])] };
}

type Sender = () => Promise<Sent>;
const sending = (c: Call): Sender => () => send(c);

const byTheEngine = (what: string, ms: number): Sender => async () => {
  await h.clock.advance(ms);
  return { call: { who: 'staff', tool: what, input: {} }, operationId: '', outcome: { ok: true, data: null, operation: null }, tries: [] };
};

const gaveWay = (s: Sent): number => s.tries.filter((t) => t.code === 'operation_in_progress').length;

function gaveWayRightly(what: string, s: Sent): string[] {
  const problems: string[] = [];
  const last = s.tries.length - 1;
  s.tries.forEach((t, i) => {
    if (t.code === 'internal' || t.status >= 500) problems.push(`${what}: ${s.call.tool} answered ${t.status} ${t.code ?? ''} (a failure inside)`);
    else if (i < last && !(t.status === 409 && t.code === 'operation_in_progress' && typeof t.retryAfter === 'number')) {
      problems.push(`${what}: ${s.call.tool} was sent again after ${t.status} ${t.code ?? 'ok'}, which is no give-way`);
    }
  });
  if (code(s.outcome) === 'operation_in_progress') problems.push(`${what}: ${s.call.tool} still gave way after ${s.tries.length} tries`);
  if (!s.outcome.ok) tally.refused[s.outcome.error.code] = (tally.refused[s.outcome.error.code] ?? 0) + 1;
  tally.gaveWay += gaveWay(s);
  return problems;
}

function idsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) idsIn(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'id' && typeof v === 'string') out.push(v);
      else idsIn(v, out);
    }
  }
  return out.sort();
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function lockWaits(): Promise<number> {
  return Number(
    (
      await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`,
      )
    ).rows[0]?.n ?? 0,
  );
}

async function waitersReach(n: number, ms = WAIT_MS): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await lockWaits()) >= n) return true;
    await pause(20);
  }
  return false;
}

async function deadlocks(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? 0);
}

async function deadlocksSince(before: number, ms: number): Promise<number> {
  const until = Date.now() + ms;
  let now = await deadlocks();
  while (now === before && Date.now() < until) {
    await pause(250);
    now = await deadlocks();
  }
  return now - before;
}

interface Met {
  first: Sent;
  second: Sent;
  queued: boolean;
  waits: string[];
}

async function waiting(): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ q: string }>(
    `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 140) AS q FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`,
  );
  return rows.map((r) => r.q);
}

async function queuedOn(recordId: string, first: Sender, second: Sender, row: 'records' | 'contacts' = 'records'): Promise<Met> {
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-payments-record-races' });
  admin.on('error', () => undefined);
  await admin.connect();
  const sent = await (async () => {
    try {
      await admin.query('BEGIN');
      const held = await admin.query(row === 'records' ? 'SELECT id FROM records WHERE id = $1 FOR UPDATE' : 'SELECT id FROM contacts WHERE id = $1 FOR UPDATE', [recordId]);
      if (held.rowCount !== 1) throw new Error(`the administrator holds no ${row} row ${recordId}`);
      const base = await lockWaits();
      const one = first();
      const firstWaits = await waitersReach(base + 1);
      const two = second();
      const queued = firstWaits && (await waitersReach(base + 2));
      return { one, two, queued, waits: await waiting() };
    } finally {
      await admin.query('COMMIT').catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  })();
  return { first: await sent.one, second: await sent.two, queued: sent.queued, waits: sent.waits };
}

async function parkedAt(at: { table: string; match: Record<string, unknown> }, first: Sender, second: Sender, what: string): Promise<Met> {
  const held = await holdWrite(h, at.table, at.match);
  const sent = await (async () => {
    try {
      const one = first();
      await held.reached(what);
      const answered = { yet: false };
      const two = second();
      const done = () => {
        answered.yet = true;
      };
      void two.then(done, done);
      const until = Date.now() + WAIT_MS;
      while (!answered.yet && Date.now() < until) {
        if ((await lockWaits()) > 0) return { one, two, waited: !answered.yet, waits: await waiting() };
        await pause(20);
      }
      return { one, two, waited: false, waits: [] };
    } finally {
      await held.release();
    }
  })();
  return { first: await sent.one, second: await sent.two, queued: sent.waited, waits: sent.waits };
}

const CUSTOMERS: readonly [string, string][] = [
  ['Imogen', 'Hartwell'],
  ['Tobias', 'Achterberg'],
  ['Nkechi', 'Obi'],
  ['Rafael', 'Quintero'],
  ['Maren', 'Solheim'],
  ['Declan', 'Fitzpatrick'],
  ['Saoirse', 'Nolan'],
  ['Hamza', 'Siddiqui'],
  ['Ottilie', 'Brandt'],
  ['Kwame', 'Asante'],
  ['Freya', 'Lindgren'],
  ['Mateus', 'Carvalho'],
];
const FLEETS = ['Harbour Couriers', 'Quayside Deliveries', 'Riverside Cargo Bikes', 'Old Town Pedicabs', 'Marina Bike Hire', 'Dockside Messengers'];
let met = 0;

const freshEmail = () => {
  const [first, last] = CUSTOMERS[met % CUSTOMERS.length] ?? ['Imogen', 'Hartwell'];
  return `${first}.${last}.${TAG}${met++}@example.com`.toLowerCase();
};

async function customer(email: string | null = null): Promise<string> {
  const [firstName, lastName] = CUSTOMERS[met++ % CUSTOMERS.length] ?? ['Imogen', 'Hartwell'];
  return ok<{ id: string }>(await rest(h).call('contacts.create', { firstName, lastName, ...(email === null ? {} : { email }) }), `adding ${firstName} ${lastName}`).id;
}

async function company(): Promise<string> {
  const name = `${FLEETS[met++ % FLEETS.length] ?? 'Harbour Couriers'} ${TAG}-${met}`;
  return ok<{ id: string }>(await rest(h).call('companies.create', { name }), `adding ${name}`).id;
}

async function opportunity(): Promise<string> {
  const contactId = await customer();
  const name = `Fleet service contract ${TAG}-${met++}`;
  return ok<{ id: string }>(await rest(h).call('opportunities.create', { name, pipelineId: pipeline.id, stageId: pipeline.stageId, contactId }), `adding ${name}`).id;
}

type Kind = 'contact' | 'company' | 'opportunity';

async function makeRecord(kind: Kind, email: string | null): Promise<string> {
  return kind === 'contact' ? customer(email) : kind === 'company' ? company() : opportunity();
}

const line = (description: string, dollars: number) => ({ description, unitAmount: usd(dollars), quantity: 1 });

async function shapeOf(a: string, b: string | null, email: string): Promise<string[]> {
  const people = b === null ? [a] : [a, b];
  const who = (id: string | null | undefined) => (id === null || id === undefined ? 'none' : id === a ? 'A' : id === b ? 'B' : 'another');
  const undone = (deleted: unknown) => (deleted ? ' (undone)' : '');
  type Row = Record<string, string | null | boolean>;
  const q = async (sql: string, params: unknown[]) => (await h.pools.admin.query<Row>(sql, params)).rows;
  const out: string[] = [];
  const checkouts = await q(
    `SELECT id::text, contact_id::text AS contact, status, email IS NULL AS blank, deleted_at IS NOT NULL AS deleted FROM payments.checkouts
      WHERE contact_id = ANY ($1::uuid[]) OR lower(email) = lower($2) OR lower(customer->>'email') = lower($2)`,
    [people, email],
  );
  const ids = checkouts.map((r) => String(r['id']));
  for (const r of checkouts) out.push(`checkout of ${who(r['contact'] as string | null)} ${String(r['status'])}${r['blank'] ? ' email blanked' : ''}${undone(r['deleted'])}`);
  for (const r of await q(
    `SELECT contact_id::text AS contact, company_id::text AS company, opportunity_id::text AS opportunity, state, total_micros::text AS total, paid_micros::text AS paid,
            processing_micros::text AS processing, refunded_micros::text AS refunded, deleted_at IS NOT NULL AS deleted
       FROM payments.invoices WHERE contact_id = ANY ($1::uuid[]) OR company_id = ANY ($1::uuid[]) OR opportunity_id = ANY ($1::uuid[])`,
    [people],
  )) {
    const tied = `${r['company'] ? ` company ${who(r['company'] as string)}` : ''}${r['opportunity'] ? ` opportunity ${who(r['opportunity'] as string)}` : ''}`;
    out.push(
      `invoice of ${who(r['contact'] as string | null)}${tied} ${String(r['state'])} total ${String(r['total'])} paid ${String(r['paid'])} processing ${String(r['processing'])} refunded ${String(r['refunded'])}${undone(r['deleted'])}`,
    );
  }
  for (const r of await q(
    `SELECT contact_id::text AS contact, method, status, amount_micros::text AS amount, refunded_micros::text AS refunded, deleted_at IS NOT NULL AS deleted
       FROM payments.payments WHERE contact_id = ANY ($1::uuid[]) OR checkout_id = ANY ($2::uuid[])`,
    [people, ids],
  )) {
    out.push(`payment of ${who(r['contact'] as string | null)} ${String(r['method'])} ${String(r['status'])} ${String(r['amount'])} refunded ${String(r['refunded'])}${undone(r['deleted'])}`);
  }
  for (const r of await q(
    `SELECT p.contact_id::text AS contact, f.status, f.amount_micros::text AS amount FROM payments.refunds f
       JOIN payments.payments p ON p.sub_account_id = f.sub_account_id AND p.id = f.payment_id
      WHERE p.contact_id = ANY ($1::uuid[]) OR p.checkout_id = ANY ($2::uuid[])`,
    [people, ids],
  )) {
    out.push(`refund of a payment of ${who(r['contact'] as string | null)} ${String(r['status'])} ${String(r['amount'])}`);
  }
  for (const r of await q(
    `SELECT contact_id::text AS contact, total_micros::text AS total, tracking IS NOT NULL AS tracked,
            (SELECT coalesce(sum((l->>'fulfilled')::int), 0) FROM jsonb_array_elements(o.lines) l)::text AS fulfilled, deleted_at IS NOT NULL AS deleted
       FROM payments.orders o WHERE contact_id = ANY ($1::uuid[]) OR checkout_id = ANY ($2::uuid[])`,
    [people, ids],
  )) {
    out.push(`order of ${who(r['contact'] as string | null)} total ${String(r['total'])} fulfilled ${String(r['fulfilled'])}${r['tracked'] ? ' tracked' : ''}${undone(r['deleted'])}`);
  }
  for (const r of await q(
    `SELECT contact_id::text AS contact, status, quantity::text AS quantity, cancel_at_period_end AS ending, deleted_at IS NOT NULL AS deleted
       FROM payments.subscriptions WHERE contact_id = ANY ($1::uuid[]) OR checkout_id = ANY ($2::uuid[])`,
    [people, ids],
  )) {
    out.push(`subscription of ${who(r['contact'] as string | null)} ${String(r['status'])} quantity ${String(r['quantity'])}${r['ending'] ? ' ending' : ''}${undone(r['deleted'])}`);
  }
  for (const r of await q(
    `SELECT contact_id::text AS contact, count IS NOT DISTINCT FROM cardinality(issued_invoice_ids) AS ended, payment_method_id IS NOT NULL AS card, coalesce(name, '') AS name,
            deleted_at IS NOT NULL AS deleted
       FROM payments.schedules WHERE contact_id = ANY ($1::uuid[])`,
    [people],
  )) {
    out.push(`schedule of ${who(r['contact'] as string | null)} "${String(r['name'])}"${r['ended'] ? ' ended' : ''}${r['card'] ? ' on a card' : ''}${undone(r['deleted'])}`);
  }
  for (const r of await q(
    `SELECT contact_id::text AS contact, removed_at IS NOT NULL AS removed, provider_token = '' AS blank, deleted_at IS NOT NULL AS deleted FROM payments.cards WHERE contact_id = ANY ($1::uuid[])`,
    [people],
  )) {
    out.push(`saved card of ${who(r['contact'] as string | null)}${r['removed'] ? ' removed' : ''}${r['blank'] ? ' token blanked' : ''}${undone(r['deleted'])}`);
  }
  for (const r of await q(
    `SELECT contact_id::text AS contact, balance_micros::text AS balance, email IS NULL AS blank, deleted_at IS NOT NULL AS deleted FROM payments.gift_cards WHERE contact_id = ANY ($1::uuid[])`,
    [people],
  )) {
    out.push(`gift card of ${who(r['contact'] as string | null)} balance ${String(r['balance'])}${r['blank'] ? '' : ' with an email'}${undone(r['deleted'])}`);
  }
  for (const r of await q(`SELECT contact_id::text AS contact, deleted_at IS NOT NULL AS closed FROM payments.card_links WHERE contact_id = ANY ($1::uuid[])`, [people])) {
    out.push(`card link of ${who(r['contact'] as string | null)}${r['closed'] ? ' closed' : ' open'}`);
  }
  for (const r of await q(
    `SELECT state, (SELECT string_agg(x->>'contactId', ',') FROM jsonb_array_elements(e.recipients) x) AS recipients, deleted_at IS NOT NULL AS deleted FROM payments.estimates e
      WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(e.recipients) x WHERE x->>'contactId' = ANY ($1::text[]))`,
    [people],
  )) {
    out.push(`estimate for ${String(r['recipients'] ?? '').split(',').map(who).join(' and ')} ${String(r['state'])}${undone(r['deleted'])}`);
  }
  return out.sort();
}

async function stillNaming(merged: string): Promise<string[]> {
  const out: string[] = [];
  for (const table of ['invoices', 'payments', 'orders', 'checkouts', 'subscriptions', 'schedules', 'cards', 'gift_cards']) {
    const n = (await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM payments.${table} WHERE contact_id = $1 AND deleted_at IS NULL`, [merged])).rows[0]?.n ?? 0;
    if (n > 0) out.push(`${n} ${table}`);
  }
  const named = await h.pools.admin.query<{ what: string }>(
    `SELECT 'an open card link' AS what FROM payments.card_links WHERE contact_id = $1 AND deleted_at IS NULL
     UNION ALL SELECT 'an invoice by its Company' FROM payments.invoices WHERE company_id = $1 AND deleted_at IS NULL
     UNION ALL SELECT 'an invoice by its Opportunity' FROM payments.invoices WHERE opportunity_id = $1 AND deleted_at IS NULL
     UNION ALL SELECT 'an estimate' FROM payments.estimates e WHERE deleted_at IS NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(e.recipients) x WHERE x->>'contactId' = $1::text)`,
    [merged],
  );
  return [...out, ...named.rows.map((r) => r.what)];
}

async function ledgerOff(people: readonly string[]): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string; paid: string; processing: string; refunded: string; paid_by: string; processing_by: string; refunded_by: string }>(
    `SELECT i.id::text, i.paid_micros::text AS paid, i.processing_micros::text AS processing, i.refunded_micros::text AS refunded,
            coalesce((SELECT sum(p.amount_micros) FROM payments.payments p WHERE p.sub_account_id = i.sub_account_id AND p.invoice_id = i.id AND p.status = 'succeeded' AND p.deleted_at IS NULL), 0)::text AS paid_by,
            coalesce((SELECT sum(p.amount_micros) FROM payments.payments p WHERE p.sub_account_id = i.sub_account_id AND p.invoice_id = i.id AND p.status = 'processing' AND p.deleted_at IS NULL), 0)::text AS processing_by,
            coalesce((SELECT sum(f.amount_micros) FROM payments.refunds f JOIN payments.payments p ON p.sub_account_id = f.sub_account_id AND p.id = f.payment_id
                       WHERE p.sub_account_id = i.sub_account_id AND p.invoice_id = i.id AND f.status <> 'failed' AND f.deleted_at IS NULL), 0)::text AS refunded_by
       FROM payments.invoices i WHERE i.contact_id = ANY ($1::uuid[]) AND i.deleted_at IS NULL`,
    [[...people]],
  );
  return rows
    .filter((r) => r.paid !== r.paid_by || r.processing !== r.processing_by || r.refunded !== r.refunded_by)
    .map((r) => `invoice ${r.id}: paid ${r.paid} (payments ${r.paid_by}), processing ${r.processing} (${r.processing_by}), refunded ${r.refunded} (refunds ${r.refunded_by})`);
}

async function walletOff(): Promise<string[]> {
  const sums = await h.pools.admin.query<{ ledger: string; s: string }>(
    `WITH moves AS (SELECT ledger, -amount AS amt FROM wallet.transfer UNION ALL SELECT ledger, amount FROM wallet.transfer)
     SELECT ledger, sum(amt)::text AS s FROM moves GROUP BY ledger HAVING sum(amt) <> 0`,
  );
  return [...sums.rows.map((r) => `ledger ${r.ledger} adds up to ${r.s}`), ...(await rowCheck(h.pools.migrator)).failures, ...(await replayAudit(h.pools.migrator)).violations];
}

interface Named {
  id: string;
  email: string;
}

interface Prepared {
  call: Call;
  park?: { table: string; match: Record<string, unknown> };
}

interface Write {
  name: string;
  kind: Kind;
  early?: (email: string) => Promise<string>;
  parks?: true;
  needsEmail?: true;
  holdsNoContact?: true;
  skip?: readonly string[];
  prepare(named: Named, early: string | undefined): Promise<Prepared>;
}

const staff = (tool: string, input: Record<string, unknown>): Call => ({ who: 'staff', tool, input });
const payer = (tool: string, input: Record<string, unknown>): Call => ({ who: 'payer', tool, input });

async function draft(contactId: string, extra: Record<string, unknown> = {}): Promise<string> {
  return ok<{ id: string }>(await rest(h).call('payments.invoices.create', { contactId, lines: [line('Full service and brake bleed', 120)], ...extra }), 'drafting an invoice').id;
}

async function sentInvoice(contactId: string): Promise<{ id: string; payUrl: string }> {
  const id = await draft(contactId);
  const sent = ok<{ invoices: { invoice: { id: string; payUrl: string } }[] }>(await rest(h).call('payments.invoices.send', { ids: [id], channels: [] }), 'marking the invoice sent');
  const invoice = sent.invoices[0]?.invoice;
  if (!invoice) throw new Error('the send answered no invoice');
  return invoice;
}

async function paidInvoice(contactId: string): Promise<string> {
  const invoice = await sentInvoice(contactId);
  return ok<{ payment: { id: string } }>(await visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD }), 'paying the invoice').payment.id;
}

async function savedCard(contactId: string): Promise<string> {
  return ok<{ id: string }>(await rest(h).call('payments.cards.save', { contactId, card: CARD, agreement: AGREEMENT }), 'saving a card').id;
}

async function startedCheckout(email: string): Promise<string> {
  return ok<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: kit, quantity: 1 }], customer: { email } }), 'starting a checkout').id;
}

const startsOn = () => new Date(h.clock.now() + 14 * DAY).toISOString().slice(0, 10);
const expiresOn = () => new Date(h.clock.now() + 30 * DAY).toISOString().slice(0, 10);

const WRITES: readonly Write[] = [
  {
    name: 'payments.invoices.create',
    kind: 'contact',
    prepare: (a) => Promise.resolve({ call: staff('payments.invoices.create', { contactId: a.id, lines: [line('Wheel truing and spoke replacement', 85)] }) }),
  },
  {
    name: 'payments.invoices.update',
    kind: 'contact',
    prepare: async (a) => ({ call: staff('payments.invoices.update', { id: await draft(a.id), lines: [line('Wheel rebuild with new rim', 150)] }) }),
  },
  {
    name: 'payments.invoices.send',
    kind: 'contact',
    prepare: async (a) => ({ call: staff('payments.invoices.send', { ids: [await draft(a.id)], channels: [] }) }),
  },
  {
    name: 'payments.invoices.record-payment',
    kind: 'contact',
    prepare: async (a) => ({ call: staff('payments.invoices.record-payment', { id: (await sentInvoice(a.id)).id, amount: usd(40), method: 'cash', note: 'Paid at the counter' }) }),
  },
  {
    name: 'payments.invoices.pay (the payer on its page)',
    kind: 'contact',
    holdsNoContact: true,
    skip: ['contacts.merge.apply into an older Contact, fired at once', 'contacts.merge.apply into a newer Contact, fired at once'],
    prepare: async (a) => ({ call: payer('payments.invoices.pay', { token: tokenOf((await sentInvoice(a.id)).payUrl), card: CARD }) }),
  },
  {
    name: 'payments.invoices.void',
    kind: 'contact',
    prepare: async (a) => ({ call: staff('payments.invoices.void', { id: await draft(a.id) }) }),
  },
  {
    name: 'payments.invoices.schedules.create',
    kind: 'contact',
    prepare: (a) => Promise.resolve({
      call: staff('payments.invoices.schedules.create', { contactId: a.id, lines: [line('Fleet bike check', 45)], interval: 'month', every: 1, startsOn: startsOn(), timeZone: 'UTC', name: 'Monthly check' }),
    }),
  },
  {
    name: 'payments.invoices.schedules.update',
    kind: 'contact',
    prepare: async (a) => {
      const made = ok<{ id: string }>(
        await rest(h).call('payments.invoices.schedules.create', { contactId: a.id, lines: [line('Fleet bike check', 45)], interval: 'month', every: 1, startsOn: startsOn(), timeZone: 'UTC', name: 'Monthly check' }),
        'scheduling invoices',
      );
      return { call: staff('payments.invoices.schedules.update', { id: made.id, name: 'Monthly check and chain clean' }) };
    },
  },
  {
    name: 'payments.refunds.create',
    kind: 'contact',
    prepare: async (a) => ({ call: staff('payments.refunds.create', { paymentId: await paidInvoice(a.id), amount: usd(20), reason: 'Part not needed' }) }),
  },
  {
    name: 'payments.cards.save',
    kind: 'contact',
    prepare: (a) => Promise.resolve({ call: staff('payments.cards.save', { contactId: a.id, card: CARD, agreement: AGREEMENT }) }),
  },
  {
    name: 'payments.cards.charge',
    kind: 'contact',
    prepare: async (a) => {
      await savedCard(a.id);
      return { call: staff('payments.cards.charge', { contactId: a.id, amount: usd(15), description: 'Puncture repair' }) };
    },
  },
  {
    name: 'payments.cards.remove',
    kind: 'contact',
    prepare: async (a) => ({ call: staff('payments.cards.remove', { id: await savedCard(a.id) }) }),
  },
  {
    name: 'payments.gift-cards.issue',
    kind: 'contact',
    prepare: (a) => Promise.resolve({ call: staff('payments.gift-cards.issue', { contactId: a.id, amount: usd(25) }) }),
  },
  {
    name: 'payments.subscriptions.create',
    kind: 'contact',
    prepare: async (a) => ({ call: staff('payments.subscriptions.create', { contactId: a.id, priceId: tuneUp, paymentMethodId: await savedCard(a.id) }) }),
  },
  {
    name: 'payments.subscriptions.update',
    kind: 'contact',
    prepare: async (a) => {
      const sub = ok<{ subscription: { id: string } }>(await rest(h).call('payments.subscriptions.create', { contactId: a.id, priceId: tuneUp, paymentMethodId: await savedCard(a.id) }), 'starting a subscription');
      return { call: staff('payments.subscriptions.update', { id: sub.subscription.id, quantity: 2, at: 'period-end' }) };
    },
  },
  {
    name: 'payments.estimates.create',
    kind: 'contact',
    prepare: (a) => Promise.resolve({ call: staff('payments.estimates.create', { contactIds: [a.id], lines: [line('E-bike conversion', 640)], expiresOn: expiresOn() }) }),
  },
  {
    name: 'payments.estimates.send',
    kind: 'contact',
    needsEmail: true,
    prepare: async (a) => {
      const made = ok<{ id: string }>(await rest(h).call('payments.estimates.create', { contactIds: [a.id], lines: [line('E-bike conversion', 640)], expiresOn: expiresOn() }), 'drafting an estimate');
      return { call: staff('payments.estimates.send', { id: made.id, channels: ['email'] }) };
    },
  },
  {
    name: 'payments.orders.fulfil',
    kind: 'contact',
    needsEmail: true,
    prepare: async (a) => {
      const paid = ok<{ order: { id: string; lines: { id: string }[] } }>(await visitor(h).call('payments.checkouts.complete', { id: await startedCheckout(a.email), card: CARD }), 'paying a checkout');
      return { call: staff('payments.orders.fulfil', { id: paid.order.id, lines: [{ lineId: paid.order.lines[0]?.id ?? '', quantity: 1 }], tracking: { number: `HC${TAG}` } }) };
    },
  },
  {
    name: 'payments.card-links.create',
    kind: 'contact',
    prepare: (a) => Promise.resolve({ call: staff('payments.card-links.create', { contactId: a.id, channels: [] }) }),
  },
  {
    name: 'payments.checkouts.create (a visitor whose email is a Contact)',
    kind: 'contact',
    needsEmail: true,
    parks: true,
    prepare: (a) => Promise.resolve({
      call: payer('payments.checkouts.create', { items: [{ priceId: kit, quantity: 1 }], customer: { email: a.email } }),
      park: { table: 'payments.checkouts', match: { email: a.email } },
    }),
  },
  {
    name: 'payments.checkouts.complete (a checkout matched to its Contact at create)',
    kind: 'contact',
    needsEmail: true,
    parks: true,
    prepare: async (a) => {
      const id = await startedCheckout(a.email);
      return { call: payer('payments.checkouts.complete', { id, card: CARD }), park: { table: 'payments.payments', match: { checkout_id: id } } };
    },
  },
  {
    name: 'payments.checkouts.complete (a guest whose Contact was added after it started)',
    kind: 'contact',
    needsEmail: true,
    parks: true,
    early: (email) => startedCheckout(email),
    prepare: (_a, early) => {
      const id = early ?? '';
      return Promise.resolve({ call: payer('payments.checkouts.complete', { id, card: CARD }), park: { table: 'payments.payments', match: { checkout_id: id } } });
    },
  },
];

const RECORD_WRITES: readonly Write[] = [
  {
    name: 'payments.invoices.create for a Company',
    kind: 'company',
    prepare: async (x) => ({ call: staff('payments.invoices.create', { contactId: await customer(), companyId: x.id, lines: [line('Cargo bike fleet service', 380)] }) }),
  },
  {
    name: 'payments.invoices.create for an Opportunity',
    kind: 'opportunity',
    prepare: async (o) => ({ call: staff('payments.invoices.create', { contactId: await customer(), opportunityId: o.id, lines: [line('Fleet service contract, first month', 260)] }) }),
  },
  {
    name: 'payments.invoices.update giving it an Opportunity',
    kind: 'opportunity',
    prepare: async (o) => ({ call: staff('payments.invoices.update', { id: await draft(await customer()), opportunityId: o.id }) }),
  },
];

interface Changer {
  name: string;
  kind: Kind;
  partner: 'older' | 'newer' | null;
  family: string;
  follows: boolean;
  call(a: string, b: string | null): Promise<Call>;
}

const contactMerge = (partner: 'older' | 'newer'): Changer => ({
  name: `contacts.merge.apply into ${partner === 'older' ? 'an older' : 'a newer'} Contact`,
  kind: 'contact',
  partner,
  family: 'contact merge',
  follows: true,
  call: (a, b) => Promise.resolve(staff('contacts.merge.apply', { keepId: b, mergeId: a })),
});

const CONTACT_CHANGES: readonly Changer[] = [
  contactMerge('older'),
  contactMerge('newer'),
  { name: 'contacts.delete', kind: 'contact', partner: null, family: 'contact trash', follows: false, call: (a) => Promise.resolve(staff('contacts.delete', { id: a })) },
  { name: 'contacts.erase', kind: 'contact', partner: null, family: 'contact erasure', follows: false, call: (a) => Promise.resolve(staff('contacts.erase', { id: a })) },
];

const companyMerge = (partner: 'older' | 'newer'): Changer => ({
  name: `companies.merge.apply into ${partner === 'older' ? 'an older' : 'a newer'} Company`,
  kind: 'company',
  partner,
  family: 'company merge',
  follows: false,
  call: async (a, b) => staff('companies.merge.apply', { previewId: ok<{ id: string }>(await rest(h).call('companies.merge.preview', { keepId: b, mergeId: a }), 'previewing the Company merge').id }),
});

const COMPANY_CHANGES: readonly Changer[] = [
  companyMerge('older'),
  companyMerge('newer'),
  { name: 'companies.delete', kind: 'company', partner: null, family: 'company trash', follows: false, call: (a) => Promise.resolve(staff('companies.delete', { id: a })) },
];

const OPPORTUNITY_CHANGES: readonly Changer[] = [
  { name: 'opportunities.delete', kind: 'opportunity', partner: null, family: 'opportunity trash', follows: false, call: (a) => Promise.resolve(staff('opportunities.delete', { id: a })) },
];

type Order = 'write, then the change' | 'the change, then the write' | 'queued: the change first' | 'queued: the write first' | 'fired at once' | 'parked at its row: the write first';

const SERIAL: readonly Order[] = ['write, then the change', 'the change, then the write'];

interface Ran {
  write: string;
  change: string;
  shape: string[];
  queued: boolean | null;
  deadlocks: number;
  waits: string[];
}

async function records(c: Changer, email: string | null): Promise<{ a: string; b: string | null }> {
  if (c.partner === null) return { a: await makeRecord(c.kind, email), b: null };
  for (let tries = 0; tries < 3; tries++) {
    const first = await makeRecord(c.kind, c.partner === 'older' ? null : email);
    const second = await makeRecord(c.kind, c.partner === 'older' ? email : null);
    const [a, b] = c.partner === 'older' ? [second, first] : [first, second];
    if (c.partner === 'older' ? b < a : b > a) return { a, b };
  }
  throw new Error(`no ${c.kind} could be made ${c.partner} than another`);
}

let fired = 0;

async function run(w: Write, c: Changer, order: Order, problems: string[]): Promise<Ran> {
  tally.runs++;
  const email = freshEmail();
  const early = w.early ? await w.early(email) : undefined;
  const { a, b } = await records(c, w.needsEmail === true ? email : null);
  const prepared = await w.prepare({ id: a, email }, early);
  const change = await c.call(a, b);
  await h.engine?.settle();
  const charged = h.fakes.payments.sent.length;
  const refunded = h.fakes.payments.refunds.length;
  const broken = await deadlocks();
  const what = `${w.name} against ${c.name}, ${order}`;
  let ws: Sent;
  let cs: Sent;
  let queued: boolean | null = null;
  let waits: string[] = [];
  if (order === 'write, then the change') {
    ws = await send(prepared.call);
    cs = await send(change);
  } else if (order === 'the change, then the write') {
    cs = await send(change);
    ws = await send(prepared.call);
  } else if (order === 'queued: the change first') {
    const queue = await queuedOn(a, sending(change), sending(prepared.call));
    [cs, ws, queued, waits] = [queue.first, queue.second, queue.queued, queue.waits];
  } else if (order === 'queued: the write first') {
    const queue = await queuedOn(a, sending(prepared.call), sending(change));
    [ws, cs, queued, waits] = [queue.first, queue.second, queue.queued, queue.waits];
  } else if (order === 'parked at its row: the write first') {
    if (!prepared.park) throw new Error(`${w.name} names no row to park at`);
    const parked = await parkedAt(prepared.park, sending(prepared.call), sending(change), w.name);
    [ws, cs, queued, waits] = [parked.first, parked.second, parked.queued, parked.waits];
  } else {
    const [lead, lag] = [
      [0, 0],
      [0, 6],
      [6, 0],
    ][fired++ % 3] ?? [0, 0];
    [ws, cs] = await Promise.all([pause(lead ?? 0).then(() => send(prepared.call)), pause(lag ?? 0).then(() => send(change))]);
  }
  problems.push(...gaveWayRightly(what, ws), ...gaveWayRightly(what, cs));
  if (queued === false) problems.push(`${what}: the two were not seen waiting on a lock in that order (the second may not take the ${c.kind} first); waiting: ${JSON.stringify(waits)}`);
  if (gaveWay(ws) > 0 && ws.outcome.ok) {
    const was = await shapeOf(a, b, email);
    const again = await send(prepared.call, ws.operationId);
    const now = await shapeOf(a, b, email);
    if (!again.outcome.ok || JSON.stringify(idsIn(again.outcome.data)) !== JSON.stringify(idsIn(ws.outcome.data))) {
      problems.push(`${what}: the write that gave way and landed, sent again under its operation id, answered ${code(again.outcome)} with other ids`);
    }
    if (JSON.stringify(was) !== JSON.stringify(now)) problems.push(`${what}: sent again under its operation id, the write changed the money: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`);
  }
  const shape = [
    ...(await shapeOf(a, b, email)),
    ...h.fakes.payments.sent.slice(charged).map((x) => `charged at the provider ${x.amountMicros}`),
    ...h.fakes.payments.refunds.slice(refunded).map((x) => `refunded at the provider ${x.amountMicros}`),
  ].sort();
  if (c.follows && code(cs.outcome) === 'ok') {
    const left = await stillNaming(a);
    if (left.length > 0) problems.push(`${what}: after the merge these still name the Contact merged away: ${left.join(', ')}`);
  }
  if (c.kind === 'contact') {
    const off = await ledgerOff(b === null ? [a] : [a, b]);
    if (off.length > 0) problems.push(`${what}: ${off.join('; ')}`);
  }
  const ran = { write: code(ws.outcome), change: code(cs.outcome), shape, queued, deadlocks: (await deadlocks()) - broken, waits };
  if (ran.deadlocks > 0) problems.push(`${what}: ${ran.deadlocks} deadlock(s) counted by its end (the write gave way ${gaveWay(ws)} times, the change ${gaveWay(cs)}); waiting: ${JSON.stringify(waits)}`);
  return ran;
}

const said = (r: Ran) => `write ${r.write}, change ${r.change}: ${JSON.stringify(r.shape)}`;
const same = (x: Ran, y: Ran) => x.write === y.write && x.change === y.change && JSON.stringify(x.shape) === JSON.stringify(y.shape);

async function attack(w: Write, changes: readonly Changer[]): Promise<{ problems: string[]; deadlocks: number }> {
  const problems: string[] = [];
  const before = await deadlocks();
  const serial = new Map<string, Map<Order, Ran>>();
  for (const c of changes) {
    let base = serial.get(c.family);
    if (!base) {
      base = new Map();
      for (const order of SERIAL) base.set(order, await run(w, c, order, problems));
      serial.set(c.family, base);
      tally.natural[`${w.name} / ${c.family}`] = [...base].map(([order, r]) => `${order}: ${r.write}/${r.change}`).join('; ');
    }
    const writeFirst = base.get('write, then the change');
    const changeFirst = base.get('the change, then the write');
    if (!writeFirst || !changeFirst) throw new Error('the serial runs are missing');
    const races: Order[] = w.holdsNoContact === true ? ['fired at once'] : ['queued: the change first', 'queued: the write first', 'fired at once'];
    if (w.parks === true) races.push('parked at its row: the write first');
    for (const order of races) {
      if (w.skip?.includes(`${c.name}, ${order}`)) continue;
      const r = await run(w, c, order, problems);
      const expected = order === 'fired at once' ? [writeFirst, changeFirst] : order === 'queued: the change first' ? [changeFirst] : [writeFirst];
      if (!expected.some((e) => same(r, e))) {
        problems.push(`${w.name} against ${c.name}, ${order}: left ${said(r)}; ${expected.map((e) => `one after the other leaves ${said(e)}`).join(' or ')}`);
      }
    }
  }
  const broken = await deadlocksSince(before, 3_000);
  tally.deadlocks += broken;
  problems.push(...(await walletOff()));
  return { problems, deadlocks: broken };
}

function holds(found: { problems: string[]; deadlocks: number }): void {
  expect({ problems: found.problems.length, deadlocks: found.deadlocks }, found.problems.join('\n')).toEqual({ problems: 0, deadlocks: 0 });
}

describe("each Payments write against its Contact merged, moved to the trash or erased at the same moment", () => {
  for (const w of WRITES) {
    it(`${w.name}: every race leaves what one order or the other leaves, no deadlock is broken, a give-way lands once, and nothing names a Contact merged away`, async () => {
      holds(await attack(w, CONTACT_CHANGES));
    }, LONG);
  }
});

describe('invoices naming a Company or an Opportunity against that Record merged or moved to the trash', () => {
  for (const w of RECORD_WRITES) {
    it(`${w.name}: every race leaves what one order or the other leaves, and no deadlock is broken`, async () => {
      holds(await attack(w, w.kind === 'company' ? COMPANY_CHANGES : OPPORTUNITY_CHANGES));
    }, LONG);
  }
});

const MIN = 60_000;
let pinnedDeadlocks = 0;

interface Scene {
  first: string;
  second: string;
  waited: boolean;
  deadlocks: number;
  wrong: string[];
}

async function sampledWaits<T>(work: Promise<T>): Promise<{ result: T; waits: string[] }> {
  const seenWaits = new Set<string>();
  let done = false;
  const sampler = (async () => {
    while (!done) {
      const { rows } = await h.pools.admin.query<{ w: string }>(
        `SELECT left(regexp_replace(a.query, '\\s+', ' ', 'g'), 120) || ' waits for ' ||
                coalesce((SELECT string_agg(left(regexp_replace(b.query, '\\s+', ' ', 'g'), 120), ' | ') FROM pg_stat_activity b WHERE b.pid = ANY (pg_blocking_pids(a.pid))), '?') AS w
           FROM pg_stat_activity a WHERE a.datname = current_database() AND a.wait_event_type = 'Lock' AND a.wait_event IS DISTINCT FROM 'advisory'`,
      );
      for (const r of rows) seenWaits.add(r.w);
      await pause(25);
    }
  })();
  try {
    return { result: await work, waits: [...seenWaits] };
  } finally {
    done = true;
    await sampler;
  }
}

async function scene(what: string, met: () => Promise<Met>): Promise<Scene> {
  const before = await deadlocks();
  const { result: m, waits } = await sampledWaits(met());
  const broken = await deadlocksSince(before, SETTLE_MS);
  pinnedDeadlocks += broken;
  if (broken > 0) tally.natural[`deadlock: ${what}`] = waits.join(' || ');
  return { first: code(m.first.outcome), second: code(m.second.outcome), waited: m.queued, deadlocks: broken, wrong: [...gaveWayRightly(what, m.first), ...gaveWayRightly(what, m.second)] };
}

const merging = (a: string, b: string) => staff('contacts.merge.apply', { keepId: b, mergeId: a });
const erasing = (a: string) => staff('contacts.erase', { id: a });

describe("the payer pays an invoice on its page while its Contact is merged into another", () => {
  const seen = { scene: null as Scene | null, left: [] as string[], payments: [] as string[], charged: 0 };
  beforeAll(async () => {
    const a = await customer();
    const b = await customer();
    const invoice = await sentInvoice(a);
    const charged = h.fakes.payments.sent.length;
    seen.scene = await scene('the page payment against a merge', () =>
      queuedOn(a, sending(merging(a, b)), sending(payer('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD })), 'contacts'),
    );
    seen.left = await stillNaming(a);
    seen.payments = (await h.pools.admin.query<{ s: string }>(`SELECT status || ' of ' || CASE WHEN contact_id = $2 THEN 'B' ELSE 'another' END AS s FROM payments.payments WHERE invoice_id = $1`, [invoice.id, b])).rows.map((r) => r.s);
    seen.charged = h.fakes.payments.sent.length - charged;
  }, LONG);

  it('the scene: both were queued on the Contact, the merge first, and both answered ok, every give-way as operation_in_progress', () => {
    expect(seen.scene && { first: seen.scene.first, second: seen.scene.second, waited: seen.scene.waited, wrong: seen.scene.wrong }).toEqual({ first: 'ok', second: 'ok', waited: true, wrong: [] });
  });
  it('the payment lands once, on the kept Contact, charged once, and nothing names the Contact merged away', () => {
    expect({ payments: seen.payments, charged: seen.charged, left: seen.left }).toEqual({ payments: ['succeeded of B'], charged: 1, left: [] });
  });
  it('regression: the payer paying on the page breaks no deadlock with a merge of its Contact', () => {
    expect(seen.scene?.deadlocks).toBe(0);
  });
});

let plans = 0;

interface Renewing {
  a: string;
  b: string;
  sub: string;
  amount: number;
  due: number;
}

async function renewing(): Promise<Renewing> {
  const a = await customer();
  const b = await customer();
  const amount = 31_000_000 + ++plans * 10_000;
  const price = monthly(await plan(h, [everyMonth({ amountMicros: amount, currency: 'USD' })], 'Acme', `Courier fleet plan ${TAG}-${plans}`)).id;
  const card = await savedCard(a);
  const out = ok<{ subscription: { id: string; currentPeriodEnd: string } }>(await rest(h).call('payments.subscriptions.create', { contactId: a, priceId: price, paymentMethodId: card }), 'starting the courier plan');
  return { a, b, sub: out.subscription.id, amount, due: Math.max(Date.parse(out.subscription.currentPeriodEnd) - h.clock.now(), 0) + MIN };
}

interface Renewed {
  charged: number;
  payments: string[];
  status: string;
  retrying: boolean;
  of: string;
  failedEvents: number;
}

async function renewed(r: Renewing, since: number): Promise<Renewed> {
  await h.clock.advance(5 * MIN);
  await h.engine?.settle();
  const pays = await h.pools.admin.query<{ s: string }>(`SELECT status AS s FROM payments.payments WHERE subscription_id = $1 AND deleted_at IS NULL ORDER BY status`, [r.sub]);
  const row = (await h.pools.admin.query<{ status: string; retrying: boolean; contact_id: string }>('SELECT status, retrying, contact_id::text FROM payments.subscriptions WHERE id = $1', [r.sub])).rows[0];
  const failed = await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'payments.subscription.payment-failed' AND data->>'subscriptionId' = $1`, [r.sub]);
  return {
    charged: h.fakes.payments.sent.slice(since).filter((c) => c.amountMicros === r.amount).length,
    payments: pays.rows.map((x) => x.s),
    status: row?.status ?? 'missing',
    retrying: row?.retrying ?? false,
    of: row?.contact_id === r.a ? 'A' : row?.contact_id === r.b ? 'B' : 'another',
    failedEvents: failed.rows[0]?.n ?? 0,
  };
}

describe('a renewal against a merge of its Contact', () => {
  const seen = {
    renewalFirst: { scene: null as Scene | null, after: null as Renewed | null, left: [] as string[] },
    mergeFirst: { scene: null as Scene | null, after: null as Renewed | null, left: [] as string[] },
  };
  beforeAll(async () => {
    const r = await renewing();
    const since = h.fakes.payments.sent.length;
    seen.renewalFirst.scene = await scene('a renewal parked at its payment against a merge', () =>
      parkedAt({ table: 'payments.payments', match: { subscription_id: r.sub, contact_id: r.a } }, byTheEngine('payments.subscriptions.renew', r.due), sending(merging(r.a, r.b)), 'the renewal'),
    );
    seen.renewalFirst.after = await renewed(r, since);
    seen.renewalFirst.left = await stillNaming(r.a);
    const m = await renewing();
    const from = h.fakes.payments.sent.length;
    seen.mergeFirst.scene = await scene('a merge parked at its move of the subscription against its renewal', () =>
      parkedAt({ table: 'payments.subscriptions', match: { id: m.sub, contact_id: m.b } }, sending(merging(m.a, m.b)), byTheEngine('payments.subscriptions.renew', m.due), 'the merge'),
    );
    seen.mergeFirst.after = await renewed(m, from);
    seen.mergeFirst.left = await stillNaming(m.a);
  }, LONG);

  it('the scenes: each second one waited for the first, and the merges answered ok, every give-way as operation_in_progress', () => {
    const of = (x: Scene | null) => x && { waited: x.waited, merge: x.first === 'ok' && x.second === 'ok', wrong: x.wrong };
    expect({ renewalFirst: of(seen.renewalFirst.scene), mergeFirst: of(seen.mergeFirst.scene) }).toEqual({ renewalFirst: { waited: true, merge: true, wrong: [] }, mergeFirst: { waited: true, merge: true, wrong: [] } });
  });
  it('the renewal parked first is charged once and paid, on the kept Contact, with no failure recorded, and nothing names the Contact merged away', () => {
    expect({ ...seen.renewalFirst.after, left: seen.renewalFirst.left }).toEqual({ charged: 1, payments: ['succeeded', 'succeeded'], status: 'active', retrying: false, of: 'B', failedEvents: 0, left: [] });
  });
  it('the renewal that waited for the merge is charged once and paid, on the kept Contact, with no failure recorded', () => {
    expect({ ...seen.mergeFirst.after, left: seen.mergeFirst.left }).toEqual({ charged: 1, payments: ['succeeded', 'succeeded'], status: 'active', retrying: false, of: 'B', failedEvents: 0, left: [] });
  });
  it('regression: a renewal that holds its subscription breaks no deadlock with a merge of its Contact', () => {
    expect(seen.renewalFirst.scene?.deadlocks).toBe(0);
  });
  it('the merge parked first breaks no deadlock with the renewal', () => {
    expect(seen.mergeFirst.scene?.deadlocks).toBe(0);
  });
});

describe('a renewal against an erasure of its Contact', () => {
  const seen = {
    renewalFirst: { scene: null as Scene | null, after: null as Renewed | null },
    eraseFirst: { scene: null as Scene | null, after: null as Renewed | null },
  };
  beforeAll(async () => {
    const r = await renewing();
    const since = h.fakes.payments.sent.length;
    seen.renewalFirst.scene = await scene('a renewal parked at its payment against an erasure', () =>
      parkedAt({ table: 'payments.payments', match: { subscription_id: r.sub, contact_id: r.a } }, byTheEngine('payments.subscriptions.renew', r.due), sending(erasing(r.a)), 'the renewal'),
    );
    seen.renewalFirst.after = await renewed(r, since);
    const e = await renewing();
    const from = h.fakes.payments.sent.length;
    seen.eraseFirst.scene = await scene('an erasure parked at its cancel of the subscription against its renewal', () =>
      parkedAt({ table: 'payments.subscriptions', match: { id: e.sub, status: 'cancelled' } }, sending(erasing(e.a)), byTheEngine('payments.subscriptions.renew', e.due), 'the erasure'),
    );
    seen.eraseFirst.after = await renewed(e, from);
  }, LONG);

  it('the scenes: each second one waited for the first, and the erasures answered ok, every give-way as operation_in_progress', () => {
    const of = (x: Scene | null) => x && { waited: x.waited, erased: x.first === 'ok' && x.second === 'ok', wrong: x.wrong };
    expect({ renewalFirst: of(seen.renewalFirst.scene), eraseFirst: of(seen.eraseFirst.scene) }).toEqual({ renewalFirst: { waited: true, erased: true, wrong: [] }, eraseFirst: { waited: true, erased: true, wrong: [] } });
  });
  it('the renewal parked first is charged once and its payment kept, then the erasure ends the subscription, with no failure recorded', () => {
    expect(seen.renewalFirst.after).toEqual({ charged: 1, payments: ['succeeded', 'succeeded'], status: 'cancelled', retrying: false, of: 'A', failedEvents: 0 });
  });
  it('the renewal that waited for the erasure charges nothing and records no failure', () => {
    expect(seen.eraseFirst.after).toEqual({ charged: 0, payments: ['succeeded'], status: 'cancelled', retrying: false, of: 'A', failedEvents: 0 });
  });
  it('regression: a renewal that holds its subscription breaks no deadlock with an erasure of its Contact', () => {
    expect(seen.renewalFirst.scene?.deadlocks).toBe(0);
  });
  it('regression: an erasure that holds the subscription breaks no deadlock with its renewal coming due', () => {
    expect(seen.eraseFirst.scene?.deadlocks).toBe(0);
  });
});

interface Pending {
  a: string;
  b: string;
  invoiceId: string;
  paymentId: string;
  accountId: string;
  event: Call;
}

async function pending(): Promise<Pending> {
  const a = await customer();
  const b = await customer();
  const invoice = await sentInvoice(a);
  h.fakes.payments.unknownNext();
  const paid = ok<{ payment: { id: string; status: string } }>(await visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD }), 'paying with a charge not settled yet');
  if (paid.payment.status !== 'processing') throw new Error(`the payment is ${paid.payment.status}, not processing`);
  const row = (
    await h.pools.admin.query<{ provider_payment_id: string; provider_key: string; payment_account_id: string; amount: string; currency: string }>(
      'SELECT provider_payment_id, provider_key, payment_account_id::text, amount_micros::text AS amount, currency FROM payments.payments WHERE id = $1',
      [paid.payment.id],
    )
  ).rows[0];
  if (!row) throw new Error('the processing payment is not stored');
  const { payload, signature } = signed({ type: 'payment.succeeded', data: { paymentId: row.provider_payment_id, idempotencyKey: row.provider_key, amountMicros: Number(row.amount), currency: row.currency } });
  return { a, b, invoiceId: invoice.id, paymentId: paid.payment.id, accountId: row.payment_account_id, event: { who: 'provider', tool: 'payments.events.receive', input: { provider: 'fake', paymentAccountId: row.payment_account_id, payload, signature } } };
}

interface Settled {
  payment: string;
  invoice: string;
  of: string;
}

async function settledOf(p: Pending): Promise<Settled> {
  const who = (id: string | undefined) => (id === p.a ? 'A' : id === p.b ? 'B' : 'another');
  const pay = (await h.pools.admin.query<{ status: string; contact_id: string }>('SELECT status, contact_id::text FROM payments.payments WHERE id = $1', [p.paymentId])).rows[0];
  const inv = (await h.pools.admin.query<{ paid: string; total: string; contact_id: string }>('SELECT paid_micros::text AS paid, total_micros::text AS total, contact_id::text FROM payments.invoices WHERE id = $1', [p.invoiceId])).rows[0];
  return { payment: pay?.status ?? 'missing', invoice: inv && inv.paid === inv.total ? 'paid' : 'owed', of: `${who(pay?.contact_id)}/${who(inv?.contact_id)}` };
}

describe("the provider's payment.succeeded against a merge of the payer's Contact", () => {
  const seen = {
    mergeFirst: { scene: null as Scene | null, after: null as Settled | null, left: [] as string[] },
    eventFirst: { scene: null as Scene | null, after: null as Settled | null, left: [] as string[] },
  };
  beforeAll(async () => {
    const p = await pending();
    seen.mergeFirst.scene = await scene('a merge parked at its move of the payment against its event', () =>
      parkedAt({ table: 'payments.payments', match: { id: p.paymentId, contact_id: p.b } }, sending(merging(p.a, p.b)), sending(p.event), 'the merge'),
    );
    seen.mergeFirst.after = await settledOf(p);
    seen.mergeFirst.left = await stillNaming(p.a);
    const q = await pending();
    seen.eventFirst.scene = await scene('an event parked at its settle against a merge', () =>
      parkedAt({ table: 'payments.payments', match: { id: q.paymentId, status: 'succeeded' } }, sending(q.event), sending(merging(q.a, q.b)), 'the event'),
    );
    seen.eventFirst.after = await settledOf(q);
    seen.eventFirst.left = await stillNaming(q.a);
  }, LONG);

  it('the scenes: each second one waited for the first, and both answered ok (the event never failed), every give-way as operation_in_progress', () => {
    const of = (x: Scene | null) => x && { waited: x.waited, first: x.first, second: x.second, wrong: x.wrong };
    const fine = { waited: true, first: 'ok', second: 'ok', wrong: [] };
    expect({ mergeFirst: of(seen.mergeFirst.scene), eventFirst: of(seen.eventFirst.scene) }).toEqual({ mergeFirst: fine, eventFirst: fine });
  });
  it('the event that waited for the merge settles the payment and pays the invoice, both on the kept Contact, and nothing names the Contact merged away', () => {
    expect({ ...seen.mergeFirst.after, left: seen.mergeFirst.left }).toEqual({ payment: 'succeeded', invoice: 'paid', of: 'B/B', left: [] });
  });
  it('the event parked first settles the payment and pays the invoice, and the merge then moves both to the kept Contact', () => {
    expect({ ...seen.eventFirst.after, left: seen.eventFirst.left }).toEqual({ payment: 'succeeded', invoice: 'paid', of: 'B/B', left: [] });
  });
  it('the merge parked first breaks no deadlock with the event', () => {
    expect(seen.mergeFirst.scene?.deadlocks).toBe(0);
  });
  it('regression: an event that holds the payment it settles breaks no deadlock with a merge of its Contact', () => {
    expect(seen.eventFirst.scene?.deadlocks).toBe(0);
  });
});

describe("the provider's payment.succeeded against an erasure of the payer's Contact", () => {
  const seen = {
    eraseFirst: { scene: null as Scene | null, after: null as Settled | null },
    eventFirst: { scene: null as Scene | null, after: null as Settled | null },
  };
  beforeAll(async () => {
    const p = await pending();
    seen.eraseFirst.scene = await scene('an erasure parked at the Contact against an event', () =>
      parkedAt({ table: 'records', match: { id: p.a } }, sending(erasing(p.a)), sending(p.event), 'the erasure'),
    );
    seen.eraseFirst.after = await settledOf(p);
    const q = await pending();
    seen.eventFirst.scene = await scene('an event parked at its settle against an erasure', () =>
      parkedAt({ table: 'payments.payments', match: { id: q.paymentId, status: 'succeeded' } }, sending(q.event), sending(erasing(q.a)), 'the event'),
    );
    seen.eventFirst.after = await settledOf(q);
  }, LONG);

  it('the scenes: both answered ok (the event never failed), every give-way as operation_in_progress', () => {
    const of = (x: Scene | null) => x && { first: x.first, second: x.second, wrong: x.wrong };
    const fine = { first: 'ok', second: 'ok', wrong: [] };
    expect({ eraseFirst: of(seen.eraseFirst.scene), eventFirst: of(seen.eventFirst.scene) }).toEqual({ eraseFirst: fine, eventFirst: fine });
  });
  it('either way the payment is settled and the invoice paid, kept under the erased Contact as the books are', () => {
    const kept = { payment: 'succeeded', invoice: 'paid', of: 'A/A' };
    expect({ eraseFirst: seen.eraseFirst.after, eventFirst: seen.eventFirst.after }).toEqual({ eraseFirst: kept, eventFirst: kept });
  });
  it('no deadlock is broken either way', () => {
    expect({ eraseFirst: seen.eraseFirst.scene?.deadlocks, eventFirst: seen.eventFirst.scene?.deadlocks }).toEqual({ eraseFirst: 0, eventFirst: 0 });
  });
});

describe('an invoice for a Company that is then merged into another', () => {
  const seen = { merged: '', holder: '' };
  beforeAll(async () => {
    const keep = await company();
    const gone = await company();
    const invoice = await draft(await customer(), { companyId: gone });
    const preview = ok<{ id: string }>(await rest(h).call('companies.merge.preview', { keepId: keep, mergeId: gone }), 'previewing the Company merge');
    seen.merged = code(await rest(h).call('companies.merge.apply', { previewId: preview.id }));
    const id = (await h.pools.admin.query<{ company_id: string | null }>('SELECT company_id::text FROM payments.invoices WHERE id = $1', [invoice])).rows[0]?.company_id ?? null;
    seen.holder = id === keep ? 'the kept Company' : id === gone ? 'the Company merged away' : String(id);
  }, LONG);

  it('the scene: the Company merge answered ok', () => {
    expect(seen.merged).toBe('ok');
  });
  it('regression: the invoice names the kept Company afterwards, as a Contact merge moves a Contact\'s invoices', () => {
    expect(seen.holder).toBe('the kept Company');
  });
});

describe('the whole file', () => {
  it('broke no deadlock but those its pins own, its count settled', async () => {
    await pause(SETTLE_MS);
    expect(await deadlocks()).toBe(pinnedDeadlocks);
  }, LONG);
});
