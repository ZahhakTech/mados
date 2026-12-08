// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, expect } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { key, type Step } from './attack-workflows.ts';

export const LONG = 8 * 60_000;
export const ROUNDS = 3;
export const TAG = newId().slice(-5).toLowerCase();
export const MINUTE = 60_000;

export const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

export let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`RACES ${JSON.stringify(tally)}`);
  await h?.close();
});

export const owner = (): Driver => rest(h, OWNER);
export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const internals = (since: number) =>
  h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${(e.error instanceof Error ? `${e.error.message} ${e.error.stack ?? ''}` : JSON.stringify(e.error)).slice(0, 600)}`);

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

export async function person(tags: readonly string[] = []): Promise<string> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const id = ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
  if (tags.length > 0) ok(await owner().call('records.tags.add', { recordId: id, tags: [...tags] }), `tagging ${firstName} ${tags.join(', ')}`);
  return id;
}

let pipeline: { id: string; stageId: string } | null = null;
let plans = 0;
export async function opportunity(contactId: string): Promise<string> {
  if (!pipeline) {
    const made = ok<{ id: string; stages: { id: string }[] }>(
      await owner().call('pipelines.create', { name: `Treatment plans ${TAG}`, stages: [{ name: 'Proposed', probability: 20 }, { name: 'Booked', probability: 80 }] }),
      'adding the treatment plans pipeline',
    );
    pipeline = { id: made.id, stageId: made.stages[0]?.id ?? '' };
  }
  return ok<{ id: string }>(await owner().call('opportunities.create', { name: `Implant plan ${++plans}`, pipelineId: pipeline.id, stageId: pipeline.stageId, contactId }), 'adding a treatment plan').id;
}

export async function preview(keep: string, merged: string, kind: 'contacts' | 'companies' = 'contacts'): Promise<string> {
  return ok<{ id: string }>(await owner().call(`${kind}.merge.preview`, { keepId: keep, mergeId: merged }), `previewing the ${kind} merge`).id;
}

export const resting = (days: number): Step => ({ id: key('wait'), kind: 'wait', for: { amount: days, unit: 'days' } });

let flows = 0;
export async function workflow(steps: Step[], triggers: Record<string, unknown>[] = [], settings: Record<string, unknown> = {}): Promise<string> {
  const linked = steps.map((s, i) => ({ ...s, next: steps[i + 1]?.id ?? null }));
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Recall ${TAG}-${++flows}`, type: 'marketing', from: { format: 1, triggers, steps: linked, settings } }), 'making a workflow');
  ok(await owner().call('workflows.publish', { id: made.id }), 'publishing it');
  return made.id;
}

export const byHand = () => workflow([resting(30)]);

export const enrol = (workflowId: string, recordIds: readonly string[], operationId?: string): Send => () =>
  owner().call('workflows.enrol', { workflowId, recordIds: [...recordIds] }, operationId === undefined ? {} : { operationId });

export type Send = () => Promise<Outcome>;
interface Call {
  what: string;
  send: Send;
  after: number;
}
export const call = (what: string, send: Send, after = 0): Call => ({ what, send, after });

export const engineDoes = (run: () => Promise<unknown>): Send => async () => {
  await run();
  return { ok: true, data: null, operation: null };
};

function saysWhy(what: string, outcome: Outcome): void {
  if (outcome.ok) return;
  const about = `${what} answered ${JSON.stringify(outcome.error)}`;
  expect(outcome.error.code, about).not.toBe('internal');
  expect(outcome.error.code, about).not.toBe('operation_in_progress');
  expect(String(outcome.error.message ?? '').trim(), about).not.toBe('');
  tally.refused[outcome.error.code] = (tally.refused[outcome.error.code] ?? 0) + 1;
}

export async function burst(what: string, calls: readonly Call[]): Promise<Outcome[]> {
  tally.calls += calls.length;
  const first = await Promise.all(calls.map((c) => (c.after > 0 ? pause(c.after).then(c.send) : c.send())));
  const out: Outcome[] = [];
  for (const [i, c] of calls.entries()) {
    let outcome = first[i] as Outcome;
    for (let tries = 0; code(outcome) === 'operation_in_progress' && tries < 3; tries++) {
      tally.gaveWay++;
      outcome = await c.send();
    }
    saysWhy(`${what}: ${c.what}`, outcome);
    out.push(outcome);
  }
  return out;
}

const OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 12],
  [12, 0],
  [0, 30],
  [30, 0],
];
export const offsets = (round: number): readonly [number, number] => OFFSETS[round % OFFSETS.length] ?? [0, 0];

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
}

async function waitingBehind(pid: number): Promise<number> {
  return Number(
    (
      await h.pools.admin.query<{ n: number }>(
        `WITH RECURSIVE behind(pid) AS (
           SELECT a.pid FROM pg_stat_activity a WHERE a.datname = current_database() AND $1::int = ANY (pg_blocking_pids(a.pid))
           UNION
           SELECT a.pid FROM pg_stat_activity a JOIN behind b ON b.pid = ANY (pg_blocking_pids(a.pid)) WHERE a.datname = current_database()
         ) SELECT count(*)::int AS n FROM behind`,
        [pid],
      )
    ).rows[0]?.n ?? 0,
  );
}

export async function holding<T>(recordId: string, inside: (queued: (n: number) => Promise<boolean>) => Promise<T>): Promise<T> {
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-workflows-enrol' });
  admin.on('error', () => undefined);
  await admin.connect();
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [recordId]);
    const pid = (await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
    return await inside(async (n) => {
      const until = Date.now() + 20_000;
      while (Date.now() < until) {
        if ((await waitingBehind(pid)) >= n) return true;
        await pause(20);
      }
      return false;
    });
  } finally {
    await admin.query('COMMIT').catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}

export async function queuedOn(recordId: string, first: Call, second: Call): Promise<Met> {
  const sent = await holding(recordId, async (queued) => {
    const one = first.send();
    const firstWaits = await queued(1);
    const two = second.send();
    return { one, two, queued: firstWaits && (await queued(2)) };
  });
  tally.calls += 2;
  const out = { first: await sent.one, second: await sent.two, queued: sent.queued };
  saysWhy(`queued first: ${first.what}`, out.first);
  saysWhy(`queued second: ${second.what}`, out.second);
  return out;
}

interface StoredEnrollment {
  id: string;
  record_id: string;
  status: string;
  end_reason: string | null;
}

export async function enrollmentsOn(workflowId: string, names: Readonly<Record<string, string>>): Promise<string[]> {
  const { rows } = await h.pools.admin.query<StoredEnrollment>(
    'SELECT id, record_id, status, end_reason FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = ANY ($2::uuid[]) AND NOT test AND deleted_at IS NULL ORDER BY started_at, id',
    [workflowId, Object.keys(names)],
  );
  return rows.map((r) => `${names[r.record_id] ?? r.record_id}:${r.status}${r.end_reason === null ? '' : `/${r.end_reason}`}`).sort();
}

export async function totals(workflowId: string): Promise<{ enrolled: number; active: number }> {
  const stats = ok<{ totals: { enrolled: number; active: number } }>(await owner().call('workflows.stats.get', { workflowId }), 'reading the stats');
  return { enrolled: stats.totals.enrolled, active: stats.totals.active };
}

export async function settled(): Promise<void> {
  await h.engine?.settle();
}

export type Gone = 'merged' | 'trashed' | 'erased';
export const GONE: readonly Gone[] = ['merged', 'trashed', 'erased'];

export async function goes(gone: Gone, who: string, keep: string): Promise<Send> {
  if (gone === 'merged') {
    const previewId = await preview(keep, who);
    return () => owner().call('contacts.merge.apply', { previewId });
  }
  if (gone === 'trashed') return () => owner().call('contacts.delete', { id: who });
  return () => owner().call('contacts.erase', { id: who });
}

export interface StepEnrollment {
  id: string;
  status: string;
  record: { id: string } | null;
  currentStepId: string | null;
  waitingOn: unknown;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}
export const read = async (id: string) => ok<StepEnrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');

export async function waitingAtFirst(workflowId: string, who: string): Promise<string> {
  const id = ok<{ enrollments: { id: string }[] }>(await enrol(workflowId, [who])(), 'enrolling').enrollments[0]?.id ?? '';
  for (let i = 0; i < 40 && (await read(id)).waitingOn === null; i++) {
    await settled();
    await pause(100);
  }
  return id;
}

export async function rested(id: string, last: string): Promise<StepEnrollment> {
  let e = await read(id);
  for (let i = 0; i < 60 && e.status === 'active' && e.currentStepId !== last; i++) {
    await settled();
    await pause(150);
    e = await read(id);
  }
  return e;
}

const soon = (): Step => ({ id: key('soon'), kind: 'wait', for: { amount: 5, unit: 'minutes' } });

export async function thenRests(step: Step): Promise<{ workflowId: string; stepId: string; last: string }> {
  const last = resting(30);
  const after: Step = { id: key('after'), kind: 'note', body: 'Recall visit due' };
  return { workflowId: await workflow([soon(), step, last, after]), stepId: step.id, last: last.id };
}

export const outcomesAt = (e: StepEnrollment, stepId: string) => e.log.filter((l) => l.stepId === stepId).map((l) => l.outcome);
