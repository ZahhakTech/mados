// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { bootLifecycle, payInvoice, person, sendInvoice, type Person } from './attack-payments-lifecycle.ts';
import { CARD, tokenOf, usd, visitor } from './attack-payments.ts';
import { OWNER, code, entryOf, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const LONG = 8 * 60_000;
const ROUNDS = 6;
const TAG = Math.random().toString(36).slice(2, 7);
const SALE = usd(400);

const tally: Record<string, string> = {};

let h: Harness;
let patients: string;
let partners: string;
beforeAll(async () => {
  h = await bootLifecycle();
  patients = await programme('Bayside Dental patient referrals', 10);
  partners = await programme('Bayside Dental partner practices', 15);
}, 10 * 60_000);
afterAll(async () => {
  console.log(`SELF-REFERRAL ${JSON.stringify(tally)}`);
  await h?.close();
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const admin = () => rest(h, ADMIN);

async function programme(name: string, percent: number, levels: { percent: number }[] = []): Promise<string> {
  return ok<{ id: string }>(
    await admin().call('affiliate-programs.create', { name: `${name} ${TAG}`, commission: { type: 'percent', percent, per: 'sale' }, levels, waitingDays: 0, referralWindowDays: 90, landingUrl: 'https://baysidedental.example/welcome' }),
    `adding ${name}`,
  ).id;
}

async function enrol(programId: string, contactId: string, recruiter?: string): Promise<{ id: string; ref: string }> {
  const made = ok<{ id: string; referralUrl: string }>(await admin().call('affiliates.create', { programId, contactId, ...(recruiter === undefined ? {} : { parentAffiliateId: recruiter }) }), 'enrolling a partner');
  return { id: made.id, ref: new URL(made.referralUrl).pathname.split('/').filter(Boolean).at(-1) ?? '' };
}

interface Commission {
  id: string;
  affiliateId: string;
  programId: string;
  level: number;
  commission: { amountMicros: number; currency: string };
  rate: { percent: number } | { amount: unknown };
}

type Row = Record<string, unknown>;

async function rowsById(table: 'affiliate_referrals' | 'affiliate_commissions', ids: readonly string[]): Promise<Record<string, Row>> {
  const { rows } = await h.pools.admin.query<Row>(`SELECT * FROM ${table} WHERE id = ANY ($1::uuid[]) ORDER BY id`, [[...ids]]);
  return Object.fromEntries(rows.map((r) => [String(r['id']), r]));
}
async function referral(id: string): Promise<Row> {
  const row = (await rowsById('affiliate_referrals', [id]))[id];
  if (!row) throw new Error(`no referral ${id}`);
  return row;
}
async function ownerOf(affiliateId: string): Promise<string | null> {
  return (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM affiliates WHERE id = $1', [affiliateId])).rows[0]?.contact_id ?? null;
}

interface Line {
  record_kind: string;
  before: Row | null;
  after: Row | null;
  version_before: string | null;
  version_after: string;
}
async function linesAbout(entryId: string, recordId: string): Promise<Line[]> {
  const { rows } = await h.pools.admin.query<Line>(
    'SELECT record_kind, before, after, version_before::text AS version_before, version_after::text AS version_after FROM activity_log_lines WHERE entry_id = $1 AND record_id = $2 ORDER BY line',
    [entryId, recordId],
  );
  return rows;
}

interface World {
  noor: Person;
  yusuf: Person;
  viktor: Person;
  b1: string;
  b2: string;
  b2Noor: string;
  b1Noor: string;
  b1Viktor: string;
  b1Earned: string[];
}

async function world(): Promise<World> {
  const noor = await person(h, 'Noor', 'Haddad');
  const yusuf = await person(h, 'Yusuf', 'Karimi');
  const viktor = await person(h, 'Viktor', 'Holm');
  const hana = await person(h, 'Hana', 'Sato');
  const b2 = await enrol(partners, hana.id);
  const b1 = await enrol(patients, yusuf.id);
  const viaLink = ok<{ referralId: string | null; recorded: boolean }>(await visitor(h).call('affiliates.referrals.record', { ref: b2.ref, email: noor.email }), "recording Noor's sign-up through B2's link");
  await pause(20);
  const byHand = ok<{ referralId: string | null; recorded: boolean }>(await admin().call('affiliates.referrals.record', { affiliateId: b1.id, contactId: noor.id }), "recording B1's referral of Noor");
  const ofViktor = ok<{ referralId: string | null; recorded: boolean }>(await admin().call('affiliates.referrals.record', { affiliateId: b1.id, contactId: viktor.id }), "recording B1's referral of Viktor");
  if (viaLink.referralId === null || byHand.referralId === null || ofViktor.referralId === null) throw new Error(`a referral was not recorded: ${JSON.stringify({ viaLink, byHand, ofViktor })}`);
  const [r2, r1] = [await referral(viaLink.referralId), await referral(byHand.referralId)];
  expect({ b2: { contact: r2['contact_id'], source: r2['source'] }, b2First: (r2['at'] as Date).getTime() < (r1['at'] as Date).getTime() }).toEqual({ b2: { contact: noor.id, source: 'link' }, b2First: true });
  const first = ok<Commission>(await admin().call('affiliates.sales.add', { amount: SALE, contactId: noor.id }), "adding Noor's sale before the merge");
  expect(first.affiliateId).toBe(b1.id);
  const second = ok<Commission>(await admin().call('affiliates.sales.add', { affiliateId: b1.id, amount: SALE, contactId: viktor.id }), "adding Viktor's sale");
  return { noor, yusuf, viktor, b1: b1.id, b2: b2.id, b2Noor: viaLink.referralId, b1Noor: byHand.referralId, b1Viktor: ofViktor.referralId, b1Earned: [first.id, second.id] };
}

interface Moves {
  affiliates: number;
  referrals: number;
  commissions: number;
}
async function preview(keep: string, merged: string): Promise<{ id: string; moves: Moves }> {
  const p = ok<{ id: string; moves: Record<string, number> }>(await rest(h, OWNER).call('contacts.merge.preview', { keepId: keep, mergeId: merged }), 'previewing the merge');
  return { id: p.id, moves: { affiliates: p.moves['affiliates'] ?? -1, referrals: p.moves['referrals'] ?? -1, commissions: p.moves['commissions'] ?? -1 } };
}
async function merge(keep: string, merged: string): Promise<{ moves: Moves; entryId: string }> {
  const p = await preview(keep, merged);
  ok(await rest(h, OWNER).call('contacts.merge.apply', { previewId: p.id }), 'merging');
  return { moves: p.moves, entryId: await entryOf(h, 'contacts.merge.apply', merged) };
}
const undo = async (entryId: string) => ok(await rest(h, OWNER).call('activity-log.undo', { entryId }), 'undoing the merge');

async function saleCredits(contactId: string): Promise<{ outcome: string; credited: string | null; commission: Commission | null }> {
  const out: Outcome = await admin().call('affiliates.sales.add', { amount: SALE, contactId });
  return { outcome: code(out), credited: out.ok ? (out.data as Commission).affiliateId : null, commission: out.ok ? (out.data as Commission) : null };
}

async function commissionsOfPayment(paymentId: string, waitMs: number): Promise<Row[]> {
  const until = Date.now() + waitMs;
  for (;;) {
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<Row>('SELECT * FROM affiliate_commissions WHERE payment_id = $1 ORDER BY level, id', [paymentId]);
    if (rows.length > 0 || Date.now() > until) return rows;
    await pause(250);
  }
}

const fifteenPercent = (micros: number) => Math.round((micros * 1_500) / 100_000_000) * 10_000;

describe("Yusuf, whose enrolment B1 referred Noor, merged into Noor", () => {
  it("regression: B1's referral of Noor is marked self_referral on a line of its own in the merge's entry, the preview counts it, and nothing else of B1's or B2's changes", async () => {
    const w = await world();
    const referralsBefore = await rowsById('affiliate_referrals', [w.b2Noor, w.b1Noor, w.b1Viktor]);
    const earnedBefore = await rowsById('affiliate_commissions', w.b1Earned);

    const { moves, entryId } = await merge(w.noor.id, w.yusuf.id);
    tally['preview'] = JSON.stringify(moves);
    expect(moves).toEqual({ affiliates: 1, referrals: 1, commissions: 0 });
    expect(await ownerOf(w.b1)).toBe(w.noor.id);

    const marked = await referral(w.b1Noor);
    const was = referralsBefore[w.b1Noor] ?? {};
    expect({ affiliate: marked['affiliate_id'], contact: marked['contact_id'], self: marked['self_referral'], version: Number(marked['version']) }).toEqual({
      affiliate: w.b1,
      contact: w.noor.id,
      self: true,
      version: Number(was['version']) + 1,
    });
    const lines = await linesAbout(entryId, w.b1Noor);
    tally['line'] = JSON.stringify(lines);
    expect(lines.map((l) => ({ kind: l.record_kind, versions: [Number(l.version_before), Number(l.version_after)] }))).toEqual([
      { kind: 'affiliate-referral', versions: [Number(was['version']), Number(was['version']) + 1] },
    ]);
    const [line] = lines;
    expect({ before: line?.before, after: line?.after }).toEqual({
      before: { ...(line?.after ?? {}), selfReferral: false },
      after: expect.objectContaining({ affiliateId: w.b1, contactId: w.noor.id, selfReferral: true }) as Row,
    });

    const after = await rowsById('affiliate_referrals', [w.b2Noor, w.b1Viktor]);
    expect(after).toEqual({ [w.b2Noor]: referralsBefore[w.b2Noor], [w.b1Viktor]: referralsBefore[w.b1Viktor] });
    expect({ b2Noor: (await linesAbout(entryId, w.b2Noor)).length, b1Viktor: (await linesAbout(entryId, w.b1Viktor)).length }).toEqual({ b2Noor: 0, b1Viktor: 0 });
    expect(await rowsById('affiliate_commissions', w.b1Earned)).toEqual(earnedBefore);
  }, LONG);
});

describe("Noor's purchase after the merge", () => {
  it("regression: a sale added naming only Noor, and a payment she makes on her invoice's page, credit B2 at its programme's 15%; B1's earlier commissions are untouched", async () => {
    const w = await world();
    const earnedBefore = await rowsById('affiliate_commissions', w.b1Earned);
    await merge(w.noor.id, w.yusuf.id);

    const bySale = await saleCredits(w.noor.id);
    tally['sale after the merge'] = JSON.stringify({ outcome: bySale.outcome, credited: bySale.credited === w.b2 ? 'B2' : bySale.credited === w.b1 ? 'B1' : bySale.credited });
    expect({ outcome: bySale.outcome, credited: bySale.credited }).toEqual({ outcome: 'ok', credited: w.b2 });
    const saleRow = (await rowsById('affiliate_commissions', [bySale.commission?.id ?? '00000000-0000-0000-0000-000000000000']))[bySale.commission?.id ?? ''];
    expect({
      program: saleRow?.['program_id'],
      level: saleRow?.['level'],
      customer: saleRow?.['customer_contact_id'],
      sale: saleRow?.['sale_micros'],
      rate: saleRow?.['rate'],
      micros: saleRow?.['commission_micros'],
      status: saleRow?.['status'],
      levelsOfSale: Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM affiliate_commissions WHERE sale_key = $1', [saleRow?.['sale_key'] ?? ''])).rows[0]?.n ?? 0),
    }).toEqual({ program: partners, level: 1, customer: w.noor.id, sale: '400000000', rate: { bps: 1500 }, micros: '60000000', status: 'earned', levelsOfSale: 1 });

    const invoice = await sendInvoice(h, w.noor, [['Crown fitting', 250]]);
    const { payment } = await payInvoice(h, invoice);
    const earned = await commissionsOfPayment(payment.id, 60_000);
    tally['payment after the merge'] = JSON.stringify(earned.map((c) => ({ affiliate: c['affiliate_id'] === w.b2 ? 'B2' : c['affiliate_id'] === w.b1 ? 'B1' : c['affiliate_id'], micros: c['commission_micros'] })));
    expect(earned.map((c) => ({ affiliate: c['affiliate_id'], program: c['program_id'], level: c['level'], customer: c['customer_contact_id'], rate: c['rate'], micros: c['commission_micros'] }))).toEqual([
      { affiliate: w.b2, program: partners, level: 1, customer: w.noor.id, rate: { bps: 1500 }, micros: String(fifteenPercent(payment.amount.amountMicros)) },
    ]);
    expect(payment.amount).toEqual(usd(250));

    const { rows: b1Now } = await h.pools.admin.query<{ id: string }>('SELECT id FROM affiliate_commissions WHERE affiliate_id = $1 ORDER BY id', [w.b1]);
    expect(b1Now.map((r) => r.id)).toEqual([...w.b1Earned].sort());
    expect(await rowsById('affiliate_commissions', w.b1Earned)).toEqual(earnedBefore);
  }, LONG);
});

describe("the merge's undo", () => {
  it("regression: takes the mark off with the rest, and Noor's next purchase credits B1 again, as before the merge", async () => {
    const w = await world();
    const referralsBefore = await rowsById('affiliate_referrals', [w.b2Noor, w.b1Noor, w.b1Viktor]);
    const earnedBefore = await rowsById('affiliate_commissions', w.b1Earned);
    const { entryId } = await merge(w.noor.id, w.yusuf.id);
    expect((await referral(w.b1Noor))['self_referral']).toBe(true);

    await undo(entryId);
    const back = await rowsById('affiliate_referrals', [w.b2Noor, w.b1Noor, w.b1Viktor]);
    const was = referralsBefore[w.b1Noor] ?? {};
    expect({ owner: await ownerOf(w.b1), b1Noor: back[w.b1Noor] }).toEqual({ owner: w.yusuf.id, b1Noor: { ...was, version: String(Number(was['version']) + 2) } });
    expect({ b2Noor: back[w.b2Noor], b1Viktor: back[w.b1Viktor] }).toEqual({ b2Noor: referralsBefore[w.b2Noor], b1Viktor: referralsBefore[w.b1Viktor] });
    expect(await rowsById('affiliate_commissions', w.b1Earned)).toEqual(earnedBefore);

    const next = await saleCredits(w.noor.id);
    tally['sale after the undo'] = JSON.stringify({ outcome: next.outcome, credited: next.credited === w.b1 ? 'B1' : next.credited === w.b2 ? 'B2' : next.credited });
    expect({ outcome: next.outcome, credited: next.credited, commission: next.commission?.commission }).toEqual({ outcome: 'ok', credited: w.b1, commission: usd(40) });
  }, LONG);
});

describe('Noor merged into Yusuf', () => {
  it("B1's referral of Noor names Yusuf and is marked, on a line of its own; Yusuf's later purchase credits B2; the undo puts it back", async () => {
    const w = await world();
    const referralsBefore = await rowsById('affiliate_referrals', [w.b2Noor, w.b1Noor, w.b1Viktor]);
    const earnedBefore = await rowsById('affiliate_commissions', w.b1Earned);
    const { moves, entryId } = await merge(w.yusuf.id, w.noor.id);
    expect(moves).toEqual({ affiliates: 0, referrals: 2, commissions: 1 });
    const marked = await referral(w.b1Noor);
    expect({ affiliate: marked['affiliate_id'], contact: marked['contact_id'], self: marked['self_referral'] }).toEqual({ affiliate: w.b1, contact: w.yusuf.id, self: true });
    expect((await linesAbout(entryId, w.b1Noor)).map((l) => ({ kind: l.record_kind, self: [l.before?.['selfReferral'], l.after?.['selfReferral']], contact: [l.before?.['contactId'], l.after?.['contactId']] }))).toEqual([
      { kind: 'affiliate-referral', self: [false, true], contact: [w.noor.id, w.yusuf.id] },
    ]);
    const b2Moved = await referral(w.b2Noor);
    expect({ affiliate: b2Moved['affiliate_id'], contact: b2Moved['contact_id'], self: b2Moved['self_referral'] }).toEqual({ affiliate: w.b2, contact: w.yusuf.id, self: false });
    expect((await rowsById('affiliate_referrals', [w.b1Viktor]))[w.b1Viktor]).toEqual(referralsBefore[w.b1Viktor]);
    const money = (rows: Record<string, Row>) => Object.fromEntries(Object.entries(rows).map(([id, c]) => [id, { sale: c['sale_micros'], rate: c['rate'], micros: c['commission_micros'], reversed: c['reversed_micros'], status: c['status'], payout: c['payout_id'], affiliate: c['affiliate_id'] }]));
    expect(money(await rowsById('affiliate_commissions', w.b1Earned))).toEqual(money(earnedBefore));

    const later = await saleCredits(w.yusuf.id);
    tally['reverse merge sale'] = JSON.stringify({ outcome: later.outcome, credited: later.credited === w.b2 ? 'B2' : later.credited === w.b1 ? 'B1' : later.credited });
    expect({ outcome: later.outcome, credited: later.credited, commission: later.commission?.commission }).toEqual({ outcome: 'ok', credited: w.b2, commission: usd(60) });

    await undo(entryId);
    const back = await referral(w.b1Noor);
    expect({ contact: back['contact_id'], self: back['self_referral'] }).toEqual({ contact: w.noor.id, self: false });
  }, LONG);
});

describe("Yusuf's merge into Noor, fired at once with her purchases", () => {
  it('no deadlock; the merge lands; her sale by hand credits B1 (before the merge) or B2 (after), never refused; her payment earns one level-1 commission at most', async () => {
    const before = await deadlocksAtStart(h);
    const seen: Record<string, unknown>[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world();
      const invoice = await sendInvoice(h, w.noor, [['Hygiene visit', 120]]);
      const p = await preview(w.noor.id, w.yusuf.id);
      const delays = [[0, 0, 0], [0, 8, 4], [8, 0, 4], [4, 4, 0], [0, 15, 15], [15, 0, 0]][round] ?? [0, 0, 0];
      const later = <T>(ms: number, run: () => Promise<T>) => pause(ms).then(run);
      const [merged, sale, paid] = await Promise.all([
        later(delays[0] ?? 0, () => rest(h, OWNER).call('contacts.merge.apply', { previewId: p.id })),
        later(delays[1] ?? 0, () => admin().call('affiliates.sales.add', { amount: SALE, contactId: w.noor.id })),
        later(delays[2] ?? 0, () => visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD })),
      ]);
      const name = (id: unknown) => (id === w.b1 ? 'B1' : id === w.b2 ? 'B2' : id === null || id === undefined ? 'no one' : JSON.stringify(id));
      const saleCredited = sale.ok ? (sale.data as Commission).affiliateId : null;
      const paymentId = paid.ok ? (paid.data as { payment: { id: string } }).payment.id : null;
      const byPayment = paymentId === null ? [] : await commissionsOfPayment(paymentId, 30_000);
      const level1 = byPayment.filter((c) => c['level'] === 1);
      const round_ = { round, merge: code(merged), sale: code(sale), saleCredited: name(saleCredited), paid: code(paid), paymentCredited: level1.map((c) => name(c['affiliate_id'])) };
      seen.push(round_);
      expect({ round, merge: round_.merge, sale: round_.sale, saleCredited: ['B1', 'B2'].includes(round_.saleCredited), paid: round_.paid, paymentLevel1: level1.length <= 1 }).toEqual({
        round,
        merge: 'ok',
        sale: 'ok',
        saleCredited: true,
        paid: 'ok',
        paymentLevel1: true,
      });
      expect({ round, marked: (await referral(w.b1Noor))['self_referral'] }).toEqual({ round, marked: true });
    }
    const broken = (await settledDeadlocks(h)) - before;
    tally['race'] = JSON.stringify({ seen, broken });
    expect(broken).toBe(0);
  }, 20 * 60_000);
});

async function waitsAtLeast(n: number): Promise<boolean> {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    const { rows } = await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`);
    if ((rows[0]?.n ?? 0) >= n) return true;
    await pause(20);
  }
  return false;
}

async function waitingStatements(): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ q: string }>(
    `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 100) AS q FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory' ORDER BY backend_start`,
  );
  return rows.map((r) => r.q);
}

interface Forced<Q, W> {
  queued: { merge: boolean; job: boolean };
  waiting: string[];
  recorded: Q;
  before: W;
}

async function underMerge<Q, W>(keep: string, merged: string, held: string, queue: () => Promise<Q>, whileHeld: (recorded: Q) => Promise<W>): Promise<Forced<Q, W>> {
  const engine = h.engine;
  if (!engine) throw new Error('no engine');
  await engine.relay.stop();
  let recorded: Q;
  let previewId: string;
  try {
    recorded = await queue();
    previewId = (await preview(keep, merged)).id;
  } catch (error) {
    await engine.relay.start();
    throw error;
  }
  const holder = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-affiliates-self-referral-order' });
  holder.on('error', () => undefined);
  const queued = { merge: false, job: false };
  let waiting: string[];
  let merging: Promise<Outcome> | undefined;
  let starting: Promise<void> | undefined;
  let before: W;
  try {
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM affiliate_referrals WHERE id = $1 FOR UPDATE', [held]);
    merging = rest(h, OWNER).call('contacts.merge.apply', { previewId });
    queued.merge = await waitsAtLeast(1);
    starting = engine.relay.start();
    queued.job = await waitsAtLeast(2);
    waiting = await waitingStatements();
    before = await whileHeld(recorded);
  } finally {
    await holder.query('COMMIT').catch(() => undefined);
    await holder.end().catch(() => undefined);
    if (starting === undefined) await engine.relay.start();
  }
  ok(await (merging ?? Promise.reject(new Error('no merge sent'))), 'merging');
  await starting;
  return { queued, waiting, recorded, before };
}

async function reversedTo(id: string, micros: number, waitMs: number): Promise<Row> {
  const until = Date.now() + waitMs;
  for (;;) {
    await h.engine?.settle();
    const row = (await rowsById('affiliate_commissions', [id]))[id];
    if (!row) throw new Error(`no commission ${id}`);
    if (Number(row['reversed_micros']) >= micros || Date.now() > until) return row;
    await pause(250);
  }
}

async function commissionsNow(paymentId: string): Promise<Row[]> {
  return (await h.pools.admin.query<Row>('SELECT * FROM affiliate_commissions WHERE payment_id = $1 ORDER BY level, id', [paymentId])).rows;
}

interface Paid {
  id: string;
  amount: { amountMicros: number; currency: string };
}

async function recordCash(invoiceId: string, dollars: number, whose: string): Promise<Paid> {
  return ok<{ payment: Paid }>(await rest(h, OWNER).call('payments.invoices.record-payment', { id: invoiceId, amount: usd(dollars), method: 'cash' }), `recording ${whose} payment`).payment;
}

const named = (names: Record<string, string>) => (id: unknown) => Object.entries(names).find(([, v]) => v === id)?.[0] ?? (typeof id === 'string' ? id : 'no one');

const NO_ID = '00000000-0000-0000-0000-000000000000';

const idOf = (row: Row | undefined): string => (typeof row?.['id'] === 'string' ? row['id'] : NO_ID);

describe('payments applied while a merge is under way, each order forced', () => {
  let deadlocksBefore = 0;
  beforeAll(async () => {
    deadlocksBefore = await deadlocksAtStart(h);
  }, LONG);

  it("regression: a payment whose job reads Noor's latest referral while the merge is under way credits B2 once, at 15%, after the merge commits", async () => {
    const w = await world();
    const invoice = await sendInvoice(h, w.noor, [['Teeth whitening', 180]]);
    const forced = await underMerge(w.noor.id, w.yusuf.id, w.b1Noor, () => recordCash(invoice.id, 180, "Noor's"), async (paid) => ({
      earned: (await commissionsNow(paid.id)).length,
      marked: (await referral(w.b1Noor))['self_referral'],
    }));
    const payment = forced.recorded;
    const earned = await commissionsOfPayment(payment.id, 30_000);
    const marked = (await referral(w.b1Noor))['self_referral'];
    const who = named({ B1: w.b1, B2: w.b2 });
    tally['payment during the merge'] = JSON.stringify({ queued: forced.queued, waiting: forced.waiting, before: forced.before, marked, credited: earned.map((c) => who(c['affiliate_id'])) });
    expect({
      queued: forced.queued,
      before: forced.before,
      marked,
      earned: earned.map((c) => ({ affiliate: c['affiliate_id'], program: c['program_id'], level: c['level'], customer: c['customer_contact_id'], rate: c['rate'], micros: c['commission_micros'], status: c['status'] })),
    }).toEqual({
      queued: { merge: true, job: true },
      before: { earned: 0, marked: false },
      marked: true,
      earned: [{ affiliate: w.b2, program: partners, level: 1, customer: w.noor.id, rate: { bps: 1500 }, micros: String(fifteenPercent(usd(180).amountMicros)), status: 'earned' }],
    });
    expect(payment.amount).toEqual(usd(180));
    const { rows: b1Now } = await h.pools.admin.query<{ id: string }>('SELECT id FROM affiliate_commissions WHERE affiliate_id = $1 ORDER BY id', [w.b1]);
    expect(b1Now.map((r) => r.id)).toEqual([...w.b1Earned].sort());
  }, LONG);

  it("regression: a refund queued behind the merge takes back B1's earlier commission by its share, and earns nothing new for B2 or anyone", async () => {
    const w = await world();
    const invoice = await sendInvoice(h, w.noor, [['Crown fitting', 250]]);
    const { payment } = await payInvoice(h, invoice);
    const [earlier, ...others] = await commissionsOfPayment(payment.id, 60_000);
    expect({ affiliate: earlier?.['affiliate_id'], level: earlier?.['level'], micros: earlier?.['commission_micros'], reversed: earlier?.['reversed_micros'], others: others.length }).toEqual({ affiliate: w.b1, level: 1, micros: '25000000', reversed: '0', others: 0 });
    const earlierId = idOf(earlier);
    const forced = await underMerge(
      w.noor.id,
      w.yusuf.id,
      w.b1Noor,
      async () => ok<{ refund: { status: string; amount: { amountMicros: number } } }>(await rest(h, OWNER).call('payments.refunds.create', { paymentId: payment.id, amount: usd(100) }), "refunding 100 of Noor's 250").refund,
      async () => ({ reversed: (await rowsById('affiliate_commissions', [earlierId]))[earlierId]?.['reversed_micros'], marked: (await referral(w.b1Noor))['self_referral'] }),
    );
    const after = await reversedTo(earlierId, 10_000_000, 30_000);
    const all = await commissionsNow(payment.id);
    const who = named({ B1: w.b1, B2: w.b2 });
    tally['refund during the merge'] = JSON.stringify({ queued: forced.queued, waiting: forced.waiting, refund: forced.recorded, before: forced.before, commissions: all.map((c) => ({ affiliate: who(c['affiliate_id']), level: c['level'], micros: c['commission_micros'], reversed: c['reversed_micros'], status: c['status'] })) });
    expect({
      queued: forced.queued,
      before: forced.before,
      marked: (await referral(w.b1Noor))['self_referral'],
      earlier: { affiliate: after['affiliate_id'], micros: after['commission_micros'], reversed: after['reversed_micros'], status: after['status'], payout: after['payout_id'] },
      all: all.map((c) => c['id']),
    }).toEqual({
      queued: { merge: true, job: true },
      before: { reversed: '0', marked: false },
      marked: true,
      earlier: { affiliate: w.b1, micros: '25000000', reversed: '10000000', status: 'earned', payout: null },
      all: [earlierId],
    });
    const { rows: b2Rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM affiliate_commissions WHERE affiliate_id = $1', [w.b2]);
    expect(b2Rows[0]?.n).toBe(0);
  }, LONG);

  it('regression: the payer Yusuf merged into Noor while his payment is applied: one commission, B2 at 15%, Noor the customer', async () => {
    const w = await world();
    const invoice = await sendInvoice(h, w.yusuf, [['Night guard', 90]]);
    const forced = await underMerge(w.noor.id, w.yusuf.id, w.b1Noor, () => recordCash(invoice.id, 90, "Yusuf's"), async (paid) => ({ earned: (await commissionsNow(paid.id)).length }));
    const payment = forced.recorded;
    const earned = await commissionsOfPayment(payment.id, 30_000);
    const payer = ok<{ contactId: string | null }>(await rest(h, OWNER).call('payments.payments.get', { id: payment.id }), "reading Yusuf's payment").contactId;
    const who = named({ B1: w.b1, B2: w.b2, Noor: w.noor.id, Yusuf: w.yusuf.id });
    tally['payer merged'] = JSON.stringify({ queued: forced.queued, waiting: forced.waiting, before: forced.before, payer: who(payer), credited: earned.map((c) => ({ affiliate: who(c['affiliate_id']), customer: who(c['customer_contact_id']) })) });
    expect({
      credited: earned.map((c) => ({ affiliate: c['affiliate_id'], program: c['program_id'], level: c['level'], customer: c['customer_contact_id'], rate: c['rate'], micros: c['commission_micros'] })),
      queued: forced.queued,
      before: forced.before,
      payer,
    }).toEqual({
      credited: [{ affiliate: w.b2, program: partners, level: 1, customer: w.noor.id, rate: { bps: 1500 }, micros: String(fifteenPercent(usd(90).amountMicros)) }],
      queued: { merge: true, job: true },
      before: { earned: 0 },
      payer: w.noor.id,
    });
  }, LONG);

  it("regression: the credited affiliate's owner merged while the payment is applied, closing B2 into K: K is credited once, at 15%", async () => {
    const noor = await person(h, 'Noor', 'Haddad');
    const hana = await person(h, 'Hana', 'Sato');
    const married = await person(h, 'Hana', 'Sato-Reyes');
    const b2 = await enrol(partners, hana.id);
    const k = await enrol(partners, married.id);
    const viaLink = ok<{ referralId: string | null }>(await visitor(h).call('affiliates.referrals.record', { ref: b2.ref, email: noor.email }), "recording Noor's sign-up through B2's link");
    if (viaLink.referralId === null) throw new Error("Noor's sign-up was not recorded");
    const b2Noor = viaLink.referralId;
    expect((await referral(b2Noor))['contact_id']).toBe(noor.id);
    const invoice = await sendInvoice(h, noor, [['Hygiene visit', 120]]);
    const forced = await underMerge(married.id, hana.id, b2Noor, () => recordCash(invoice.id, 120, "Noor's"), async (paid) => ({
      earned: (await commissionsNow(paid.id)).length,
      b2: (await h.pools.admin.query<{ status: string }>('SELECT status FROM affiliates WHERE id = $1', [b2.id])).rows[0]?.status,
      referrer: (await referral(b2Noor))['affiliate_id'],
    }));
    const payment = forced.recorded;
    const earned = await commissionsOfPayment(payment.id, 30_000);
    const who = named({ B2: b2.id, K: k.id });
    const now = { b2: (await h.pools.admin.query<{ status: string }>('SELECT status FROM affiliates WHERE id = $1', [b2.id])).rows[0]?.status, referrer: who((await referral(b2Noor))['affiliate_id']) };
    tally['credited affiliate closed'] = JSON.stringify({ queued: forced.queued, waiting: forced.waiting, before: { ...forced.before, referrer: who(forced.before.referrer) }, now, credited: earned.map((c) => who(c['affiliate_id'])) });
    expect({
      credited: earned.map((c) => ({ affiliate: c['affiliate_id'], program: c['program_id'], level: c['level'], customer: c['customer_contact_id'], rate: c['rate'], micros: c['commission_micros'] })),
      queued: forced.queued,
      before: forced.before,
      now,
    }).toEqual({
      credited: [{ affiliate: k.id, program: partners, level: 1, customer: noor.id, rate: { bps: 1500 }, micros: String(fifteenPercent(usd(120).amountMicros)) }],
      queued: { merge: true, job: true },
      before: { earned: 0, b2: 'active', referrer: b2.id },
      now: { b2: 'removed', referrer: 'K' },
    });
  }, LONG);

  it("regression: the payment's event delivered again after the job credited B2 during the merge credits no one more: one commission, unchanged", async () => {
    const engine = h.engine;
    if (!engine) throw new Error('no engine');
    const w = await world();
    const invoice = await sendInvoice(h, w.noor, [['Root canal, first visit', 300]]);
    const mark = await engine.relay.mark();
    const forced = await underMerge(w.noor.id, w.yusuf.id, w.b1Noor, () => recordCash(invoice.id, 300, "Noor's"), async (paid) => ({ earned: (await commissionsNow(paid.id)).length }));
    const payment = forced.recorded;
    const first = await commissionsOfPayment(payment.id, 30_000);
    const { rows: events } = await h.pools.admin.query<{ id: string }>("SELECT event_id::text AS id FROM outbox_events WHERE kind = 'business' AND event_type = 'payments.payment.succeeded' AND record_id = $1", [payment.id]);
    const eventId = events[0]?.id ?? NO_ID;
    const operation = `on.affiliates.payments.apply.${eventId}`;
    const operations = async () => (await h.pools.admin.query<{ state: string; result: unknown }>('SELECT state, result FROM tool_operations WHERE operation_id = $1', [operation])).rows;
    const deliveredBefore = engine.relay.deliveries(eventId);
    const operationsBefore = await operations();
    await engine.relay.rewind(mark);
    await engine.settle();
    const again = await commissionsNow(payment.id);
    const deliveredAfter = engine.relay.deliveries(eventId);
    const operationsAfter = await operations();
    const who = named({ B1: w.b1, B2: w.b2 });
    tally['delivered again'] = JSON.stringify({ queued: forced.queued, events: events.length, deliveries: [deliveredBefore, deliveredAfter], operations: [operationsBefore.map((o) => o.state), operationsAfter.map((o) => o.state)], credited: [first.map((c) => who(c['affiliate_id'])), again.map((c) => who(c['affiliate_id']))] });
    expect({
      queued: forced.queued,
      events: events.length,
      deliveredAgain: deliveredAfter > deliveredBefore && deliveredBefore >= 1,
      first: first.map((c) => ({ affiliate: c['affiliate_id'], level: c['level'], micros: c['commission_micros'] })),
      operations: operationsAfter.map((o) => o.state),
    }).toEqual({
      queued: { merge: true, job: true },
      events: 1,
      deliveredAgain: true,
      first: [{ affiliate: w.b2, level: 1, micros: String(fifteenPercent(usd(300).amountMicros)) }],
      operations: ['done'],
    });
    expect(again).toEqual(first);
    expect(operationsAfter).toEqual(operationsBefore);
  }, LONG);

  it('no deadlock is broken across the forced orders', async () => {
    const broken = (await settledDeadlocks(h)) - deadlocksBefore;
    tally['forced deadlocks'] = String(broken);
    expect(broken).toBe(0);
  }, LONG);
});

describe("a refund of Noor's payment after the merge changed who it credits", () => {
  let world7: { b1: string; b2s: string; rosa: string; payment: string; refunded: Row } | null = null;
  beforeAll(async () => {
    const specialists = await programme('Bayside Dental specialist partners', 15, [{ percent: 5 }]);
    const noor = await person(h, 'Noor', 'Haddad');
    const yusuf = await person(h, 'Yusuf', 'Karimi');
    const hana = await person(h, 'Hana', 'Sato');
    const rosa = await enrol(specialists, (await person(h, 'Rosa', 'Delgado')).id);
    const b2s = await enrol(specialists, hana.id, rosa.id);
    const b1 = await enrol(patients, yusuf.id);
    ok(await visitor(h).call('affiliates.referrals.record', { ref: b2s.ref, email: noor.email }), "recording Noor's sign-up through B2s's link");
    await pause(20);
    ok(await admin().call('affiliates.referrals.record', { affiliateId: b1.id, contactId: noor.id }), "recording B1's referral of Noor");
    const invoice = await sendInvoice(h, noor, [['Implant consultation', 250]]);
    const { payment } = await payInvoice(h, invoice);
    const earned = await commissionsOfPayment(payment.id, 60_000);
    const earlier = earned[0];
    if (earned.length !== 1 || earlier?.['affiliate_id'] !== b1.id) throw new Error(`Noor's payment before the merge earned ${JSON.stringify(earned)}, not B1's one commission`);
    await merge(noor.id, yusuf.id);
    ok(await rest(h, OWNER).call('payments.refunds.create', { paymentId: payment.id, amount: usd(100) }), "refunding 100 of Noor's 250");
    const refunded = await reversedTo(idOf(earlier), 10_000_000, 60_000);
    world7 = { b1: b1.id, b2s: b2s.id, rosa: rosa.id, payment: payment.id, refunded };
  }, LONG);

  it("regression: the refund's job ran: B1's commission of 25 is taken back by 10 (100 of 250) and stays B1's", () => {
    expect({ affiliate: world7?.refunded['affiliate_id'], micros: world7?.refunded['commission_micros'], reversed: world7?.refunded['reversed_micros'], status: world7?.refunded['status'] }).toEqual({
      affiliate: world7?.b1,
      micros: '25000000',
      reversed: '10000000',
      status: 'earned',
    });
  });

  it("regression: the refund's job earns nothing for Rosa, B2s's recruiter: the payment keeps B1's level-1 commission alone", async () => {
    if (world7 === null) throw new Error("section 7's payment was not set up");
    const all = await commissionsNow(world7.payment);
    const who = named({ B1: world7.b1, B2s: world7.b2s, Rosa: world7.rosa });
    tally['refund after the merge'] = JSON.stringify(all.map((c) => ({ affiliate: who(c['affiliate_id']), level: c['level'], micros: c['commission_micros'], reversed: c['reversed_micros'] })));
    expect(all.map((c) => ({ affiliate: c['affiliate_id'], level: c['level'] }))).toEqual([{ affiliate: world7.b1, level: 1 }]);
  });
});

describe("a refund of Noor's payment queued behind the merge, the affiliate it credits after it under a recruiter", () => {
  let world8: { b1: string; b2s: string; rosa: string; payment: string; queued: { merge: boolean; job: boolean }; refunded: Row } | null = null;
  beforeAll(async () => {
    const specialists = await programme('Bayside Dental specialist referrals', 15, [{ percent: 5 }]);
    const noor = await person(h, 'Noor', 'Haddad');
    const yusuf = await person(h, 'Yusuf', 'Karimi');
    const hana = await person(h, 'Hana', 'Sato');
    const rosa = await enrol(specialists, (await person(h, 'Rosa', 'Delgado')).id);
    const b2s = await enrol(specialists, hana.id, rosa.id);
    const b1 = await enrol(patients, yusuf.id);
    ok(await visitor(h).call('affiliates.referrals.record', { ref: b2s.ref, email: noor.email }), "recording Noor's sign-up through B2s's link");
    await pause(20);
    const byHand = ok<{ referralId: string | null }>(await admin().call('affiliates.referrals.record', { affiliateId: b1.id, contactId: noor.id }), "recording B1's referral of Noor");
    if (byHand.referralId === null) throw new Error("B1's referral of Noor was not recorded");
    const invoice = await sendInvoice(h, noor, [['Implant consultation', 250]]);
    const { payment } = await payInvoice(h, invoice);
    const earned = await commissionsOfPayment(payment.id, 60_000);
    const earlier = earned[0];
    if (earned.length !== 1 || earlier?.['affiliate_id'] !== b1.id) throw new Error(`Noor's payment before the merge earned ${JSON.stringify(earned)}, not B1's one commission`);
    const forced = await underMerge(
      noor.id,
      yusuf.id,
      byHand.referralId,
      async () => ok(await rest(h, OWNER).call('payments.refunds.create', { paymentId: payment.id, amount: usd(100) }), "refunding 100 of Noor's 250"),
      () => Promise.resolve(null),
    );
    const refunded = await reversedTo(idOf(earlier), 10_000_000, 60_000);
    world8 = { b1: b1.id, b2s: b2s.id, rosa: rosa.id, payment: payment.id, queued: forced.queued, refunded };
  }, LONG);

  it("regression: the refund's job queued behind the merge and took back 10 of B1's 25 (100 of 250); the commission stays B1's", () => {
    expect({ queued: world8?.queued, affiliate: world8?.refunded['affiliate_id'], micros: world8?.refunded['commission_micros'], reversed: world8?.refunded['reversed_micros'], status: world8?.refunded['status'] }).toEqual({
      queued: { merge: true, job: true },
      affiliate: world8?.b1,
      micros: '25000000',
      reversed: '10000000',
      status: 'earned',
    });
  });

  it("regression: a refund queued behind the merge earns nothing for Rosa, B2s's recruiter: the payment keeps B1's level-1 commission alone", async () => {
    if (world8 === null) throw new Error("section 8's payment was not set up");
    const all = await commissionsNow(world8.payment);
    const who = named({ B1: world8.b1, B2s: world8.b2s, Rosa: world8.rosa });
    tally['refund queued behind the merge'] = JSON.stringify(all.map((c) => ({ affiliate: who(c['affiliate_id']), level: c['level'], micros: c['commission_micros'], reversed: c['reversed_micros'] })));
    expect(all.map((c) => ({ affiliate: c['affiliate_id'], level: c['level'] }))).toEqual([{ affiliate: world8.b1, level: 1 }]);
  });
});
