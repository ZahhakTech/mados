// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, expect } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { ADMIN, OWNER, code, ok, rest } from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';

export const LONG = 8 * 60_000;
export const ROUNDS = 3;
export const TAG = newId().slice(-5).toLowerCase();

export const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

const PEOPLE: readonly [string, string][] = [
  ['Imogen', 'Harlow'],
  ['Kwame', 'Asante'],
  ['Beatriz', 'Lacerda'],
  ['Oliver', 'Pemberton'],
  ['Sunita', 'Rao'],
  ['Declan', 'Murphy'],
  ['Freya', 'Lindgren'],
  ['Tobias', 'Weller'],
  ['Mariam', 'Haddad'],
  ['Callum', 'Reid'],
  ['Annika', 'Vogel'],
  ['Joseph', 'Mensah'],
];
const STREETS = ['Harbour Road', 'Quay Street', 'Marina Walk', 'Dockside Lane', 'Chandlers Row', 'Ropewalk Court', 'Anchor Terrace'];
const JOBS = ['Chase the deposit', 'Book the inventory check', 'Send the tenancy agreement', 'Arrange the gas safety check', 'Collect the keys', 'Renew the landlord licence', 'Order the EPC'];

let met = 0;
let flats = 0;

export interface Person {
  id: string;
  firstName: string;
  lastName: string;
}

export let h: Harness;

export async function person(on: Harness = h): Promise<Person> {
  const n = met++;
  const [firstName, lastName] = PEOPLE[n % PEOPLE.length] ?? ['Imogen', 'Harlow'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const made = ok<{ id: string }>(await rest(on, OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`);
  return { id: made.id, firstName, lastName };
}

export function flat(): string {
  const n = ++flats;
  return `Flat ${n}, ${STREETS[n % STREETS.length] ?? 'Harbour Road'}`;
}

export function job(): string {
  const where = flat();
  return `${JOBS[flats % JOBS.length] ?? 'Chase the deposit'} for ${where}`;
}

let pipeline: { id: string; stageId: string } | null = null;
async function lettings(): Promise<{ id: string; stageId: string }> {
  if (!pipeline) {
    const made = ok<{ id: string; stages: { id: string }[] }>(
      await rest(h, OWNER).call('pipelines.create', { name: `Harbourside lettings ${TAG}`, stages: [{ name: 'Viewing' }, { name: 'Offer made' }, { name: 'Let agreed' }] }),
      'making the lettings pipeline',
    );
    const stageId = made.stages[0]?.id;
    if (!stageId) throw new Error('the pipeline has no stage');
    pipeline = { id: made.id, stageId };
  }
  return pipeline;
}

export async function letting(of: { contactId?: string; companyId?: string }): Promise<string> {
  const p = await lettings();
  const name = `Let of ${flat()}`;
  return ok<{ id: string }>(await rest(h, OWNER).call('opportunities.create', { name, pipelineId: p.id, stageId: p.stageId, ...of }), `adding ${name}`).id;
}

export async function contactMerge(keep: Person, merged: Person, on: Harness = h): Promise<string> {
  return ok<{ id: string }>(await rest(on, OWNER).call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge').id;
}

export async function task(recordIds: readonly string[] = [], extra: Record<string, unknown> = {}, on: Harness = h): Promise<string> {
  return ok<{ id: string }>(await rest(on, ADMIN).call('tasks.create', { title: job(), recordIds, ...extra }), 'adding a Task').id;
}

interface Call {
  who: string;
  tool: string;
  input: Record<string, unknown>;
  after: number;
}

export const call = (who: string, tool: string, input: Record<string, unknown>, after = 0): Call => ({ who, tool, input, after });
export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const as = (who: string): Driver => rest(h, who);

function saysWhy(what: string, c: Call, outcome: Outcome): void {
  if (outcome.ok) return;
  const about = `${what}: ${c.who}'s ${c.tool} ${JSON.stringify(c.input).slice(0, 200)} answered ${JSON.stringify(outcome.error)}`;
  expect(outcome.error.code, about).not.toBe('internal');
  expect(outcome.error.code, about).not.toBe('operation_in_progress');
  expect(String(outcome.error.message ?? '').trim(), about).not.toBe('');
  tally.refused[outcome.error.code] = (tally.refused[outcome.error.code] ?? 0) + 1;
}

export async function burst(what: string, calls: readonly Call[]): Promise<Outcome[]> {
  tally.calls += calls.length;
  const first = await Promise.all(calls.map(async (c) => (c.after > 0 ? pause(c.after).then(() => as(c.who).call(c.tool, c.input)) : as(c.who).call(c.tool, c.input))));
  const out: Outcome[] = [];
  for (const [i, c] of calls.entries()) {
    let outcome = first[i] as Outcome;
    for (let tries = 0; code(outcome) === 'operation_in_progress' && tries < 3; tries++) {
      tally.gaveWay++;
      outcome = await as(c.who).call(c.tool, c.input);
    }
    saysWhy(what, c, outcome);
    out.push(outcome);
  }
  return out;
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

export async function lockWaits(): Promise<number> {
  return Number(
    (
      await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`,
      )
    ).rows[0]?.n ?? 0,
  );
}

export async function waitersReach(n: number, ms = 20_000): Promise<boolean> {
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
  waited: boolean;
  deadlocks: number;
}

export async function parked(at: { table: string; match: Record<string, unknown> }, first: Call, second: Call): Promise<Met> {
  const broken = await deadlocks();
  const held = await holdWrite(h, at.table, at.match);
  let one: Promise<Outcome>;
  let two: Promise<Outcome>;
  let waited = false;
  try {
    one = as(first.who).call(first.tool, first.input);
    await held.reached(`${first.who}'s ${first.tool}`);
    const answered = { yet: false };
    two = as(second.who).call(second.tool, second.input);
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
  const out = { first: await one, second: await two, waited, deadlocks: await deadlocksSince(broken) };
  saysWhy('parked', first, out.first);
  saysWhy('parked', second, out.second);
  return out;
}

export async function queuedOn(recordId: string, first: () => Promise<Outcome>, second: () => Promise<Outcome>): Promise<Met> {
  const broken = await deadlocks();
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-tasks-links' });
  admin.on('error', () => undefined);
  await admin.connect();
  let sent: { one: Promise<Outcome>; two: Promise<Outcome>; queued: boolean };
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [recordId]);
    const base = await lockWaits();
    const one = first();
    const firstWaits = await waitersReach(base + 1);
    const two = second();
    sent = { one, two, queued: firstWaits && (await waitersReach(base + 2)) };
  } finally {
    await admin.query('COMMIT').catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  return { first: await sent.one, second: await sent.two, waited: sent.queued, deadlocks: await deadlocksSince(broken) };
}

export const send = (c: Call) => () => as(c.who).call(c.tool, c.input);

export interface TaskRow {
  recordIds: string[];
  assigneeIds: string[];
  title: string;
  priority: string;
  projectId: string | null;
  trashed: boolean;
}

export async function taskRow(id: string, on: Harness = h): Promise<TaskRow | null> {
  const { rows } = await on.pools.admin.query<{ record_ids: string[]; assignee_ids: string[]; title: string; priority: string; project_id: string | null; deleted_at: Date | null }>(
    'SELECT t.record_ids, t.assignee_ids, t.title, t.priority, t.project_id, r.deleted_at FROM tasks t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.id = t.id WHERE t.id = $1',
    [id],
  );
  const row = rows[0];
  return row ? { recordIds: [...row.record_ids].sort(), assigneeIds: [...row.assignee_ids].sort(), title: row.title, priority: row.priority, projectId: row.project_id, trashed: row.deleted_at !== null } : null;
}

export async function tasksLinking(id: string, on: Harness = h): Promise<string[]> {
  return (await on.pools.admin.query<{ id: string }>('SELECT id FROM tasks WHERE $1::uuid = ANY (record_ids) ORDER BY id', [id])).rows.map((r) => r.id);
}

export async function trashed(id: string, on: Harness = h): Promise<boolean> {
  const row = (await on.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0];
  return row !== undefined && row.deleted_at !== null;
}

export const made = (outcome: Outcome) => (outcome.ok ? (outcome.data as { id: string }).id : null);
export const sorted = (ids: readonly string[]) => [...ids].sort();

beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`TASK-LINKS ${JSON.stringify(tally)}`);
  await h?.close();
});
