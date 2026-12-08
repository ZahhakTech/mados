// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { OWNER, bootRecords, code, entryOf, ok, rest } from './attack-records.ts';

const LONG = 8 * 60_000;
const ROUNDS = 3;
const TAG = newId().slice(-5).toLowerCase();

const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };
const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : JSON.stringify(outcome.error));

const BUYERS: readonly [string, string][] = [
  ['Harriet', 'Okonjo'],
  ['Rafael', 'Quintero'],
  ['Eleanor', 'Whitcombe'],
  ['Samir', 'Bhattacharya'],
  ['Niamh', 'Sullivan'],
  ['Lukas', 'Brandt'],
  ['Adaeze', 'Nwosu'],
  ['Gideon', 'Ashworth'],
  ['Priya', 'Venkataraman'],
  ['Tomasz', 'Kowalczyk'],
  ['Isla', 'Fairbairn'],
  ['Marcus', 'Delacroix'],
];
const FIRMS = ['Kestrel Property Investments', 'Bramblewood Homes', 'Ironbridge Capital', 'Seaford Estates', 'Holloway & Pryce Developments', 'Westmere Lettings', 'Oakhurst Land', 'Cobalt Residential'];
const FIRM_FORMS = ['Ltd', 'LLP', 'Group', 'Holdings', 'Partners', 'Trust', 'Capital', 'Ventures', 'Estates', 'Investments', 'Homes', 'Developments'];
const STREETS = ['Victoria Road', 'Mill Lane', 'Station Approach', 'Church Street', 'Orchard Close', 'Kings Parade', 'Albion Terrace'];

let met = 0;
let firms = 0;
let homes = 0;
let h: Harness;
const as = (): Driver => rest(h, OWNER);

async function buyer(): Promise<string> {
  const n = met++;
  const [firstName, lastName] = BUYERS[n % BUYERS.length] ?? ['Harriet', 'Okonjo'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await as().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

async function firm(): Promise<string> {
  const n = firms++;
  const base = FIRMS[n % FIRMS.length] ?? 'Kestrel Property Investments';
  const form = FIRM_FORMS[Math.floor(n / FIRMS.length) % FIRM_FORMS.length] ?? 'Ltd';
  const lap = Math.floor(n / (FIRMS.length * FIRM_FORMS.length));
  const name = `${base} ${form}${lap > 0 ? ` (${STREETS[lap % STREETS.length] ?? 'Victoria Road'})` : ''}`;
  return ok<{ id: string }>(await as().call('companies.create', { name }), `adding the company ${name}`).id;
}

const ORDERS = ['contact first', 'company first'] as const;
type Order = (typeof ORDERS)[number];

async function pair(order: Order): Promise<{ contact: string; company: string }> {
  if (order === 'contact first') {
    const contact = await buyer();
    const company = await firm();
    expect(contact < company, 'the Contact sorts first').toBe(true);
    return { contact, company };
  }
  const company = await firm();
  const contact = await buyer();
  expect(company < contact, 'the Company sorts first').toBe(true);
  return { contact, company };
}

function home(): string {
  const n = ++homes;
  return `${n} ${STREETS[n % STREETS.length] ?? 'Victoria Road'}`;
}

interface Labels {
  buysFor: string;
  actsFor: string;
  directorOf: string;
  mainContactAt: string;
  spouse: string;
  introducedBy: string;
}
let labels: Labels;

async function label(input: Record<string, unknown>): Promise<string> {
  return ok<{ id: string }>(await as().call('records.link-labels.create', input), `adding the label ${String(input['name'])}`).id;
}

async function link(fromId: string, toId: string, labelId: string): Promise<string> {
  return ok<{ id: string }>(await as().call('records.links.add', { fromId, toId, labelId }), 'linking two Records').id;
}

async function primary(recordId: string, otherId: string): Promise<void> {
  ok(await as().call('records.links.primary.set', { recordId, otherId }), 'choosing a primary link');
}

let pipeline: { id: string; stageId: string } | null = null;
async function sales(): Promise<{ id: string; stageId: string }> {
  if (!pipeline) {
    const made = ok<{ id: string; stages: { id: string }[] }>(
      await as().call('pipelines.create', { name: `Acquisitions ${TAG}`, stages: [{ name: 'Viewing booked' }, { name: 'Offer made' }, { name: 'Sale agreed' }] }),
      'making the acquisitions pipeline',
    );
    const stageId = made.stages[0]?.id;
    if (!stageId) throw new Error('the pipeline has no stage');
    pipeline = { id: made.id, stageId };
  }
  return pipeline;
}

async function inStep<T>(fn: () => Promise<T>): Promise<T> {
  ok(await as().call('opportunities.settings.update', { allowDifferentOwners: false, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners in step');
  try {
    return await fn();
  } finally {
    ok(await as().call('opportunities.settings.update', { allowDifferentOwners: true, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners back to the default');
  }
}
const SETTINGS = ['default owners', 'owners in step'] as const;
const under = <T>(settings: (typeof SETTINGS)[number], fn: () => Promise<T>) => (settings === 'owners in step' ? inStep(fn) : fn());

async function companyMerge(keepId: string, mergeId: string): Promise<string> {
  return ok<{ id: string }>(await as().call('companies.merge.preview', { keepId, mergeId }), 'previewing the company merge').id;
}
async function contactMerge(keepId: string, mergeId: string): Promise<string> {
  return ok<{ id: string }>(await as().call('contacts.merge.preview', { keepId, mergeId }), 'previewing the contact merge').id;
}

interface Call {
  tool: string;
  input: Record<string, unknown>;
  after: number;
}
const call = (tool: string, input: Record<string, unknown>, after = 0): Call => ({ tool, input, after });
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const send = (c: Call): Promise<Outcome> => as().call(c.tool, c.input);

function saysWhy(what: string, c: Call, outcome: Outcome): void {
  if (outcome.ok) return;
  const about = `${what}: ${c.tool} ${JSON.stringify(c.input).slice(0, 200)} answered ${JSON.stringify(outcome.error)}`;
  expect(outcome.error.code, about).not.toBe('internal');
  expect(outcome.error.code, about).not.toBe('operation_in_progress');
  expect(String(outcome.error.message ?? '').trim(), about).not.toBe('');
  tally.refused[outcome.error.code] = (tally.refused[outcome.error.code] ?? 0) + 1;
}

async function burst(what: string, calls: readonly Call[]): Promise<Outcome[]> {
  tally.calls += calls.length;
  const first = await Promise.all(calls.map((c) => (c.after > 0 ? pause(c.after).then(() => send(c)) : send(c))));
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

const OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 10],
  [10, 0],
  [0, 4],
  [4, 0],
  [0, 20],
];
const offsets = (round: number): readonly [number, number] => OFFSETS[round % OFFSETS.length] ?? [0, 0];

async function deadlocks(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? 0);
}

async function settledDeadlocks(): Promise<number> {
  await pause(11_000);
  lastSettled = await deadlocks();
  return lastSettled;
}
let lastSettled: number | null = null;

async function baseline(): Promise<number> {
  return lastSettled ?? settledDeadlocks();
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

async function waitersReach(n: number, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await lockWaits()) >= n) return true;
    await pause(20);
  }
  return false;
}

interface Met {
  first: Outcome;
  second: Outcome;
  waited: boolean;
}

async function parked(at: { table: string; match: Record<string, unknown> }, first: Call, second: Call): Promise<Met> {
  const held = await holdWrite(h, at.table, at.match);
  let one: Promise<Outcome>;
  let two: Promise<Outcome>;
  let waited = false;
  try {
    one = send(first);
    await held.reached(first.tool);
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
  const out = { first: await one, second: await two, waited };
  saysWhy('parked', first, out.first);
  saysWhy('parked', second, out.second);
  return out;
}

async function queuedOn(recordId: string, first: Call, second: Call): Promise<Met> {
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-records-links' });
  admin.on('error', () => undefined);
  await admin.connect();
  let sent: { one: Promise<Outcome>; two: Promise<Outcome>; queued: boolean };
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [recordId]);
    const base = await lockWaits();
    const one = send(first);
    const firstWaits = await waitersReach(base + 1);
    const two = send(second);
    sent = { one, two, queued: firstWaits && (await waitersReach(base + 2)) };
  } finally {
    await admin.query('COMMIT').catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  const out = { first: await sent.one, second: await sent.two, waited: sent.queued };
  saysWhy('queued', first, out.first);
  saysWhy('queued', second, out.second);
  return out;
}

interface PrimaryRow {
  link: string;
  other: string;
  otherTrashed: boolean;
}

async function primariesOf(recordId: string, kind: string): Promise<PrimaryRow[]> {
  const { rows } = await h.pools.admin.query<{ id: string; other: string; deleted_at: Date | null }>(
    `SELECT l.id, o.id AS other, o.deleted_at FROM record_links l
       JOIN records o ON o.sub_account_id = l.sub_account_id AND o.id = CASE WHEN l.from_id = $1 THEN l.to_id ELSE l.from_id END
      WHERE l.deleted_at IS NULL AND o.kind = $2
        AND ((l.primary_from AND l.from_id = $1) OR (l.primary_to AND l.to_id = $1))
      ORDER BY l.id`,
    [recordId, kind],
  );
  return rows.map((r) => ({ link: r.id, other: r.other, otherTrashed: r.deleted_at !== null }));
}

async function linksBetween(a: string, b: string, labelId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT id FROM record_links WHERE deleted_at IS NULL AND label_id = $3 AND ((from_id = $1 AND to_id = $2) OR (from_id = $2 AND to_id = $1)) ORDER BY id`,
    [a, b, labelId],
  );
  return rows.map((r) => r.id);
}

async function linksOf(recordId: string, labelId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM record_links WHERE deleted_at IS NULL AND label_id = $2 AND (from_id = $1 OR to_id = $1) ORDER BY id', [recordId, labelId]);
  return rows.map((r) => r.id);
}

async function anyLinksOf(recordId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM record_links WHERE deleted_at IS NULL AND (from_id = $1 OR to_id = $1) ORDER BY id', [recordId]);
  return rows.map((r) => r.id);
}

interface LinkState {
  from: string;
  to: string;
  primaryFrom: boolean;
  primaryTo: boolean;
  live: boolean;
}

async function linkRow(id: string): Promise<LinkState | null> {
  const row = (
    await h.pools.admin.query<{ from_id: string; to_id: string; primary_from: boolean; primary_to: boolean; deleted_at: Date | null }>(
      'SELECT from_id, to_id, primary_from, primary_to, deleted_at FROM record_links WHERE id = $1',
      [id],
    )
  ).rows[0];
  return row ? { from: row.from_id, to: row.to_id, primaryFrom: row.primary_from, primaryTo: row.primary_to, live: row.deleted_at === null } : null;
}

async function trashed(id: string): Promise<boolean> {
  const row = (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0];
  return row !== undefined && row.deleted_at !== null;
}

const made = (outcome: Outcome | undefined) => (outcome?.ok ? (outcome.data as { id: string }).id : null);

beforeAll(async () => {
  h = await bootRecords();
  labels = {
    buysFor: await label({ name: 'buys for', otherName: 'buyer', fromKind: 'contact', toKind: 'company' }),
    actsFor: await label({ name: 'solicitor for', otherName: 'solicitor', fromKind: 'contact', toKind: 'company' }),
    directorOf: await label({ name: 'director of', otherName: 'director', fromKind: 'contact', toKind: 'company', fromMany: false }),
    mainContactAt: await label({ name: 'main contact at', otherName: 'main contact', fromKind: 'contact', toKind: 'company', toMany: false }),
    spouse: await label({ name: 'married to', otherName: 'married to', fromKind: 'contact', toKind: 'contact', fromMany: false, toMany: false }),
    introducedBy: await label({ name: 'introduced by', otherName: 'introduced', fromKind: 'contact', toKind: 'contact' }),
  };
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`RECORD-LINKS ${JSON.stringify(tally)}`);
  await h?.close();
});

async function buyerOfTwo(): Promise<{ buyer: string; first: string; second: string; firstLink: string; secondLink: string }> {
  const who = await buyer();
  const first = await firm();
  const second = await firm();
  const firstLink = await link(who, first, labels.buysFor);
  const secondLink = await link(who, second, labels.buysFor);
  await primary(who, first);
  return { buyer: who, first, second, firstLink, secondLink };
}

describe("a Record's primary link chosen as the other Record is merged away or moved to the trash", () => {
  it('fired at once: the merge applies; the choice stands (and the merge carries it to the kept firm) or is refused as not found; the buyer ends with one primary firm, live, and nothing stays on the merged-away firm; no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (let round = 0; round < 2 * ROUNDS; round++) {
      const s = await buyerOfTwo();
      const [keep, gone] = round % 2 === 0 ? [s.first, s.second] : [s.second, s.first];
      const previewId = await companyMerge(keep, gone);
      const [a, b] = offsets(round);
      const [chosen, merged] = await burst('primary.set against a company merge', [
        call('records.links.primary.set', { recordId: s.buyer, otherId: s.second }, a),
        call('companies.merge.apply', { previewId }, b),
      ]);
      expect(code(merged as Outcome), said(merged as Outcome)).toBe('ok');
      expect(['ok', 'not_found'], said(chosen as Outcome)).toContain(code(chosen as Outcome));
      seen.push(`${round % 2 === 0 ? 'chosen merged away' : 'chosen kept'}:${code(chosen as Outcome)}`);
      const primaries = await primariesOf(s.buyer, 'company');
      expect({ round, primaries: primaries.map((p) => ({ other: p.other, trashed: p.otherTrashed })), onGone: await anyLinksOf(gone) }).toEqual({
        round,
        primaries: [{ other: keep, trashed: false }],
        onGone: [],
      });
    }
    tally.natural['primary.set against a company merge'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('fired at once: the trash move applies; the choice is refused as not found and the old primary firm stays, or it stands on the firm the trash then took; no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (let round = 0; round < 2 * ROUNDS; round++) {
      const s = await buyerOfTwo();
      const [a, b] = offsets(round);
      const [chosen, gone] = await burst('primary.set against a company trash move', [
        call('records.links.primary.set', { recordId: s.buyer, otherId: s.second }, a),
        call('companies.delete', { id: s.second }, b),
      ]);
      expect(code(gone as Outcome), said(gone as Outcome)).toBe('ok');
      expect(['ok', 'not_found'], said(chosen as Outcome)).toContain(code(chosen as Outcome));
      seen.push(code(chosen as Outcome));
      expect({ round, primaries: (await primariesOf(s.buyer, 'company')).map((p) => p.other) }).toEqual({ round, primaries: [code(chosen as Outcome) === 'ok' ? s.second : s.first] });
    }
    tally.natural['primary.set against a company trash move'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven both ways: a trash move or a merge under way makes the choice wait, then refuse it as not found; a choice under way makes the trash move or the merge wait, which then finds it (the merge moving it to the kept firm)', async () => {
    const before = await baseline();
    {
      const s = await buyerOfTwo();
      const m = await parked({ table: 'records', match: { id: s.second } }, call('companies.delete', { id: s.second }), call('records.links.primary.set', { recordId: s.buyer, otherId: s.second }));
      expect({ waited: m.waited, gone: code(m.first), chosen: code(m.second) }, `${said(m.first)} / ${said(m.second)}`).toEqual({ waited: true, gone: 'ok', chosen: 'not_found' });
      expect((await primariesOf(s.buyer, 'company')).map((p) => p.other)).toEqual([s.first]);
    }
    {
      const s = await buyerOfTwo();
      const m = await parked({ table: 'record_links', match: { id: s.secondLink, primary_from: true } }, call('records.links.primary.set', { recordId: s.buyer, otherId: s.second }), call('companies.delete', { id: s.second }));
      expect({ waited: m.waited, chosen: code(m.first), gone: code(m.second) }, `${said(m.first)} / ${said(m.second)}`).toEqual({ waited: true, chosen: 'ok', gone: 'ok' });
      expect({ primaries: (await primariesOf(s.buyer, 'company')).map((p) => p.other), inTheTrash: await trashed(s.second) }).toEqual({ primaries: [s.second], inTheTrash: true });
    }
    {
      const s = await buyerOfTwo();
      const previewId = await companyMerge(s.first, s.second);
      const m = await parked({ table: 'records', match: { id: s.second } }, call('companies.merge.apply', { previewId }), call('records.links.primary.set', { recordId: s.buyer, otherId: s.second }));
      expect({ waited: m.waited, merged: code(m.first), chosen: code(m.second) }, `${said(m.first)} / ${said(m.second)}`).toEqual({ waited: true, merged: 'ok', chosen: 'not_found' });
      expect({ primaries: (await primariesOf(s.buyer, 'company')).map((p) => p.other), onGone: await anyLinksOf(s.second) }).toEqual({ primaries: [s.first], onGone: [] });
    }
    {
      const s = await buyerOfTwo();
      const previewId = await companyMerge(s.first, s.second);
      const m = await parked({ table: 'record_links', match: { id: s.secondLink, primary_from: true } }, call('records.links.primary.set', { recordId: s.buyer, otherId: s.second }), call('companies.merge.apply', { previewId }));
      expect({ waited: m.waited, chosen: code(m.first), merged: code(m.second) }, `${said(m.first)} / ${said(m.second)}`).toEqual({ waited: true, chosen: 'ok', merged: 'ok' });
      expect({ primaries: await primariesOf(s.buyer, 'company'), onGone: await anyLinksOf(s.second) }).toEqual({
        primaries: [{ link: s.secondLink, other: s.first, otherTrashed: false }],
        onGone: [],
      });
    }
    {
      const company = await firm();
      const keep = await buyer();
      const gone = await buyer();
      await link(keep, company, labels.buysFor);
      await link(gone, company, labels.buysFor);
      await primary(company, keep);
      const previewId = await contactMerge(keep, gone);
      const m = await parked({ table: 'records', match: { id: gone } }, call('contacts.merge.apply', { previewId }), call('records.links.primary.set', { recordId: company, otherId: gone }));
      expect({ waited: m.waited, merged: code(m.first), chosen: code(m.second) }, `${said(m.first)} / ${said(m.second)}`).toEqual({ waited: true, merged: 'ok', chosen: 'not_found' });
      expect({ primaries: (await primariesOf(company, 'contact')).map((p) => p.other), onGone: await anyLinksOf(gone) }).toEqual({ primaries: [keep], onGone: [] });
    }
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);
});

describe("a buyer's primary firm and the firm's primary buyer chosen at once", () => {
  it('fired at once, both id orders: both choices answer, the one link ends primary for both sides (each its own), no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (const order of ORDERS) {
      for (let round = 0; round < ROUNDS; round++) {
        const { contact, company } = await pair(order);
        const linkId = await link(contact, company, labels.buysFor);
        const [a, b] = offsets(round);
        const [mine, theirs] = await burst('a buyer and their firm choosing each other', [
          call('records.links.primary.set', { recordId: contact, otherId: company }, a),
          call('records.links.primary.set', { recordId: company, otherId: contact }, b),
        ]);
        expect({ mine: code(mine as Outcome), theirs: code(theirs as Outcome) }, `${said(mine as Outcome)} / ${said(theirs as Outcome)}`).toEqual({ mine: 'ok', theirs: 'ok' });
        const row = await linkRow(linkId);
        seen.push(`${order}:from ${String(row?.primaryFrom ?? 'none')}, to ${String(row?.primaryTo ?? 'none')}`);
        expect({ order, round, live: row?.live, primaryFrom: row?.primaryFrom, primaryTo: row?.primaryTo }).toEqual({ order, round, live: true, primaryFrom: true, primaryTo: true });
        expect({ order, round, buyers: (await primariesOf(contact, 'company')).map((p) => p.other), firms: (await primariesOf(company, 'contact')).map((p) => p.other) }).toEqual({
          order,
          round,
          buyers: [company],
          firms: [contact],
        });
      }
    }
    tally.natural['a buyer and their firm choosing each other'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);

  it("regression: one after the other: the firm choosing its primary buyer keeps the buyer's own choice of that firm", async () => {
    const { contact, company } = await pair('contact first');
    await link(contact, company, labels.buysFor);
    await primary(contact, company);
    await primary(company, contact);
    expect({ buyersFirm: (await primariesOf(contact, 'company')).map((p) => p.other), firmsBuyer: (await primariesOf(company, 'contact')).map((p) => p.other) }).toEqual({
      buyersFirm: [company],
      firmsBuyer: [contact],
    });
  });
});

describe('a link added between a buyer and a firm as one chooses the other as primary', () => {
  it('fired at once, both id orders: a second label between a linked pair and the choice both stand; the first link added and the choice either fail the choice (not yet linked) or stand on the new link; no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (const order of ORDERS) {
      for (let round = 0; round < ROUNDS; round++) {
        {
          const { contact, company } = await pair(order);
          const first = await link(contact, company, labels.buysFor);
          const [recordId, otherId, kind] = round % 2 === 0 ? [contact, company, 'company'] : [company, contact, 'contact'];
          const [a, b] = offsets(round);
          const [added, chosen] = await burst('a second link against a primary choice', [
            call('records.links.add', { fromId: contact, toId: company, labelId: labels.actsFor }, a),
            call('records.links.primary.set', { recordId, otherId }, b),
          ]);
          expect({ added: code(added as Outcome), chosen: code(chosen as Outcome) }, `${said(added as Outcome)} / ${said(chosen as Outcome)}`).toEqual({ added: 'ok', chosen: 'ok' });
          expect({ order, round, primaries: (await primariesOf(recordId, kind)).map((p) => p.link), second: (await linksBetween(contact, company, labels.actsFor)).length }).toEqual({
            order,
            round,
            primaries: [first],
            second: 1,
          });
        }
        {
          const { contact, company } = await pair(order);
          const [a, b] = offsets(round + 1);
          const [added, chosen] = await burst('the first link against a primary choice', [
            call('records.links.add', { fromId: company, toId: contact, labelId: labels.buysFor }, a),
            call('records.links.primary.set', { recordId: contact, otherId: company }, b),
          ]);
          expect(code(added as Outcome), said(added as Outcome)).toBe('ok');
          expect(['ok', 'invalid_input'], said(chosen as Outcome)).toContain(code(chosen as Outcome));
          seen.push(`${order}:${code(chosen as Outcome)}`);
          expect({ order, round, primaries: (await primariesOf(contact, 'company')).map((p) => p.link) }).toEqual({ order, round, primaries: chosen?.ok ? [made(added)] : [] });
        }
      }
    }
    tally.natural['the first link against a primary choice'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);
});

async function viewingTask(): Promise<string> {
  return ok<{ id: string }>(await as().call('tasks.create', { title: `Book the second viewing at ${home()}` }), 'adding a Task').id;
}

async function othersOn(contact: string, company: string): Promise<Call[]> {
  const p = await sales();
  const task = await viewingTask();
  return [
    call('records.notes.create', { recordIds: [contact, company], body: `Offer on ${home()} discussed with the buyer and the firm.` }),
    call('opportunities.create', { name: `Purchase of ${home()}`, pipelineId: p.id, stageId: p.stageId, contactId: contact, companyId: company }),
    call('tasks.update', { id: task, recordIds: [contact, company] }),
  ];
}

describe('a link added between a buyer and a firm as a note, an Opportunity or a Task takes the same two', () => {
  for (const settings of SETTINGS) {
    it(`fired at once, both id orders, ${settings}: every write stands, the link once, no deadlock`, async () => {
      const before = await baseline();
      await under(settings, async () => {
        for (const order of ORDERS) {
          for (let round = 0; round < ROUNDS; round++) {
            const { contact, company } = await pair(order);
            const [a, b] = offsets(round);
            const others = await othersOn(contact, company);
            const [linked, ...answers] = await burst('a link against writes taking the same two', [
              call('records.links.add', round % 2 === 0 ? { fromId: contact, toId: company, labelId: labels.buysFor } : { fromId: company, toId: contact, labelId: labels.buysFor }, a),
              ...others.map((c) => ({ ...c, after: b })),
            ]);
            expect({ order, round, linked: code(linked as Outcome), others: answers.map(code) }, [linked, ...answers].map((o) => said(o as Outcome)).join(' / ')).toEqual({
              order,
              round,
              linked: 'ok',
              others: ['ok', 'ok', 'ok'],
            });
            expect((await linksBetween(contact, company, labels.buysFor)).length).toBe(1);
          }
        }
      });
      expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
    }, LONG);
  }

  it('driven: queued on the firm, the link first or second against each of the others, both id orders: both stand, no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (const order of ORDERS) {
      for (const linkFirst of [true, false]) {
        for (let i = 0; i < 3; i++) {
          const { contact, company } = await pair(order);
          const other = (await othersOn(contact, company))[i] as Call;
          const add = call('records.links.add', { fromId: contact, toId: company, labelId: labels.buysFor });
          const m = linkFirst ? await queuedOn(company, add, other) : await queuedOn(company, other, add);
          seen.push(`${order}/${other.tool}/${linkFirst ? 'link first' : 'link second'}:${m.waited}`);
          expect({ order, tool: other.tool, linkFirst, first: code(m.first), second: code(m.second) }, `${said(m.first)} / ${said(m.second)}`).toEqual({
            order,
            tool: other.tool,
            linkFirst,
            first: 'ok',
            second: 'ok',
          });
        }
      }
    }
    tally.natural['queued on the firm'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);
});

describe('two links added at once where a side takes one link', () => {
  it('fired at once: one stands and the other is refused (invalid_input), the side ends with one link; the same pair twice is one link; no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const [a, b] = offsets(round);
      const cases: { what: string; side: string; labelId: string; calls: Call[] }[] = [];
      {
        const who = await buyer();
        const [f1, f2] = [await firm(), await firm()];
        cases.push({
          what: 'director of two firms',
          side: who,
          labelId: labels.directorOf,
          calls: [call('records.links.add', { fromId: who, toId: f1, labelId: labels.directorOf }, a), call('records.links.add', { fromId: f2, toId: who, labelId: labels.directorOf }, b)],
        });
      }
      {
        const company = await firm();
        const [b1, b2] = [await buyer(), await buyer()];
        cases.push({
          what: 'two main contacts',
          side: company,
          labelId: labels.mainContactAt,
          calls: [call('records.links.add', { fromId: b1, toId: company, labelId: labels.mainContactAt }, a), call('records.links.add', { fromId: company, toId: b2, labelId: labels.mainContactAt }, b)],
        });
      }
      {
        const [x, y, z] = [await buyer(), await buyer(), await buyer()];
        cases.push({
          what: 'two marriages',
          side: x,
          labelId: labels.spouse,
          calls: [call('records.links.add', { fromId: x, toId: y, labelId: labels.spouse }, a), call('records.links.add', { fromId: z, toId: x, labelId: labels.spouse }, b)],
        });
      }
      for (const c of cases) {
        const answers = await burst(c.what, c.calls);
        const codes = answers.map(code).sort();
        seen.push(`${c.what}:${codes.join('/')}`);
        expect({ round, what: c.what, codes, onSide: (await linksOf(c.side, c.labelId)).length }, answers.map(said).join(' / ')).toEqual({ round, what: c.what, codes: ['invalid_input', 'ok'], onSide: 1 });
      }
      {
        const { contact, company } = await pair(round % 2 === 0 ? 'contact first' : 'company first');
        const answers = await burst('the same pair twice', [
          call('records.links.add', { fromId: contact, toId: company, labelId: labels.mainContactAt }, a),
          call('records.links.add', { fromId: company, toId: contact, labelId: labels.mainContactAt }, b),
        ]);
        expect({ round, codes: answers.map(code), ids: new Set(answers.map(made)).size, live: (await linksBetween(contact, company, labels.mainContactAt)).length }, answers.map(said).join(' / ')).toEqual({
          round,
          codes: ['ok', 'ok'],
          ids: 1,
          live: 1,
        });
      }
    }
    tally.natural['two links on a side that takes one'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);
});

const undo = (entryId: string, after = 0): Call => call('activity-log.undo', { entryId }, after);

describe("a removed link's undo against a link added on the same pair", () => {
  it('fired at once, a firm that takes one main contact: the pair or another buyer added again, the undo brings it back or is refused; the firm ends with one main contact; no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (let round = 0; round < 2 * ROUNDS; round++) {
      const { contact, company } = await pair(round % 2 === 0 ? 'contact first' : 'company first');
      const removed = await link(contact, company, labels.mainContactAt);
      ok(await as().call('records.links.remove', { id: removed }), 'removing the link');
      const entryId = await entryOf(h, 'records.links.remove', removed);
      const adding = round % 4 < 2 ? contact : await buyer();
      const [a, b] = offsets(round);
      const [undone, added] = await burst('an undo bringing a link back against a link added', [undo(entryId, a), call('records.links.add', { fromId: adding, toId: company, labelId: labels.mainContactAt }, b)]);
      seen.push(`${adding === contact ? 'same pair' : 'other buyer'}:${code(undone as Outcome)}/${code(added as Outcome)}`);
      expect({ round, atLeastOne: undone?.ok === true || added?.ok === true, onFirm: (await linksOf(company, labels.mainContactAt)).length }, `${said(undone as Outcome)} / ${said(added as Outcome)}`).toEqual({
        round,
        atLeastOne: true,
        onFirm: 1,
      });
    }
    tally.natural['an undo bringing a link back against a link added'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('regression: one after the other, a label that takes many links: a link removed, added again, then the removal undone, leaves one link between the pair', async () => {
    const { contact, company } = await pair('contact first');
    const removed = await link(contact, company, labels.buysFor);
    ok(await as().call('records.links.remove', { id: removed }), 'removing the link');
    const entryId = await entryOf(h, 'records.links.remove', removed);
    await link(contact, company, labels.buysFor);
    const undone = await send(undo(entryId));
    expect({ links: (await linksBetween(contact, company, labels.buysFor)).length }, said(undone)).toEqual({ links: 1 });
  });
});

describe('an undo putting a link back', () => {
  it('regression: driven: an undo bringing back a primary link (another primary since) locks the live primary link before its Records; a merge of the buyer under way locks the buyer and then that link; no deadlock', async () => {
    const before = await baseline();
    const who = await buyer();
    const kept = await buyer();
    const [f1, f2] = [await firm(), await firm()];
    const old = await link(who, f1, labels.buysFor);
    await primary(who, f1);
    ok(await as().call('records.links.remove', { id: old }), 'removing the primary link');
    const entryId = await entryOf(h, 'records.links.remove', old);
    const now = await link(who, f2, labels.buysFor);
    await primary(who, f2);
    const previewId = await contactMerge(kept, who);
    const m = await parked({ table: 'record_links', match: { id: old } }, undo(entryId), call('contacts.merge.apply', { previewId }));
    tally.natural['undo against a merge'] = JSON.stringify({ waited: m.waited, undo: code(m.first), merge: code(m.second) });
    expect({ merge: code(m.second), now: (await linkRow(now))?.from }).toEqual({ merge: 'ok', now: kept });
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);

  it("regression: an undo of a primary choice after the old primary firm went to the trash leaves the buyer's primary on a live firm", async () => {
    const s = await buyerOfTwo();
    await primary(s.buyer, s.second);
    const entryId = await entryOf(h, 'records.links.primary.set', s.secondLink);
    ok(await as().call('companies.delete', { id: s.first }), 'moving the old primary firm to the trash');
    const undone = await send(undo(entryId));
    expect({ undone: code(undone), onTrashed: (await primariesOf(s.buyer, 'company')).filter((p) => p.otherTrashed) }, said(undone)).toEqual({ undone: code(undone), onTrashed: [] });
  });

  it('regression: an undo of a primary choice after the old primary introducer was merged into the buyer leaves the primary on a live buyer', async () => {
    const who = await buyer();
    const [x, y] = [await buyer(), await buyer()];
    await link(who, x, labels.introducedBy);
    const second = await link(who, y, labels.introducedBy);
    await primary(who, x);
    await primary(who, y);
    const entryId = await entryOf(h, 'records.links.primary.set', second);
    ok(await as().call('contacts.merge.apply', { previewId: await contactMerge(who, x) }), 'merging the introducer into the buyer');
    const undone = await send(undo(entryId));
    expect({ undone: code(undone), onMergedAway: (await primariesOf(who, 'contact')).filter((p) => p.otherTrashed) }, said(undone)).toEqual({ undone: code(undone), onMergedAway: [] });
  });

  it('regression: an undo of a link removal after one of its Records was merged away does not bring the link back on the merged-away Record', async () => {
    const who = await buyer();
    const kept = await buyer();
    const company = await firm();
    const removed = await link(who, company, labels.buysFor);
    ok(await as().call('records.links.remove', { id: removed }), 'removing the link');
    const entryId = await entryOf(h, 'records.links.remove', removed);
    ok(await as().call('contacts.merge.apply', { previewId: await contactMerge(kept, who) }), 'merging the buyer into another');
    const undone = await send(undo(entryId));
    expect({ undone: code(undone), onMergedAway: await anyLinksOf(who) }, said(undone)).toEqual({ undone: code(undone), onMergedAway: [] });
  });
});

async function eachOthers(order: Order = 'contact first'): Promise<{ contact: string; company: string; link: string }> {
  const { contact, company } = await pair(order);
  const linkId = await link(contact, company, labels.buysFor);
  await primary(contact, company);
  await primary(company, contact);
  return { contact, company, link: linkId };
}

const othersOf = async (recordId: string, kind: string): Promise<string[]> => (await primariesOf(recordId, kind)).map((p) => p.other);
const flags = async (id: string) => {
  const row = await linkRow(id);
  return row ? { from: row.primaryFrom, to: row.primaryTo, live: row.live } : null;
};

describe("each side of a link keeps its own primary", () => {
  it("setting or clearing one side's primary never moves the other's", async () => {
    const s = await eachOthers();
    const other = await buyer();
    await link(other, s.company, labels.buysFor);
    await primary(s.company, other);
    expect({ buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact'), link: await flags(s.link) }).toEqual({
      buyer: [s.company],
      firm: [other],
      link: { from: true, to: false, live: true },
    });
    ok(await as().call('records.links.primary.set', { recordId: s.contact, otherId: null, kind: 'company' }), 'clearing the primary firm');
    expect({ buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact') }).toEqual({ buyer: [], firm: [other] });
    await primary(s.contact, s.company);
    await primary(s.company, s.contact);
    ok(await as().call('records.links.primary.set', { recordId: s.company, otherId: null, kind: 'contact' }), "clearing the firm's primary buyer");
    expect({ buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact'), link: await flags(s.link) }).toEqual({
      buyer: [s.company],
      firm: [],
      link: { from: true, to: false, live: true },
    });
  });

  it("through a merge: the merge clears only the kept Record's side, and only when it has its own primary; the other end's choice moves with the link", async () => {
    {
      const s = await eachOthers();
      const kept = await buyer();
      const theirs = await firm();
      await link(kept, theirs, labels.buysFor);
      await primary(kept, theirs);
      ok(await as().call('contacts.merge.apply', { previewId: await contactMerge(kept, s.contact) }), 'merging the buyer into one with a primary firm');
      expect({ kept: await othersOf(kept, 'company'), firm: await othersOf(s.company, 'contact'), link: await flags(s.link), onGone: await anyLinksOf(s.contact) }).toEqual({
        kept: [theirs],
        firm: [kept],
        link: { from: false, to: true, live: true },
        onGone: [],
      });
    }
    {
      const s = await eachOthers('company first');
      const kept = await buyer();
      ok(await as().call('contacts.merge.apply', { previewId: await contactMerge(kept, s.contact) }), 'merging the buyer into one with none');
      expect({ kept: await othersOf(kept, 'company'), firm: await othersOf(s.company, 'contact'), link: await flags(s.link) }).toEqual({
        kept: [s.company],
        firm: [kept],
        link: { from: true, to: true, live: true },
      });
    }
    {
      const s = await eachOthers();
      const keptFirm = await firm();
      const theirBuyer = await buyer();
      await link(theirBuyer, keptFirm, labels.buysFor);
      await primary(keptFirm, theirBuyer);
      ok(await as().call('companies.merge.apply', { previewId: await companyMerge(keptFirm, s.company) }), 'merging the firm into one with a primary buyer');
      expect({ buyer: await othersOf(s.contact, 'company'), kept: await othersOf(keptFirm, 'contact'), link: await flags(s.link), onGone: await anyLinksOf(s.company) }).toEqual({
        buyer: [keptFirm],
        kept: [theirBuyer],
        link: { from: true, to: false, live: true },
        onGone: [],
      });
    }
    {
      const s = await eachOthers('company first');
      const keptFirm = await firm();
      ok(await as().call('companies.merge.apply', { previewId: await companyMerge(keptFirm, s.company) }), 'merging the firm into one with none');
      expect({ buyer: await othersOf(s.contact, 'company'), kept: await othersOf(keptFirm, 'contact'), link: await flags(s.link) }).toEqual({
        buyer: [keptFirm],
        kept: [s.contact],
        link: { from: true, to: true, live: true },
      });
    }
  });

  it("through undo: undoing one side's choice puts that side back and leaves the other's; a link primary for both comes back primary for both", async () => {
    const s = await eachOthers();
    const elsewhere = await firm();
    const second = await link(s.contact, elsewhere, labels.buysFor);
    await primary(s.contact, elsewhere);
    expect({ buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact') }).toEqual({ buyer: [elsewhere], firm: [s.contact] });
    const mine = await send(undo(await entryOf(h, 'records.links.primary.set', second)));
    expect({ undone: code(mine), buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact'), link: await flags(s.link) }, said(mine)).toEqual({
      undone: 'ok',
      buyer: [s.company],
      firm: [s.contact],
      link: { from: true, to: true, live: true },
    });
    const other = await buyer();
    const third = await link(other, s.company, labels.buysFor);
    await primary(s.company, other);
    expect({ buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact') }).toEqual({ buyer: [s.company], firm: [other] });
    const theirs = await send(undo(await entryOf(h, 'records.links.primary.set', third)));
    expect({ undone: code(theirs), buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact'), link: await flags(s.link) }, said(theirs)).toEqual({
      undone: 'ok',
      buyer: [s.company],
      firm: [s.contact],
      link: { from: true, to: true, live: true },
    });
    ok(await as().call('records.links.remove', { id: s.link }), 'removing the link');
    const back = await send(undo(await entryOf(h, 'records.links.remove', s.link)));
    expect({ undone: code(back), link: await flags(s.link), buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact') }, said(back)).toEqual({
      undone: 'ok',
      link: { from: true, to: true, live: true },
      buyer: [s.company],
      firm: [s.contact],
    });
  });

  it("regression: an undo of a removal after the buyer chose another primary firm brings the link back plain on the buyer's side and primary on the firm's", async () => {
    const s = await eachOthers();
    const elsewhere = await firm();
    await link(s.contact, elsewhere, labels.buysFor);
    ok(await as().call('records.links.remove', { id: s.link }), 'removing the link');
    const removal = await entryOf(h, 'records.links.remove', s.link);
    await primary(s.contact, elsewhere);
    const partly = await send(undo(removal));
    expect({ undone: code(partly), link: await flags(s.link), buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact') }, said(partly)).toEqual({
      undone: 'ok',
      link: { from: false, to: true, live: true },
      buyer: [elsewhere],
      firm: [s.contact],
    });
  });
});

type Target = 'trash the old firm' | 'trash the new firm' | 'merge the old firm into the new' | 'merge the new firm into the old' | 'trash the buyer' | 'merge the buyer away' | 'merge another buyer in';
const TARGETS: readonly Target[] = ['trash the old firm', 'trash the new firm', 'merge the old firm into the new', 'merge the new firm into the old', 'trash the buyer', 'merge the buyer away', 'merge another buyer in'];

async function buyerAndFirms(order: Order): Promise<{ buyer: string; old: string; fresh: string }> {
  if (order === 'contact first') {
    const b = await buyer();
    return { buyer: b, old: await firm(), fresh: await firm() };
  }
  const old = await firm();
  const fresh = await firm();
  const b = await buyer();
  expect(old < b && fresh < b).toBe(true);
  return { buyer: b, old, fresh };
}

async function aimAt(target: Target, s: { buyer: string; old: string; fresh: string }): Promise<{ call: Call; gone: string; merged: boolean; survivor: string }> {
  switch (target) {
    case 'trash the old firm':
      return { call: call('companies.delete', { id: s.old }), gone: s.old, merged: false, survivor: s.buyer };
    case 'trash the new firm':
      return { call: call('companies.delete', { id: s.fresh }), gone: s.fresh, merged: false, survivor: s.buyer };
    case 'merge the old firm into the new':
      return { call: call('companies.merge.apply', { previewId: await companyMerge(s.fresh, s.old) }), gone: s.old, merged: true, survivor: s.buyer };
    case 'merge the new firm into the old':
      return { call: call('companies.merge.apply', { previewId: await companyMerge(s.old, s.fresh) }), gone: s.fresh, merged: true, survivor: s.buyer };
    case 'trash the buyer':
      return { call: call('contacts.delete', { id: s.buyer }), gone: s.buyer, merged: false, survivor: s.buyer };
    case 'merge the buyer away': {
      const kept = await buyer();
      return { call: call('contacts.merge.apply', { previewId: await contactMerge(kept, s.buyer) }), gone: s.buyer, merged: true, survivor: kept };
    }
    case 'merge another buyer in': {
      const other = await buyer();
      await link(other, s.fresh, labels.buysFor);
      await primary(other, s.fresh);
      return { call: call('contacts.merge.apply', { previewId: await contactMerge(s.buyer, other) }), gone: other, merged: true, survivor: s.buyer };
    }
  }
}

async function settledAfter(what: string, aim: { gone: string; merged: boolean; survivor: string }): Promise<void> {
  const primaries = await primariesOf(aim.survivor, 'company');
  expect({ what, onGone: aim.merged ? await anyLinksOf(aim.gone) : [], primaries: primaries.length <= 1, toMergedAway: aim.merged ? primaries.filter((p) => p.other === aim.gone) : [] }).toEqual({
    what,
    onGone: [],
    primaries: true,
    toMergedAway: [],
  });
}

describe('an undo of a link change against a merge or a trash move of either Record', () => {
  it('fired at once, both id orders: the undo of a primary choice puts it back or is refused; the merge or trash applies; no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (const order of ORDERS) {
      for (const [i, target] of TARGETS.entries()) {
        const s = await buyerAndFirms(order);
        await link(s.buyer, s.old, labels.buysFor);
        const freshLink = await link(s.buyer, s.fresh, labels.buysFor);
        await primary(s.buyer, s.old);
        await primary(s.buyer, s.fresh);
        const entryId = await entryOf(h, 'records.links.primary.set', freshLink);
        const aim = await aimAt(target, s);
        const [a, b] = offsets(i);
        const [undone, aimed] = await burst('the undo of a primary choice against a merge or trash', [undo(entryId, a), { ...aim.call, after: b }]);
        seen.push(`${order}/${target}:${code(undone as Outcome)}`);
        expect({ order, target, aimed: code(aimed as Outcome), undone: ['ok', 'invalid_input'].includes(code(undone as Outcome)) }, `${said(undone as Outcome)} / ${said(aimed as Outcome)}`).toEqual({
          order,
          target,
          aimed: 'ok',
          undone: true,
        });
        await settledAfter(`${order}/${target}`, aim);
      }
    }
    tally.natural['the undo of a primary choice against a merge or trash'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('fired at once, both id orders: the undo of a removal brings the link back or is refused; the merge or trash applies; nothing comes back on a merged-away Record; no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    for (const order of ORDERS) {
      for (const [i, target] of TARGETS.filter((t) => t !== 'merge another buyer in').entries()) {
        const s = await buyerAndFirms(order);
        await link(s.buyer, s.fresh, labels.buysFor);
        const removed = await link(s.buyer, s.old, labels.buysFor);
        await primary(s.buyer, s.old);
        ok(await as().call('records.links.remove', { id: removed }), 'removing the link');
        const entryId = await entryOf(h, 'records.links.remove', removed);
        const aim = await aimAt(target, s);
        const [a, b] = offsets(i + 1);
        const [undone, aimed] = await burst('the undo of a removal against a merge or trash', [undo(entryId, a), { ...aim.call, after: b }]);
        seen.push(`${order}/${target}:${code(undone as Outcome)}`);
        expect({ order, target, aimed: code(aimed as Outcome), undone: ['ok', 'invalid_input'].includes(code(undone as Outcome)) }, `${said(undone as Outcome)} / ${said(aimed as Outcome)}`).toEqual({
          order,
          target,
          aimed: 'ok',
          undone: true,
        });
        await settledAfter(`${order}/${target}`, aim);
      }
    }
    tally.natural['the undo of a removal against a merge or trash'] = JSON.stringify(seen);
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('fired at once, both id orders: the undo of an entry with shared-state and link lines (buyers linked to a firm made from their domain) against a merge of a buyer, a trash move of the firm or of a buyer; no deadlock', async () => {
    const before = await baseline();
    const seen: string[] = [];
    let domains = 0;
    const kinds = new Set<string>();
    for (const order of ORDERS) {
      for (const [i, target] of (['merge a buyer away', 'trash the firm', 'trash a buyer'] as const).entries()) {
        const early = order === 'contact first' ? await buyer() : null;
        const [x, y] = [await buyer(), await buyer()];
        const late = order === 'company first' ? await buyer() : null;
        const kept = early ?? late ?? (await buyer());
        const domain = `${(FIRMS[domains % FIRMS.length] ?? 'kestrel').toLowerCase().replace(/[^a-z]/g, '')}-${TAG}${domains++}.co.uk`;
        const linked = ok<{ links: { companyId: string; companyAdded: boolean }[] }>(await as().call('companies.contacts.link', { contactIds: [x, y], domain }), 'linking the buyers to their firm by domain');
        const companyId = linked.links[0]?.companyId ?? '';
        expect(linked.links.map((l) => l.companyAdded)).toContain(true);
        const entryId = await entryOf(h, 'companies.contacts.link', companyId);
        for (const r of (await h.pools.admin.query<{ record_kind: string }>('SELECT DISTINCT record_kind FROM activity_log_lines WHERE entry_id = $1', [entryId])).rows) kinds.add(r.record_kind);
        const aim =
          target === 'merge a buyer away'
            ? { call: call('contacts.merge.apply', { previewId: await contactMerge(kept, x) }), gone: x, merged: true }
            : target === 'trash the firm'
              ? { call: call('companies.delete', { id: companyId }), gone: companyId, merged: false }
              : { call: call('contacts.delete', { id: y }), gone: y, merged: false };
        const [a, b] = offsets(i);
        const [undone, aimed] = await burst('the undo of a firm made and linked against a merge or trash', [undo(entryId, a), { ...aim.call, after: b }]);
        seen.push(`${order}/${target}:${code(undone as Outcome)}/${code(aimed as Outcome)}`);
        expect({ order, target, undone: ['ok', 'invalid_input'].includes(code(undone as Outcome)), aimed: ['ok', 'not_found'].includes(code(aimed as Outcome)) }, `${said(undone as Outcome)} / ${said(aimed as Outcome)}`).toEqual({
          order,
          target,
          undone: true,
          aimed: true,
        });
        if (aim.merged && aimed?.ok) expect(await anyLinksOf(aim.gone)).toEqual([]);
      }
    }
    tally.natural['the undo of a firm made and linked against a merge or trash'] = JSON.stringify({ seen, kinds: [...kinds].sort() });
    expect({ link: kinds.has('link'), more: kinds.size > 1 }).toEqual({ link: true, more: true });
    expect({ deadlocks: (await settledDeadlocks()) - before }).toEqual({ deadlocks: 0 });
  }, LONG);
});

describe('an undo of a removal after a merge gave the buyer another primary firm', () => {
  it("regression: one after the other: a removed primary link, another buyer with a primary firm merged in, then the removal undone: the buyer has one primary firm", async () => {
    const s = await buyerAndFirms('contact first');
    const removed = await link(s.buyer, s.old, labels.buysFor);
    await primary(s.buyer, s.old);
    ok(await as().call('records.links.remove', { id: removed }), 'removing the link');
    const entryId = await entryOf(h, 'records.links.remove', removed);
    const aim = await aimAt('merge another buyer in', s);
    ok(await send(aim.call), 'merging the other buyer in');
    expect(await othersOf(s.buyer, 'company')).toEqual([s.fresh]);
    const undone = await send(undo(entryId));
    expect({ undone: code(undone), primaries: await othersOf(s.buyer, 'company') }, said(undone)).toEqual({ undone: 'ok', primaries: [s.fresh] });
  });
});

describe('the one primary_side column gone (records migration 0025)', () => {
  it("record_links has no primary_side, nor the trigger and function that kept it in step, nor migration 0019's two indexes; each side's primary still sets, clears and lists on its own through primary_from and primary_to", async () => {
    const count = async (sql: string) => (await h.pools.admin.query<{ n: number }>(sql)).rows[0]?.n ?? -1;
    const schema = {
      column: await count("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'record_links' AND column_name = 'primary_side'"),
      trigger: await count("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'record_links_primary_sides'"),
      fn: await count("SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'record_links_primary_sides'"),
      indexes: (await h.pools.admin.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE tablename = 'record_links' AND indexname LIKE 'record_links_primary%' ORDER BY indexname")).rows.map((r) => r.indexname),
    };
    const s = await eachOthers();
    const both = await flags(s.link);
    ok(await as().call('records.links.primary.set', { recordId: s.contact, otherId: null, kind: 'company' }), 'clearing the primary firm');
    const firmOnly = { link: await flags(s.link), buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact') };
    await primary(s.contact, s.company);
    ok(await as().call('records.links.primary.set', { recordId: s.company, otherId: null, kind: 'contact' }), "clearing the firm's primary buyer");
    const buyerOnly = { link: await flags(s.link), buyer: await othersOf(s.contact, 'company'), firm: await othersOf(s.company, 'contact') };
    const listed = ok<{ links: { id: string; primary: boolean }[] }>(await as().call('records.links.list', { recordId: s.contact }), "listing the buyer's links");
    const buyerLists = listed.links.filter((l) => l.id === s.link).map((l) => l.primary);
    expect({ schema, both, firmOnly, buyerOnly, buyerLists }).toEqual({
      schema: { column: 0, trigger: 0, fn: 0, indexes: ['record_links_primary_from_side', 'record_links_primary_to_side'] },
      both: { from: true, to: true, live: true },
      firmOnly: { link: { from: false, to: true, live: true }, buyer: [], firm: [s.contact] },
      buyerOnly: { link: { from: true, to: false, live: true }, buyer: [s.company], firm: [] },
      buyerLists: [true],
    });
  });
});
