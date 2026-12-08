// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { newId } from '@mados/shared';
import { defineTool, type AnyTool, type CallResult } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { boot, defaultTools, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { FILE_SECRET, OWNER, code, entryOf, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const BRAND = 'Harbor Digital';
const VISITOR = 'visitor';
const BROWSER_OPEN = 'browser';
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
const SIGNUP_PAGE = 'fxa.page.signup';
const REF_TOKEN_KIND = 'affiliates.ref';

const LONG = 8 * 60_000;
const ROUNDS = 5;
const TAG = newId().slice(-5).toLowerCase();

const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

const NestedCall = z.object({ tool: z.string(), input: z.record(z.string(), z.unknown()) });
const NestedResult = z.object({ ok: z.boolean(), code: z.string().nullable(), data: z.unknown() });
type Nested = z.infer<typeof NestedResult>;

function signupPage(): AnyTool {
  return defineTool({
    name: SIGNUP_PAGE,
    title: SIGNUP_PAGE,
    description: 'Fixture: a sign-up page reached through a referral link, which records the referral nested for the Contact it matched.',
    input: z.object({ ref: z.string(), calls: z.array(NestedCall).max(5).default([]) }),
    output: z.object({ results: z.array(NestedResult) }),
    scope: 'sub-account',
    tables: ['fixture'],
    actionClass: 'irreversible',
    undo: { none: 'A fixture.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'create' },
    principals: ['visitor', 'user'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ ref: 'x'.repeat(24) }],
    visitor: { token: (input: { ref: string }) => ({ kind: REF_TOKEN_KIND, value: input.ref }), mayCall: ['affiliates.referrals.record'] },
    handler: async (input, context) => {
      const results: Nested[] = [];
      for (const c of input.calls) {
        const r: CallResult = await context.tools.call(c.tool, c.input);
        results.push(r.ok ? { ok: true, code: null, data: r.data } : { ok: false, code: r.error.code, data: r.error.message });
      }
      context.activity.event({ type: `${SIGNUP_PAGE}.ran`, schemaVersion: 1, data: { calls: input.calls.length } });
      return { results };
    },
  });
}

let h: Harness;
beforeAll(async () => {
  h = await boot({ tools: (deps) => [...defaultTools(deps), signupPage()], records: { fileSecret: FILE_SECRET } });
}, 10 * 60_000);
afterAll(async () => {
  if (h) {
    tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  }
  console.log(`RACES ${JSON.stringify(tally)}`);
  await h?.close();
});

const PARTNERS: readonly [string, string][] = [
  ['Imogen', 'Hart'],
  ['Callum', 'Reid'],
  ['Saoirse', 'Byrne'],
  ['Viktor', 'Holm'],
  ['Adaeze', 'Nwosu'],
  ['Mateo', 'Ruiz'],
  ['Freya', 'Lund'],
  ['Kenji', 'Mori'],
];
const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
  ['Daniel', 'Park'],
  ['Amara', 'Osei'],
];
let met = 0;

interface Person {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
}

async function person(names: readonly [string, string][] = PATIENTS): Promise<Person> {
  const n = met++;
  const [firstName, lastName] = names[n % names.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const made = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`);
  return { id: made.id, firstName, lastName, email };
}

let programs = 0;
async function programme(perContact = false): Promise<string> {
  const commission = perContact ? { type: 'fixed', amount: { amountMicros: 25_000_000, currency: 'USD' }, per: 'contact' } : { type: 'percent', percent: 10, per: 'sale' };
  return ok<{ id: string }>(
    await rest(h, ADMIN).call('affiliate-programs.create', {
      name: `Bayside Dental referral partners ${TAG}-${++programs}`,
      commission,
      waitingDays: 0,
      referralWindowDays: 90,
      landingUrl: 'https://baysidedental.example/welcome',
    }),
    'adding the referral programme',
  ).id;
}

interface Partner {
  id: string;
  ref: string;
  referralUrl: string;
  contact: Person;
}

async function partner(programId: string, parent?: string): Promise<Partner> {
  const contact = await person(PARTNERS);
  const made = ok<{ id: string; referralUrl: string }>(
    await rest(h, ADMIN).call('affiliates.create', { programId, contactId: contact.id, ...(parent === undefined ? {} : { parentAffiliateId: parent }) }),
    `adding ${contact.firstName} as a referral partner`,
  );
  const ref = new URL(made.referralUrl).pathname.split('/').filter(Boolean).at(-1) ?? '';
  return { id: made.id, ref, referralUrl: made.referralUrl, contact };
}

async function preview(keep: Person, merged: Person): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge').id;
}

async function undoAdding(affiliateId: string): Promise<{ entryId: string }> {
  return { entryId: await entryOf(h, 'affiliates.create', affiliateId) };
}

const SALE = { amountMicros: 400_000_000, currency: 'USD' };

interface Call {
  who: string;
  tool: string;
  input: Record<string, unknown>;
  after: number;
}

const call = (who: string, tool: string, input: Record<string, unknown>, after = 0): Call => ({ who, tool, input, after });
const opening = (p: Partner, after = 0): Call => call(BROWSER_OPEN, 'open', { url: p.referralUrl }, after);
const signup = (p: Partner, contactId: string, after = 0): Call =>
  call(VISITOR, SIGNUP_PAGE, { ref: p.ref, calls: [{ tool: 'affiliates.referrals.record', input: { ref: p.ref, contactId } }] }, after);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const as = (who: string): Driver => (who === VISITOR ? h.anonymous(BRAND, 'Acme').driver('rest') : rest(h, who));

type Refusal = Extract<Outcome, { ok: false }>;

async function send(c: Call): Promise<Outcome> {
  if (c.who === BROWSER_OPEN) {
    const response = await h.fetch(String(c.input['url']), { method: 'GET', headers: { 'user-agent': BROWSER } });
    await response.text();
    return { ok: true, data: { status: response.status }, operation: null };
  }
  const outcome = await as(c.who).call(c.tool, c.input);
  if (c.tool !== SIGNUP_PAGE || !outcome.ok) return outcome;
  const nested = (outcome.data as { results: Nested[] }).results[0];
  if (!nested) throw new Error('the sign-up page ran no nested call');
  if (nested.ok) return { ok: true, data: nested.data, operation: null };
  return { ok: false, status: 0, error: { code: nested.code ?? 'internal', message: String(nested.data) } as Refusal['error'] };
}

function saysWhy(what: string, c: Call, outcome: Outcome): void {
  if (outcome.ok) return;
  const about = `${what}: ${c.who}'s ${c.tool} ${JSON.stringify(c.input).slice(0, 200)} answered ${JSON.stringify(outcome.error)}`;
  expect(outcome.error.code, about).not.toBe('internal');
  expect(outcome.error.code, about).not.toBe('operation_in_progress');
  expect(String(outcome.error.message ?? '').trim(), about).not.toBe('');
  tally.refused[outcome.error.code] = (tally.refused[outcome.error.code] ?? 0) + 1;
}

const sent = (c: Call): Promise<Outcome> => (c.after > 0 ? pause(c.after).then(() => send(c)) : send(c));

async function burst(what: string, calls: readonly Call[]): Promise<Outcome[]> {
  tally.calls += calls.length;
  const first = await Promise.all(calls.map(sent));
  const out: Outcome[] = [];
  for (const [i, c] of calls.entries()) {
    let outcome = first[i] as Outcome;
    for (let tries = 0; code(outcome) === 'operation_in_progress' && tries < 3; tries++) {
      tally.gaveWay++;
      outcome = await send(c);
    }
    saysWhy(what, c, outcome);
    out.push(outcome);
  }
  return out;
}

async function atOnce(calls: readonly Call[]): Promise<Outcome[]> {
  tally.calls += calls.length;
  return Promise.all(calls.map(sent));
}

const OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 12],
  [12, 0],
  [0, 4],
  [4, 0],
];
const offsets = (round: number): readonly [number, number] => OFFSETS[round % OFFSETS.length] ?? [0, 0];

async function deadlocks(): Promise<number> {
  return deadlocksAtStart(h);
}

async function settledDeadlocks(): Promise<number> {
  return deadlocks();
}

async function deadlocksSince(before: number): Promise<number> {
  return (await deadlocksSettled(h)) - before;
}

async function lockWaits(): Promise<number> {
  return Number(
    (
      await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`,
      )
    ).rows[0]?.n ?? 0,
  );
}

interface Blocking {
  pairs: Record<string, number>;
  cycles: unknown[];
}

async function sampleBlocking<T>(run: () => Promise<T>, names: ReadonlyMap<string, string> = new Map()): Promise<{ result: T; blocking: Blocking }> {
  const client = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-affiliates-sampler' });
  client.on('error', () => undefined);
  await client.connect();
  const blocking: Blocking = { pairs: {}, cycles: [] };
  let going = true;
  const sampling = (async () => {
    while (going) {
      const { rows } = await client.query<{ pid: number; blockers: number[]; query: string; waiting: string | null; tuple: string | null; by: { pid: number; q: string; state: string }[] | null }>(
        `SELECT a.pid, pg_blocking_pids(a.pid) AS blockers, left(regexp_replace(a.query, '\\s+', ' ', 'g'), 160) AS query,
                (SELECT string_agg(l.locktype || ':' || coalesce(l.relation::regclass::text, '') || ':' || l.mode, ',') FROM pg_locks l WHERE l.pid = a.pid AND NOT l.granted) AS waiting,
                (SELECT string_agg(coalesce((SELECT r.id::text FROM records r WHERE l.relation = 'records'::regclass AND r.ctid = format('(%s,%s)', l.page, l.tuple)::tid), l.relation::regclass::text || format('(%s,%s)', l.page, l.tuple)), ',')
                   FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'tuple') AS tuple,
                (SELECT json_agg(json_build_object('pid', b.pid, 'q', left(regexp_replace(b.query, '\\s+', ' ', 'g'), 160), 'state', b.state)) FROM pg_stat_activity b WHERE b.pid = ANY (pg_blocking_pids(a.pid))) AS by
           FROM pg_stat_activity a WHERE a.datname = current_database() AND a.pid <> pg_backend_pid() AND cardinality(pg_blocking_pids(a.pid)) > 0`,
      );
      for (const r of rows) {
        const tuple = (r.tuple ?? '').split(',').filter(Boolean).map((id) => names.get(id) ?? id).join(',');
        const key = `${r.query} || waits ${r.waiting ?? '?'}${tuple ? ` at the row of ${tuple}` : ''} || on ${(r.by ?? []).map((b) => `[${b.state}] ${b.q}`).join(' && ')}`;
        if (tuple) r.tuple = tuple;
        blocking.pairs[key] = (blocking.pairs[key] ?? 0) + 1;
      }
      const edges = new Map(rows.map((r) => [r.pid, r.blockers]));
      const cycle = rows.some((r) => {
        const seen = new Set<number>();
        const walk = (pid: number): boolean => {
          if (pid === r.pid && seen.size > 0) return true;
          if (seen.has(pid)) return false;
          seen.add(pid);
          return (edges.get(pid) ?? []).some(walk);
        };
        return (edges.get(r.pid) ?? []).some(walk);
      });
      if (cycle && blocking.cycles.length < 4) blocking.cycles.push(rows);
      await pause(5);
    }
  })();
  try {
    const result = await run();
    return { result, blocking };
  } finally {
    going = false;
    await sampling.catch(() => undefined);
    await client.end();
  }
}

interface Parked {
  first: Outcome;
  second: Outcome;
  waited: boolean;
}

async function parked(at: { table: string; match: Record<string, unknown> }, first: Call, second: Call): Promise<Parked> {
  const held = await holdWrite(h, at.table, at.match);
  let one: Promise<Outcome>;
  let two: Promise<Outcome>;
  let waited = false;
  try {
    one = send(first);
    await held.reached(`${first.who}'s ${first.tool}`);
    const answered = { yet: false };
    two = send(second);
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
  const out: Parked = { first: await one, second: await two, waited };
  saysWhy('parked', first, out.first);
  saysWhy('parked', second, out.second);
  return out;
}

interface StoredAffiliate {
  id: string;
  contact_id: string;
  parent_affiliate_id: string | null;
  status: string;
  deleted_at: Date | null;
  record_deleted_at: Date | null;
}

async function affiliateRow(id: string): Promise<StoredAffiliate | null> {
  const { rows } = await h.pools.admin.query<StoredAffiliate>(
    `SELECT a.id, a.contact_id, a.parent_affiliate_id, a.status, a.deleted_at, r.deleted_at AS record_deleted_at
       FROM affiliates a JOIN records r ON r.sub_account_id = a.sub_account_id AND r.id = a.id WHERE a.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

async function affiliatesOn(programId: string, contactIds: readonly string[]): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM affiliates WHERE program_id = $1 AND contact_id = ANY ($2::uuid[]) ORDER BY id', [programId, [...contactIds]]);
  return rows.map((r) => r.id);
}

async function linkedContact(affiliateId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ other: string }>(
    `SELECT CASE WHEN from_id = $1 THEN to_id ELSE from_id END AS other FROM record_links WHERE (from_id = $1 OR to_id = $1) AND deleted_at IS NULL ORDER BY id`,
    [affiliateId],
  );
  return rows.map((r) => r.other);
}

interface StoredReferral {
  id: string;
  contact_id: string | null;
  has_email: boolean;
}

async function referralsOf(affiliateId: string): Promise<StoredReferral[]> {
  const { rows } = await h.pools.admin.query<StoredReferral>('SELECT id, contact_id, email_hash IS NOT NULL AS has_email FROM affiliate_referrals WHERE affiliate_id = $1 ORDER BY at, id', [affiliateId]);
  return rows;
}

async function commissionsOf(affiliateId: string): Promise<{ id: string; customer_contact_id: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; customer_contact_id: string | null }>('SELECT id, customer_contact_id FROM affiliate_commissions WHERE affiliate_id = $1 ORDER BY id', [affiliateId]);
  return rows;
}

async function clicksOf(affiliateId: string): Promise<number> {
  return Number((await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM affiliate_clicks WHERE affiliate_id = $1', [affiliateId])).rows[0]?.n ?? 0);
}

async function inTheTrash(id: string): Promise<boolean> {
  return ((await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0]?.deleted_at ?? null) !== null;
}

const data = <T>(outcome: Outcome): T | null => (outcome.ok ? (outcome.data as T) : null);
const statusOf = (outcome: Outcome): number | null => data<{ status: number }>(outcome)?.status ?? null;

const normal = new Map<string, unknown>();
async function normally<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (!normal.has(name)) {
    const got = await run();
    normal.set(name, got);
    tally.natural[`normally: ${name}`] = JSON.stringify(got);
  }
  return normal.get(name) as T;
}

interface AffiliateAfter {
  onGone: boolean;
  linkedToKept: boolean;
  linkedToGone: boolean;
  live: boolean;
  status: string;
}

async function affiliateAfter(id: string, contacts: { gone: string; kept?: string }): Promise<AffiliateAfter> {
  const row = await affiliateRow(id);
  if (!row) throw new Error(`the affiliate ${id} that was answered is not stored`);
  const links = await linkedContact(id);
  return {
    onGone: row.contact_id === contacts.gone,
    linkedToKept: contacts.kept !== undefined && links.includes(contacts.kept),
    linkedToGone: links.includes(contacts.gone),
    live: row.deleted_at === null && row.record_deleted_at === null,
    status: row.status,
  };
}

type Gone = 'merged' | 'trashed';
async function goes(gone: Gone, who: Person, keep: Person, after = 0): Promise<Call> {
  return gone === 'merged' ? call(OWNER, 'contacts.merge.apply', { previewId: await preview(keep, who) }, after) : call(OWNER, 'contacts.delete', { id: who.id }, after);
}

describe('affiliates.create as its Contact is merged away or moved to the trash, or its recruiter is', () => {
  const createdThen = (gone: Gone) =>
    normally(`an affiliate added, then their Contact ${gone}`, async () => {
      const programId = await programme();
      const keep = await person(PARTNERS);
      const who = await person(PARTNERS);
      const made = ok<{ id: string }>(await rest(h, ADMIN).call('affiliates.create', { programId, contactId: who.id }), 'adding the partner');
      ok(await send(await goes(gone, who, keep)), `the Contact ${gone}`);
      return affiliateAfter(made.id, { gone: who.id, kept: keep.id });
    });
  const recruiterGoneFirst = () =>
    normally('a recruiter moved to the trash, then a partner added under them', async () => {
      const programId = await programme();
      const recruiter = await partner(programId);
      ok(await rest(h, ADMIN).call('activity-log.undo', await undoAdding(recruiter.id)), "undoing the recruiter's adding");
      const who = await person(PARTNERS);
      const outcome = await rest(h, ADMIN).call('affiliates.create', { programId, contactId: who.id, parentAffiliateId: recruiter.id });
      return { code: code(outcome), recruiterTrashed: await inTheTrash(recruiter.id), on: await affiliatesOn(programId, [who.id]) };
    });
  const addedUnderThenRecruiterGone = () =>
    normally('a partner added under a recruiter, then the recruiter moved to the trash', async () => {
      const programId = await programme();
      const recruiter = await partner(programId);
      const child = await partner(programId, recruiter.id);
      const undone = await rest(h, ADMIN).call('activity-log.undo', await undoAdding(recruiter.id));
      const row = await affiliateRow(child.id);
      return { undo: code(undone), recruiterTrashed: await inTheTrash(recruiter.id), childUnder: row?.parent_affiliate_id === recruiter.id, childLive: row?.deleted_at === null };
    });

  it('one after the other, as the raced rounds are compared to', async () => {
    const merged = await createdThen('merged');
    const trashed = await createdThen('trashed');
    const recruiter = await recruiterGoneFirst();
    const under = await addedUnderThenRecruiterGone();
    expect(merged).toMatchObject({ linkedToKept: true, linkedToGone: false, live: true });
    expect(trashed).toMatchObject({ onGone: true, live: true });
    expect(recruiter).toMatchObject({ recruiterTrashed: true, on: [] });
    expect(recruiter.code).not.toBe('ok');
    expect(under).toMatchObject({ undo: 'ok', recruiterTrashed: true });
  }, LONG);

  for (const gone of ['merged', 'trashed'] as const) {
    it(`fired at once against the Contact ${gone}: it goes; the adding is refused as not found, or stands as one made just before`, async () => {
      const normal = await createdThen(gone);
      const programId = await programme();
      const seen: string[] = [];
      const before = await settledDeadlocks();
      for (let round = 0; round < ROUNDS; round++) {
        const keep = await person(PARTNERS);
        const who = await person(PARTNERS);
        const [a, b] = offsets(round);
        const [went, added] = await burst(`${gone} against an adding`, [await goes(gone, who, keep, a), call(ADMIN, 'affiliates.create', { programId, contactId: who.id }, b)]);
        expect(code(went as Outcome)).toBe('ok');
        expect(['ok', 'not_found']).toContain(code(added as Outcome));
        seen.push(code(added as Outcome));
        const made = data<{ id: string }>(added as Outcome);
        if (made) expect({ round, ...(await affiliateAfter(made.id, { gone: who.id, kept: keep.id })) }).toEqual({ round, ...normal });
        else expect({ round, on: await affiliatesOn(programId, [who.id, keep.id]) }).toEqual({ round, on: [] });
      }
      expect(await deadlocksSince(before)).toBe(0);
      tally.natural[`${gone} against an adding`] = JSON.stringify(seen);
    }, LONG);
  }

  it('driven both ways against the Contact: a merge or trash waits for an adding that holds the Contact; an adding that meets one under way waits, then is refused as not found', async () => {
    const programId = await programme();
    for (const gone of ['merged', 'trashed'] as const) {
      const normal = await createdThen(gone);
      const keep = await person(PARTNERS);
      const who = await person(PARTNERS);
      const addFirst = await parked({ table: 'affiliates', match: { contact_id: who.id } }, call(ADMIN, 'affiliates.create', { programId, contactId: who.id }), await goes(gone, who, keep));
      expect({ gone, waited: addFirst.waited, added: code(addFirst.first), went: code(addFirst.second) }).toEqual({ gone, waited: true, added: 'ok', went: 'ok' });
      const made = data<{ id: string }>(addFirst.first);
      if (made) expect({ gone, ...(await affiliateAfter(made.id, { gone: who.id, kept: keep.id })) }).toEqual({ gone, ...normal });

      const keep2 = await person(PARTNERS);
      const who2 = await person(PARTNERS);
      const goneFirst = await parked({ table: 'records', match: { id: who2.id } }, await goes(gone, who2, keep2), call(ADMIN, 'affiliates.create', { programId, contactId: who2.id }));
      expect({ gone, waited: goneFirst.waited, went: code(goneFirst.first), added: code(goneFirst.second) }).toEqual({ gone, waited: true, went: 'ok', added: 'not_found' });
      expect({ gone, on: await affiliatesOn(programId, [who2.id, keep2.id]) }).toEqual({ gone, on: [] });
    }
  }, LONG);

  it('fired at once against the recruiter going to the trash: never an affiliate added under a recruiter already gone; a refusal is the one a gone recruiter gets', async () => {
    const goneFirst = await recruiterGoneFirst();
    const underFirst = await addedUnderThenRecruiterGone();
    const programId = await programme();
    const seen: string[] = [];
    const before = await settledDeadlocks();
    const names = new Map<string, string>();
    const { blocking } = await sampleBlocking(async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const recruiter = await partner(programId);
        const who = await person(PARTNERS);
        names.set(recruiter.id, `the recruiter (round ${round})`);
        names.set(recruiter.contact.id, `the recruiter's Contact (round ${round})`);
        names.set(who.id, `the new partner's Contact (round ${round})`);
        const undo = await undoAdding(recruiter.id);
        const [a, b] = offsets(round);
        const [undone, added] = await burst('recruiter trash against an adding', [
          call(ADMIN, 'activity-log.undo', undo, a),
          call(ADMIN, 'affiliates.create', { programId, contactId: who.id, parentAffiliateId: recruiter.id }, b),
        ]);
        expect(code(undone as Outcome)).toBe('ok');
        expect(await inTheTrash(recruiter.id)).toBe(true);
        expect(['ok', goneFirst.code]).toContain(code(added as Outcome));
        seen.push(code(added as Outcome));
        const made = data<{ id: string }>(added as Outcome);
        if (made) {
          const row = await affiliateRow(made.id);
          expect({ round, childUnder: row?.parent_affiliate_id === recruiter.id, childLive: row?.deleted_at === null }).toEqual({ round, childUnder: underFirst.childUnder, childLive: underFirst.childLive });
        } else expect({ round, on: await affiliatesOn(programId, [who.id]) }).toEqual({ round, on: [] });
      }
    }, names);
    tally.natural['recruiter trash against an adding'] = JSON.stringify({ seen, deadlocks: await deadlocksSince(before), blocking });
  }, LONG);

  it("driven both ways against the recruiter: the recruiter's trash waits for an adding that holds them; an adding that meets the trash under way waits, then is refused", async () => {
    const goneFirst = await recruiterGoneFirst();
    const programId = await programme();

    const recruiter = await partner(programId);
    const who = await person(PARTNERS);
    const addFirst = await parked(
      { table: 'affiliates', match: { contact_id: who.id } },
      call(ADMIN, 'affiliates.create', { programId, contactId: who.id, parentAffiliateId: recruiter.id }),
      call(ADMIN, 'activity-log.undo', await undoAdding(recruiter.id)),
    );
    expect({ waited: addFirst.waited, added: code(addFirst.first), undone: code(addFirst.second) }).toEqual({ waited: true, added: 'ok', undone: 'ok' });

    const recruiter2 = await partner(programId);
    const who2 = await person(PARTNERS);
    const trashFirst = await parked(
      { table: 'records', match: { id: recruiter2.id } },
      call(ADMIN, 'activity-log.undo', await undoAdding(recruiter2.id)),
      call(ADMIN, 'affiliates.create', { programId, contactId: who2.id, parentAffiliateId: recruiter2.id }),
    );
    expect({ waited: trashFirst.waited, undone: code(trashFirst.first), added: code(trashFirst.second) }).toEqual({ waited: true, undone: 'ok', added: goneFirst.code });
    expect(await affiliatesOn(programId, [who2.id])).toEqual([]);
  }, LONG);

  it("regression: the undo of a recruiter's adding, under way, and an adding naming that recruiter deadlock: the undo takes the recruiter's Record then the programme's row, the adding the programme's row then the Record", async () => {
    const programId = await programme();
    const recruiter = await partner(programId);
    const who = await person(PARTNERS);
    const before = await settledDeadlocks();
    const trashFirst = await parked(
      { table: 'records', match: { id: recruiter.id } },
      call(ADMIN, 'activity-log.undo', await undoAdding(recruiter.id)),
      call(ADMIN, 'affiliates.create', { programId, contactId: who.id, parentAffiliateId: recruiter.id }),
    );
    const broken = await deadlocksSince(before);
    tally.natural['recruiter trash under way against an adding, driven'] = JSON.stringify({ waited: trashFirst.waited, undone: code(trashFirst.first), added: code(trashFirst.second), broken });
    expect({ waited: trashFirst.waited, undone: code(trashFirst.first), broken }).toEqual({ waited: true, undone: 'ok', broken: 0 });
  }, LONG);
});

describe('affiliates.update naming a new recruiter', () => {
  it('A under B and B under A at once: one is refused as a loop, never both stand; no deadlock and nothing told to try again', async () => {
    const programId = await programme();
    const before = await settledDeadlocks();
    const seen: string[][] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const a = await partner(programId);
      const b = await partner(programId);
      const [x, y] = offsets(round);
      const calls = [call(ADMIN, 'affiliates.update', { id: a.id, parentAffiliateId: b.id }, x), call(ADMIN, 'affiliates.update', { id: b.id, parentAffiliateId: a.id }, y)];
      const out = await atOnce(calls);
      const codes = out.map(code);
      seen.push(codes);
      for (const [i, o] of out.entries()) saysWhy('a loop at once', calls[i] as Call, o);
      expect({ round, codes: [...codes].sort() }).toEqual({ round, codes: ['invalid_input', 'ok'] });
      const rowA = await affiliateRow(a.id);
      const rowB = await affiliateRow(b.id);
      expect({ round, bothUnderEachOther: rowA?.parent_affiliate_id === b.id && rowB?.parent_affiliate_id === a.id }).toEqual({ round, bothUnderEachOther: false });
    }
    expect(await deadlocksSince(before)).toBe(0);
    tally.natural['A under B and B under A'] = JSON.stringify(seen);
  }, LONG);

  it('three partners each put under the next at once (A under B, B under C, C under A): one is refused, the chain never loops, no deadlock', async () => {
    const programId = await programme();
    const before = await settledDeadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const a = await partner(programId);
      const b = await partner(programId);
      const c = await partner(programId);
      const out = await atOnce([
        call(ADMIN, 'affiliates.update', { id: a.id, parentAffiliateId: b.id }, round % 3 === 0 ? 0 : 3),
        call(ADMIN, 'affiliates.update', { id: b.id, parentAffiliateId: c.id }, round % 3 === 1 ? 0 : 3),
        call(ADMIN, 'affiliates.update', { id: c.id, parentAffiliateId: a.id }, round % 3 === 2 ? 0 : 3),
      ]);
      expect({ round, codes: out.map(code).sort() }).toEqual({ round, codes: ['invalid_input', 'ok', 'ok'] });
      const parents = new Map<string, string | null>();
      for (const p of [a, b, c]) parents.set(p.id, (await affiliateRow(p.id))?.parent_affiliate_id ?? null);
      let at: string | null = a.id;
      const walked: string[] = [];
      while (at !== null && !walked.includes(at)) {
        walked.push(at);
        at = parents.get(at) ?? null;
      }
      expect({ round, loops: at !== null }).toEqual({ round, loops: false });
    }
    expect(await deadlocksSince(before)).toBe(0);
  }, LONG);

  it('a new recruiter moved to the trash at the same moment: never left under a recruiter that went first; the refusal is the one a gone recruiter gets; driven both ways', async () => {
    const programId = await programme();
    const gone = await partner(programId);
    const mover = await partner(programId);
    ok(await rest(h, ADMIN).call('activity-log.undo', await undoAdding(gone.id)), "undoing the recruiter's adding");
    const refusedAs = code(await rest(h, ADMIN).call('affiliates.update', { id: mover.id, parentAffiliateId: gone.id }));
    expect(refusedAs).not.toBe('ok');
    tally.natural['normally: a gone recruiter named'] = refusedAs;

    const seen: string[] = [];
    const before = await settledDeadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const recruiter = await partner(programId);
      const moving = await partner(programId);
      const undo = await undoAdding(recruiter.id);
      const [x, y] = offsets(round);
      const [undone, moved] = await burst('recruiter trash against a change of recruiter', [
        call(ADMIN, 'activity-log.undo', undo, x),
        call(ADMIN, 'affiliates.update', { id: moving.id, parentAffiliateId: recruiter.id }, y),
      ]);
      expect(code(undone as Outcome)).toBe('ok');
      expect(['ok', refusedAs]).toContain(code(moved as Outcome));
      seen.push(code(moved as Outcome));
      if (!(moved as Outcome).ok) expect({ round, parent: (await affiliateRow(moving.id))?.parent_affiliate_id ?? null }).toEqual({ round, parent: null });
    }
    expect(await deadlocksSince(before)).toBe(0);
    tally.natural['recruiter trash against a change of recruiter'] = JSON.stringify(seen);

    const r1 = await partner(programId);
    const m1 = await partner(programId);
    const changeFirst = await parked(
      { table: 'affiliates', match: { id: m1.id, parent_affiliate_id: r1.id } },
      call(ADMIN, 'affiliates.update', { id: m1.id, parentAffiliateId: r1.id }),
      call(ADMIN, 'activity-log.undo', await undoAdding(r1.id)),
    );
    expect({ waited: changeFirst.waited, moved: code(changeFirst.first), undone: code(changeFirst.second) }).toEqual({ waited: true, moved: 'ok', undone: 'ok' });

    const r2 = await partner(programId);
    const m2 = await partner(programId);
    const trashFirst = await parked(
      { table: 'records', match: { id: r2.id } },
      call(ADMIN, 'activity-log.undo', await undoAdding(r2.id)),
      call(ADMIN, 'affiliates.update', { id: m2.id, parentAffiliateId: r2.id }),
    );
    expect({ waited: trashFirst.waited, undone: code(trashFirst.first), moved: code(trashFirst.second), parent: (await affiliateRow(m2.id))?.parent_affiliate_id ?? null }).toEqual({
      waited: true,
      undone: 'ok',
      moved: refusedAs,
      parent: null,
    });
  }, LONG);
});

describe('affiliates.referrals.record as the referred Contact or the affiliate goes away', () => {
  type Via = 'staff' | 'page';
  const byContact = (via: Via, p: Partner, contactId: string, after = 0): Call =>
    via === 'staff' ? call(ADMIN, 'affiliates.referrals.record', { affiliateId: p.id, contactId }, after) : signup(p, contactId, after);

  const referredThen = (via: Via, gone: Gone) =>
    normally(`a referral (${via}) by contactId, then the Contact ${gone}`, async () => {
      const p = await partner(await programme());
      const who = await person();
      const keep = await person();
      const recorded = await send(byContact(via, p, who.id));
      ok(await send(await goes(gone, who, keep)), `the patient ${gone}`);
      const refs = await referralsOf(p.id);
      return { recorded: code(recorded), referrals: refs.length, onGone: refs.every((r) => r.contact_id === who.id) };
    });

  it('one after the other, each way of naming the Contact, as the raced rounds are compared to', async () => {
    for (const via of ['staff', 'page'] as const) {
      expect({ via, ...(await referredThen(via, 'merged')) }).toEqual({ via, recorded: 'ok', referrals: 1, onGone: false });
      expect({ via, ...(await referredThen(via, 'trashed')) }).toEqual({ via, recorded: 'ok', referrals: 1, onGone: true });
      const p = await partner(await programme());
      const who = await person();
      ok(await rest(h, OWNER).call('contacts.delete', { id: who.id }), 'moving the patient to the trash');
      expect({ via, after: code(await send(byContact(via, p, who.id))), refs: await referralsOf(p.id) }).toEqual({ via, after: 'not_found', refs: [] });
    }
  }, LONG);

  for (const via of ['staff', 'page'] as const) {
    for (const gone of ['merged', 'trashed'] as const) {
      it(`${via === 'staff' ? 'staff' : 'a visitor on a page of ours'} naming the Contact, fired at once against the Contact ${gone}: refused as not found, or one referral as one made just before`, async () => {
        const normal = await referredThen(via, gone);
        const p = await partner(await programme());
        const seen: string[] = [];
        const before = await settledDeadlocks();
        for (let round = 0; round < ROUNDS; round++) {
          const who = await person();
          const keep = await person();
          const [x, y] = offsets(round);
          const [went, referred] = await burst(`${gone} against a referral (${via})`, [await goes(gone, who, keep, x), byContact(via, p, who.id, y)]);
          expect(code(went as Outcome)).toBe('ok');
          expect(['ok', 'not_found']).toContain(code(referred as Outcome));
          seen.push(code(referred as Outcome));
          const mine = (await referralsOf(p.id)).filter((r) => r.contact_id === who.id || r.contact_id === keep.id);
          if ((referred as Outcome).ok) expect({ round, n: mine.length, onGone: mine.every((r) => r.contact_id === who.id) }).toEqual({ round, n: normal.referrals, onGone: normal.onGone });
          else expect({ round, mine }).toEqual({ round, mine: [] });
        }
        expect(await deadlocksSince(before)).toBe(0);
        tally.natural[`${gone} against a referral (${via})`] = JSON.stringify(seen);
      }, LONG);
    }
  }

  it('driven both ways, staff naming the Contact: a merge or trash waits for a referral holding the Contact; a referral meeting one under way waits, then is refused as not found', async () => {
    const p = await partner(await programme());
    for (const gone of ['merged', 'trashed'] as const) {
      const who = await person();
      const keep = await person();
      const referFirst = await parked({ table: 'affiliate_referrals', match: { affiliate_id: p.id, contact_id: who.id } }, byContact('staff', p, who.id), await goes(gone, who, keep));
      expect({ gone, waited: referFirst.waited, referred: code(referFirst.first), went: code(referFirst.second) }).toEqual({ gone, waited: true, referred: 'ok', went: 'ok' });

      const who2 = await person();
      const keep2 = await person();
      const goneFirst = await parked({ table: 'records', match: { id: who2.id } }, await goes(gone, who2, keep2), byContact('staff', p, who2.id));
      expect({ gone, waited: goneFirst.waited, went: code(goneFirst.first), referred: code(goneFirst.second) }).toEqual({ gone, waited: true, went: 'ok', referred: 'not_found' });
      expect((await referralsOf(p.id)).filter((r) => r.contact_id === who2.id || r.contact_id === keep2.id)).toEqual([]);
    }
  }, LONG);

  it('a visitor by the email they signed up with, fired at once against that new Contact merged or trashed: recorded; after a merge on the kept Contact, after a trash on the Contact as one made just before or on the email alone; driven both ways', async () => {
    const p = await partner(await programme());
    const seen: string[] = [];
    const before = await settledDeadlocks();
    for (const gone of ['merged', 'trashed'] as const) {
      for (let round = 0; round < ROUNDS; round++) {
        const who = await person();
        const keep = await person();
        const [x, y] = offsets(round);
        const had = (await referralsOf(p.id)).map((r) => r.id);
        const [went, referred] = await burst(`${gone} against a visitor's referral by email`, [await goes(gone, who, keep, x), call(VISITOR, 'affiliates.referrals.record', { ref: p.ref, email: who.email }, y)]);
        expect(code(went as Outcome)).toBe('ok');
        expect({ gone, round, referred: code(referred as Outcome), recorded: data<{ recorded: boolean }>(referred as Outcome)?.recorded }).toEqual({ gone, round, referred: 'ok', recorded: true });
        const made = (await referralsOf(p.id)).filter((r) => !had.includes(r.id));
        expect({ gone, round, n: made.length, email: made[0]?.has_email }).toEqual({ gone, round, n: 1, email: true });
        const on = made[0]?.contact_id ?? null;
        seen.push(on === null ? 'email alone' : on === who.id ? 'on the Contact' : on === keep.id ? 'on the kept Contact' : `elsewhere ${on}`);
        if (gone === 'merged') expect({ gone, round, on }).toEqual({ gone, round, on: keep.id });
        else expect([null, who.id]).toContain(on);
      }
    }
    expect(await deadlocksSince(before)).toBe(0);
    tally.natural["a visitor's referral by email against the Contact going"] = JSON.stringify(seen);

    for (const gone of ['merged', 'trashed'] as const) {
      const who = await person();
      const keep = await person();
      const had = (await referralsOf(p.id)).map((r) => r.id);
      const goneFirst = await parked({ table: 'records', match: { id: who.id } }, await goes(gone, who, keep), call(VISITOR, 'affiliates.referrals.record', { ref: p.ref, email: who.email }));
      const made = (await referralsOf(p.id)).filter((r) => !had.includes(r.id));
      expect({ gone, waited: goneFirst.waited, went: code(goneFirst.first), referred: code(goneFirst.second), on: made.map((r) => r.contact_id) }).toEqual({
        gone,
        waited: true,
        went: 'ok',
        referred: 'ok',
        on: [gone === 'merged' ? keep.id : null],
      });
      const who2 = await person();
      const keep2 = await person();
      const referFirst = await parked({ table: 'affiliate_referrals', match: { affiliate_id: p.id, contact_id: who2.id } }, call(VISITOR, 'affiliates.referrals.record', { ref: p.ref, email: who2.email }), await goes(gone, who2, keep2));
      expect({ gone, waited: referFirst.waited, referred: code(referFirst.first), went: code(referFirst.second) }).toEqual({ gone, waited: true, referred: 'ok', went: 'ok' });
    }
  }, LONG);

  it('against the affiliate moved to the trash: refused as not found, or one referral as one made just before; driven both ways', async () => {
    const programId = await programme();
    const seen: string[] = [];
    const before = await settledDeadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const p = await partner(programId);
      const who = await person();
      const undo = await undoAdding(p.id);
      const [x, y] = offsets(round);
      const referral = round % 2 === 0 ? byContact('staff', p, who.id, y) : call(VISITOR, 'affiliates.referrals.record', { ref: p.ref, email: who.email }, y);
      const [undone, referred] = await burst('affiliate trash against a referral', [call(ADMIN, 'activity-log.undo', undo, x), referral]);
      expect(code(undone as Outcome)).toBe('ok');
      expect(await inTheTrash(p.id)).toBe(true);
      expect(['ok', 'not_found']).toContain(code(referred as Outcome));
      seen.push(code(referred as Outcome));
      expect({ round, n: (await referralsOf(p.id)).length }).toEqual({ round, n: (referred as Outcome).ok ? 1 : 0 });
    }
    expect(await deadlocksSince(before)).toBe(0);
    tally.natural['affiliate trash against a referral'] = JSON.stringify(seen);

    const p1 = await partner(programId);
    const who1 = await person();
    const referFirst = await parked({ table: 'affiliate_referrals', match: { affiliate_id: p1.id } }, byContact('staff', p1, who1.id), call(ADMIN, 'activity-log.undo', await undoAdding(p1.id)));
    expect({ waited: referFirst.waited, referred: code(referFirst.first), undone: code(referFirst.second) }).toEqual({ waited: true, referred: 'ok', undone: 'ok' });

    const p2 = await partner(programId);
    const who2 = await person();
    const trashFirst = await parked({ table: 'records', match: { id: p2.id } }, call(ADMIN, 'activity-log.undo', await undoAdding(p2.id)), byContact('staff', p2, who2.id));
    expect({ waited: trashFirst.waited, undone: code(trashFirst.first), referred: code(trashFirst.second), refs: await referralsOf(p2.id) }).toEqual({ waited: true, undone: 'ok', referred: 'not_found', refs: [] });
  }, LONG);
});

describe('affiliates.sales.add naming the customer as they are merged away or moved to the trash', () => {
  const soldThen = (gone: Gone) =>
    normally(`a sale for a customer, then the customer ${gone}`, async () => {
      const p = await partner(await programme());
      const who = await person();
      const keep = await person();
      ok(await rest(h, ADMIN).call('affiliates.sales.add', { affiliateId: p.id, amount: SALE, contactId: who.id }), 'adding the sale');
      ok(await send(await goes(gone, who, keep)), `the customer ${gone}`);
      const c = await commissionsOf(p.id);
      return { commissions: c.length, onGone: c.every((x) => x.customer_contact_id === who.id) };
    });

  for (const gone of ['merged', 'trashed'] as const) {
    it(`fired at once against the customer ${gone}: refused as not found, or one commission as one earned just before`, async () => {
      const normal = await soldThen(gone);
      const p = await partner(await programme());
      const seen: string[] = [];
      const before = await settledDeadlocks();
      for (let round = 0; round < ROUNDS; round++) {
        const who = await person();
        const keep = await person();
        const [x, y] = offsets(round);
        const [went, sold] = await burst(`${gone} against a sale`, [await goes(gone, who, keep, x), call(ADMIN, 'affiliates.sales.add', { affiliateId: p.id, amount: SALE, contactId: who.id }, y)]);
        expect(code(went as Outcome)).toBe('ok');
        expect(['ok', 'not_found']).toContain(code(sold as Outcome));
        seen.push(code(sold as Outcome));
        const mine = (await commissionsOf(p.id)).filter((c) => c.customer_contact_id === who.id || c.customer_contact_id === keep.id);
        if ((sold as Outcome).ok) expect({ round, n: mine.length, onGone: mine.every((c) => c.customer_contact_id === who.id) }).toEqual({ round, n: normal.commissions, onGone: normal.onGone });
        else expect({ round, mine }).toEqual({ round, mine: [] });
      }
      expect(await deadlocksSince(before)).toBe(0);
      tally.natural[`${gone} against a sale`] = JSON.stringify(seen);
    }, LONG);
  }

  it('driven both ways: a merge or trash waits for a sale holding the customer; a sale meeting one under way waits, then is refused as not found', async () => {
    const p = await partner(await programme());
    for (const gone of ['merged', 'trashed'] as const) {
      const who = await person();
      const keep = await person();
      const saleFirst = await parked(
        { table: 'affiliate_commissions', match: { affiliate_id: p.id, customer_contact_id: who.id } },
        call(ADMIN, 'affiliates.sales.add', { affiliateId: p.id, amount: SALE, contactId: who.id }),
        await goes(gone, who, keep),
      );
      expect({ gone, waited: saleFirst.waited, sold: code(saleFirst.first), went: code(saleFirst.second) }).toEqual({ gone, waited: true, sold: 'ok', went: 'ok' });

      const who2 = await person();
      const keep2 = await person();
      const goneFirst = await parked({ table: 'records', match: { id: who2.id } }, await goes(gone, who2, keep2), call(ADMIN, 'affiliates.sales.add', { affiliateId: p.id, amount: SALE, contactId: who2.id }));
      expect({ gone, waited: goneFirst.waited, went: code(goneFirst.first), sold: code(goneFirst.second) }).toEqual({ gone, waited: true, went: 'ok', sold: 'not_found' });
      expect((await commissionsOf(p.id)).filter((c) => c.customer_contact_id === who2.id || c.customer_contact_id === keep2.id)).toEqual([]);
    }
  }, LONG);
});

describe("an opening of a partner's referral link as the partner is moved to the trash", () => {
  it('one after the other: an opening counts while the partner is live, and none once they are gone', async () => {
    const p = await partner(await programme());
    const opened = await send(opening(p));
    expect({ status: statusOf(opened), clicks: await clicksOf(p.id) }).toEqual({ status: 302, clicks: 1 });
    ok(await rest(h, ADMIN).call('activity-log.undo', await undoAdding(p.id)), "undoing the partner's adding");
    const after = await send(opening(p));
    expect({ status: statusOf(after), clicks: await clicksOf(p.id) }).toEqual({ status: 404, clicks: 1 });
  }, LONG);

  it('fired at once, then driven both ways: never an opening counted for a partner already in the trash', async () => {
    const programId = await programme();
    const seen: string[] = [];
    const before = await settledDeadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const p = await partner(programId);
      const undo = await undoAdding(p.id);
      const [x, y] = offsets(round);
      const [undone, opened] = await burst('affiliate trash against an opening', [call(ADMIN, 'activity-log.undo', undo, x), opening(p, y)]);
      expect(code(undone as Outcome)).toBe('ok');
      const status = statusOf(opened as Outcome);
      const clicks = await clicksOf(p.id);
      seen.push(`${status}:${clicks}`);
      expect({ round, status, clicks }).toEqual({ round, status: clicks === 1 ? 302 : 404, clicks: status === 302 ? 1 : 0 });
    }
    expect(await deadlocksSince(before)).toBe(0);
    tally.natural['affiliate trash against an opening'] = JSON.stringify(seen);

    const p1 = await partner(programId);
    const openFirst = await parked({ table: 'affiliate_clicks', match: { affiliate_id: p1.id } }, opening(p1), call(ADMIN, 'activity-log.undo', await undoAdding(p1.id)));
    expect({ waited: openFirst.waited, status: statusOf(openFirst.first), undone: code(openFirst.second), clicks: await clicksOf(p1.id) }).toEqual({ waited: true, status: 302, undone: 'ok', clicks: 1 });

    const p2 = await partner(programId);
    const trashFirst = await parked({ table: 'records', match: { id: p2.id } }, call(ADMIN, 'activity-log.undo', await undoAdding(p2.id)), opening(p2));
    expect({ undone: code(trashFirst.first), status: statusOf(trashFirst.second), clicks: await clicksOf(p2.id) }).toEqual({ undone: 'ok', status: 404, clicks: 0 });
    tally.natural['an opening meeting a trash under way waited'] = String(trashFirst.waited);
  }, LONG);
});

describe('writes holding the same Records at once never deadlock', () => {
  it('two sales for one customer through one partner, and a referral of the same partner beside them, at once: every one answered on its first try', async () => {
    const programId = await programme();
    const before = await settledDeadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const p = await partner(programId);
      const who = await person();
      const other = await person();
      const [x, y] = offsets(round);
      const out = await atOnce([
        call(ADMIN, 'affiliates.sales.add', { affiliateId: p.id, amount: SALE, contactId: who.id }, x),
        call(ADMIN, 'affiliates.sales.add', { affiliateId: p.id, amount: SALE, contactId: who.id }, y),
        call(ADMIN, 'affiliates.referrals.record', { affiliateId: p.id, contactId: other.id }, (x + y) % 7),
      ]);
      expect({ round, codes: out.map(code) }).toEqual({ round, codes: ['ok', 'ok', 'ok'] });
    }
    expect(await deadlocksSince(before)).toBe(0);
  }, LONG);

  it('setup of the next: referrals of one partner one after the other, in a programme paying per new Contact, are all recorded', async () => {
    const programId = await programme(true);
    const p = await partner(programId);
    const codes: string[] = [];
    for (let i = 0; i < 4; i++) codes.push(code(await rest(h, ADMIN).call('affiliates.referrals.record', { affiliateId: p.id, contactId: (await person()).id })));
    expect({ codes, commissions: (await commissionsOf(p.id)).length }).toEqual({ codes: ['ok', 'ok', 'ok', 'ok'], commissions: 4 });
  }, LONG);

  it('regression: several referrals of one partner at once, in a programme paying per new Contact, deadlock: answered operation_in_progress', async () => {
    const programId = await programme(true);
    const before = await settledDeadlocks();
    const codes: string[][] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const p = await partner(programId);
      const people = [await person(), await person(), await person(), await person()];
      const out = await atOnce(people.map((who, i) => call(ADMIN, 'affiliates.referrals.record', { affiliateId: p.id, contactId: who.id }, i % 2 === 0 ? 0 : 3)));
      codes.push(out.map(code));
    }
    const broken = await deadlocksSince(before);
    tally.natural['referrals of one partner at once'] = JSON.stringify({ codes, broken });
    expect({ codes, broken }).toEqual({ codes: codes.map((c) => c.map(() => 'ok')), broken: 0 });
  }, LONG);

  it('a change of recruiter naming a Contact (not an affiliate) made after the partner, beside a referral and a sale of that Contact through the partner, at once: the change refused, the others recorded, no deadlock', async () => {
    const programId = await programme();
    const before = await settledDeadlocks();
    const seen: string[][] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const p = await partner(programId);
      const who = await person();
      expect({ round, partnerSortsFirst: p.id < who.id }).toEqual({ round, partnerSortsFirst: true });
      const [x, y] = offsets(round);
      const out = await atOnce([
        call(ADMIN, 'affiliates.update', { id: p.id, parentAffiliateId: who.id }, x),
        call(ADMIN, 'affiliates.referrals.record', { affiliateId: p.id, contactId: who.id }, y),
        call(ADMIN, 'affiliates.sales.add', { affiliateId: p.id, amount: SALE, contactId: who.id }, (x + y) % 7),
      ]);
      seen.push(out.map(code));
    }
    const broken = await deadlocksSince(before);
    tally.natural['a Contact named as recruiter beside its referral and sale'] = JSON.stringify({ seen, broken });
    expect({ seen, broken }).toEqual({ seen: seen.map(() => ['invalid_input', 'ok', 'ok']), broken: 0 });
  }, LONG);

  it("regression: a change of recruiter naming a Contact locked the partner, then the Contact, so a referral holding that Contact deadlocked with it", async () => {
    const p = await partner(await programme());
    const who = await person();
    const before = await settledDeadlocks();
    const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-affiliates-order' });
    admin.on('error', () => undefined);
    await admin.connect();
    let referralQueued = false;
    let referral: Promise<Outcome> | undefined;
    let changeWhileHeld: string | undefined;
    try {
      await admin.query('BEGIN');
      await admin.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [who.id]);
      referral = send(call(ADMIN, 'affiliates.referrals.record', { affiliateId: p.id, contactId: who.id }));
      const until = Date.now() + 20_000;
      while (Date.now() < until && !referralQueued) {
        referralQueued = (await lockWaits()) >= 1;
        if (!referralQueued) await pause(20);
      }
      const change = send(call(ADMIN, 'affiliates.update', { id: p.id, parentAffiliateId: who.id }));
      changeWhileHeld = await Promise.race([change.then(code), pause(10_000).then(() => 'still waiting after 10 s')]);
    } finally {
      await admin.query('COMMIT').catch(() => undefined);
      await admin.end();
    }
    const referred = await (referral ?? Promise.reject(new Error('no referral sent')));
    const broken = await deadlocksSince(before);
    tally.natural['a Contact named as recruiter, driven'] = JSON.stringify({ referralQueued, changeWhileHeld, referral: code(referred), broken });
    expect({ order: p.id < who.id, referralQueued, changeWhileHeld, referral: code(referred), broken, parent: (await affiliateRow(p.id))?.parent_affiliate_id ?? null }).toEqual({
      order: true,
      referralQueued: true,
      changeWhileHeld: 'invalid_input',
      referral: 'ok',
      broken: 0,
      parent: null,
    });
  }, LONG);
});

describe('a Contact merge and the affiliate rows that name the merged Contact', () => {
  let gap: { keep: string; keepCustomer: string; affiliateId: string } | null = null;

  it('setup: a partner on a Contact, a referral and a sale of a customer, then both Contacts merged into others; the merges apply and the Record link follows the kept Contact', async () => {
    const programId = await programme();
    const keep = await person(PARTNERS);
    const merged = await person(PARTNERS);
    const keepCustomer = await person();
    const mergedCustomer = await person();
    const made = ok<{ id: string }>(await rest(h, ADMIN).call('affiliates.create', { programId, contactId: merged.id }), 'adding the partner');
    ok(await rest(h, ADMIN).call('affiliates.referrals.record', { affiliateId: made.id, contactId: mergedCustomer.id }), 'recording the referral');
    ok(await rest(h, ADMIN).call('affiliates.sales.add', { affiliateId: made.id, amount: SALE, contactId: mergedCustomer.id }), 'adding the sale');
    ok(await rest(h, OWNER).call('contacts.merge.apply', { previewId: await preview(keep, merged) }), "merging the partner's Contact away");
    ok(await rest(h, OWNER).call('contacts.merge.apply', { previewId: await preview(keepCustomer, mergedCustomer) }), "merging the customer's Contact away");
    expect({ partnerGone: await inTheTrash(merged.id), customerGone: await inTheTrash(mergedCustomer.id), link: await linkedContact(made.id) }).toEqual({
      partnerGone: true,
      customerGone: true,
      link: [keep.id],
    });
    gap = { keep: keep.id, keepCustomer: keepCustomer.id, affiliateId: made.id };
  }, LONG);

  it("regression: a merge moves the affiliate's Record link to the kept Contact but leaves affiliates.contact_id, the referral's contact_id and the commission's customer_contact_id on the merged-away Contact", async () => {
    const g = gap ?? { keep: 'no setup', keepCustomer: 'no setup', affiliateId: '00000000-0000-0000-0000-000000000000' };
    const row = await affiliateRow(g.affiliateId);
    const refs = await referralsOf(g.affiliateId);
    const comms = await commissionsOf(g.affiliateId);
    expect({ affiliateContact: row?.contact_id, referred: refs.map((r) => r.contact_id), customers: comms.map((c) => c.customer_contact_id) }).toEqual({
      affiliateContact: g.keep,
      referred: [g.keepCustomer],
      customers: [g.keepCustomer],
    });
  }, LONG);
});
