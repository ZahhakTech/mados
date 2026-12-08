// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { OWNER, code, contact, email, fresh, ok, openOf, opportunity, pipeline, rest, said, stage, userId, type OpportunityOut, type PipelineOut } from './attack-opportunities.ts';
import { b64, bootRecords, drain, dueNow } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  console.log(`RACES ${JSON.stringify(tally)}`);
  await h?.close();
});

const ADMIN = 'Acme Admin';
const LONG = 8 * 60_000;
const EVER = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' };
const M = 1_000_000;

const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

interface Call {
  who: string;
  tool: string;
  input: Record<string, unknown>;
  after: number;
}

const call = (who: string, tool: string, input: Record<string, unknown>, after = 0): Call => ({ who, tool, input, after });
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const as = (who: string): Driver => rest(h, who);
const owner = () => as(OWNER);

function saysWhy(what: string, c: Call, outcome: Outcome): void {
  if (outcome.ok) return;
  const about = `${what}: ${c.who}'s ${c.tool} ${JSON.stringify(c.input).slice(0, 200)} answered ${JSON.stringify(outcome.error)}`;
  expect(outcome.error.code, about).not.toBe('internal');
  expect(outcome.error.code, about).not.toBe('operation_in_progress');
  expect(String(outcome.error.message ?? '').trim(), about).not.toBe('');
  tally.refused[outcome.error.code] = (tally.refused[outcome.error.code] ?? 0) + 1;
}

async function burst(what: string, calls: readonly Call[]): Promise<Outcome[]> {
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

const codes = (outcomes: readonly Outcome[]) => outcomes.map(code);

async function deadlocks(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? 0);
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
  const out: Parked = { first: await one, second: await two, waited };
  saysWhy('parked', first, out.first);
  saysWhy('parked', second, out.second);
  return out;
}

const refusal = (outcome: Outcome) => (outcome.ok ? { code: 'ok' } : { code: outcome.error.code, message: outcome.error.message, fields: (outcome.error.fields ?? []).map((f) => f.path) });

async function pipelineTrashedAt(id: string): Promise<Date | null> {
  return (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM pipelines WHERE id = $1', [id])).rows[0]?.deleted_at ?? null;
}

interface Stored {
  id: string;
  version: number;
  deleted_at: Date | null;
  pipeline_id: string;
  stage_id: string;
  stage_entered_at: Date;
  stage_history: { stageId: string; enteredAt: string }[];
  status: string;
  lost_reason: string | null;
  amount: string;
  currency: string;
  contact_id: string | null;
  closed_on: string | null;
  status_changed_at: Date;
  owner_id: string | null;
}

async function storedRows(ids: readonly string[]): Promise<Map<string, Stored>> {
  const { rows } = await h.pools.admin.query<Stored>(
    `SELECT o.id, r.version::int AS version, r.deleted_at, o.pipeline_id, o.stage_id, o.stage_entered_at, o.stage_history, o.status, o.lost_reason,
            o.amount_micros::text AS amount, o.currency, o.contact_id, to_char(o.closed_on, 'YYYY-MM-DD') AS closed_on, o.status_changed_at, s.owner_id
       FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
       LEFT JOIN record_state s ON s.sub_account_id = o.sub_account_id AND s.record_id = o.id
      WHERE o.id = ANY ($1::uuid[])`,
    [[...ids]],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

async function stored(id: string): Promise<Stored> {
  const row = (await storedRows([id])).get(id);
  if (!row) throw new Error(`no Opportunity ${id}`);
  return row;
}

interface Line {
  record_id: string;
  entry_id: string;
  action: string;
  at: Date;
  version_before: number | null;
  version_after: number;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

async function linesOf(ids: readonly string[]): Promise<Map<string, Line[]>> {
  const { rows } = await h.pools.admin.query<Line>(
    `SELECT l.record_id, l.entry_id, e.action, e.at, l.version_before::int AS version_before, l.version_after::int AS version_after, l.before, l.after
       FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
      WHERE l.record_id = ANY ($1::uuid[]) ORDER BY l.record_id, l.version_after, e.at, l.line`,
    [[...ids]],
  );
  const out = new Map<string, Line[]>();
  for (const row of rows) out.set(row.record_id, [...(out.get(row.record_id) ?? []), row]);
  return out;
}

function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canon(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const SECOND = 1000;

async function audit(ids: readonly string[]): Promise<string[]> {
  const problems: string[] = [];
  if (ids.length === 0) return problems;
  const rows = await storedRows(ids);
  const lines = await linesOf(ids);
  for (const id of ids) {
    const row = rows.get(id);
    const own = lines.get(id) ?? [];
    if (!row) {
      problems.push(`${id}: no stored Opportunity`);
      continue;
    }
    let state: Record<string, unknown> = {};
    let previous: Line | undefined;
    let statusLine: Line | undefined;
    const perEntry = new Map<string, number>();
    for (const line of own) {
      perEntry.set(line.entry_id, (perEntry.get(line.entry_id) ?? 0) + 1);
      if (previous === undefined) {
        if (line.version_before !== null) problems.push(`${id}: its first line (${line.action}) starts at version ${line.version_before}, not at its add`);
      } else if (line.version_before !== previous.version_after) {
        problems.push(`${id}: ${line.action} went from version ${String(line.version_before)} to ${line.version_after}, after ${previous.action} left version ${previous.version_after}`);
      }
      if (line.version_before !== null && line.version_after !== line.version_before + 1) problems.push(`${id}: ${line.action} took the version from ${line.version_before} to ${line.version_after}`);
      for (const [key, value] of Object.entries(line.before ?? {})) {
        if (key in state && canon(state[key]) !== canon(value)) {
          problems.push(`${id}: ${line.action} (to version ${line.version_after}) changed it from ${key}=${canon(value)}, but the change before it (${previous?.action ?? 'none'}) left ${key}=${canon(state[key])}`);
        }
      }
      const was = line.before?.['status'];
      const now = line.after?.['status'];
      if (line.before === null || (was !== undefined && now !== undefined && was !== now)) statusLine = line;
      state = { ...state, ...(line.after ?? {}) };
      previous = line;
    }
    for (const [entry, n] of perEntry) if (n !== 1) problems.push(`${id}: the entry ${entry} has ${n} lines about it`);
    if (previous === undefined) {
      problems.push(`${id}: no Activity log line`);
      continue;
    }
    if (previous.version_after !== row.version) problems.push(`${id}: stored at version ${row.version}, its last line (${previous.action}) left version ${previous.version_after}`);
    const expected: [string, unknown, unknown][] = [
      ['status', state['status'], row.status],
      ['stageId', state['stageId'], row.stage_id],
      ['pipelineId', state['pipelineId'], row.pipeline_id],
      ['amountMicros', state['amountMicros'], Number(row.amount)],
      ['contactId', state['contactId'], row.contact_id],
      ['lostReason', state['lostReason'], row.lost_reason],
      ['closedOn', state['closedOn'], row.closed_on],
      ['ownerId', state['ownerId'], row.owner_id],
      ['in the trash', (state['deletedAt'] ?? null) !== null, row.deleted_at !== null],
      ['stageHistory', state['stageHistory'], row.stage_history],
    ];
    for (const [key, logged, kept] of expected) {
      if (canon(logged) !== canon(kept)) problems.push(`${id}: stored ${key}=${canon(kept)}, its last line (${previous.action}, version ${previous.version_after}) says ${canon(logged)}`);
    }
    const last = row.stage_history.at(-1);
    if (!last || last.stageId !== row.stage_id) problems.push(`${id}: its stage history ends in ${last?.stageId ?? 'nothing'}, it is stored in ${row.stage_id}`);
    else if (new Date(last.enteredAt).getTime() !== row.stage_entered_at.getTime()) problems.push(`${id}: its stage history ends at ${last.enteredAt}, it entered its stage at ${row.stage_entered_at.toISOString()}`);
    if (statusLine !== undefined) {
      const first = row.stage_history[0];
      const added = statusLine.before === null && first !== undefined;
      const want = added ? new Date(first.enteredAt).getTime() : statusLine.at.getTime();
      const off = Math.abs(row.status_changed_at.getTime() - want);
      if (off > (added ? 0 : 15 * SECOND)) {
        problems.push(`${id}: status_changed_at is ${row.status_changed_at.toISOString()}, its status last changed with ${statusLine.action} at ${new Date(want).toISOString()}`);
      }
    }
  }
  return problems;
}

async function twoOpen(pipelineIds: readonly string[]): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ contact_id: string; pipeline_id: string; n: number }>(
    `SELECT o.contact_id, o.pipeline_id, count(*)::int AS n FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
      WHERE o.pipeline_id = ANY ($1::uuid[]) AND o.status = 'open' AND r.deleted_at IS NULL AND o.contact_id IS NOT NULL
      GROUP BY o.contact_id, o.pipeline_id HAVING count(*) > 1`,
    [[...pipelineIds]],
  );
  return rows.map((r) => `the Contact ${r.contact_id} has ${r.n} open Opportunities in ${r.pipeline_id}`);
}

async function stranded(pipelineIds: readonly string[]): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string; name: string; why: string }>(
    `SELECT o.id, o.name, CASE WHEN p.deleted_at IS NOT NULL THEN 'live in a pipeline in the trash' ELSE 'live in a stage its pipeline does not have' END AS why
       FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
       JOIN pipelines p ON p.sub_account_id = o.sub_account_id AND p.id = o.pipeline_id
      WHERE o.pipeline_id = ANY ($1::uuid[]) AND r.deleted_at IS NULL
        AND (p.deleted_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.stages) s WHERE s ->> 'id' = o.stage_id::text))
      ORDER BY o.id`,
    [[...pipelineIds]],
  );
  return rows.map((r) => `"${r.name}" (${r.id}) is ${r.why}`);
}

async function idsIn(pipelineId: string): Promise<string[]> {
  return (await h.pools.admin.query<{ id: string }>('SELECT id FROM opportunities WHERE pipeline_id = $1 ORDER BY id', [pipelineId])).rows.map((r) => r.id);
}

async function idsOfContact(contactId: string): Promise<string[]> {
  return (await h.pools.admin.query<{ id: string }>('SELECT id FROM opportunities WHERE contact_id = $1 ORDER BY id', [contactId])).rows.map((r) => r.id);
}

interface Board {
  opportunities: OpportunityOut[];
  count: number;
  cursor: string | null;
  stages: { stageId: string; count: number; total: { amountMicros: number; currency: string } }[];
}

const boardOf = async (pipelineId: string, d: Driver = owner()) => ok<Board>(await d.call('opportunities.list', { pipelineId, limit: 500 }), 'reading the board');

function boardProblems(board: Board): string[] {
  const problems: string[] = [];
  if (board.cursor !== null) problems.push('the board has more than one page');
  for (const s of board.stages) {
    const cards = board.opportunities.filter((o) => o.stageId === s.stageId);
    const sum = cards.reduce((n, o) => n + BigInt(o.value.amountMicros), 0n);
    if (s.count !== cards.length) problems.push(`the stage ${s.stageId} counts ${s.count}, the board lists ${cards.length} there`);
    if (BigInt(s.total.amountMicros) !== sum) problems.push(`the stage ${s.stageId} totals ${s.total.amountMicros}, its cards add up to ${sum}`);
    for (const o of cards) if (o.value.currency !== s.total.currency) problems.push(`"${o.name}" is in ${o.value.currency}, its stage's total in ${s.total.currency}`);
  }
  const counted = board.stages.reduce((n, s) => n + s.count, 0);
  if (counted !== board.opportunities.length) problems.push(`the stages count ${counted}, the board lists ${board.opportunities.length}`);
  if (board.count !== board.opportunities.length) problems.push(`the board counts ${board.count} and lists ${board.opportunities.length}`);
  return problems;
}

async function boardCheck(pipelineId: string): Promise<string[]> {
  const board = await boardOf(pipelineId);
  const problems = boardProblems(board);
  const live = await h.pools.admin.query<{ n: number; sum: string }>(
    `SELECT count(*)::int AS n, coalesce(sum(o.amount_micros), 0)::text AS sum FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
      WHERE o.pipeline_id = $1 AND r.deleted_at IS NULL`,
    [pipelineId],
  );
  const total = board.stages.reduce((n, s) => n + BigInt(s.total.amountMicros), 0n);
  if (live.rows[0]?.n !== board.opportunities.length) problems.push(`the pipeline holds ${String(live.rows[0]?.n)} live Opportunities, the board lists ${board.opportunities.length}`);
  if (BigInt(live.rows[0]?.sum ?? '0') !== total) problems.push(`the pipeline's live Opportunities add up to ${String(live.rows[0]?.sum)}, its stages total ${total}`);
  return problems;
}

interface UndoOut {
  entryId: string;
  undoOf: string;
  conflicts: { recordId: string; reason: string }[];
}

async function entryAbout(action: string, recordId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE e.action = $1 AND l.record_id = $2 ORDER BY l.version_after DESC LIMIT 1`,
    [action, recordId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry about ${recordId}`);
  return id;
}

async function undoneBy(entryId: string): Promise<string[]> {
  return (await h.pools.admin.query<{ id: string }>('SELECT id FROM activity_log WHERE undo_of = $1 ORDER BY id', [entryId])).rows.map((r) => r.id);
}

async function beforeOf(entryId: string): Promise<Map<string, { before: Record<string, unknown> | null; versionAfter: number }>> {
  const { rows } = await h.pools.admin.query<{ record_id: string; before: Record<string, unknown> | null; version_after: number }>(
    `SELECT record_id, before, version_after::int AS version_after FROM activity_log_lines WHERE entry_id = $1 AND record_kind = 'opportunity'`,
    [entryId],
  );
  return new Map(rows.map((r) => [r.record_id, { before: r.before, versionAfter: r.version_after }]));
}

function differsFrom(row: Stored, snapshot: Record<string, unknown>): string[] {
  const kept: Record<string, unknown> = {
    status: row.status,
    stageId: row.stage_id,
    pipelineId: row.pipeline_id,
    amountMicros: Number(row.amount),
    currency: row.currency,
    contactId: row.contact_id,
    lostReason: row.lost_reason,
    closedOn: row.closed_on,
    ownerId: row.owner_id,
    stageHistory: row.stage_history,
    stageEnteredAt: row.stage_entered_at.toISOString(),
  };
  const out: string[] = [];
  for (const [key, value] of Object.entries(kept)) {
    if (!(key in snapshot)) continue;
    const want = key === 'stageEnteredAt' ? new Date(String(snapshot[key])).toISOString() : snapshot[key];
    if (canon(want) !== canon(value)) out.push(`${key} is ${canon(value)}, was ${canon(want)}`);
  }
  if ('deletedAt' in snapshot && (snapshot['deletedAt'] !== null) !== (row.deleted_at !== null)) out.push(`in the trash: ${String(row.deleted_at !== null)}, was ${String(snapshot['deletedAt'] !== null)}`);
  return out;
}

async function undoExactly(entryId: string, d: Driver = owner()): Promise<string[]> {
  const was = await beforeOf(entryId);
  const undone = ok<UndoOut>(await d.call('activity-log.undo', { entryId }), `undoing ${entryId}`);
  const problems = undone.conflicts.map((c) => `${c.recordId} was left as a conflict: ${c.reason}`);
  const rows = await storedRows([...was.keys()]);
  for (const [id, line] of was) {
    const row = rows.get(id);
    if (!row || line.before === null) continue;
    for (const d2 of differsFrom(row, line.before)) problems.push(`${id}: after the undo ${d2}`);
    if (row.version !== line.versionAfter + 1) problems.push(`${id}: the undo took version ${line.versionAfter} to ${row.version}`);
  }
  return problems;
}

interface JobOut {
  id: string;
  status: string;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  notStarted: number;
  results?: { recordId: string; outcome: string; reason: string | null }[];
}

const jobOf = async (id: string) => ok<JobOut>(await owner().call('opportunities.bulk.get', { id, results: true }), 'reading the bulk job');

async function jobProblems(job: JobOut, tool: string, ids: readonly string[]): Promise<string[]> {
  const problems: string[] = [];
  if (job.done + job.skipped + job.failed + job.notStarted !== job.total) problems.push(`the job counts ${job.done} done, ${job.skipped} skipped, ${job.failed} failed and ${job.notStarted} not started of ${job.total}`);
  const results = new Map((job.results ?? []).map((r) => [r.recordId, r]));
  const lines = await linesOf(ids);
  for (const id of ids) {
    const result = results.get(id);
    const logged = (lines.get(id) ?? []).filter((l) => l.action === tool).length;
    if (!result) problems.push(`${id}: the job reports nothing about it`);
    else if (logged !== (result.outcome === 'done' ? 1 : 0)) problems.push(`${id}: the job reports it ${result.outcome} (${String(result.reason)}), and wrote ${logged} lines about it`);
    else if ((result.outcome === 'failed' || result.outcome === 'conflict') && !result.reason) problems.push(`${id}: the job failed it without saying why`);
  }
  return problems;
}

async function deals(p: PipelineOut, n: number, input: (i: number) => Record<string, unknown> = () => ({})): Promise<OpportunityOut[]> {
  const out: OpportunityOut[] = [];
  for (let i = 0; i < n; i++) out.push(await opportunity(h, p, { value: { amountMicros: (i + 1) * M }, ...input(i) }));
  return out;
}

const keepStages = (p: PipelineOut, ...names: string[]) => names.map((name) => ({ id: stage(p, name), name }));

describe('one Opportunity changed by two Users at once', () => {
  it('two moves to different stages both land, in turn: two versions, two lines, a history that ends where it is', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    for (let round = 0; round < 8; round++) {
      const deal = await opportunity(h, p, { value: { amountMicros: 3 * M } });
      ids.push(deal.id);
      const out = await burst('two moves', [
        call('Kim', 'opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }),
        call('Sam', 'opportunities.move', { id: deal.id, stageId: stage(p, 'Won') }),
      ]);
      expect(codes(out)).toEqual(['ok', 'ok']);
      const row = await stored(deal.id);
      expect(row.version).toBe(3);
      expect(row.stage_history).toHaveLength(3);
      expect([stage(p, 'Proposal'), stage(p, 'Won')]).toContain(row.stage_id);
    }
    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('two moves from the version both saw: exactly one lands, the other is told what it is now', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    for (let round = 0; round < 8; round++) {
      const deal = await opportunity(h, p);
      ids.push(deal.id);
      const out = await burst('two moves from one version', [
        call('Kim', 'opportunities.move', { id: deal.id, version: deal.version, stageId: stage(p, 'Proposal') }),
        call(ADMIN, 'opportunities.move', { id: deal.id, version: deal.version, stageId: stage(p, 'Won') }),
      ]);
      expect(codes(out).sort()).toEqual(['invalid_input', 'ok']);
      const lost = out.find((o) => !o.ok);
      expect(said(lost as Outcome)).toContain('changed since version');
      const won = out.find((o) => o.ok) as Outcome & { ok: true };
      const row = await stored(deal.id);
      expect(row.version).toBe(2);
      expect(row.stage_id).toBe((won.data as OpportunityOut).stageId);
    }
    expect(await audit(ids)).toEqual([]);
  }, LONG);

  it('a move against marking it won: both land, it is won in the stage it was moved to', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    for (let round = 0; round < 8; round++) {
      const deal = await opportunity(h, p, { value: { amountMicros: 4 * M } });
      ids.push(deal.id);
      const out = await burst('move against won', [
        call('Kim', 'opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }),
        call('Sam', 'opportunities.status.set', { id: deal.id, status: 'won' }),
      ]);
      expect(codes(out)).toEqual(['ok', 'ok']);
      const row = await stored(deal.id);
      expect([row.version, row.status, row.stage_id, row.closed_on !== null]).toEqual([3, 'won', stage(p, 'Proposal'), true]);
    }
    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('a move against a delete: it ends in the trash, the move landed first or found nothing, and undoing the delete puts it back exactly', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    const seen = { moved: 0, missed: 0 };
    for (let round = 0; round < 8; round++) {
      const deal = await opportunity(h, p, { value: { amountMicros: 2 * M } });
      ids.push(deal.id);
      const [moved, deleted] = await burst('move against delete', [
        call('Kim', 'opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }),
        call('Sam', 'opportunities.delete', { id: deal.id }),
      ]);
      expect(code(deleted as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(moved as Outcome));
      if (moved?.ok) seen.moved++;
      else seen.missed++;
      const row = await stored(deal.id);
      expect([row.version, row.deleted_at !== null, row.stage_id]).toEqual(moved?.ok ? [3, true, stage(p, 'Proposal')] : [2, true, stage(p, 'New')]);
      expect(await undoExactly(await entryAbout('opportunities.delete', deal.id))).toEqual([]);
      expect((await stored(deal.id)).deleted_at).toBeNull();
    }
    tally.natural['move against delete'] = JSON.stringify(seen);
    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);
});

describe('one open Opportunity per Contact in a pipeline, under calls at once', () => {
  it('add, upsert, reopen and a move from another pipeline for one Contact at once leave exactly one open', async () => {
    const p = await pipeline(h);
    const other = await pipeline(h);
    const ids: string[] = [];
    for (let round = 0; round < 6; round++) {
      const c = await contact(h);
      const lost = await opportunity(h, p, { contactId: c.id, value: { amountMicros: M } });
      ok(await owner().call('opportunities.status.set', { id: lost.id, status: 'lost', lostReason: 'Price' }), 'losing the first');
      const elsewhere = await opportunity(h, other, { contactId: c.id, value: { amountMicros: 2 * M } });
      const add = { pipelineId: p.id, stageId: stage(p, 'New'), contactId: c.id };
      const out = await burst('the one-open race', [
        call('Kim', 'opportunities.create', { ...add, name: 'Add by Kim' }),
        call('Sam', 'opportunities.upsert', { pipelineId: p.id, contactId: c.id, name: 'Form by Sam', value: { amountMicros: 5 * M } }),
        call(OWNER, 'opportunities.status.set', { id: lost.id, status: 'open' }),
        call(ADMIN, 'opportunities.move', { id: elsewhere.id, pipelineId: p.id, stageId: stage(p, 'Proposal') }),
        call('Kim', 'opportunities.upsert', { pipelineId: p.id, contactId: c.id, name: 'Form by Kim' }),
        call('Sam', 'opportunities.create', { ...add, name: 'Add by Sam' }),
      ]);
      expect([code(out[1] as Outcome), code(out[4] as Outcome)]).toEqual(['ok', 'ok']);
      for (const i of [0, 2, 3, 5]) {
        const o = out[i] as Outcome;
        if (!o.ok) expect(said(o)).toContain('already has');
      }
      expect(await openOf(h, c.id, p.id)).toHaveLength(1);
      ids.push(...(await idsOfContact(c.id)));
    }
    expect(await twoOpen([p.id, other.id])).toEqual([]);
    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('restoring an open one from the trash, undoing a win and adding one, all at once, leave exactly one open', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    for (let round = 0; round < 6; round++) {
      const c = await contact(h);
      const trashed = await opportunity(h, p, { contactId: c.id });
      ok(await owner().call('opportunities.delete', { id: trashed.id }), 'deleting the first');
      const won = await opportunity(h, p, { contactId: c.id });
      ok(await owner().call('opportunities.status.set', { id: won.id, status: 'won' }), 'winning the second');
      const win = await entryAbout('opportunities.status.set', won.id);
      const out = await burst('restore, undo and add', [
        call('Kim', 'opportunities.restore', { id: trashed.id }),
        call(OWNER, 'activity-log.undo', { entryId: win }),
        call('Sam', 'opportunities.create', { name: 'Add by Sam', pipelineId: p.id, stageId: stage(p, 'New'), contactId: c.id }),
      ]);
      expect(codes(out).filter((x) => x === 'ok')).toHaveLength(1);
      expect(await openOf(h, c.id, p.id)).toHaveLength(1);
      ids.push(...(await idsOfContact(c.id)));
    }
    expect(await twoOpen([p.id])).toEqual([]);
    expect(await audit(ids)).toEqual([]);
  }, LONG);

  it("an upsert against a move of the Contact's open Opportunity to another pipeline (the move takes the Opportunity then the Contact, the upsert the Contact then the Opportunity): both land", async () => {
    const p = await pipeline(h);
    const other = await pipeline(h);
    const ids: string[] = [];
    const seen = { updated: 0, created: 0 };
    const before = await deadlocks();
    for (let round = 0; round < 9; round++) {
      const c = await contact(h);
      const deal = await opportunity(h, p, { contactId: c.id, value: { amountMicros: M } });
      const [moved, upserted] = await burst('upsert against a move out', [
        call('Kim', 'opportunities.move', { id: deal.id, pipelineId: other.id, stageId: stage(other, 'Proposal') }, round % 3 === 2 ? 10 : 0),
        call('Sam', 'opportunities.upsert', { pipelineId: p.id, contactId: c.id, name: 'Form by Sam', value: { amountMicros: 5 * M } }, round % 3 === 1 ? 10 : 0),
      ]);
      expect(codes([moved as Outcome, upserted as Outcome])).toEqual(['ok', 'ok']);
      const result = (upserted as Outcome & { ok: true }).data as { result: string; opportunity: OpportunityOut };
      const row = await stored(deal.id);
      const open = await openOf(h, c.id, p.id);
      if (result.result === 'updated') {
        seen.updated++;
        expect([result.opportunity.id, row.pipeline_id, row.amount, row.version, open]).toEqual([deal.id, other.id, String(5 * M), 3, []]);
      } else {
        seen.created++;
        expect([row.pipeline_id, row.amount, row.version, open]).toEqual([other.id, String(M), 2, [result.opportunity.id]]);
      }
      ids.push(...(await idsOfContact(c.id)));
    }
    tally.natural['upsert against a move out'] = JSON.stringify({ ...seen, deadlocksBroken: (await deadlocks()) - before });
    expect(await twoOpen([p.id, other.id])).toEqual([]);
    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
    expect(await boardCheck(other.id)).toEqual([]);
  }, LONG);
});

describe('a bulk job over Opportunities single edits are changing', () => {
  const kim = () => userId(h, 'Kim');
  const sam = () => userId(h, 'Sam');

  const order: Record<string, { jobLast: number; singleLast: number; jobSkipped: number }> = {};

  async function against(tool: string, p: PipelineOut, action: Record<string, unknown>, single: (deal: OpportunityOut, i: number) => Call): Promise<{ job: JobOut; ids: string[]; singles: Outcome[] }> {
    const made = await deals(p, 8);
    const ids = made.map((d) => d.id);
    const start = call(OWNER, tool, { ...(tool === 'records.bulk.start' ? { kind: 'opportunity' } : {}), selection: { ids }, action });
    const [started, ...singles] = await burst(`${tool} ${JSON.stringify(action)} against single edits`, [start, ...made.map((deal, i) => ({ ...single(deal, i), after: i * 12 }))]);
    const id = ok<{ id: string }>(started as Outcome, 'starting the bulk job').id;
    await drain(h, 60_000);
    const seen = (order[`${tool} ${String(action['field'])}`] ??= { jobLast: 0, singleLast: 0, jobSkipped: 0 });
    for (const lines of (await linesOf(ids)).values()) {
      const byJob = lines.find((l) => l.action === tool);
      if (!byJob) seen.jobSkipped++;
      else if (lines.at(-1) === byJob) seen.jobLast++;
      else seen.singleLast++;
    }
    tally.natural['bulk job against single edits, which landed last'] = JSON.stringify(order);
    return { job: await jobOf(id), ids, singles };
  }

  it('a stage move (records.bulk.start) against single moves and wins: every Record ends where its last change put it', async () => {
    const p = await pipeline(h);
    for (let round = 0; round < 3; round++) {
      const { job, ids, singles } = await against('records.bulk.start', p, { type: 'update', field: 'stageId', value: stage(p, 'Proposal') }, (deal, i) =>
        i % 2 === 0 ? call('Kim', 'opportunities.move', { id: deal.id, stageId: stage(p, 'Won') }) : call('Sam', 'opportunities.status.set', { id: deal.id, status: 'won' }),
      );
      expect(codes(singles)).toEqual(ids.map(() => 'ok'));
      expect([job.status, job.notStarted]).toEqual(['finished', 0]);
      expect(await jobProblems(job, 'records.bulk.start', ids)).toEqual([]);
      expect(await audit(ids)).toEqual([]);
    }
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('lost with a reason (opportunities.bulk.start) against single wins and moves', async () => {
    const p = await pipeline(h);
    for (let round = 0; round < 3; round++) {
      const { job, ids, singles } = await against('opportunities.bulk.start', p, { type: 'update', field: 'status', value: { status: 'lost', lostReason: 'Price' } }, (deal, i) =>
        i % 2 === 0 ? call('Kim', 'opportunities.status.set', { id: deal.id, status: 'won' }) : call('Sam', 'opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }),
      );
      expect(codes(singles)).toEqual(ids.map(() => 'ok'));
      expect([job.status, job.notStarted]).toEqual(['finished', 0]);
      expect(await jobProblems(job, 'opportunities.bulk.start', ids)).toEqual([]);
      expect(await audit(ids)).toEqual([]);
      const rows = await storedRows(ids);
      for (const id of ids) expect(['won', 'lost']).toContain(rows.get(id)?.status);
      for (const row of rows.values()) if (row.status === 'lost') expect(row.lost_reason).toBe('Price');
    }
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('a value (opportunities.bulk.start) against single value edits: each ends with one of the two values, never a mix', async () => {
    const p = await pipeline(h);
    for (let round = 0; round < 3; round++) {
      const { job, ids, singles } = await against('opportunities.bulk.start', p, { type: 'update', field: 'value', value: { amountMicros: 77 * M } }, (deal, i) =>
        call(i % 2 === 0 ? 'Kim' : 'Sam', 'opportunities.update', { id: deal.id, value: { amountMicros: (100 + i) * M } }),
      );
      expect(codes(singles)).toEqual(ids.map(() => 'ok'));
      expect([job.status, job.notStarted]).toEqual(['finished', 0]);
      expect(await jobProblems(job, 'opportunities.bulk.start', ids)).toEqual([]);
      expect(await audit(ids)).toEqual([]);
      const rows = await storedRows(ids);
      for (const [i, id] of ids.entries()) expect([String(77 * M), String((100 + i) * M)]).toContain(rows.get(id)?.amount);
    }
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('an owner (records.bulk.start) against single owner edits and deletes', async () => {
    const p = await pipeline(h);
    for (let round = 0; round < 3; round++) {
      const { job, ids, singles } = await against('records.bulk.start', p, { type: 'update', field: 'ownerId', value: kim() }, (deal, i) =>
        i % 4 === 3 ? call(ADMIN, 'opportunities.delete', { id: deal.id }) : call('Sam', 'opportunities.update', { id: deal.id, ownerId: sam() }),
      );
      expect(codes(singles)).toEqual(ids.map(() => 'ok'));
      expect([job.status, job.notStarted]).toEqual(['finished', 0]);
      expect(await jobProblems(job, 'records.bulk.start', ids)).toEqual([]);
      expect(await audit(ids)).toEqual([]);
      const rows = await storedRows(ids);
      for (const [i, id] of ids.entries()) if (i % 4 !== 3) expect([kim(), sam()]).toContain(rows.get(id)?.owner_id);
    }
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('cancelled midway, between batches and against a batch falling due: what it reached is changed once, the rest untouched and listed as not started', async () => {
    const p = await pipeline(h);
    const reached: number[] = [];
    for (let round = 0; round < 4; round++) {
      const made = await deals(p, 9);
      const ids = made.map((d) => d.id);
      const started = ok<{ id: string }>(
        await owner().call('opportunities.bulk.start', { selection: { ids }, action: { type: 'update', field: 'stageId', value: stage(p, 'Proposal') }, batch: { size: 3, everyMinutes: 60 } }),
        'starting a job in batches',
      );
      await drain(h, 60_000);
      expect((await jobOf(started.id)).done).toBe(3);
      const calls = [
        call(OWNER, 'opportunities.bulk.cancel', { id: started.id }),
        call('Kim', 'opportunities.move', { id: ids[4] ?? '', stageId: stage(p, 'Won') }),
        call('Sam', 'opportunities.update', { id: ids[7] ?? '', value: { amountMicros: 50 * M } }),
        call(ADMIN, 'opportunities.status.set', { id: ids[8] ?? '', status: 'won' }),
      ];
      if (round % 2 === 0) await dueNow(h, started.id);
      const [out] = await Promise.all([burst('cancel against a batch', calls), round % 2 === 0 ? Promise.resolve() : dueNow(h, started.id)]);
      expect(codes(out)).toEqual(['ok', 'ok', 'ok', 'ok']);
      await drain(h, 60_000);
      const job = await jobOf(started.id);
      reached.push(job.done);
      expect(job.status).toBe('cancelled');
      expect([3, 6]).toContain(job.done + job.skipped);
      expect(job.notStarted).toBe(9 - job.done - job.skipped - job.failed);
      expect(await jobProblems(job, 'opportunities.bulk.start', ids)).toEqual([]);
      expect(await audit(ids)).toEqual([]);
      await dueNow(h, started.id);
      await drain(h, 60_000);
      expect((await jobOf(started.id)).done).toBe(job.done);
      const rows = await storedRows(ids);
      const results = new Map((job.results ?? []).map((r) => [r.recordId, r.outcome]));
      for (const id of [ids[5] ?? '', ids[6] ?? '']) if (results.get(id) === 'not-started') expect([rows.get(id)?.version, rows.get(id)?.stage_id]).toEqual([1, stage(p, 'New')]);
    }
    tally.natural['cancel against a batch: Records the job reached'] = JSON.stringify(reached);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it("a bulk move to another pipeline against upserts for the same Contacts (the job takes the Opportunities then each Contact, an upsert its Contact then the Opportunity): the job ends, every upsert lands, one open each", async () => {
    const p = await pipeline(h);
    const other = await pipeline(h);
    const before = await deadlocks();
    const errorsBefore = h.unexpectedErrors.length;
    for (let round = 0; round < 4; round++) {
      const contacts: { id: string }[] = [];
      for (let i = 0; i < 6; i++) contacts.push(await contact(h));
      const made: OpportunityOut[] = [];
      for (const [i, c] of contacts.entries()) made.push(await opportunity(h, p, { contactId: c.id, value: { amountMicros: (i + 1) * M } }));
      const ids = made.map((d) => d.id);
      const [started, ...upserts] = await burst('bulk move out against upserts', [
        call(OWNER, 'opportunities.bulk.start', { selection: { ids }, action: { type: 'update', field: 'stageId', value: stage(other, 'Proposal') } }),
        ...contacts.map((c, i) => call(i % 2 === 0 ? 'Kim' : 'Sam', 'opportunities.upsert', { pipelineId: p.id, contactId: c.id, name: 'Form', value: { amountMicros: 9 * M } }, 20 + i * 15)),
      ]);
      expect(codes(upserts)).toEqual(contacts.map(() => 'ok'));
      await drain(h, 60_000);
      const job = await jobOf(ok<{ id: string }>(started as Outcome, 'starting the bulk job').id);
      expect([job.status, job.done, job.notStarted]).toEqual(['finished', 6, 0]);
      expect(await jobProblems(job, 'opportunities.bulk.start', ids)).toEqual([]);
      const rows = await storedRows(ids);
      for (const id of ids) expect(rows.get(id)?.pipeline_id).toBe(other.id);
      const all: string[] = [];
      for (const c of contacts) {
        all.push(...(await idsOfContact(c.id)));
        expect((await openOf(h, c.id, p.id)).length).toBeLessThanOrEqual(1);
        expect(await openOf(h, c.id, other.id)).toHaveLength(1);
      }
      expect(await audit(all)).toEqual([]);
    }
    tally.natural['bulk move out against upserts'] = JSON.stringify({ deadlocksBroken: (await deadlocks()) - before, runnerErrors: h.unexpectedErrors.slice(errorsBefore).map((e) => e.tool) });
    expect(await twoOpen([p.id, other.id])).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
    expect(await boardCheck(other.id)).toEqual([]);
  }, LONG);
});

describe('undo against changes at the same moment', () => {
  it('undo of a move while the same Opportunity is edited: the undo lands whole or not at all, the edit always', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    const seen = { undone: 0, refused: 0 };
    for (let round = 0; round < 10; round++) {
      const deal = await opportunity(h, p, { value: { amountMicros: M } });
      ids.push(deal.id);
      ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }), 'moving');
      const entry = await entryAbout('opportunities.move', deal.id);
      const [undone, edited] = await burst('undo against an edit', [
        call(OWNER, 'activity-log.undo', { entryId: entry }),
        call('Kim', 'opportunities.update', { id: deal.id, value: { amountMicros: 9 * M } }, round * 7),
      ]);
      expect(code(edited as Outcome)).toBe('ok');
      const row = await stored(deal.id);
      expect(row.amount).toBe(String(9 * M));
      const landed = undone?.ok === true && (undone.data as UndoOut).conflicts.length === 0;
      if (landed) seen.undone++;
      else seen.refused++;
      expect([row.stage_id, row.version, (await undoneBy(entry)).length]).toEqual(landed ? [stage(p, 'New'), 4, 1] : [stage(p, 'Proposal'), 3, 0]);
      if (!landed) expect(said(undone as Outcome)).toMatch(/since|edited|changed/i);
    }
    tally.natural['undo against an edit'] = JSON.stringify(seen);
    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('the same entry undone by three Users at once is undone once: one undo entry, one version, put back exactly, each answered with that undo', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    for (let round = 0; round < 10; round++) {
      const deal = await opportunity(h, p, { value: { amountMicros: 6 * M } });
      ids.push(deal.id);
      const change =
        round % 3 === 0
          ? call(OWNER, 'opportunities.status.set', { id: deal.id, status: 'lost', lostReason: 'Price' })
          : round % 3 === 1
            ? call(OWNER, 'opportunities.move', { id: deal.id, stageId: stage(p, 'Won') })
            : call(OWNER, 'opportunities.delete', { id: deal.id });
      ok(await owner().call(change.tool, change.input), 'the change');
      const entry = await entryAbout(change.tool, deal.id);
      const was = (await beforeOf(entry)).get(deal.id);
      const out = await burst('three undos of one entry', [call(OWNER, 'activity-log.undo', { entryId: entry }), call(ADMIN, 'activity-log.undo', { entryId: entry }), call('Kim', 'activity-log.undo', { entryId: entry })]);
      expect(codes(out)).toEqual(['ok', 'ok', 'ok']);
      const undos = await undoneBy(entry);
      expect(undos).toHaveLength(1);
      expect(out.map((o) => (o.ok ? (o.data as UndoOut).entryId : ''))).toEqual([undos[0], undos[0], undos[0]]);
      const row = await stored(deal.id);
      expect(row.version).toBe(3);
      expect(differsFrom(row, was?.before ?? {})).toEqual([]);
    }
    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it('undo of a bulk job while a second bulk job runs over overlapping Records: each Record is put back or left as a conflict, never half', async () => {
    const p = await pipeline(h);
    const seen: string[] = [];
    for (let round = 0; round < 4; round++) {
      const made = await deals(p, 12);
      const ids = made.map((d) => d.id);
      const first = ok<{ id: string }>(
        await owner().call('opportunities.bulk.start', { selection: { ids: ids.slice(0, 8) }, action: { type: 'update', field: 'value', value: { amountMicros: 500 * M } } }),
        'the first bulk job',
      );
      await drain(h, 60_000);
      expect((await jobOf(first.id)).done).toBe(8);
      const entry = await entryAbout('opportunities.bulk.start', ids[0] ?? '');
      const [undone, second] = await burst('bulk undo against a bulk job', [
        call(ADMIN, 'activity-log.undo', { entryId: entry }, round * 40),
        call(OWNER, 'opportunities.bulk.start', { selection: { ids: ids.slice(4) }, action: { type: 'update', field: 'stageId', value: stage(p, 'Proposal') } }),
      ]);
      await drain(h, 60_000);
      const job = await jobOf(ok<{ id: string }>(second as Outcome, 'the second bulk job').id);
      expect([job.status, job.done, job.notStarted]).toEqual(['finished', 8, 0]);
      const rows = await storedRows(ids);
      const conflicts = new Set(undone?.ok ? (undone.data as UndoOut).conflicts.map((c) => c.recordId) : ids.slice(0, 8));
      seen.push(`${undone?.ok ? 'undone' : code(undone as Outcome)}, ${conflicts.size} left`);
      for (const id of conflicts) expect(ids.slice(4, 8)).toContain(id);
      if (!undone?.ok) expect(said(undone as Outcome)).toMatch(/since|edited|changed/i);
      for (const [i, id] of ids.entries()) {
        const row = rows.get(id) as Stored;
        const wantValue = i < 8 && conflicts.has(id) ? 500 * M : (i + 1) * M;
        const undoLanded = undone?.ok === true && i < 8 && !conflicts.has(id);
        expect([id, row.amount, row.stage_id, row.version]).toEqual([id, String(wantValue), i >= 4 ? stage(p, 'Proposal') : stage(p, 'New'), 1 + (i < 8 ? 1 : 0) + (i >= 4 ? 1 : 0) + (undoLanded ? 1 : 0)]);
      }
      expect(await undoneBy(entry)).toHaveLength(undone?.ok ? 1 : 0);
      expect(await audit(ids)).toEqual([]);
    }
    tally.natural['bulk undo against a bulk job'] = JSON.stringify(seen);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);

  it("undo of a move against an upsert for the same Contact (the undo takes the Opportunity then the Contact, the upsert the Contact then the Opportunity): the undo lands whole or not at all, the upsert always", async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    const seen = { undone: 0, refused: 0 };
    const before = await deadlocks();
    for (let round = 0; round < 10; round++) {
      const c = await contact(h);
      const deal = await opportunity(h, p, { contactId: c.id, value: { amountMicros: M } });
      ids.push(deal.id);
      ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }), 'moving');
      const entry = await entryAbout('opportunities.move', deal.id);
      const [undone, upserted] = await burst('undo against an upsert', [
        call(OWNER, 'activity-log.undo', { entryId: entry }),
        call('Sam', 'opportunities.upsert', { pipelineId: p.id, contactId: c.id, value: { amountMicros: 9 * M } }, round * 7),
      ]);
      expect(code(upserted as Outcome)).toBe('ok');
      const row = await stored(deal.id);
      const landed = undone?.ok === true && (undone.data as UndoOut).conflicts.length === 0;
      if (landed) seen.undone++;
      else seen.refused++;
      expect([row.amount, row.stage_id, row.version, (await undoneBy(entry)).length, await idsOfContact(c.id)]).toEqual(
        landed ? [String(9 * M), stage(p, 'New'), 4, 1, [deal.id]] : [String(9 * M), stage(p, 'Proposal'), 3, 0, [deal.id]],
      );
      if (!landed) expect(said(undone as Outcome)).toMatch(/since|edited|changed/i);
    }
    tally.natural['undo against an upsert'] = JSON.stringify({ ...seen, deadlocksBroken: (await deadlocks()) - before });
    expect(await audit(ids)).toEqual([]);
  }, LONG);
});

describe('a pipeline changed while Opportunities are added to it or moved in it', () => {
  it('stages reordered while cards move and are added: every call lands and the board adds up', async () => {
    for (let round = 0; round < 4; round++) {
      const p = await pipeline(h);
      const made = await deals(p, 3);
      const c = await contact(h);
      const out = await burst('reorder against moves', [
        call(OWNER, 'pipelines.update', { id: p.id, stages: keepStages(p, 'Won', 'New', 'Proposal') }),
        call('Kim', 'opportunities.move', { id: made[0]?.id ?? '', stageId: stage(p, 'Won') }),
        call('Sam', 'opportunities.move', { id: made[1]?.id ?? '', stageId: stage(p, 'Proposal') }),
        call(ADMIN, 'opportunities.create', { name: 'Added', pipelineId: p.id, stageId: stage(p, 'Won'), contactId: c.id, value: { amountMicros: 7 * M } }),
      ]);
      expect(codes(out)).toEqual(['ok', 'ok', 'ok', 'ok']);
      expect(await stranded([p.id])).toEqual([]);
      expect(await audit(await idsIn(p.id))).toEqual([]);
      expect(await boardCheck(p.id)).toEqual([]);
      const board = await boardOf(p.id);
      expect(board.stages.map((s) => s.stageId)).toEqual([stage(p, 'Won'), stage(p, 'New'), stage(p, 'Proposal')]);
    }
  }, LONG);

  it('a stage removed, with its cards sent to a kept stage, while other cards move elsewhere: none is lost and each is logged once', async () => {
    for (let round = 0; round < 4; round++) {
      const p = await pipeline(h);
      const made = await deals(p, 4, () => ({ stageId: stage(p, 'Proposal') }));
      const out = await burst('remove a held stage against moves out of it', [
        call(OWNER, 'pipelines.update', { id: p.id, stages: keepStages(p, 'New', 'Won'), moveTo: { [stage(p, 'Proposal')]: stage(p, 'New') } }),
        call('Kim', 'opportunities.move', { id: made[0]?.id ?? '', stageId: stage(p, 'Won') }),
        call('Sam', 'opportunities.status.set', { id: made[1]?.id ?? '', status: 'won' }),
        call(ADMIN, 'opportunities.update', { id: made[2]?.id ?? '', value: { amountMicros: 40 * M } }),
      ]);
      expect(codes(out)).toEqual(['ok', 'ok', 'ok', 'ok']);
      expect(await stranded([p.id])).toEqual([]);
      expect(await audit(await idsIn(p.id))).toEqual([]);
      expect(await boardCheck(p.id)).toEqual([]);
    }
  }, LONG);

  it('a stage removed or the pipeline deleted while cards are moved and added there, fired at once: every call is answered and logged once (how often a card is stranded is counted for the pins below)', async () => {
    const hits = { removed: 0, trashed: 0, rounds: 5 };
    for (let round = 0; round < hits.rounds; round++) {
      const p = await pipeline(h, ['New', 'Proposal', 'Gone']);
      const made = await deals(p, 2);
      const c = await contact(h);
      await burst('remove a stage against moves into it', [
        call(OWNER, 'pipelines.update', { id: p.id, stages: keepStages(p, 'New', 'Proposal') }),
        call('Kim', 'opportunities.move', { id: made[0]?.id ?? '', stageId: stage(p, 'Gone') }),
        call('Sam', 'opportunities.move', { id: made[1]?.id ?? '', stageId: stage(p, 'Gone') }),
        call(ADMIN, 'opportunities.create', { name: 'Added', pipelineId: p.id, stageId: stage(p, 'Gone'), contactId: c.id }),
      ]);
      if ((await stranded([p.id])).length > 0) hits.removed++;
      expect(await audit(await idsIn(p.id))).toEqual([]);

      const q = await pipeline(h);
      const inside = await deals(q, 2);
      const outside = await opportunity(h, p, { stageId: stage(p, 'New') });
      const c2 = await contact(h);
      const out = await burst('delete a pipeline against adds and moves into it', [
        call(OWNER, 'pipelines.delete', { id: q.id }),
        call('Kim', 'opportunities.move', { id: inside[0]?.id ?? '', stageId: stage(q, 'Won') }),
        call('Sam', 'opportunities.create', { name: 'Added', pipelineId: q.id, stageId: stage(q, 'New'), contactId: c2.id }),
        call(ADMIN, 'opportunities.move', { id: outside.id, pipelineId: q.id, stageId: stage(q, 'Proposal') }),
      ]);
      expect(code(out[0] as Outcome)).toBe('ok');
      if ((await stranded([q.id])).length > 0) hits.trashed++;
      expect(await audit([...(await idsIn(q.id)), outside.id])).toEqual([]);
    }
    tally.natural['stranded by a stage removed / a pipeline deleted, rounds'] = JSON.stringify(hits);
  }, LONG);

  it('regression: an Opportunity added to a stage as pipelines.update removes that stage never ends in a stage its pipeline lacks: an update that waited for the add finds the card and asks where it goes (moveTo); an add that waited for the update is told the stage is gone, naming the stages left', async () => {
    const p = await pipeline(h, ['New', 'Proposal', 'Gone']);
    const c = await contact(h);
    const addFirst = await parked(
      { table: 'opportunities', match: { pipeline_id: p.id } },
      call('Kim', 'opportunities.create', { name: 'Added as the stage went', pipelineId: p.id, stageId: stage(p, 'Gone'), contactId: c.id, value: { amountMicros: 5 * M } }),
      call(OWNER, 'pipelines.update', { id: p.id, stages: keepStages(p, 'New', 'Proposal') }),
    );
    const card = ok<OpportunityOut>(addFirst.first, 'the add that came first');
    expect({ waited: addFirst.waited, added: card.stageId, updated: refusal(addFirst.second) }).toEqual({
      waited: true,
      added: stage(p, 'Gone'),
      updated: { code: 'invalid_input', message: 'The stage "Gone" holds 1 Opportunity; name a kept stage for them in moveTo.', fields: ['moveTo'] },
    });
    let row = await stored(card.id);
    expect([row.pipeline_id, row.stage_id, row.deleted_at, row.version, row.contact_id]).toEqual([p.id, stage(p, 'Gone'), null, 1, c.id]);
    expect((await boardOf(p.id)).stages.map((s) => s.stageId)).toEqual([stage(p, 'New'), stage(p, 'Proposal'), stage(p, 'Gone')]);
    expect({ stranded: await stranded([p.id]), board: await boardCheck(p.id), log: await audit([card.id]) }).toEqual({ stranded: [], board: [], log: [] });
    ok(await owner().call('pipelines.update', { id: p.id, stages: keepStages(p, 'New', 'Proposal'), moveTo: { [stage(p, 'Gone')]: stage(p, 'New') } }), 'removing the stage with moveTo');
    row = await stored(card.id);
    expect([row.stage_id, row.deleted_at, row.version]).toEqual([stage(p, 'New'), null, 2]);
    expect({ stranded: await stranded([p.id]), board: await boardCheck(p.id), log: await audit([card.id]) }).toEqual({ stranded: [], board: [], log: [] });

    const q = await pipeline(h, ['New', 'Proposal', 'Gone']);
    const c2 = await contact(h);
    const updateFirst = await parked(
      { table: 'pipelines', match: { id: q.id } },
      call(OWNER, 'pipelines.update', { id: q.id, stages: keepStages(q, 'New', 'Proposal') }),
      call('Kim', 'opportunities.create', { name: 'Added as the stage went', pipelineId: q.id, stageId: stage(q, 'Gone'), contactId: c2.id, value: { amountMicros: 5 * M } }),
    );
    const updated = ok<PipelineOut>(updateFirst.first, 'the update that came first');
    expect({ waited: updateFirst.waited, stages: updated.stages.map((s) => s.name), added: refusal(updateFirst.second) }).toEqual({
      waited: true,
      stages: ['New', 'Proposal'],
      added: { code: 'invalid_input', message: `There is no stage ${stage(q, 'Gone')} in "${q.name}"; choose one of New, Proposal.`, fields: ['stageId'] },
    });
    expect({ inPipeline: await idsIn(q.id), forContact: await idsOfContact(c2.id), stranded: await stranded([q.id]), board: await boardCheck(q.id) }).toEqual({
      inPipeline: [],
      forContact: [],
      stranded: [],
      board: [],
    });
  }, LONG);

  it('regression: an Opportunity moved to a stage as pipelines.update removes that stage never ends in a stage its pipeline lacks: an update that waited for the move finds the card there and asks for moveTo; a move that waited for the update is told the stage is gone, naming the stages left', async () => {
    const p = await pipeline(h, ['New', 'Proposal', 'Gone']);
    const deal = await opportunity(h, p, { value: { amountMicros: 5 * M } });
    const moveFirst = await parked(
      { table: 'opportunities', match: { id: deal.id } },
      call('Kim', 'opportunities.move', { id: deal.id, stageId: stage(p, 'Gone') }),
      call(OWNER, 'pipelines.update', { id: p.id, stages: keepStages(p, 'New', 'Proposal') }),
    );
    expect({ waited: moveFirst.waited, moved: ok<OpportunityOut>(moveFirst.first, 'the move that came first').stageId, updated: refusal(moveFirst.second) }).toEqual({
      waited: true,
      moved: stage(p, 'Gone'),
      updated: { code: 'invalid_input', message: 'The stage "Gone" holds 1 Opportunity; name a kept stage for them in moveTo.', fields: ['moveTo'] },
    });
    let row = await stored(deal.id);
    expect([row.pipeline_id, row.stage_id, row.deleted_at, row.version]).toEqual([p.id, stage(p, 'Gone'), null, 2]);
    expect((await boardOf(p.id)).stages.map((s) => s.stageId)).toEqual([stage(p, 'New'), stage(p, 'Proposal'), stage(p, 'Gone')]);
    expect({ stranded: await stranded([p.id]), board: await boardCheck(p.id), log: await audit([deal.id]) }).toEqual({ stranded: [], board: [], log: [] });
    ok(await owner().call('pipelines.update', { id: p.id, stages: keepStages(p, 'New', 'Proposal'), moveTo: { [stage(p, 'Gone')]: stage(p, 'Proposal') } }), 'removing the stage with moveTo');
    row = await stored(deal.id);
    expect([row.stage_id, row.deleted_at, row.version]).toEqual([stage(p, 'Proposal'), null, 3]);
    expect({ stranded: await stranded([p.id]), board: await boardCheck(p.id), log: await audit([deal.id]) }).toEqual({ stranded: [], board: [], log: [] });

    const q = await pipeline(h, ['New', 'Proposal', 'Gone']);
    const other = await opportunity(h, q, { value: { amountMicros: 5 * M } });
    const updateFirst = await parked(
      { table: 'pipelines', match: { id: q.id } },
      call(OWNER, 'pipelines.update', { id: q.id, stages: keepStages(q, 'New', 'Proposal') }),
      call('Kim', 'opportunities.move', { id: other.id, stageId: stage(q, 'Gone') }),
    );
    expect({
      waited: updateFirst.waited,
      stages: ok<PipelineOut>(updateFirst.first, 'the update that came first').stages.map((s) => s.name),
      moved: refusal(updateFirst.second),
    }).toEqual({
      waited: true,
      stages: ['New', 'Proposal'],
      moved: { code: 'invalid_input', message: `There is no stage ${stage(q, 'Gone')} in "${q.name}"; choose one of New, Proposal.`, fields: ['stageId'] },
    });
    row = await stored(other.id);
    expect([row.pipeline_id, row.stage_id, row.deleted_at, row.version]).toEqual([q.id, stage(q, 'New'), null, 1]);
    expect({ stranded: await stranded([q.id]), board: await boardCheck(q.id), log: await audit([other.id]) }).toEqual({ stranded: [], board: [], log: [] });
  }, LONG);

  it('regression: an Opportunity added to a pipeline as pipelines.delete moves it to the trash never stays live there: a delete that waited for the add trashes the new card with the rest, and restoring the pipeline brings all of them back; an add that waited for the delete finds the pipeline gone (not_found)', async () => {
    const p = await pipeline(h);
    const before = await deals(p, 2);
    const c = await contact(h);
    const addFirst = await parked(
      { table: 'opportunities', match: { pipeline_id: p.id, name: 'Added as the pipeline went' } },
      call('Kim', 'opportunities.create', { name: 'Added as the pipeline went', pipelineId: p.id, stageId: stage(p, 'New'), contactId: c.id, value: { amountMicros: 5 * M } }),
      call(OWNER, 'pipelines.delete', { id: p.id }),
    );
    const card = ok<OpportunityOut>(addFirst.first, 'the add that came first');
    const deleted = ok<{ opportunities: number; deleted: boolean }>(addFirst.second, 'the delete that waited');
    expect({ waited: addFirst.waited, opportunities: deleted.opportunities, deleted: deleted.deleted }).toEqual({ waited: true, opportunities: 3, deleted: true });
    const at = await pipelineTrashedAt(p.id);
    expect(at).not.toBeNull();
    const all = [...before.map((d) => d.id), card.id];
    let rows = await storedRows(all);
    expect(all.map((id) => rows.get(id)?.deleted_at?.getTime() ?? null)).toEqual(all.map(() => at?.getTime()));
    expect({ stranded: await stranded([p.id]), log: await audit(all) }).toEqual({ stranded: [], log: [] });
    ok(await owner().call('pipelines.restore', { id: p.id }), 'restoring the pipeline');
    rows = await storedRows(all);
    expect(all.map((id) => [rows.get(id)?.deleted_at ?? null, rows.get(id)?.pipeline_id])).toEqual(all.map(() => [null, p.id]));
    expect([rows.get(card.id)?.stage_id, rows.get(card.id)?.contact_id]).toEqual([stage(p, 'New'), c.id]);
    expect({ stranded: await stranded([p.id]), board: await boardCheck(p.id), log: await audit(all) }).toEqual({ stranded: [], board: [], log: [] });

    const q = await pipeline(h);
    const inQ = (await deals(q, 2)).map((d) => d.id);
    const c2 = await contact(h);
    const deleteFirst = await parked(
      { table: 'pipelines', match: { id: q.id } },
      call(OWNER, 'pipelines.delete', { id: q.id }),
      call('Kim', 'opportunities.create', { name: 'Added as the pipeline went', pipelineId: q.id, stageId: stage(q, 'New'), contactId: c2.id, value: { amountMicros: 5 * M } }),
    );
    const gone = ok<{ opportunities: number; deleted: boolean }>(deleteFirst.first, 'the delete that came first');
    expect({ waited: deleteFirst.waited, opportunities: gone.opportunities, deleted: gone.deleted, added: code(deleteFirst.second) }).toEqual({
      waited: true,
      opportunities: 2,
      deleted: true,
      added: 'not_found',
    });
    expect({ inPipeline: await idsIn(q.id), forContact: await idsOfContact(c2.id), stranded: await stranded([q.id]), log: await audit(inQ) }).toEqual({
      inPipeline: [...inQ].sort(),
      forContact: [],
      stranded: [],
      log: [],
    });
  }, LONG);

  it('regression: an Opportunity moved from another pipeline into one pipelines.delete is moving to the trash never stays live there: a delete that waited for the move trashes the card with the pipeline, and its restore brings the card back; a move that waited for the delete finds the pipeline gone (not_found) and the card stays where it was', async () => {
    const p = await pipeline(h);
    const from = await pipeline(h);
    const deal = await opportunity(h, from, { value: { amountMicros: 5 * M } });
    const moveFirst = await parked(
      { table: 'opportunities', match: { id: deal.id } },
      call('Kim', 'opportunities.move', { id: deal.id, pipelineId: p.id, stageId: stage(p, 'Proposal') }),
      call(OWNER, 'pipelines.delete', { id: p.id }),
    );
    const movedTo = ok<OpportunityOut>(moveFirst.first, 'the move that came first');
    const deleted = ok<{ opportunities: number; deleted: boolean }>(moveFirst.second, 'the delete that waited');
    expect({ waited: moveFirst.waited, moved: [movedTo.pipelineId, movedTo.stageId], opportunities: deleted.opportunities, deleted: deleted.deleted }).toEqual({
      waited: true,
      moved: [p.id, stage(p, 'Proposal')],
      opportunities: 1,
      deleted: true,
    });
    const at = await pipelineTrashedAt(p.id);
    expect(at).not.toBeNull();
    let row = await stored(deal.id);
    expect([row.pipeline_id, row.stage_id, row.deleted_at?.getTime() ?? null, row.version]).toEqual([p.id, stage(p, 'Proposal'), at?.getTime(), 3]);
    expect({ stranded: await stranded([p.id, from.id]), from: await boardCheck(from.id), log: await audit([deal.id]) }).toEqual({ stranded: [], from: [], log: [] });
    ok(await owner().call('pipelines.restore', { id: p.id }), 'restoring the pipeline');
    row = await stored(deal.id);
    expect([row.pipeline_id, row.stage_id, row.deleted_at]).toEqual([p.id, stage(p, 'Proposal'), null]);
    expect({ stranded: await stranded([p.id, from.id]), board: await boardCheck(p.id), log: await audit([deal.id]) }).toEqual({ stranded: [], board: [], log: [] });

    const q = await pipeline(h);
    const from2 = await pipeline(h);
    const other = await opportunity(h, from2, { value: { amountMicros: 5 * M } });
    const deleteFirst = await parked(
      { table: 'pipelines', match: { id: q.id } },
      call(OWNER, 'pipelines.delete', { id: q.id }),
      call('Kim', 'opportunities.move', { id: other.id, pipelineId: q.id, stageId: stage(q, 'Proposal') }),
    );
    const gone = ok<{ opportunities: number; deleted: boolean }>(deleteFirst.first, 'the delete that came first');
    expect({ waited: deleteFirst.waited, opportunities: gone.opportunities, deleted: gone.deleted, moved: code(deleteFirst.second) }).toEqual({
      waited: true,
      opportunities: 0,
      deleted: true,
      moved: 'not_found',
    });
    row = await stored(other.id);
    expect([row.pipeline_id, row.stage_id, row.deleted_at, row.version]).toEqual([from2.id, stage(from2, 'New'), null, 1]);
    expect({ stranded: await stranded([q.id, from2.id]), from: await boardCheck(from2.id), log: await audit([other.id]) }).toEqual({ stranded: [], from: [], log: [] });
  }, LONG);
});

async function afterOf(entryId: string): Promise<Map<string, Record<string, unknown> | null>> {
  const { rows } = await h.pools.admin.query<{ record_id: string; after: Record<string, unknown> | null }>(
    `SELECT record_id, after FROM activity_log_lines WHERE entry_id = $1 AND record_kind = 'opportunity'`,
    [entryId],
  );
  return new Map(rows.map((r) => [r.record_id, r.after]));
}

function sameTimes(value: unknown): unknown {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value) && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  if (Array.isArray(value)) return value.map(sameTimes);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sameTimes(v)]));
  return value;
}

async function undoProblems(entryId: string, outcome: Outcome): Promise<string[]> {
  const undos = await undoneBy(entryId);
  if (!outcome.ok) return undos.length === 0 ? [] : [`${entryId}: the undo was refused (${said(outcome)}), yet ${undos.join(', ')} undid it`];
  const answer = outcome.data as UndoOut;
  if (canon(undos) !== canon([answer.entryId])) return [`${entryId}: the undo answered ${answer.entryId}, the log holds ${canon(undos)}`];
  const conflicts = new Set(answer.conflicts.map((c) => c.recordId));
  const back = await afterOf(answer.entryId);
  const problems: string[] = [];
  for (const [id, line] of await beforeOf(entryId)) {
    const put = back.get(id);
    if (conflicts.has(id)) {
      if (put !== undefined) problems.push(`${id}: left as a conflict, yet the undo wrote a line about it`);
      continue;
    }
    if (line.before === null) continue;
    if (put === undefined || put === null) {
      problems.push(`${id}: the undo put nothing back and named no conflict`);
      continue;
    }
    for (const [key, was] of Object.entries(line.before)) {
      const now = put[key];
      const same = key === 'deletedAt' ? (was === null) === ((now ?? null) === null) : canon(sameTimes(was)) === canon(sameTimes(now));
      if (!same) problems.push(`${id}: the undo put back ${key}=${canon(now)}, the undone line says it was ${canon(was)}`);
    }
  }
  return problems;
}

function countUndo(seen: { undone: number; conflicts: number; refused: number }, outcome: Outcome): void {
  if (!outcome.ok) seen.refused++;
  else if ((outcome.data as UndoOut).conflicts.length > 0) seen.conflicts++;
  else seen.undone++;
}

describe('undo against a pipeline changed at the same moment', () => {
  const CHANGES = ['rename', 'reorder', 'remove a stage', 'delete', 'restore'] as const;

  it("undos of moves, status changes, a trash and a restore fired with pipelines.update (rename, reorder, a stage removed with moveTo), pipelines.delete or pipelines.restore on the same pipeline: no deadlock is broken, every call is answered, each undo puts back exactly what its entry's lines say or changes nothing, and nothing is stranded", async () => {
    const before = await deadlocks();
    const seen = { undone: 0, conflicts: 0, refused: 0 };
    const rounds = 25;
    for (let round = 0; round < rounds; round++) {
      const kind = CHANGES[round % CHANGES.length] ?? 'rename';
      const p = await pipeline(h, ['New', 'Proposal', 'Won', 'Gone']);
      const ids = (await deals(p, 5)).map((d) => d.id);
      const at = (i: number) => ids[i] ?? '';
      ok(await owner().call('opportunities.move', { id: at(0), stageId: stage(p, 'Proposal') }), 'moving');
      ok(await owner().call('opportunities.status.set', { id: at(1), status: 'won' }), 'winning');
      ok(await owner().call('opportunities.delete', { id: at(2) }), 'trashing');
      ok(await owner().call('opportunities.delete', { id: at(3) }), 'trashing');
      ok(await owner().call('opportunities.restore', { id: at(3) }), 'restoring');
      ok(await owner().call('opportunities.move', { id: at(4), stageId: stage(p, 'Gone') }), 'moving to the stage that goes');
      const entries = [
        await entryAbout('opportunities.move', at(0)),
        await entryAbout('opportunities.status.set', at(1)),
        await entryAbout('opportunities.delete', at(2)),
        await entryAbout('opportunities.restore', at(3)),
        await entryAbout('opportunities.move', at(4)),
      ];
      if (kind === 'restore') ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting the pipeline to restore it');
      const renamed = fresh('Renamed');
      const change =
        kind === 'rename'
          ? call(OWNER, 'pipelines.update', { id: p.id, name: renamed })
          : kind === 'reorder'
            ? call(OWNER, 'pipelines.update', { id: p.id, stages: keepStages(p, 'Gone', 'Won', 'New', 'Proposal') })
            : kind === 'remove a stage'
              ? call(OWNER, 'pipelines.update', { id: p.id, stages: keepStages(p, 'New', 'Proposal', 'Won'), moveTo: { [stage(p, 'Gone')]: stage(p, 'New') } })
              : call(OWNER, kind === 'delete' ? 'pipelines.delete' : 'pipelines.restore', { id: p.id });
      const late = [0, 5, 15, 30, 60][Math.floor(round / CHANGES.length) % 5] ?? 0;
      const undoers = [ADMIN, 'Kim', ADMIN, 'Kim', OWNER];
      const [changed, ...undone] = await burst(`undos against a pipeline ${kind}`, [
        { ...change, after: late },
        ...entries.map((entryId, i) => call(undoers[i] ?? OWNER, 'activity-log.undo', { entryId })),
      ]);
      expect([kind, code(changed as Outcome)]).toEqual([kind, 'ok']);
      const problems: string[] = [];
      for (const [i, entryId] of entries.entries()) {
        const outcome = undone[i] as Outcome;
        countUndo(seen, outcome);
        problems.push(...(await undoProblems(entryId, outcome)));
      }
      expect(problems).toEqual([]);
      const trashedAt = await pipelineTrashedAt(p.id);
      expect([kind, trashedAt !== null]).toEqual([kind, kind === 'delete']);
      expect(await stranded([p.id])).toEqual([]);
      if (trashedAt === null) expect(await boardCheck(p.id)).toEqual([]);
      const board = trashedAt === null ? await boardOf(p.id) : null;
      if (kind === 'rename') expect(ok<PipelineOut>(await owner().call('pipelines.get', { id: p.id }), 'reading the pipeline').name).toBe(renamed);
      if (kind === 'reorder') expect(board?.stages.map((s) => s.stageId)).toEqual(['Gone', 'Won', 'New', 'Proposal'].map((s) => stage(p, s)));
      if (kind === 'remove a stage') {
        expect(board?.stages.map((s) => s.stageId)).toEqual(['New', 'Proposal', 'Won'].map((s) => stage(p, s)));
        expect((await stored(at(4))).stage_id).toBe(stage(p, 'New'));
      }
      expect(await audit(ids)).toEqual([]);
    }
    await pause(2000);
    const broken = (await deadlocks()) - before;
    tally.natural['undos against a pipeline change'] = JSON.stringify({ ...seen, rounds, deadlocksBroken: broken });
    expect(broken).toBe(0);
  }, LONG);

  it("a pipelines.delete undone while undos of its Opportunities' own changes run at the same moment: no deadlock is broken, the pipeline and every Opportunity it took come back exactly, and each other undo puts back what its entry's lines say or changes nothing", async () => {
    const before = await deadlocks();
    const seen = { undone: 0, conflicts: 0, refused: 0, landedAfterThePipeline: 0 };
    const restoredAlone = { back: 0, keptInTheTrash: 0 };
    const rounds = 12;
    for (let round = 0; round < rounds; round++) {
      const p = await pipeline(h);
      const ids = (await deals(p, 4)).map((d) => d.id);
      const at = (i: number) => ids[i] ?? '';
      ok(await owner().call('opportunities.move', { id: at(0), stageId: stage(p, 'Proposal') }), 'moving');
      ok(await owner().call('opportunities.status.set', { id: at(1), status: 'lost', lostReason: 'Price' }), 'losing');
      ok(await owner().call('opportunities.delete', { id: at(3) }), 'trashing');
      const deleted = ok<{ opportunities: number }>(await owner().call('pipelines.delete', { id: p.id }), 'deleting the pipeline');
      expect(deleted.opportunities).toBe(3);
      const pipelineEntry = await entryAbout('pipelines.delete', p.id);
      const entries = [pipelineEntry, await entryAbout('opportunities.move', at(0)), await entryAbout('opportunities.status.set', at(1)), await entryAbout('opportunities.delete', at(3))];
      const out = await burst('a pipeline delete undone against undos of its Opportunities', [
        call(OWNER, 'activity-log.undo', { entryId: pipelineEntry }, round % 2 === 0 ? 0 : 10),
        call('Kim', 'activity-log.undo', { entryId: entries[1] }),
        call(ADMIN, 'activity-log.undo', { entryId: entries[2] }, (round % 3) * 5),
        call('Kim', 'activity-log.undo', { entryId: entries[3] }, (round % 4) * 8),
      ]);
      const pipelineUndo = out[0] as Outcome;
      expect(refusal(pipelineUndo)).toEqual({ code: 'ok' });
      expect((pipelineUndo.ok ? (pipelineUndo.data as UndoOut).conflicts : null) ?? []).toEqual([]);
      const problems: string[] = [];
      for (const [i, entryId] of entries.entries()) {
        const outcome = out[i] as Outcome;
        if (i > 0) countUndo(seen, outcome);
        problems.push(...(await undoProblems(entryId, outcome)));
      }
      expect(problems).toEqual([]);
      expect(await pipelineTrashedAt(p.id)).toBeNull();
      const rows = await storedRows(ids);
      const landed = (o: Outcome | undefined) => o?.ok === true && (o.data as UndoOut).conflicts.length === 0;
      for (const o of [out[1], out[2]]) if (landed(o)) seen.landedAfterThePipeline++;
      expect([0, 1, 2].map((i) => [rows.get(at(i))?.deleted_at ?? null, rows.get(at(i))?.stage_id, rows.get(at(i))?.status])).toEqual([
        [null, landed(out[1]) ? stage(p, 'New') : stage(p, 'Proposal'), 'open'],
        [null, stage(p, 'New'), landed(out[2]) ? 'open' : 'lost'],
        [null, stage(p, 'New'), 'open'],
      ]);
      const alone = out[3] as Outcome;
      const back = rows.get(at(3))?.deleted_at === null;
      if (back) restoredAlone.back++;
      else restoredAlone.keptInTheTrash++;
      if (back) expect(refusal(alone)).toEqual({ code: 'ok' });
      else expect(refusal(alone)).toMatchObject({ code: 'invalid_input', message: expect.stringMatching(/in the trash/) as unknown });
      expect({ stranded: await stranded([p.id]), board: await boardCheck(p.id), log: await audit(ids) }).toEqual({ stranded: [], board: [], log: [] });
    }
    await pause(2000);
    const broken = (await deadlocks()) - before;
    tally.natural['a pipeline delete undone against undos of its Opportunities'] = JSON.stringify({ ...seen, restoredAlone, rounds, deadlocksBroken: broken });
    expect(broken).toBe(0);
  }, LONG);
});

describe("a Contact merged while its Opportunities are worked", () => {
  const stillFor = idsOfContact;

  it('moved, won and edited as the merge applies: every Opportunity ends on the kept Contact with every change, each logged once', async () => {
    const p = await pipeline(h);
    const second = await pipeline(h);
    const ids: string[] = [];
    for (let round = 0; round < 6; round++) {
      const keep = await contact(h);
      const merged = await contact(h);
      const a = await opportunity(h, p, { contactId: merged.id, value: { amountMicros: 3 * M } });
      const b = await opportunity(h, second, { contactId: merged.id, value: { amountMicros: 4 * M } });
      const k = await opportunity(h, second, { contactId: keep.id, value: { amountMicros: 5 * M } });
      ids.push(a.id, b.id, k.id);
      const previewed = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge');
      const out = await burst('merge against moves and closes', [
        call(OWNER, 'contacts.merge.apply', { previewId: previewed.id }),
        call('Kim', 'opportunities.move', { id: a.id, stageId: stage(p, 'Proposal') }),
        call('Sam', 'opportunities.status.set', { id: a.id, status: 'won' }),
        call(ADMIN, 'opportunities.update', { id: b.id, value: { amountMicros: 44 * M } }),
        call('Kim', 'opportunities.status.set', { id: k.id, status: 'lost', lostReason: 'Price' }),
      ]);
      expect(codes(out)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
      expect(await stillFor(merged.id)).toEqual([]);
      const rows = await storedRows([a.id, b.id, k.id]);
      expect([a.id, b.id, k.id].map((id) => rows.get(id)?.contact_id)).toEqual([keep.id, keep.id, keep.id]);
      expect([rows.get(a.id)?.status, rows.get(a.id)?.stage_id, rows.get(a.id)?.version]).toEqual(['won', stage(p, 'Proposal'), 4]);
      expect([rows.get(b.id)?.amount, rows.get(b.id)?.version]).toEqual([String(44 * M), 3]);
      expect([rows.get(k.id)?.status, rows.get(k.id)?.version]).toEqual(['lost', 2]);
    }
    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
    expect(await boardCheck(second.id)).toEqual([]);
  }, LONG);

  it('an Opportunity added or upserted for the Contact as the merge applies, fired at once: answered and logged once (how often one is left on the merged Contact is counted for the pin below)', async () => {
    const p = await pipeline(h);
    const hits = { left: 0, rounds: 8 };
    for (let round = 0; round < hits.rounds; round++) {
      const keep = await contact(h);
      const merged = await contact(h);
      const previewed = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge');
      const out = await burst('merge against an add', [
        call(OWNER, 'contacts.merge.apply', { previewId: previewed.id }),
        round % 2 === 0
          ? call('Kim', 'opportunities.create', { name: 'Added', pipelineId: p.id, stageId: stage(p, 'New'), contactId: merged.id })
          : call('Sam', 'opportunities.upsert', { name: 'Form', pipelineId: p.id, contactId: merged.id }),
      ]);
      expect(code(out[0] as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(out[1] as Outcome));
      const left = await stillFor(merged.id);
      if (left.length > 0) hits.left++;
      expect(await audit([...left, ...(await idsOfContact(keep.id))])).toEqual([]);
    }
    tally.natural['left on the merged Contact, rounds'] = JSON.stringify(hits);
  }, LONG);

  it('reopened and moved as the merge applies (the reopen takes the Opportunity then the Contact, the merge the Contact then the Opportunity): all land, on the kept Contact', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    const before = await deadlocks();
    for (let round = 0; round < 6; round++) {
      const keep = await contact(h);
      const merged = await contact(h);
      const lost = await opportunity(h, p, { contactId: merged.id, value: { amountMicros: 3 * M } });
      ok(await owner().call('opportunities.status.set', { id: lost.id, status: 'lost', lostReason: 'Price' }), 'losing it');
      ids.push(lost.id);
      const previewed = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge');
      const out = await burst('merge against a reopen', [
        call(OWNER, 'contacts.merge.apply', { previewId: previewed.id }, round % 2 === 0 ? 0 : 15),
        call('Kim', 'opportunities.status.set', { id: lost.id, status: 'open' }, round % 2 === 0 ? 15 : 0),
        call('Sam', 'opportunities.move', { id: lost.id, stageId: stage(p, 'Proposal') }),
      ]);
      expect(codes(out)).toEqual(['ok', 'ok', 'ok']);
      const row = await stored(lost.id);
      expect([row.contact_id, row.status, row.stage_id, row.version]).toEqual([keep.id, 'open', stage(p, 'Proposal'), 5]);
      expect(await stillFor(merged.id)).toEqual([]);
    }
    tally.natural['merge against a reopen: deadlocks broken'] = String((await deadlocks()) - before);
    expect(await twoOpen([p.id])).toEqual([]);
    expect(await audit(ids)).toEqual([]);
  }, LONG);

  it('regression: an Opportunity added for a Contact as contacts.merge.apply merges that Contact away never stays live on the merged Contact: a merge that waited for the add takes the new card to the kept Contact; an add that waited for the merge finds the Contact gone (not_found)', async () => {
    const p = await pipeline(h);
    const keep = await contact(h);
    const merged = await contact(h);
    const previewed = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge');
    const addFirst = await parked(
      { table: 'opportunities', match: { contact_id: merged.id } },
      call('Kim', 'opportunities.create', { name: 'Added as the Contact was merged', pipelineId: p.id, stageId: stage(p, 'New'), contactId: merged.id, value: { amountMicros: 5 * M } }),
      call(OWNER, 'contacts.merge.apply', { previewId: previewed.id }),
    );
    const card = ok<OpportunityOut>(addFirst.first, 'the add that came first');
    expect({ waited: addFirst.waited, addedFor: card.contactId, merged: code(addFirst.second) }).toEqual({ waited: true, addedFor: merged.id, merged: 'ok' });
    const row = await stored(card.id);
    expect([row.contact_id, row.deleted_at, row.pipeline_id, row.stage_id, row.version]).toEqual([keep.id, null, p.id, stage(p, 'New'), 2]);
    expect({ onMerged: await stillFor(merged.id), onKept: await idsOfContact(keep.id), log: await audit([card.id]), board: await boardCheck(p.id) }).toEqual({
      onMerged: [],
      onKept: [card.id],
      log: [],
      board: [],
    });

    const second = await pipeline(h);
    const keep2 = await contact(h);
    const merged2 = await contact(h);
    const had = await opportunity(h, second, { contactId: merged2.id, value: { amountMicros: 3 * M } });
    const preview2 = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: keep2.id, mergeId: merged2.id }), 'previewing the merge');
    const mergeFirst = await parked(
      { table: 'opportunities', match: { id: had.id } },
      call(OWNER, 'contacts.merge.apply', { previewId: preview2.id }),
      call('Kim', 'opportunities.create', { name: 'Added as the Contact was merged', pipelineId: p.id, stageId: stage(p, 'New'), contactId: merged2.id, value: { amountMicros: 5 * M } }),
    );
    expect({ waited: mergeFirst.waited, merged: code(mergeFirst.first), added: code(mergeFirst.second) }).toEqual({ waited: true, merged: 'ok', added: 'not_found' });
    const moved = await stored(had.id);
    expect([moved.contact_id, moved.deleted_at, moved.version]).toEqual([keep2.id, null, 2]);
    expect({ onMerged: await stillFor(merged2.id), onKept: await idsOfContact(keep2.id), log: await audit([had.id]), board: await boardCheck(p.id) }).toEqual({
      onMerged: [],
      onKept: [had.id],
      log: [],
      board: [],
    });
  }, LONG);
});

describe("a CSV import of a Contact's row while the board edits that Contact's Opportunity", () => {
  it('the row updates the open Opportunity or adds one beside a closed one: one open at most, no edit lost, each logged once', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    const seen: string[] = [];
    for (let round = 0; round < 8; round++) {
      const address = email('import');
      const c = await contact(h, { email: address });
      const deal = await opportunity(h, p, { contactId: c.id, value: { amountMicros: M } });
      const csv = `name,email,stage,value\nFrom the file,${address},Proposal,900\nNew one,${email('new')},New,100\nNew two,${email('new')},Won,200\n`;
      const edits =
        round % 2 === 0
          ? [call('Kim', 'opportunities.move', { id: deal.id, stageId: stage(p, 'Won') }), call('Sam', 'opportunities.update', { id: deal.id, value: { amountMicros: 2 * M } })]
          : [call('Kim', 'opportunities.status.set', { id: deal.id, status: 'won' }), call('Sam', 'opportunities.update', { id: deal.id, name: fresh('Renamed') })];
      const [imported, ...rest2] = await burst('import against the board', [
        call(OWNER, 'opportunities.import.start', { fileName: 'deals.csv', contentBase64: b64(csv), pipelineId: p.id, mapping: { name: 'name', email: 'email', stage: 'stage', value: 'value' } }),
        ...edits,
      ]);
      expect(codes(rest2)).toEqual(['ok', 'ok']);
      const job = ok<{ rows: number; added: number; updated: number; rejected: number; results?: { row: number; outcome: string; opportunityId: string | null; reason: string | null }[] }>(
        imported as Outcome,
        'importing',
      );
      expect([job.rows, job.added + job.updated + job.rejected, job.rejected]).toEqual([3, 3, 0]);
      const mine = await idsOfContact(c.id);
      seen.push(`${job.updated} updated, ${mine.length} for the Contact`);
      expect([job.updated, mine.length]).toEqual(mine.length === 1 ? [1, 1] : [0, 2]);
      expect((await openOf(h, c.id, p.id)).length).toBeLessThanOrEqual(1);
      const row = await stored(deal.id);
      expect(row.version).toBe(1 + 2 + job.updated);
      ids.push(...(await idsIn(p.id)));
    }
    tally.natural['import against the board'] = JSON.stringify(seen);
    expect(await twoOpen([p.id])).toEqual([]);
    expect(await audit([...new Set(ids)])).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
  }, LONG);
});

describe('the forecast, the board and metrics.query read during a burst of writes', () => {
  interface Money {
    amountMicros: number;
    currency: string;
  }
  interface Forecast {
    months: { month: string; open: Money; weighted: Money; won: Money }[];
    undated: { open: Money; weighted: Money; opportunityIds: string[] };
    statuses: Record<'open' | 'won' | 'lost' | 'abandoned', { count: number; total: Money }>;
    atRisk: Record<'high' | 'medium' | 'low', { count: number; value: Money }>;
  }
  interface MetricOut {
    total: { value: number | null; currency?: string; byCurrency?: Money[] };
    rows?: { value: number | null; currency?: string; byCurrency?: Money[]; key: Record<string, unknown> }[];
  }
  const STATUSES = ['open', 'won', 'lost', 'abandoned'] as const;
  const pipelineIs = (pipelineId: string) => ({ field: 'pipelineId', op: 'is', value: pipelineId });

  it('no figure is negative, counted twice or in two currencies while every Opportunity changes stage and status; once the writes end, every figure is the stored one', async () => {
    const p = ok<PipelineOut>(
      await owner().call('pipelines.create', { name: fresh('Figures'), stages: [{ name: 'New', probability: 10 }, { name: 'Proposal', probability: 50 }, { name: 'Won', probability: 100 }] }),
      'making the pipeline',
    );
    const N = 10;
    const made = await deals(p, N);
    const ids = made.map((d) => d.id);
    const T = BigInt((N * (N + 1)) / 2) * BigInt(M);
    const problems: string[] = [];
    const reads = { forecast: 0, board: 0, metrics: 0 };

    const money = (what: string, m: Money | undefined) => {
      if (!m) return;
      if (m.amountMicros < 0) problems.push(`${what} is negative: ${m.amountMicros}`);
      if (BigInt(m.amountMicros) > T) problems.push(`${what} is ${m.amountMicros}, more than everything in the pipeline (${T})`);
      if (m.currency !== 'USD') problems.push(`${what} is in ${m.currency}`);
    };
    const readForecast = async (who: string) => {
      const f = ok<Forecast>(await as(who).call('opportunities.forecast', { pipelineId: p.id }), 'reading the forecast');
      reads.forecast++;
      let count = 0;
      let total = 0n;
      for (const s of STATUSES) {
        money(`the forecast's ${s} total`, f.statuses[s].total);
        if (f.statuses[s].count < 0) problems.push(`the forecast counts ${f.statuses[s].count} ${s}`);
        count += f.statuses[s].count;
        total += BigInt(f.statuses[s].total.amountMicros);
      }
      if (count !== N) problems.push(`the forecast's statuses count ${count} Opportunities of ${N}`);
      if (total !== T) problems.push(`the forecast's statuses total ${total} of ${T}`);
      let open = BigInt(f.undated.open.amountMicros);
      let won = 0n;
      money("the forecast's undated open value", f.undated.open);
      money("the forecast's undated weighted value", f.undated.weighted);
      if (f.undated.weighted.amountMicros > f.undated.open.amountMicros) problems.push(`the forecast weighs its undated value at ${f.undated.weighted.amountMicros}, more than its ${f.undated.open.amountMicros}`);
      if (new Set(f.undated.opportunityIds).size !== f.undated.opportunityIds.length) problems.push('the forecast names an undated Opportunity twice');
      for (const m of f.months) {
        money(`the forecast's open value of ${m.month}`, m.open);
        money(`the forecast's weighted value of ${m.month}`, m.weighted);
        money(`the forecast's won value of ${m.month}`, m.won);
        open += BigInt(m.open.amountMicros);
        won += BigInt(m.won.amountMicros);
      }
      if (open > T) problems.push(`the forecast's open value by month adds up to ${open}, more than ${T}`);
      if (won > T) problems.push(`the forecast's won value by month adds up to ${won}, more than ${T}`);
      for (const tier of ['high', 'medium', 'low'] as const) {
        money(`the forecast's ${tier} risk value`, f.atRisk[tier].value);
        if (f.atRisk[tier].count < 0 || f.atRisk[tier].count > N) problems.push(`the forecast counts ${f.atRisk[tier].count} at ${tier} risk`);
      }
    };
    const readBoard = async (who: string) => {
      const board = await boardOf(p.id, as(who));
      reads.board++;
      for (const s of board.stages) money(`the board's total of ${s.stageId}`, s.total);
      const count = board.stages.reduce((n, s) => n + s.count, 0);
      const total = board.stages.reduce((n, s) => n + BigInt(s.total.amountMicros), 0n);
      if (count !== N) problems.push(`the board's stages count ${count} Opportunities of ${N}`);
      if (total !== T) problems.push(`the board's stages total ${total} of ${T}`);
      if (new Set(board.opportunities.map((o) => o.id)).size !== board.opportunities.length) problems.push('the board lists an Opportunity twice');
    };
    const readMetric = async (who: string) => {
      const m = ok<MetricOut>(await as(who).call('metrics.query', { metric: 'opportunities.value', period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id), breakdowns: ['status'] }), 'reading the value Metric');
      reads.metrics++;
      if ((m.total.byCurrency ?? []).length > 1) problems.push(`the value Metric mixes ${JSON.stringify(m.total.byCurrency)}`);
      if (BigInt(m.total.value ?? 0) !== T) problems.push(`the value Metric totals ${String(m.total.value)} of ${T}`);
      let sum = 0n;
      for (const row of m.rows ?? []) {
        if ((row.value ?? 0) < 0) problems.push(`the value Metric's ${JSON.stringify(row.key)} is negative`);
        if ((row.byCurrency ?? []).length > 1) problems.push(`the value Metric's ${JSON.stringify(row.key)} mixes currencies`);
        sum += BigInt(row.value ?? 0);
      }
      if (sum !== T) problems.push(`the value Metric's statuses add up to ${sum} of ${T}`);
      const n = ok<MetricOut>(await as(who).call('metrics.query', { metric: 'opportunities.new', period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id), breakdowns: ['status'] }), 'reading the count Metric');
      const counted = (n.rows ?? []).reduce((x, row) => x + (row.value ?? 0), 0);
      if (n.total.value !== N) problems.push(`the count Metric counts ${String(n.total.value)} of ${N}`);
      if (counted !== N) problems.push(`the count Metric's statuses add up to ${counted} of ${N}`);
    };

    const stages = ['New', 'Proposal', 'Won'];
    for (let round = 0; round < 5; round++) {
      const writes = made.map((deal, i) => {
        const turn = (round + i) % 5;
        if (turn === 0) return call('Kim', 'opportunities.status.set', { id: deal.id, status: 'won' });
        if (turn === 1) return call('Sam', 'opportunities.status.set', { id: deal.id, status: 'lost', lostReason: 'Price' });
        if (turn === 2) return call(ADMIN, 'opportunities.status.set', { id: deal.id, status: 'open' });
        if (turn === 3) return call('Kim', 'opportunities.move', { id: deal.id, stageId: stage(p, stages[(round + i) % 3] ?? 'New') });
        return call('Sam', 'opportunities.update', { id: deal.id, expectedCloseDate: round % 2 === 0 ? '2027-03-15' : null });
      });
      const [out] = await Promise.all([
        burst('writes under the figures', writes),
        readForecast(OWNER),
        readBoard('Kim'),
        readMetric('Sam'),
        readForecast(ADMIN),
        readBoard(OWNER),
        readMetric(ADMIN),
      ]);
      expect(codes(out)).toEqual(made.map(() => 'ok'));
    }
    tally.natural['figures read during writes'] = JSON.stringify({ ...reads, problems: problems.length });
    expect(problems).toEqual([]);

    expect(await audit(ids)).toEqual([]);
    expect(await boardCheck(p.id)).toEqual([]);
    const rows = [...(await storedRows(ids)).values()];
    const by = (status: string) => rows.filter((r) => r.status === status);
    const sumOf = (list: Stored[]) => Number(list.reduce((n, r) => n + BigInt(r.amount), 0n));
    const f = ok<Forecast>(await owner().call('opportunities.forecast', { pipelineId: p.id }), 'reading the forecast');
    expect(Object.fromEntries(STATUSES.map((s) => [s, [f.statuses[s].count, f.statuses[s].total.amountMicros]]))).toEqual(Object.fromEntries(STATUSES.map((s) => [s, [by(s).length, sumOf(by(s))]])));
    expect(Number(f.months.reduce((n, m) => n + BigInt(m.won.amountMicros), 0n))).toBe(sumOf(by('won')));
    expect(Number(f.months.reduce((n, m) => n + BigInt(m.open.amountMicros), BigInt(f.undated.open.amountMicros)))).toBe(sumOf(by('open')));
    const figure = async (metric: string) => ok<MetricOut>(await owner().call('metrics.query', { metric, period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id) }), `reading ${metric}`).total.value ?? 0;
    const want = { revenue: sumOf(by('won')), won: by('won').length, lost: by('lost').length };
    const read = async () => ({ revenue: await figure('opportunities.won-revenue'), won: await figure('opportunities.won'), lost: await figure('opportunities.lost') });
    const until = Date.now() + 30_000;
    let got = await read();
    while (JSON.stringify(got) !== JSON.stringify(want) && Date.now() < until) {
      await pause(250);
      got = await read();
    }
    expect(got).toEqual(want);
  }, LONG);
});

describe('after every burst above', () => {
  it('no call and no job failed inside: the only errors the harness kept are batches of a bulk job that gave way in a deadlock and ran again', () => {
    const text = (value: unknown) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''));
    const kept = h.unexpectedErrors.map((e) => {
      const error = e.error as { code?: unknown; message?: unknown } | null;
      return { from: e.tool, code: text(error?.code ?? ''), message: text(error?.message ?? '').slice(0, 200) };
    });
    tally.natural['errors the harness kept'] = JSON.stringify(kept.map((e) => `${e.from} ${e.code}`));
    expect(kept.filter((e) => !(e.from.startsWith('records.bulk') && (e.code === '40P01' || e.code === '40001')))).toEqual([]);
  });
});
