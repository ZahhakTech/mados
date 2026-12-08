// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { bootLifecycle, payInvoice, person, sendInvoice, type Person } from './attack-payments-lifecycle.ts';
import { deliver, usd, visitor, type Payment } from './attack-payments.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const LONG = 8 * 60_000;
const TAG = Math.random().toString(36).slice(2, 7);
const SUCCEEDED = 'payments.payment.succeeded';
const REFUNDED = 'payments.refund.made';
const DISPUTED = 'payments.dispute';

const tally: Record<string, string> = {};

let h: Harness;
let patients: string;
let levelled: string;
let specialists: string;
beforeAll(async () => {
  h = await bootLifecycle();
  patients = await programme('Bayside Dental patient referrals', 10);
  levelled = await programme('Bayside Dental family referrals', 10, [{ percent: 5 }]);
  specialists = await programme('Bayside Dental specialist partners', 15, [{ percent: 5 }]);
}, 10 * 60_000);
afterAll(async () => {
  console.log(`REFUND-FROM-ROWS ${JSON.stringify(tally)}`);
  await h?.close();
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const admin = () => rest(h, ADMIN);
const owner = () => rest(h, OWNER);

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

async function referredByHand(affiliateId: string, contactId: string): Promise<string> {
  const made = ok<{ referralId: string | null }>(await admin().call('affiliates.referrals.record', { affiliateId, contactId }), 'recording a referral by hand');
  if (made.referralId === null) throw new Error('the referral was not recorded');
  return made.referralId;
}

type Row = Record<string, unknown>;

async function commissionsOf(paymentId: string): Promise<Row[]> {
  return (await h.pools.admin.query<Row>('SELECT * FROM affiliate_commissions WHERE payment_id = $1 ORDER BY level, id', [paymentId])).rows;
}
async function commissionCount(affiliateId: string): Promise<number> {
  return (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM affiliate_commissions WHERE affiliate_id = $1', [affiliateId])).rows[0]?.n ?? -1;
}

const named = (names: Record<string, string>) => (id: unknown) => Object.entries(names).find(([, v]) => v === id)?.[0] ?? (typeof id === 'string' ? id : 'no one');

function money(rows: Row[], who: (id: unknown) => string): { affiliate: string; level: unknown; micros: unknown; reversed: unknown; status: unknown }[] {
  return rows.map((c) => ({ affiliate: who(c['affiliate_id']), level: c['level'], micros: c['commission_micros'], reversed: c['reversed_micros'], status: c['status'] }));
}

const JOB = 'on.affiliates.payments.apply.';

async function appliedOn(type: string, paymentId: string, n: number, waitMs = 90_000): Promise<unknown[]> {
  const until = Date.now() + waitMs;
  for (;;) {
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<{ state: string | null; result: unknown }>(
      `SELECT o.state, o.result FROM outbox_events e LEFT JOIN tool_operations o ON o.operation_id = $3 || e.event_id::text
        WHERE e.kind = 'business' AND e.event_type = $1 AND e.data->>'paymentId' = $2 ORDER BY e.seq`,
      [type, paymentId, JOB],
    );
    if (rows.length >= n && rows.every((r) => r.state === 'done')) return rows.map((r) => r.result);
    if (Date.now() > until) throw new Error(`affiliates.payments.apply is not done on ${n} ${type} of payment ${paymentId}: ${JSON.stringify(rows)}`);
    await pause(250);
  }
}

async function reversalsReported(ids: readonly string[]): Promise<Record<string, number>> {
  const { rows } = await h.pools.admin.query<{ id: string; n: string }>(
    `SELECT data->>'commissionId' AS id, sum(-(data->>'commissionMicros')::bigint)::text AS n FROM outbox_events
      WHERE kind = 'business' AND event_type = 'affiliates.commission.reversed' AND data->>'commissionId' = ANY ($1::text[]) GROUP BY 1`,
    [[...ids]],
  );
  return Object.fromEntries(ids.map((id) => [id, Number(rows.find((r) => r.id === id)?.n ?? 0)]));
}
const reversedHeld = (rows: Row[]) => Object.fromEntries(rows.map((c) => [String(c['id']), Number(c['reversed_micros'])]));

async function madeReported(paymentId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'business' AND event_type = 'affiliates.commission.saved' AND data->>'paymentId' = $1 AND (data->>'made')::boolean",
    [paymentId],
  );
  return rows[0]?.n ?? -1;
}

async function pays(who: Person, line: string, dollars: number): Promise<Payment> {
  return (await payInvoice(h, await sendInvoice(h, who, [[line, dollars]]))).payment;
}
const refund = (paymentId: string, dollars: number): Promise<Outcome> => owner().call('payments.refunds.create', { paymentId, amount: usd(dollars) });
async function dispute(stage: 'created' | 'lost', payment: Payment): Promise<void> {
  ok(await deliver(h, payment.paymentAccountId ?? '', { type: `dispute.${stage}`, data: { paymentId: payment.providerPaymentId, amountMicros: payment.amount.amountMicros, feeMicros: 15_000_000 } }), `the dispute ${stage}`);
}

async function merge(keep: string, merged: string): Promise<Outcome> {
  const p = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: keep, mergeId: merged }), 'previewing the merge');
  return owner().call('contacts.merge.apply', { previewId: p.id });
}

const pauseAffiliate = async (id: string) => ok(await admin().call('affiliates.update', { id, status: 'paused' }), 'pausing an affiliate');
const recruitedBy = async (id: string, recruiter: string) => ok(await admin().call('affiliates.update', { id, parentAffiliateId: recruiter }), 'giving an affiliate a recruiter');

interface Practice {
  noor: Person;
  yusuf: Person;
  hana: Person;
  b1: string;
  b2s: string;
  rosa: string;
  b1Noor: string;
  who: (id: unknown) => string;
}

async function practice(): Promise<Practice> {
  const noor = await person(h, 'Noor', 'Haddad');
  const yusuf = await person(h, 'Yusuf', 'Karimi');
  const hana = await person(h, 'Hana', 'Sato');
  const rosa = await enrol(specialists, (await person(h, 'Rosa', 'Delgado')).id);
  const b2s = await enrol(specialists, hana.id, rosa.id);
  const b1 = await enrol(patients, yusuf.id);
  ok(await visitor(h).call('affiliates.referrals.record', { ref: b2s.ref, email: noor.email }), "recording Noor's sign-up through B2s's link");
  await pause(20);
  const b1Noor = await referredByHand(b1.id, noor.id);
  return { noor, yusuf, hana, b1: b1.id, b2s: b2s.id, rosa: rosa.id, b1Noor, who: named({ B1: b1.id, B2s: b2s.id, Rosa: rosa.id }) };
}

async function creditedB1(w: Practice, line: string): Promise<Payment> {
  const payment = await pays(w.noor, line, 250);
  await appliedOn(SUCCEEDED, payment.id, 1);
  expect(money(await commissionsOf(payment.id), w.who), "Noor's payment before anything else").toEqual([{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '0', status: 'earned' }]);
  return payment;
}

describe('B1 credited on a payment, then given a recruiter in its two-level programme', () => {
  it('regression: the refunds take back B1\'s 25 in proportion and R earns nothing: the payment keeps its one commission', async () => {
    const noor = await person(h, 'Noor', 'Haddad');
    const b1 = await enrol(levelled, (await person(h, 'Yusuf', 'Karimi')).id);
    const r = await enrol(levelled, (await person(h, 'Ruth', 'Okafor')).id);
    await referredByHand(b1.id, noor.id);
    const who = named({ B1: b1.id, R: r.id });
    const payment = await pays(noor, 'Crown fitting', 250);
    await appliedOn(SUCCEEDED, payment.id, 1);
    expect(money(await commissionsOf(payment.id), who)).toEqual([{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '0', status: 'earned' }]);

    await recruitedBy(b1.id, r.id);
    ok(await refund(payment.id, 100), 'refunding 100 of 250');
    const firstJob = await appliedOn(REFUNDED, payment.id, 1);
    const afterFirst = await commissionsOf(payment.id);
    ok(await refund(payment.id, 150), 'refunding the other 150');
    const secondJob = await appliedOn(REFUNDED, payment.id, 2);
    const afterSecond = await commissionsOf(payment.id);
    tally['recruiter given, then refunds'] = JSON.stringify({ jobs: [firstJob, secondJob], afterFirst: money(afterFirst, who), afterSecond: money(afterSecond, who) });
    expect({ afterFirst: money(afterFirst, who), afterSecond: money(afterSecond, who), r: await commissionCount(r.id), made: await madeReported(payment.id) }).toEqual({
      afterFirst: [{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '10000000', status: 'earned' }],
      afterSecond: [{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '25000000', status: 'reversed' }],
      r: 0,
      made: 1,
    });
    expect(await reversalsReported(afterSecond.map((c) => String(c['id'])))).toEqual(reversedHeld(afterSecond));
  }, LONG);
});

describe("Noor's first credit after the merge marked B1's referral, then a partial and a full refund", () => {
  it("regression: B2s 30 and Rosa 10; the refunds of 50 and 150 leave those two rows, 7.50 and 2.50 back, then all of both", async () => {
    const w = await practice();
    ok(await merge(w.noor.id, w.yusuf.id), 'merging Yusuf into Noor');
    const payment = await pays(w.noor, 'Implant consultation', 200);
    await appliedOn(SUCCEEDED, payment.id, 1);
    const first = await commissionsOf(payment.id);
    expect(first.map((c) => ({ affiliate: w.who(c['affiliate_id']), program: c['program_id'], level: c['level'], customer: c['customer_contact_id'], rate: c['rate'], micros: c['commission_micros'], reversed: c['reversed_micros'] }))).toEqual([
      { affiliate: 'B2s', program: specialists, level: 1, customer: w.noor.id, rate: { bps: 1500 }, micros: '30000000', reversed: '0' },
      { affiliate: 'Rosa', program: specialists, level: 2, customer: w.noor.id, rate: { bps: 500 }, micros: '10000000', reversed: '0' },
    ]);

    ok(await refund(payment.id, 50), 'refunding 50 of 200');
    await appliedOn(REFUNDED, payment.id, 1);
    const partial = await commissionsOf(payment.id);
    ok(await refund(payment.id, 150), 'refunding the other 150');
    await appliedOn(REFUNDED, payment.id, 2);
    const full = await commissionsOf(payment.id);
    tally['first credit, partial then full'] = JSON.stringify({ first: money(first, w.who), partial: money(partial, w.who), full: money(full, w.who) });
    expect({ ids: [partial.map((c) => c['id']), full.map((c) => c['id'])], partial: money(partial, w.who), full: money(full, w.who), b1: await commissionCount(w.b1), made: await madeReported(payment.id) }).toEqual({
      ids: [first.map((c) => c['id']), first.map((c) => c['id'])],
      partial: [
        { affiliate: 'B2s', level: 1, micros: '30000000', reversed: '7500000', status: 'earned' },
        { affiliate: 'Rosa', level: 2, micros: '10000000', reversed: '2500000', status: 'earned' },
      ],
      full: [
        { affiliate: 'B2s', level: 1, micros: '30000000', reversed: '30000000', status: 'reversed' },
        { affiliate: 'Rosa', level: 2, micros: '10000000', reversed: '10000000', status: 'reversed' },
      ],
      b1: 0,
      made: 2,
    });
    expect(await reversalsReported(full.map((c) => String(c['id'])))).toEqual(reversedHeld(full));
  }, LONG);
});

describe('a refund, then the merge, then a second refund', () => {
  it("regression: the second refund takes back the rest of B1's 25 and adds nothing: the payment keeps B1's one commission", async () => {
    const w = await practice();
    const payment = await creditedB1(w, 'Root canal, first visit');
    ok(await refund(payment.id, 100), 'refunding 100 of 250');
    await appliedOn(REFUNDED, payment.id, 1);
    const before = await commissionsOf(payment.id);
    ok(await merge(w.noor.id, w.yusuf.id), 'merging Yusuf into Noor');
    ok(await refund(payment.id, 150), 'refunding the other 150');
    await appliedOn(REFUNDED, payment.id, 2);
    const after = await commissionsOf(payment.id);
    tally['second refund after the merge'] = JSON.stringify({ before: money(before, w.who), after: money(after, w.who) });
    expect({ before: money(before, w.who), after: money(after, w.who), b2s: await commissionCount(w.b2s), rosa: await commissionCount(w.rosa), made: await madeReported(payment.id) }).toEqual({
      before: [{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '10000000', status: 'earned' }],
      after: [{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '25000000', status: 'reversed' }],
      b2s: 0,
      rosa: 0,
      made: 1,
    });
  }, LONG);
});

describe('scene E: B1 paused when Noor paid, then the merge, then a refund or a lost dispute', () => {
  it('regression: the refund finds no commission and makes none: the payment stays uncredited', async () => {
    const w = await practice();
    await pauseAffiliate(w.b1);
    const payment = await pays(w.noor, 'Night guard', 250);
    const success = await appliedOn(SUCCEEDED, payment.id, 1);
    const atFirst = await commissionsOf(payment.id);
    ok(await merge(w.noor.id, w.yusuf.id), 'merging Yusuf into Noor');
    ok(await refund(payment.id, 100), 'refunding 100 of 250');
    const refunded = await appliedOn(REFUNDED, payment.id, 1);
    const after = await commissionsOf(payment.id);
    tally['scene E refund'] = JSON.stringify({ success, refunded, atFirst: money(atFirst, w.who), after: money(after, w.who) });
    expect({ atFirst: money(atFirst, w.who), after: money(after, w.who), b2s: await commissionCount(w.b2s), rosa: await commissionCount(w.rosa), b1: await commissionCount(w.b1), made: await madeReported(payment.id) }).toEqual({
      atFirst: [],
      after: [],
      b2s: 0,
      rosa: 0,
      b1: 0,
      made: 0,
    });
  }, LONG);

  it('regression: a dispute lost instead finds no commission and makes none', async () => {
    const w = await practice();
    await pauseAffiliate(w.b1);
    const payment = await pays(w.noor, 'Whitening trays', 250);
    await appliedOn(SUCCEEDED, payment.id, 1);
    ok(await merge(w.noor.id, w.yusuf.id), 'merging Yusuf into Noor');
    await dispute('lost', payment);
    const disputed = await appliedOn(DISPUTED, payment.id, 1);
    const after = await commissionsOf(payment.id);
    tally['scene E dispute'] = JSON.stringify({ disputed, after: money(after, w.who) });
    expect({ after: money(after, w.who), b2s: await commissionCount(w.b2s), rosa: await commissionCount(w.rosa), made: await madeReported(payment.id) }).toEqual({ after: [], b2s: 0, rosa: 0, made: 0 });
  }, LONG);
});

describe("a refund whose job runs before the payment's success's job", () => {
  it("regression: the refund does nothing; the success then earns B1 25 and takes back 10, the payment's net as if in order", async () => {
    const engine = h.engine;
    if (!engine) throw new Error('no engine');
    const noor = await person(h, 'Noor', 'Haddad');
    const b1 = await enrol(patients, (await person(h, 'Yusuf', 'Karimi')).id);
    await referredByHand(b1.id, noor.id);
    const who = named({ B1: b1.id });
    const letGo = engine.relay.hold((e) => e.kind === 'business' && e.type === SUCCEEDED && e.data['contactId'] === noor.id);
    let released: number;
    let afterRefund: Row[];
    let successRan: number;
    let payment: Payment;
    try {
      payment = await pays(noor, 'Bridge fitting', 250);
      ok(await refund(payment.id, 100), 'refunding 100 of 250');
      await appliedOn(REFUNDED, payment.id, 1);
      afterRefund = await commissionsOf(payment.id);
      successRan = (await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM outbox_events e JOIN tool_operations o ON o.operation_id = $2 || e.event_id::text WHERE e.kind = 'business' AND e.event_type = $3 AND e.data->>'paymentId' = $1`,
        [payment.id, JOB, SUCCEEDED],
      )).rows[0]?.n ?? -1;
    } finally {
      letGo();
      released = await engine.relay.release();
    }
    await appliedOn(SUCCEEDED, payment.id, 1);
    const after = await commissionsOf(payment.id);
    tally['refund before the success'] = JSON.stringify({ released, successRan, afterRefund: money(afterRefund, who), after: money(after, who) });
    expect({ released, successRan, afterRefund: money(afterRefund, who), after: money(after, who), made: await madeReported(payment.id) }).toEqual({
      released: 1,
      successRan: 0,
      afterRefund: [],
      after: [{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '10000000', status: 'earned' }],
      made: 1,
    });
    expect(await reversalsReported(after.map((c) => String(c['id'])))).toEqual(reversedHeld(after));
  }, LONG);
});

describe('a dispute opened and lost after B1 was given a recruiter', () => {
  it("regression: the opened dispute changes nothing; the lost one takes back all of B1's 25; R earns nothing", async () => {
    const noor = await person(h, 'Noor', 'Haddad');
    const b1 = await enrol(levelled, (await person(h, 'Yusuf', 'Karimi')).id);
    const r = await enrol(levelled, (await person(h, 'Ruth', 'Okafor')).id);
    await referredByHand(b1.id, noor.id);
    const who = named({ B1: b1.id, R: r.id });
    const payment = await pays(noor, 'Veneers, two teeth', 250);
    await appliedOn(SUCCEEDED, payment.id, 1);
    expect(money(await commissionsOf(payment.id), who)).toEqual([{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '0', status: 'earned' }]);
    await recruitedBy(b1.id, r.id);
    await dispute('created', payment);
    const opened = await appliedOn(DISPUTED, payment.id, 1);
    const afterOpened = await commissionsOf(payment.id);
    await dispute('lost', payment);
    const lost = await appliedOn(DISPUTED, payment.id, 2);
    const afterLost = await commissionsOf(payment.id);
    tally['dispute after a recruiter'] = JSON.stringify({ jobs: [opened, lost], afterOpened: money(afterOpened, who), afterLost: money(afterLost, who) });
    expect({ afterOpened: money(afterOpened, who), afterLost: money(afterLost, who), r: await commissionCount(r.id), made: await madeReported(payment.id) }).toEqual({
      afterOpened: [{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '0', status: 'earned' }],
      afterLost: [{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '25000000', status: 'reversed' }],
      r: 0,
      made: 1,
    });
    expect(await reversalsReported(afterLost.map((c) => String(c['id'])))).toEqual(reversedHeld(afterLost));
  }, LONG);
});

describe('a sign-up referred again by an affiliate under a recruiter', () => {
  it("regression: the second referral is recorded and earns nothing: Bob's sign-up keeps Ada's one commission", async () => {
    const bounty = ok<{ id: string }>(
      await admin().call('affiliate-programs.create', { name: `Bayside Dental new-patient bounty ${TAG}`, commission: { type: 'fixed', amount: usd(25), per: 'contact' }, levels: [{ percent: 10 }], waitingDays: 0, referralWindowDays: 90, landingUrl: 'https://baysidedental.example/welcome' }),
      'adding the bounty programme',
    ).id;
    const bob = await person(h, 'Bob', 'Lindqvist');
    const ada = await enrol(bounty, (await person(h, 'Ada', 'Mensah')).id);
    const dee = await enrol(bounty, (await person(h, 'Dee', 'Fairweather')).id);
    const cy = await enrol(bounty, (await person(h, 'Cy', 'Barros')).id, dee.id);
    const who = named({ Ada: ada.id, Cy: cy.id, Dee: dee.id });
    const ofSignUp = async () => (await h.pools.admin.query<Row>('SELECT * FROM affiliate_commissions WHERE sale_key = $1 ORDER BY level, id', [`contact:${bob.id}`])).rows;
    await referredByHand(ada.id, bob.id);
    const first = await ofSignUp();
    await referredByHand(cy.id, bob.id);
    const after = await ofSignUp();
    tally['sign-up referred again'] = JSON.stringify({ first: money(first, who), after: money(after, who) });
    expect({ first: money(first, who), after: money(after, who), cy: await commissionCount(cy.id), dee: await commissionCount(dee.id) }).toEqual({
      first: [{ affiliate: 'Ada', level: 1, micros: '25000000', reversed: '0', status: 'earned' }],
      after: [{ affiliate: 'Ada', level: 1, micros: '25000000', reversed: '0', status: 'earned' }],
      cy: 0,
      dee: 0,
    });
  }, LONG);
});

describe('a refund fired at once with a merge', () => {
  it('regression: exact totals every round; no deadlock', async () => {
    const before = await deadlocksAtStart(h);
    const seen: Record<string, unknown>[] = [];
    const orders: { variant: 'marks' | 'closes' | 'payer'; delays: [number, number] }[] = [
      { variant: 'marks', delays: [0, 0] },
      { variant: 'closes', delays: [0, 6] },
      { variant: 'payer', delays: [6, 0] },
      { variant: 'marks', delays: [0, 8] },
      { variant: 'closes', delays: [3, 0] },
      { variant: 'payer', delays: [0, 3] },
    ];
    for (const [round, { variant, delays }] of orders.entries()) {
      const later = <T>(ms: number, run: () => Promise<T>) => pause(ms).then(run);
      let keep: string;
      let merged: string;
      let payment: Payment;
      let expected: { affiliate: string; level: number; micros: string; reversed: string; status: string }[];
      let who: (id: unknown) => string;
      let customer: string;
      if (variant === 'closes') {
        const noor = await person(h, 'Noor', 'Haddad');
        const hana = await person(h, 'Hana', 'Sato');
        const married = await person(h, 'Hana', 'Sato-Reyes');
        const rosa = await enrol(specialists, (await person(h, 'Rosa', 'Delgado')).id);
        const b2s = await enrol(specialists, hana.id, rosa.id);
        const k = await enrol(specialists, married.id);
        ok(await visitor(h).call('affiliates.referrals.record', { ref: b2s.ref, email: noor.email }), "recording Noor's sign-up through B2s's link");
        who = named({ B2s: b2s.id, Rosa: rosa.id, K: k.id });
        payment = await pays(noor, 'Hygiene visit', 250);
        await appliedOn(SUCCEEDED, payment.id, 1);
        expect(money(await commissionsOf(payment.id), who)).toEqual([
          { affiliate: 'B2s', level: 1, micros: '37500000', reversed: '0', status: 'earned' },
          { affiliate: 'Rosa', level: 2, micros: '12500000', reversed: '0', status: 'earned' },
        ]);
        [keep, merged, customer] = [married.id, hana.id, noor.id];
        expected = [
          { affiliate: 'K', level: 1, micros: '37500000', reversed: '15000000', status: 'earned' },
          { affiliate: 'Rosa', level: 2, micros: '12500000', reversed: '5000000', status: 'earned' },
        ];
      } else {
        const w = await practice();
        who = w.who;
        payment = await creditedB1(w, 'Hygiene visit');
        expected = [{ affiliate: 'B1', level: 1, micros: '25000000', reversed: '10000000', status: 'earned' }];
        if (variant === 'marks') [keep, merged, customer] = [w.noor.id, w.yusuf.id, w.noor.id];
        else {
          const second = await person(h, 'Noor', 'Haddad');
          [keep, merged, customer] = [second.id, w.noor.id, second.id];
        }
      }
      const [mergedOut, refunded] = await Promise.all([later(delays[0], () => merge(keep, merged)), later(delays[1], () => refund(payment.id, 100))]);
      if (refunded.ok) await appliedOn(REFUNDED, payment.id, 1);
      const after = await commissionsOf(payment.id);
      const reported = await reversalsReported(after.map((c) => String(c['id'])));
      seen.push({ round, variant, merge: code(mergedOut), refund: code(refunded), after: money(after, who) });
      expect({ round, variant, merge: code(mergedOut), refund: code(refunded), after: money(after, who), customers: after.map((c) => c['customer_contact_id']), reported }).toEqual({
        round,
        variant,
        merge: 'ok',
        refund: 'ok',
        after: expected,
        customers: expected.map(() => customer),
        reported: reversedHeld(after),
      });
    }
    const broken = (await settledDeadlocks(h)) - before;
    tally['refund racing a merge'] = JSON.stringify({ seen, broken });
    expect(broken).toBe(0);
  }, 25 * 60_000);
});

describe('two refunds of one payment fired at once', () => {
  it('regression: exact totals every round; no deadlock', async () => {
    const before = await deadlocksAtStart(h);
    const seen: Record<string, unknown>[] = [];
    const pairs: [number, number][] = [[50, 70], [80, 120], [25, 25], [100, 100], [30, 170]];
    for (const [round, [a, b]] of pairs.entries()) {
      const noor = await person(h, 'Noor', 'Haddad');
      const rosa = await enrol(specialists, (await person(h, 'Rosa', 'Delgado')).id);
      const b2s = await enrol(specialists, (await person(h, 'Hana', 'Sato')).id, rosa.id);
      ok(await visitor(h).call('affiliates.referrals.record', { ref: b2s.ref, email: noor.email }), "recording Noor's sign-up through B2s's link");
      const who = named({ B2s: b2s.id, Rosa: rosa.id });
      const payment = await pays(noor, 'Orthodontic review', 200);
      await appliedOn(SUCCEEDED, payment.id, 1);
      const first = await commissionsOf(payment.id);
      expect(money(first, who)).toEqual([
        { affiliate: 'B2s', level: 1, micros: '30000000', reversed: '0', status: 'earned' },
        { affiliate: 'Rosa', level: 2, micros: '10000000', reversed: '0', status: 'earned' },
      ]);
      const outs = await Promise.all([refund(payment.id, a), pause(round % 2).then(() => refund(payment.id, b))]);
      await appliedOn(REFUNDED, payment.id, outs.filter((o) => o.ok).length);
      const read = ok<{ refunded: { amountMicros: number } }>(await owner().call('payments.payments.get', { id: payment.id }), 'reading the payment');
      const lost = read.refunded.amountMicros;
      const after = await commissionsOf(payment.id);
      const back = (bps: number) => String((lost * bps) / 10_000);
      const status = lost === usd(200).amountMicros ? 'reversed' : 'earned';
      seen.push({ round, refunds: outs.map(code), lost, after: money(after, who) });
      expect({ round, refunds: outs.map(code), lost, ids: after.map((c) => c['id']), after: money(after, who), reported: await reversalsReported(after.map((c) => String(c['id']))) }).toEqual({
        round,
        refunds: ['ok', 'ok'],
        lost: usd(a + b).amountMicros,
        ids: first.map((c) => c['id']),
        after: [
          { affiliate: 'B2s', level: 1, micros: '30000000', reversed: back(1500), status },
          { affiliate: 'Rosa', level: 2, micros: '10000000', reversed: back(500), status },
        ],
        reported: reversedHeld(after),
      });
    }
    const broken = (await settledDeadlocks(h)) - before;
    tally['two refunds racing'] = JSON.stringify({ seen, broken });
    expect(broken).toBe(0);
  }, 25 * 60_000);
});
