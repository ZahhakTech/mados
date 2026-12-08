// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, expect } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { OWNER, code, ok, rest, userId } from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';

export const LONG = 8 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
export const SETTLE_MS = 12_000;

export const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

export let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`OPPORTUNITY-TRASH-FOLLOW ${JSON.stringify(tally)}`);
  await h?.close();
});

const BUYERS: readonly [string, string][] = [
  ['Eleanor', 'Whitcombe'],
  ['Rajesh', 'Menon'],
  ['Siobhan', 'Gallagher'],
  ['Henrik', 'Dahl'],
  ['Adaeze', 'Nwosu'],
  ['Matteo', 'Ricci'],
  ['Charlotte', 'Ashby'],
  ['Yusuf', 'Demir'],
  ['Ingrid', 'Solberg'],
  ['Kofi', 'Boateng'],
  ['Lucia', 'Ferreira'],
  ['William', 'Hartley'],
];
const HOMES = ['14 Harbour Road', 'Flat 3, Quay House', '7 Marina Walk', 'The Old Chandlery', '22 Ropewalk Court', '5 Anchor Terrace', 'Flat 11, Dockside Mill'];

let met = 0;
let homes = 0;

export interface Buyer {
  id: string;
  name: string;
}

async function buyer(): Promise<Buyer> {
  const n = met++;
  const [firstName, lastName] = BUYERS[n % BUYERS.length] ?? ['Eleanor', 'Whitcombe'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const made = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`);
  return { id: made.id, name: `${firstName} ${lastName}` };
}

let sales: { id: string; stages: { id: string }[] } | null = null;
async function salesPipeline(): Promise<{ id: string; first: string; second: string }> {
  if (!sales) {
    sales = ok<{ id: string; stages: { id: string }[] }>(
      await rest(h, OWNER).call('pipelines.create', { name: `Harbourside Homes sales ${TAG}`, stages: [{ name: 'Viewing booked' }, { name: 'Offer made' }, { name: 'Sale agreed' }] }),
      'making the sales pipeline',
    );
  }
  const first = sales.stages[0]?.id;
  const second = sales.stages[1]?.id;
  if (!first || !second) throw new Error('the pipeline has too few stages');
  return { id: sales.id, first, second };
}

async function purchase(who: Buyer): Promise<string> {
  const p = await salesPipeline();
  const name = `${HOMES[homes++ % HOMES.length]} for ${who.name}`;
  return ok<{ id: string }>(await rest(h, OWNER).call('opportunities.create', { name, pipelineId: p.id, stageId: p.first, contactId: who.id }), `adding ${name}`).id;
}

export type Order = 'below' | 'above';

export async function buyerWithPurchase(order: Order): Promise<{ who: Buyer; opportunityId: string }> {
  if (order === 'above') {
    const who = await buyer();
    return { who, opportunityId: await purchase(who) };
  }
  const enquiry = await buyer();
  const opportunityId = await purchase(enquiry);
  const who = await buyer();
  ok(await rest(h, OWNER).call('opportunities.update', { id: opportunityId, contactId: who.id }), 'moving the purchase to the buyer');
  if (!(opportunityId < who.id)) throw new Error('the purchase does not sort below the buyer');
  return { who, opportunityId };
}

export type Owners = 'default owners' | 'owners in step';

export async function under<T>(owners: Owners, fn: () => Promise<T>): Promise<T> {
  if (owners === 'default owners') return fn();
  ok(await rest(h, OWNER).call('opportunities.settings.update', { allowDifferentOwners: false, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners in step');
  try {
    return await fn();
  } finally {
    ok(await rest(h, OWNER).call('opportunities.settings.update', { allowDifferentOwners: true, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners back to the default');
  }
}

export interface Call {
  who: string;
  tool: string;
  input: Record<string, unknown>;
  after: number;
}

export const call = (who: string, tool: string, input: Record<string, unknown>, after = 0): Call => ({ who, tool, input, after });
export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const as = (who: string): Driver => rest(h, who);
const send = (c: Call) => () => as(c.who).call(c.tool, c.input);

function saysWhy(what: string, c: Call, outcome: Outcome): void {
  if (outcome.ok) return;
  const about = `${what}: ${c.who}'s ${c.tool} ${JSON.stringify(c.input).slice(0, 200)} answered ${JSON.stringify(outcome.error)}`;
  expect(outcome.error.code, about).not.toBe('internal');
  expect(String(outcome.error.message ?? '').trim(), about).not.toBe('');
  tally.refused[outcome.error.code] = (tally.refused[outcome.error.code] ?? 0) + 1;
}

export async function burst(what: string, calls: readonly Call[]): Promise<{ outcomes: Outcome[]; gaveWay: number }> {
  tally.calls += calls.length;
  const first = await Promise.all(calls.map(async (c) => (c.after > 0 ? pause(c.after).then(send(c)) : send(c)())));
  const outcomes: Outcome[] = [];
  let gaveWay = 0;
  for (const [i, c] of calls.entries()) {
    let outcome = first[i] as Outcome;
    for (let tries = 0; code(outcome) === 'operation_in_progress' && tries < 3; tries++) {
      gaveWay++;
      tally.gaveWay++;
      outcome = await send(c)();
    }
    expect(code(outcome), `${what}: ${c.tool} still gave way after three tries`).not.toBe('operation_in_progress');
    saysWhy(what, c, outcome);
    outcomes.push(outcome);
  }
  return { outcomes, gaveWay };
}

const OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 12],
  [12, 0],
  [0, 4],
  [4, 0],
  [0, 25],
];
export const offsets = (round: number): readonly [number, number] => OFFSETS[round % OFFSETS.length] ?? [0, 0];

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

export async function deadlocks(): Promise<number> {
  return deadlocksAtStart(h);
}

export async function deadlocksSince(before: number): Promise<number> {
  return (await deadlocksSettled(h)) - before;
}

interface Met {
  first: Outcome;
  second: Outcome;
  queued: boolean;
  deadlocks: number;
}

export async function queuedOn(lock: string, rowId: string, first: Call, second: Call, settle = false): Promise<Met> {
  if (settle) await pause(SETTLE_MS);
  const broken = await deadlocks();
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-opportunity-trash-follow' });
  admin.on('error', () => undefined);
  await admin.connect();
  let sent: { one: Promise<Outcome>; two: Promise<Outcome>; queued: boolean };
  try {
    await admin.query('BEGIN');
    const held = await admin.query(lock, [rowId]);
    if (held.rowCount !== 1) throw new Error(`the administrator holds no row ${rowId}`);
    const base = await lockWaits();
    const one = send(first)();
    const firstWaits = await waitersReach(base + 1);
    const two = send(second)();
    sent = { one, two, queued: firstWaits && (await waitersReach(base + 2)) };
  } finally {
    await admin.query('COMMIT').catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  tally.calls += 2;
  return { first: await sent.one, second: await sent.two, queued: sent.queued, deadlocks: await deadlocksSince(broken) };
}

export const IDENTITY_ROW = 'SELECT id FROM records WHERE id = $1 FOR UPDATE';

interface Stored {
  name: string;
  stageId: string;
  ownerId: string | null;
  trashed: boolean;
  trashedWith: string | null;
}

async function opportunityRow(id: string): Promise<Stored> {
  const { rows } = await h.pools.admin.query<{ name: string; stage_id: string; owner_id: string | null; deleted_at: Date | null; trashed_with: string | null }>(
    `SELECT o.name, o.stage_id, s.owner_id, r.deleted_at, o.trashed_with FROM opportunities o
       JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
       LEFT JOIN record_state s ON s.sub_account_id = o.sub_account_id AND s.record_id = o.id
      WHERE o.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no Opportunity ${id}`);
  return { name: row.name, stageId: row.stage_id, ownerId: row.owner_id, trashed: row.deleted_at !== null, trashedWith: row.trashed_with };
}

export async function contactRow(id: string): Promise<{ trashed: boolean; erased: boolean }> {
  const { rows } = await h.pools.admin.query<{ deleted_at: Date | null; erased_at: Date | null }>(
    'SELECT r.deleted_at, c.erased_at FROM records r JOIN contacts c ON c.sub_account_id = r.sub_account_id AND c.id = r.id WHERE r.id = $1',
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no Contact ${id}`);
  return { trashed: row.deleted_at !== null, erased: row.erased_at !== null };
}

export async function followsItsContact(what: string, contactId: string, opportunityId: string): Promise<{ contactTrashed: boolean; opportunity: Stored }> {
  const contact = await contactRow(contactId);
  const opportunity = await opportunityRow(opportunityId);
  expect(
    { trashed: opportunity.trashed, trashedWith: opportunity.trashedWith },
    `${what}: the Contact is ${contact.trashed ? 'in the trash' : 'live'}; the Opportunity ${JSON.stringify(opportunity)}`,
  ).toEqual(contact.trashed ? { trashed: true, trashedWith: contactId } : { trashed: false, trashedWith: null });
  return { contactTrashed: contact.trashed, opportunity };
}

export type OpportunityWrite = 'rename' | 'move' | 'owner';

export const WRITES: Record<OpportunityWrite, string> = {
  rename: 'opportunities.update (a rename)',
  move: 'opportunities.move (to Offer made)',
  owner: 'opportunities.update (a new owner)',
};

let renames = 0;
export async function writeOf(kind: OpportunityWrite, opportunityId: string, after = 0): Promise<{ call: Call; holds: (s: Stored) => boolean }> {
  if (kind === 'rename') {
    const name = `${HOMES[renames++ % HOMES.length]}, offer accepted`;
    return { call: call(OWNER, 'opportunities.update', { id: opportunityId, name }, after), holds: (s) => s.name === name };
  }
  if (kind === 'move') {
    const p = await salesPipeline();
    return { call: call(OWNER, 'opportunities.move', { id: opportunityId, stageId: p.second }, after), holds: (s) => s.stageId === p.second };
  }
  const kim = userId(h, 'Kim');
  return { call: call(OWNER, 'opportunities.update', { id: opportunityId, ownerId: kim }, after), holds: (s) => s.ownerId === kim };
}
