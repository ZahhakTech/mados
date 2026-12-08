// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { bootLifecycle, person as payer, sendInvoice, type Person as Payer } from './attack-payments-lifecycle.ts';
import { usd } from './attack-payments.ts';
import { OWNER, code, drain, entryOf, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const LONG = 8 * 60_000;
const DAY = 86_400_000;
const ROUNDS = 5;
const TAG = newId().slice(-5).toLowerCase();

const tally = { natural: {} as Record<string, string> };

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  console.log(`MONEY ${JSON.stringify(tally)}`);
  await h?.close();
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const admin = () => rest(h, ADMIN);

const NAMES: readonly [string, string][] = [
  ['Imogen', 'Hart'],
  ['Callum', 'Reid'],
  ['Saoirse', 'Byrne'],
  ['Viktor', 'Holm'],
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
];
let met = 0;

async function person(): Promise<string> {
  const n = met++;
  const [firstName, lastName] = NAMES[n % NAMES.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

let programs = 0;
async function programme(): Promise<string> {
  return ok<{ id: string }>(
    await admin().call('affiliate-programs.create', { name: `Bayside Dental partners ${TAG}-${++programs}`, commission: { type: 'percent', percent: 10, per: 'sale' }, levels: [{ percent: 5 }], waitingDays: 0, referralWindowDays: 90 }),
    'adding the programme',
  ).id;
}

async function enrol(programId: string, contactId: string, parent?: string): Promise<string> {
  return ok<{ id: string }>(await admin().call('affiliates.create', { programId, contactId, ...(parent === undefined ? {} : { parentAffiliateId: parent }) }), 'adding a partner').id;
}

const SALE = usd(400);
const sale = async (affiliateId: string, contactId: string) => ok(await admin().call('affiliates.sales.add', { affiliateId, amount: SALE, contactId }), 'adding a sale');
const refer = async (affiliateId: string, contactId: string) => ok(await admin().call('affiliates.referrals.record', { affiliateId, contactId }), 'recording a referral');

async function mergeInto(keep: string, merged: string): Promise<Outcome> {
  const previewId = ok<{ id: string }>(await rest(h, OWNER).call('contacts.merge.preview', { keepId: keep, mergeId: merged }), 'previewing the merge').id;
  return rest(h, OWNER).call('contacts.merge.apply', { previewId });
}

async function undoMerge(merged: string): Promise<Outcome> {
  return rest(h, OWNER).call('activity-log.undo', { entryId: await entryOf(h, 'contacts.merge.apply', merged) });
}

interface Row {
  id: string;
  contact_id: string;
  parent_affiliate_id: string | null;
  status: string;
  trashed: boolean;
}
async function affiliate(id: string): Promise<Row | null> {
  const { rows } = await h.pools.admin.query<Row>(
    `SELECT a.id, a.contact_id, a.parent_affiliate_id, a.status, (r.deleted_at IS NOT NULL) AS trashed FROM affiliates a JOIN records r ON r.sub_account_id = a.sub_account_id AND r.id = a.id WHERE a.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

interface Money {
  id: string;
  affiliate_id: string;
  customer_contact_id: string | null;
  level: number;
  commission_micros: string;
  reversed_micros: string;
  status: string;
  payout_id: string | null;
}
async function commissions(affiliateIds: readonly string[]): Promise<Money[]> {
  const { rows } = await h.pools.admin.query<Money>(
    'SELECT id, affiliate_id, customer_contact_id, level, commission_micros::text, reversed_micros::text, status, payout_id FROM affiliate_commissions WHERE affiliate_id = ANY ($1::uuid[]) ORDER BY id',
    [[...affiliateIds]],
  );
  return rows;
}
async function commissionsById(ids: readonly string[]): Promise<Money[]> {
  const { rows } = await h.pools.admin.query<Money>(
    'SELECT id, affiliate_id, customer_contact_id, level, commission_micros::text, reversed_micros::text, status, payout_id FROM affiliate_commissions WHERE id = ANY ($1::uuid[]) ORDER BY id',
    [[...ids]],
  );
  return rows;
}
async function referrals(affiliateIds: readonly string[]): Promise<{ id: string; affiliate_id: string; contact_id: string | null; self_referral: boolean }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; affiliate_id: string; contact_id: string | null; self_referral: boolean }>(
    'SELECT id, affiliate_id, contact_id, self_referral FROM affiliate_referrals WHERE affiliate_id = ANY ($1::uuid[]) ORDER BY id',
    [[...affiliateIds]],
  );
  return rows;
}
const total = (list: readonly Money[]) => list.reduce((sum, c) => sum + Number(c.commission_micros) - Number(c.reversed_micros), 0);
const owed = async (id: string) => ok<{ owed: { amountMicros: number } }>(await admin().call('affiliates.get', { id }), 'reading a partner').owed.amountMicros;
async function inTheTrash(id: string): Promise<boolean> {
  return ((await h.pools.admin.query<{ d: Date | null }>('SELECT deleted_at AS d FROM records WHERE id = $1', [id])).rows[0]?.d ?? null) !== null;
}
async function shown(programId: string): Promise<Record<string, string>> {
  const list = ok<{ commissions: { id: string; status: string }[] }>(await admin().call('affiliates.commissions.list', { programId }), 'listing the commissions').commissions;
  return Object.fromEntries(list.map((c) => [c.id, c.status]));
}

async function deadlocks(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? 0);
}
async function settledDeadlocks(): Promise<number> {
  await pause(10_500);
  return deadlocks();
}

describe('a merge of two Contacts who are both partners of one programme', () => {
  interface World {
    programId: string;
    keep: string;
    merged: string;
    kept: string;
    closed: string;
    recruit: string;
    ids: string[];
  }
  async function world(): Promise<World> {
    const programId = await programme();
    const keep = await person();
    const merged = await person();
    const kept = await enrol(programId, keep);
    const closed = await enrol(programId, merged);
    const recruit = await enrol(programId, await person(), closed);
    const x = await person();
    const y = await person();
    const z = await person();
    await refer(closed, x);
    await sale(closed, x);
    await refer(kept, y);
    await sale(kept, y);
    await sale(recruit, z);
    return { programId, keep, merged, kept, closed, recruit, ids: [kept, closed, recruit] };
  }
  const snapshot = async (w: World) => ({
    affiliates: await Promise.all(w.ids.map(affiliate)),
    commissions: await commissions(w.ids),
    referrals: await referrals(w.ids),
    owedKept: await owed(w.kept),
    owedRecruit: await owed(w.recruit),
  });

  it("the kept partner takes the other's referrals, commissions and balance, the other is closed, no money changes; the merge's undo puts every row back", async () => {
    const w = await world();
    const before = await snapshot(w);
    const owedClosed = await owed(w.closed);
    expect(owedClosed).toBeGreaterThan(0);

    ok(await mergeInto(w.keep, w.merged), 'merging the second Contact away');
    const after = await snapshot(w);
    const closedRow = await affiliate(w.closed);
    expect({ status: closedRow?.status, contact: closedRow?.contact_id, trashed: closedRow?.trashed }).toEqual({ status: 'removed', contact: w.keep, trashed: false });
    expect((await affiliate(w.kept))?.status).toBe('active');
    const byId = (list: readonly Money[]) => Object.fromEntries(list.map((c) => [c.id, { micros: c.commission_micros, reversed: c.reversed_micros, status: c.status, level: c.level }]));
    expect(byId(after.commissions)).toEqual(byId(before.commissions));
    expect(total(after.commissions)).toBe(total(before.commissions));
    expect({ commissionsLeft: after.commissions.filter((c) => c.affiliate_id === w.closed).length, referralsLeft: after.referrals.filter((r) => r.affiliate_id === w.closed).length }).toEqual({ commissionsLeft: 0, referralsLeft: 0 });
    expect(after.owedKept).toBe(before.owedKept + owedClosed);
    expect(after.owedRecruit).toBe(before.owedRecruit);

    ok(await undoMerge(w.merged), 'undoing the merge');
    expect({ ...(await snapshot(w)), mergedLive: !(await inTheTrash(w.merged)) }).toEqual({ ...before, mergedLive: true });
    expect(await owed(w.closed)).toBe(owedClosed);
  }, LONG);

  let folded: World | null = null;
  it('setup of the next: after the merge the closed partner is removed and its own commissions sit under the kept one', async () => {
    const w = await world();
    ok(await mergeInto(w.keep, w.merged), 'merging the second Contact away');
    expect({ closed: (await affiliate(w.closed))?.status, recruitParentWas: (await affiliate(w.recruit))?.parent_affiliate_id }).toEqual({ closed: 'removed', recruitParentWas: expect.any(String) as string });
    folded = w;
  }, LONG);

  it('regression: when a merge closes a partner, the partners they recruited keep the closed partner as recruiter instead of moving under the kept one', async () => {
    const w = folded ?? { recruit: '00000000-0000-0000-0000-000000000000', kept: 'no setup' };
    expect((await affiliate(w.recruit))?.parent_affiliate_id).toBe(w.kept);
  }, LONG);
});

describe('a merge that makes a referral refer its own partner', () => {
  it('kept as history, marked a self-referral; what it earned stays; it credits nothing after; the undo takes the mark back', async () => {
    const programId = await programme();
    const ada = await person();
    const bob = await person();
    const partner = await enrol(programId, ada);
    await refer(partner, bob);
    await sale(partner, bob);
    const earned = await commissions([partner]);
    ok(await mergeInto(ada, bob), "merging Bob into Ada's Contact");
    const refs = await referrals([partner]);
    expect(refs.map((r) => ({ contact: r.contact_id, self: r.self_referral }))).toEqual([{ contact: ada, self: true }]);
    expect((await commissions([partner])).map((c) => ({ id: c.id, micros: c.commission_micros, status: c.status, customer: c.customer_contact_id }))).toEqual(
      earned.map((c) => ({ id: c.id, micros: c.commission_micros, status: c.status, customer: ada })),
    );
    const bySale = await admin().call('affiliates.sales.add', { amount: SALE, contactId: ada });
    const again = await admin().call('affiliates.referrals.record', { affiliateId: partner, contactId: ada });
    expect({ sale: code(bySale), referral: (again.ok ? (again.data as { recorded: boolean }).recorded : code(again)), commissions: (await commissions([partner])).length }).toEqual({
      sale: 'invalid_input',
      referral: false,
      commissions: earned.length,
    });
    ok(await undoMerge(bob), 'undoing the merge');
    expect((await referrals([partner])).map((r) => ({ contact: r.contact_id, self: r.self_referral }))).toEqual([{ contact: bob, self: false }]);
  }, LONG);
});

describe("a merge that closes a partner, fired at once with that partner's referrals and sales", () => {
  it('each referral and sale lands under the kept partner or is refused; none is left under the closed one; no deadlock', async () => {
    const programId = await programme();
    const before = await settledDeadlocks();
    const seen: string[][] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const keep = await person();
      const merged = await person();
      const kept = await enrol(programId, keep);
      const closed = await enrol(programId, merged);
      const x = await person();
      const y = await person();
      const previewId = ok<{ id: string }>(await rest(h, OWNER).call('contacts.merge.preview', { keepId: keep, mergeId: merged }), 'previewing').id;
      const delays = [[0, 0, 0], [0, 8, 4], [8, 0, 4], [4, 4, 0], [0, 15, 15]][round] ?? [0, 0, 0];
      const later = <T>(ms: number, run: () => Promise<T>) => pause(ms).then(run);
      const out = await Promise.all([
        later(delays[0] ?? 0, () => rest(h, OWNER).call('contacts.merge.apply', { previewId })),
        later(delays[1] ?? 0, () => admin().call('affiliates.referrals.record', { affiliateId: closed, contactId: x })),
        later(delays[2] ?? 0, () => admin().call('affiliates.sales.add', { affiliateId: closed, amount: SALE, contactId: y })),
      ]);
      const codes = out.map(code);
      seen.push(codes);
      expect({ round, merge: codes[0], referral: codes[1], sale: ['ok', 'invalid_input'].includes(codes[2] ?? '') }).toEqual({ round, merge: 'ok', referral: 'ok', sale: true });
      expect({ round, leftUnderClosed: (await referrals([closed])).length + (await commissions([closed])).length }).toEqual({ round, leftUnderClosed: 0 });
      if (codes[2] === 'ok') expect({ round, saleUnderKept: (await commissions([kept])).some((c) => c.customer_contact_id === y) }).toEqual({ round, saleUnderKept: true });
    }
    const broken = (await settledDeadlocks()) - before;
    tally.natural['merge against the closed partner'] = JSON.stringify({ seen, broken });
    expect(broken).toBe(0);
  }, LONG);
});

async function trashPartner(id: string): Promise<void> {
  ok(await admin().call('records.bulk.start', { kind: 'affiliate', selection: { ids: [id] }, action: { type: 'delete' } }), 'deleting the partner');
  await settleTrash(id, true);
}
async function settleTrash(id: string, want: boolean): Promise<void> {
  const until = Date.now() + 60_000;
  while ((await inTheTrash(id)) !== want) {
    if (Date.now() > until) throw new Error(`the partner ${id} is ${want ? 'not in' : 'still in'} the trash after a minute`);
    await drain(h);
    await h.engine?.settle();
    await pause(100);
  }
}
async function newestEntryAbout(id: string): Promise<{ id: string; action: string }> {
  const { rows } = await h.pools.admin.query<{ id: string; action: string }>(
    'SELECT e.id, e.action FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id WHERE l.record_id = $1 ORDER BY e.at DESC, e.id DESC LIMIT 1',
    [id],
  );
  const found = rows[0];
  if (!found) throw new Error(`no Activity log entry about ${id}`);
  return found;
}
async function restorePartner(id: string): Promise<void> {
  const entry = await newestEntryAbout(id);
  ok(await admin().call('activity-log.undo', { entryId: entry.id }), `restoring the partner (undoing ${entry.action})`);
  await settleTrash(id, false);
}

interface Pending {
  programId: string;
  recruiter: string;
  partner: string;
  customer: Payer;
  commission: string;
}

async function pendingRecruiter(): Promise<Pending> {
  const programId = await programme();
  const recruiter = await enrol(programId, await person());
  const partner = await enrol(programId, await person(), recruiter);
  await trashPartner(recruiter);
  const customer = await payer(h, 'Grace', 'Whitfield');
  await refer(partner, customer.id);
  const invoice = await sendInvoice(h, customer, [['Hygiene visit', 100]]);
  ok(await rest(h, OWNER).call('payments.invoices.record-payment', { id: invoice.id, amount: usd(100), method: 'cash' }), 'recording the payment');
  let found: Money[] = [];
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    await h.engine?.settle();
    found = await commissions([recruiter]);
    if (found.length > 0) break;
    await pause(250);
  }
  const mine = found[0];
  if (!mine) throw new Error(`the trashed recruiter earned nothing from the payment; the partner has ${JSON.stringify(await commissions([partner]))}`);
  return { programId, recruiter, partner, customer, commission: mine.id };
}

describe('a recruiter in the trash when their recruit\'s patient pays', () => {
  it('earns their level as pending; no payout pays it while they are in the trash; restored, it is payable and paid', async () => {
    const p = await pendingRecruiter();
    const [earned] = await commissionsById([p.commission]);
    expect({ level: earned?.level, micros: earned?.commission_micros, status: earned?.status, trashed: await inTheTrash(p.recruiter) }).toEqual({ level: 2, micros: '5000000', status: 'earned', trashed: true });
    expect((await shown(p.programId))[p.commission]).toBe('pending');

    const byName = await admin().call('affiliate-payouts.record', { affiliateId: p.recruiter });
    expect(code(byName)).toBe('not_found');
    ok(await admin().call('affiliate-payouts.record', { affiliateId: p.partner }), "recording the recruit's payout");
    expect((await commissionsById([p.commission]))[0]?.payout_id ?? null).toBe(null);

    await restorePartner(p.recruiter);
    expect({ trashed: await inTheTrash(p.recruiter), shown: (await shown(p.programId))[p.commission] }).toEqual({ trashed: false, shown: 'payable' });
    ok(await admin().call('affiliate-payouts.record', { affiliateId: p.recruiter }), "recording the recruiter's payout");
    expect((await commissionsById([p.commission]))[0]?.status).toBe('paid');
  }, LONG);

  it('regression: a payout that checked the recruiter while their move to the trash was under way pays them once they are in it', async () => {
    const p = await pendingRecruiter();
    await restorePartner(p.recruiter);
    expect((await shown(p.programId))[p.commission]).toBe('payable');
    const holder = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-affiliates-payout-order' });
    holder.on('error', () => undefined);
    await holder.connect();
    const waitsAtLeast = async (n: number): Promise<boolean> => {
      const until = Date.now() + 30_000;
      while (Date.now() < until) {
        const { rows } = await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`);
        if ((rows[0]?.n ?? 0) >= n) return true;
        await pause(20);
      }
      return false;
    };
    const queued = { trash: false, payout: false };
    let pay: Promise<Outcome> | undefined;
    let start: Promise<Outcome> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM affiliates WHERE id = $1 FOR UPDATE', [p.recruiter]);
      start = admin().call('records.bulk.start', { kind: 'affiliate', selection: { ids: [p.recruiter] }, action: { type: 'delete' } });
      queued.trash = await waitsAtLeast(1);
      pay = admin().call('affiliate-payouts.record', { affiliateId: p.recruiter });
      queued.payout = await waitsAtLeast(2);
    } finally {
      await holder.query('COMMIT').catch(() => undefined);
      await holder.end();
    }
    ok(await (start ?? Promise.reject(new Error('no delete sent'))), 'deleting the recruiter');
    const paid = await (pay ?? Promise.reject(new Error('no payout sent')));
    await settleTrash(p.recruiter, true);
    const [c] = await commissionsById([p.commission]);
    tally.natural['payout against a trash under way'] = JSON.stringify({ queued, paid: code(paid), status: c?.status });
    expect({ queued, inTheTrash: await inTheTrash(p.recruiter), status: c?.status, payout: c?.payout_id ?? null }).toEqual({
      queued: { trash: true, payout: true },
      inTheTrash: true,
      status: 'earned',
      payout: null,
    });
  }, LONG);
});

describe('a recruiter purged from the trash', () => {
  it('their unpaid commission is void, kept as history, with a line of its own in the Activity log', async () => {
    const p = await pendingRecruiter();
    await h.clock.advance(31 * DAY);
    let purged = false;
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      for (let i = 0; i < 3; i++) await h.clock.advance(60_000);
      await h.engine?.settle();
      purged = (await h.pools.admin.query('SELECT 1 FROM records WHERE id = $1', [p.recruiter])).rowCount === 0;
      const [c] = await commissionsById([p.commission]);
      if (purged && c?.status === 'void') break;
      await pause(500);
    }
    const [c] = await commissionsById([p.commission]);
    const lines = (
      await h.pools.admin.query<{ action: string }>('SELECT e.action FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id WHERE l.record_id = $1 ORDER BY e.at', [p.commission])
    ).rows.map((r) => r.action);
    tally.natural['purge'] = JSON.stringify({ purged, status: c?.status, lines });
    expect({ purged, status: c?.status, micros: c?.commission_micros, voidLogged: lines.includes('affiliates.trash.apply') }).toEqual({ purged: true, status: 'void', micros: '5000000', voidLogged: true });
  }, LONG);
});
