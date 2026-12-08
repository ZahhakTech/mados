// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { download } from './attack-contacts.ts';
import { OWNER, asAssigned, code, contact, entryAbout, fresh, ok, pipeline, rest, said, undo, userId, type OpportunityOut, type PipelineOut } from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, b64, bootRecords, drain, job, type JobResult, type RoleSpec } from './attack-records.ts';
import { csvCells } from './attack-reporting.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h);
const sam = () => rest(h, 'Sam');
const kim = () => rest(h, 'Kim');

function driversOf(who: string, subAccount = 'Acme'): Driver[] {
  return [...h.as(who, { subAccount }).drivers, h.assistant(who, { subAccount }).driver('mcp')];
}
function surface(who: string, s: 'rest' | 'cli' | 'mcp'): Driver {
  return s === 'mcp' ? h.assistant(who, { subAccount: 'Acme' }).driver('mcp') : h.as(who, { subAccount: 'Acme' }).driver(s);
}

const COLUMNS = ['closeDateSlips', 'closeDateSlipDays', 'forecastProbability', 'daysSinceStageChange', 'daysSinceStatusChange', 'daysSinceUpdate'] as const;
type Column = (typeof COLUMNS)[number];
const SLIPS = ['closeDateSlips', 'closeDateSlipDays'] as const;

const DEALS: RoleSpec = { rights: { opportunities: STAFF_ACTIONS, contacts: STAFF_ACTIONS, notes: STAFF_ACTIONS } };

type Deal = OpportunityOut & {
  expectedCloseDate?: string | null;
  probability?: number | null;
  fields: Record<string, unknown>;
} & Partial<Record<Column | 'closeDateLast', number | string | null>>;

interface ListOut {
  opportunities: Deal[];
  count: number;
}

async function deal(p: PipelineOut, input: Record<string, unknown> = {}, d: Driver = owner()): Promise<Deal> {
  const c = await contact(h, {}, d);
  return ok<Deal>(await d.call('opportunities.create', { name: fresh('Deal'), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c.id, ...input }), `adding ${JSON.stringify(input)}`);
}

const get = async (id: string, d: Driver = owner()): Promise<Deal> => ok<Deal>(await d.call('opportunities.get', { id }), `reading ${id} over ${d.surface}`);

async function list(d: Driver, input: Record<string, unknown>): Promise<ListOut> {
  return ok<ListOut>(await d.call('opportunities.list', input), `listing ${JSON.stringify(input)} over ${d.surface}`);
}

const slipsOf = (o: Deal) => ({ date: o.expectedCloseDate ?? null, slips: o.closeDateSlips, days: o.closeDateSlipDays });

const columnsOf = (o: Deal) => Object.fromEntries(COLUMNS.map((c) => [c, o[c]]));

async function setDate(id: string, date: string | null, d: Driver = owner()): Promise<void> {
  ok(await d.call('opportunities.update', { id, expectedCloseDate: date }), `setting the close date to ${date} over ${d.surface}`);
}

const pipelineIs = (p: PipelineOut) => ({ field: 'pipelineId', op: 'is', value: p.id });
const inPipeline = (p: PipelineOut, ...conditions: Record<string, unknown>[]) => ({ all: [pipelineIs(p), ...conditions] });

async function bulk(d: Driver, ids: readonly string[], action: Record<string, unknown>): Promise<{ started: Outcome; job: JobResult | null }> {
  const started = await d.call('records.bulk.start', { kind: 'opportunity', selection: { ids }, action });
  await drain(h);
  return { started, job: started.ok ? await job(d, (started.data as { id: string }).id) : null };
}

const entryIdOf = (outcome: Outcome, what: string) => ok<{ entryId: string }>(outcome, what).entryId;

function refusal(o: Outcome, field: string): string {
  if (o.ok) return 'ok';
  return `${code(o)}${o.error.message.includes(`"${field}"`) || (o.error.fields ?? []).some((f) => f.message.includes(`"${field}"`)) ? ' naming it' : ` for another reason: ${o.error.message}`}`;
}

async function backdate(id: string, days: { stage?: number; status?: number; update?: number }): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [column, n] of [
    ['stage_entered_at', days.stage],
    ['status_changed_at', days.status],
    ['updated_at', days.update],
  ] as const) {
    if (n === undefined) continue;
    params.push(n);
    sets.push(`${column} = now() - make_interval(days => $${params.length})`);
  }
  await h.pools.migrator.query(`UPDATE opportunities SET ${sets.join(', ')} WHERE id = $1`, params);
}

async function exported(d: Driver, ids: readonly string[], columns: readonly string[]): Promise<string[][]> {
  const done = ok<{ count: number; fileId: string | null }>(await d.call('opportunities.export.start', { selection: { ids }, columns }), `exporting ${columns.join(', ')}`);
  return (await download(h, d, done.fileId ?? ''))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => csvCells(`${line}\n`));
}

describe('close-date slips and slip days after real histories', () => {
  it('counts only moves later than the last date it had (kept while cleared), with the days between, through a history on each surface, and every surface reads the same', async () => {
    const p = await pipeline(h, ['New']);
    const out: Record<string, unknown[]> = {};
    for (const s of ['rest', 'cli', 'mcp'] as const) {
      const d = surface(OWNER, s);
      const o = await deal(p, { expectedCloseDate: '2040-01-10' }, d);
      const steps: unknown[] = [slipsOf(await get(o.id, d))];
      for (const date of ['2040-01-25', '2040-01-20', '2040-01-30', null, '2040-01-28', '2040-03-01', '2040-03-01']) {
        await setDate(o.id, date, d);
        steps.push(slipsOf(await get(o.id, d)));
      }
      out[s] = steps;
    }
    const hand = [
      { date: '2040-01-10', slips: 0, days: 0 },
      { date: '2040-01-25', slips: 1, days: 15 },
      { date: '2040-01-20', slips: 1, days: 15 },
      { date: '2040-01-30', slips: 2, days: 25 },
      { date: null, slips: 2, days: 25 },
      { date: '2040-01-28', slips: 2, days: 25 },
      { date: '2040-03-01', slips: 3, days: 58 },
      { date: '2040-03-01', slips: 3, days: 58 },
    ];
    expect(out).toEqual({ rest: hand, cli: hand, mcp: hand });
  });

  it('a first date set later is no slip, a later one after it is; get, the list and a list column agree on every surface', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(p, {});
    await setDate(o.id, '2041-05-01');
    const first = slipsOf(await get(o.id));
    await setDate(o.id, '2041-05-11');
    const out: Record<string, unknown> = {};
    for (const d of driversOf(OWNER)) {
      const got = await get(o.id, d);
      const listed = (await list(d, { filter: pipelineIs(p), columns: [...SLIPS] })).opportunities.find((x) => x.id === o.id);
      out[d.surface] = { get: slipsOf(got), list: listed ? slipsOf(listed) : null, column: listed ? [listed.fields['closeDateSlips'], listed.fields['closeDateSlipDays']] : null };
    }
    const now = { date: '2041-05-11', slips: 1, days: 10 };
    expect({ first, out }).toEqual({
      first: { date: '2041-05-01', slips: 0, days: 0 },
      out: Object.fromEntries(['rest', 'cli', 'mcp'].map((s) => [s, { get: now, list: now, column: [1, 10] }])),
    });
  });

  it('an upsert that moves the date of the Contact’s open Opportunity later counts the slip and its days', async () => {
    const p = await pipeline(h, ['New']);
    const c = await contact(h, {}, owner());
    const o = ok<Deal>(await owner().call('opportunities.create', { name: fresh('Upserted'), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c.id, expectedCloseDate: '2042-03-01' }), 'adding it');
    ok(await owner().call('opportunities.upsert', { pipelineId: p.id, contactId: c.id, expectedCloseDate: '2042-03-21' }), 'upserting a later date');
    const later = slipsOf(await get(o.id));
    ok(await owner().call('opportunities.upsert', { pipelineId: p.id, contactId: c.id, expectedCloseDate: '2042-03-11' }), 'upserting an earlier date');
    expect({ later, earlier: slipsOf(await get(o.id)) }).toEqual({
      later: { date: '2042-03-21', slips: 1, days: 20 },
      earlier: { date: '2042-03-11', slips: 1, days: 20 },
    });
  });

  it('a bulk close-date change counts each later move with its own days, none for an undated one; its undo puts every one back and the undo of that undo counts them again', async () => {
    const p = await pipeline(h, ['New']);
    const jan = await deal(p, { expectedCloseDate: '2040-01-10' });
    const feb = await deal(p, { expectedCloseDate: '2040-02-01' });
    const apr = await deal(p, { expectedCloseDate: '2040-04-01' });
    const none = await deal(p, {});
    const ids = [jan.id, feb.id, apr.id, none.id];
    const read = async () => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, slipsOf(await get(id))] as const)));
    const moved = await bulk(owner(), ids, { type: 'update', field: 'expectedCloseDate', value: '2040-03-01' });
    expect({ done: moved.job?.done, failed: moved.job?.failed }, said(moved.started)).toEqual({ done: 4, failed: 0 });
    const afterBulk = await read();
    const undone = entryIdOf(await undo(owner(), await entryAbout(h, 'records.bulk.start', jan.id)), 'undoing the bulk change');
    const afterUndo = await read();
    ok(await undo(owner(), undone), 'undoing the undo');
    const again = await read();
    const bulked = {
      [jan.id]: { date: '2040-03-01', slips: 1, days: 51 },
      [feb.id]: { date: '2040-03-01', slips: 1, days: 29 },
      [apr.id]: { date: '2040-03-01', slips: 0, days: 0 },
      [none.id]: { date: '2040-03-01', slips: 0, days: 0 },
    };
    expect({ afterBulk, afterUndo, again }).toEqual({
      afterBulk: bulked,
      afterUndo: {
        [jan.id]: { date: '2040-01-10', slips: 0, days: 0 },
        [feb.id]: { date: '2040-02-01', slips: 0, days: 0 },
        [apr.id]: { date: '2040-04-01', slips: 0, days: 0 },
        [none.id]: { date: null, slips: 0, days: 0 },
      },
      again: bulked,
    });
  });

  it('undo of a slip uncounts it and its days, the undo of that undo counts them again, and undoing an earlier date (which moves it later) counts nothing', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(p, { expectedCloseDate: '2040-01-10' });
    await setDate(o.id, '2040-02-10');
    await setDate(o.id, '2040-02-20');
    const twice = slipsOf(await get(o.id));
    const undoEntry = entryIdOf(await undo(owner(), await entryAbout(h, 'opportunities.update', o.id)), 'undoing the second slip');
    const undone = slipsOf(await get(o.id));
    ok(await undo(owner(), undoEntry), 'undoing the undo');
    const redone = slipsOf(await get(o.id));
    const pulled = await deal(p, { expectedCloseDate: '2040-03-10' });
    await setDate(pulled.id, '2040-01-10');
    ok(await undo(owner(), await entryAbout(h, 'opportunities.update', pulled.id)), 'undoing the earlier date');
    const surfaces = { cli: slipsOf(await get(o.id, surface(OWNER, 'cli'))), mcp: slipsOf(await get(o.id, surface(OWNER, 'mcp'))) };
    expect({ twice, undone, redone, pulled: slipsOf(await get(pulled.id)), surfaces }).toEqual({
      twice: { date: '2040-02-20', slips: 2, days: 41 },
      undone: { date: '2040-02-10', slips: 1, days: 31 },
      redone: { date: '2040-02-20', slips: 2, days: 41 },
      pulled: { date: '2040-03-10', slips: 0, days: 0 },
      surfaces: { cli: { date: '2040-02-20', slips: 2, days: 41 }, mcp: { date: '2040-02-20', slips: 2, days: 41 } },
    });
  });

  it('an import that updates an Opportunity keeps its close date, slips and slip days when the file has no date; a dated row moves it later with a slip, an earlier one with none; its undo puts the slip back out; one it adds has none, and its stage’s win %', async () => {
    const p = ok<PipelineOut>(await owner().call('pipelines.create', { name: fresh('Imported'), stages: [{ name: 'New', probability: 25 }] }), 'making a pipeline');
    const email = `${fresh('importer').replaceAll(' ', '.').toLowerCase()}@example.com`;
    const c = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Nadia', lastName: 'Okafor', email }), 'adding the Contact');
    const o = ok<Deal>(await owner().call('opportunities.create', { name: fresh('Matched'), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c.id, expectedCloseDate: '2043-01-10' }), 'adding it');
    await setDate(o.id, '2043-02-10');
    const newEmail = `${fresh('newcomer').replaceAll(' ', '.').toLowerCase()}@example.com`;
    const csv = `name,email,value\nRenamed by import,${email},7000\nAdded by import,${newEmail},100\n`;
    const started = ok<{ id: string; added: number; updated: number; rejected: number }>(
      await owner().call('opportunities.import.start', { fileName: 'deals.csv', contentBase64: b64(csv), pipelineId: p.id, mapping: { name: 'name', email: 'email', value: 'value' } }),
      'importing',
    );
    const done = ok<{ results: { outcome: string; opportunityId: string | null }[] }>(await owner().call('opportunities.import.get', { id: started.id, results: true }), 'reading the import');
    const added = done.results.find((r) => r.outcome === 'added')?.opportunityId ?? '';
    const matched = await get(o.id);
    const fresh_ = await get(added);
    const importDate = async (date: string) =>
      code(
        await owner().call('opportunities.import.start', {
          fileName: 'dated.csv',
          contentBase64: b64(`name,email,close\nDated,${email},${date}\n`),
          pipelineId: p.id,
          mapping: { name: 'name', email: 'email', close: 'expectedCloseDate' },
        }),
      );
    const later = await importDate('2043-09-09');
    const laterEntry = await entryAbout(h, 'opportunities.import.start', o.id);
    const afterLater = slipsOf(await get(o.id));
    const earlier = await importDate('2043-08-01');
    const earlierEntry = await entryAbout(h, 'opportunities.import.start', o.id);
    const afterEarlier = slipsOf(await get(o.id));
    ok(await undo(owner(), earlierEntry), 'undoing the earlier import');
    const undoneEarlier = slipsOf(await get(o.id));
    ok(await undo(owner(), laterEntry), 'undoing the later import');
    const undoneLater = slipsOf(await get(o.id));
    expect({
      counts: [started.added, started.updated, started.rejected],
      matched: { name: matched.name, ...slipsOf(matched) },
      added: { ...slipsOf(fresh_), forecastProbability: fresh_.forecastProbability },
      imports: [later, earlier],
      afterLater,
      afterEarlier,
      undoneEarlier,
      undoneLater,
    }).toEqual({
      counts: [1, 1, 0],
      matched: { name: 'Renamed by import', date: '2043-02-10', slips: 1, days: 31 },
      added: { date: null, slips: 0, days: 0, forecastProbability: 25 },
      imports: ['ok', 'ok'],
      afterLater: { date: '2043-09-09', slips: 2, days: 242 },
      afterEarlier: { date: '2043-08-01', slips: 2, days: 242 },
      undoneEarlier: { date: '2043-09-09', slips: 2, days: 242 },
      undoneLater: { date: '2043-02-10', slips: 1, days: 31 },
    });
  });

  it('undoing a line written before slip days were kept puts the date and slips back and keeps the days it has', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(p, { expectedCloseDate: '2040-01-10' });
    await setDate(o.id, '2040-02-10');
    await setDate(o.id, '2040-02-20');
    await h.pools.migrator.query(
      `UPDATE activity_log_lines SET before = CASE WHEN before IS NULL THEN NULL ELSE before - 'closeDateSlipDays' END, after = CASE WHEN after IS NULL THEN NULL ELSE after - 'closeDateSlipDays' END
        WHERE record_id = $1 AND record_kind = 'opportunity'`,
      [o.id],
    );
    ok(await undo(owner(), await entryAbout(h, 'opportunities.update', o.id)), 'undoing the second slip');
    expect(slipsOf(await get(o.id))).toEqual({ date: '2040-02-10', slips: 1, days: 41 });
  });
});

describe("Opportunities' migration 0012 over Opportunities whose close date moved before it", () => {
  const MIGRATION = path.join(workspaceRoot(), 'packages/modules/opportunities/migrations/0012_close_date_slip_days.sql');
  const backfill = async (): Promise<void> => {
    const sql = readFileSync(MIGRATION, 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');
    const updates = sql
      .split(';')
      .map((s) => s.trim())
      .filter((s) => /^UPDATE\b/i.test(s));
    expect(updates.length, 'the migration backfills with one UPDATE statement').toBe(1);
    for (const statement of updates) await h.pools.migrator.query(statement);
  };
  const asBefore = async (ids: readonly string[]) => {
    await h.pools.migrator.query('UPDATE opportunities SET close_date_slip_days = 0 WHERE id = ANY ($1::uuid[])', [[...ids]]);
  };
  const kept = async (id: string) =>
    (await h.pools.migrator.query<{ slips: number; days: number }>('SELECT close_date_slips AS slips, close_date_slip_days AS days FROM opportunities WHERE id = $1', [id])).rows[0];

  it('backfills each Opportunity’s slip days as its live writes counted them: two slips, an undone slip, an earlier date, a bulk edit, a cleared and reset date, an earlier then later date counted from the earlier one', async () => {
    const p = await pipeline(h, ['New']);
    const twice = await deal(p, { expectedCloseDate: '2043-01-10' });
    await setDate(twice.id, '2043-02-10');
    await setDate(twice.id, '2043-03-10');
    const undone = await deal(p, { expectedCloseDate: '2043-01-10' });
    await setDate(undone.id, '2043-02-10');
    ok(await undo(owner(), await entryAbout(h, 'opportunities.update', undone.id)), 'undoing the slip');
    const earlier = await deal(p, { expectedCloseDate: '2043-05-10' });
    await setDate(earlier.id, '2043-04-10');
    const viaBulk = await deal(p, { expectedCloseDate: '2043-01-10' });
    const moved = await bulk(owner(), [viaBulk.id], { type: 'update', field: 'expectedCloseDate', value: '2043-06-01' });
    expect(moved.job?.done, said(moved.started)).toBe(1);
    await setDate(viaBulk.id, '2043-07-01');
    const reset = await deal(p, { expectedCloseDate: '2043-01-10' });
    await setDate(reset.id, null);
    await setDate(reset.id, '2043-02-10');
    const zigzag = await deal(p, { expectedCloseDate: '2043-03-10' });
    await setDate(zigzag.id, '2043-01-10');
    await setDate(zigzag.id, '2043-02-10');
    await setDate(zigzag.id, '2043-04-10');
    const ids = [twice.id, undone.id, earlier.id, viaBulk.id, reset.id, zigzag.id];
    const live = await Promise.all(ids.map(kept));
    await asBefore(ids);
    const cleared = await Promise.all(ids.map(kept));
    await backfill();
    const migrated = await Promise.all(ids.map(kept));
    const hand = [
      { slips: 2, days: 59 },
      { slips: 0, days: 0 },
      { slips: 0, days: 0 },
      { slips: 2, days: 172 },
      { slips: 1, days: 31 },
      { slips: 2, days: 90 },
    ];
    expect({ live, cleared: cleared.map((x) => x?.days), migrated }).toEqual({ live: hand, cleared: [0, 0, 0, 0, 0, 0], migrated: hand });
    expect(await Promise.all(ids.map(async (id) => (await get(id)).closeDateSlipDays))).toEqual(hand.map((x) => x.days));
  });

  it('over lines written before 0009 (no last date, slips or slip days in them), 0009 and 0012 together count each move later than the date before it, and a date set again after it was cleared as none', async () => {
    const p = await pipeline(h, ['New']);
    const twice = await deal(p, { expectedCloseDate: '2043-01-10' });
    await setDate(twice.id, '2043-02-10');
    await setDate(twice.id, '2043-03-10');
    const zigzag = await deal(p, { expectedCloseDate: '2043-03-10' });
    await setDate(zigzag.id, '2043-01-10');
    await setDate(zigzag.id, '2043-02-10');
    await setDate(zigzag.id, '2043-04-10');
    const reset = await deal(p, { expectedCloseDate: '2043-01-10' });
    await setDate(reset.id, null);
    await setDate(reset.id, '2043-02-10');
    const ids = [twice.id, zigzag.id, reset.id];
    const live = await Promise.all(ids.map(kept));
    await h.pools.migrator.query(
      `UPDATE activity_log_lines SET before = CASE WHEN before IS NULL THEN NULL ELSE before - 'closeDateLast' - 'closeDateSlips' - 'closeDateSlipDays' END,
              after = CASE WHEN after IS NULL THEN NULL ELSE after - 'closeDateLast' - 'closeDateSlips' - 'closeDateSlipDays' END
        WHERE record_id = ANY ($1::uuid[]) AND record_kind = 'opportunity'`,
      [ids],
    );
    await h.pools.migrator.query('UPDATE opportunities SET close_date_slips = 0, close_date_last = NULL, close_date_slip_days = 0 WHERE id = ANY ($1::uuid[])', [ids]);
    const earlier = readFileSync(path.join(workspaceRoot(), 'packages/modules/opportunities/migrations/0009_close_date_slips.sql'), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .split(';')
      .map((x) => x.trim())
      .filter((x) => /^UPDATE\b/i.test(x));
    for (const statement of earlier) await h.pools.migrator.query(statement);
    await backfill();
    expect({ live, migrated: await Promise.all(ids.map(kept)) }).toEqual({
      live: [
        { slips: 2, days: 59 },
        { slips: 2, days: 90 },
        { slips: 1, days: 31 },
      ],
      migrated: [
        { slips: 2, days: 59 },
        { slips: 2, days: 90 },
        { slips: 0, days: 0 },
      ],
    });
  });

  it('known gap: a slip undone and redone before 0012 keeps its slip and is backfilled with no days (slips 1, days 0; 31 live)', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(p, { expectedCloseDate: '2043-01-10' });
    await setDate(o.id, '2043-02-10');
    const undoEntry = entryIdOf(await undo(owner(), await entryAbout(h, 'opportunities.update', o.id)), 'undoing the slip');
    ok(await undo(owner(), undoEntry), 'undoing the undo');
    const live = await kept(o.id);
    await asBefore([o.id]);
    await backfill();
    expect({ live, migrated: await kept(o.id) }).toEqual({ live: { slips: 1, days: 31 }, migrated: { slips: 1, days: 0 } });
  });
});

describe('forecastProbability', () => {
  it("is its stage's win % as stored (33.333 too), 0 for a stage with none, and follows a move and a change of the stage's win %, on every surface", async () => {
    const p = ok<PipelineOut>(
      await owner().call('pipelines.create', {
        name: fresh('Weighted'),
        stages: [
          { name: 'Third', probability: 33.333 },
          { name: 'Half', probability: 50 },
          { name: 'Unknown' },
        ],
      }),
      'making a pipeline',
    );
    const [third, half, unknown] = p.stages.map((s) => s.id);
    const o = await deal(p, { probability: 90 });
    const read = async () => Object.fromEntries(await Promise.all(driversOf(OWNER).map(async (d) => [d.surface, (await get(o.id, d)).forecastProbability] as const)));
    const atThird = await read();
    ok(await owner().call('opportunities.move', { id: o.id, stageId: unknown }), 'moving to a stage with no win %');
    const atUnknown = await read();
    ok(await owner().call('opportunities.move', { id: o.id, stageId: half }), 'moving to Half');
    const atHalf = await read();
    ok(
      await owner().call('pipelines.update', {
        id: p.id,
        stages: [
          { id: third, name: 'Third', probability: 33.333 },
          { id: half, name: 'Half', probability: 12.5 },
          { id: unknown, name: 'Unknown' },
        ],
      }),
      "changing Half's win %",
    );
    const changed = await read();
    const all = (v: number) => ({ rest: v, cli: v, mcp: v });
    expect({ atThird, atUnknown, atHalf, changed }).toEqual({ atThird: all(33.333), atUnknown: all(0), atHalf: all(50), changed: all(12.5) });
  });

  it("is each Opportunity's own win % where its pipeline uses them (0 too), else its stage's, and turns so when the pipeline starts using them", async () => {
    const own = ok<PipelineOut>(await owner().call('pipelines.create', { name: fresh('Own'), stages: [{ name: 'Talk', probability: 40 }] }), 'making a pipeline');
    const seventy = await deal(own, { probability: 70 });
    const zero = await deal(own, { probability: 0 });
    const unset = await deal(own, {});
    const ids = [seventy.id, zero.id, unset.id];
    const read = async (d: Driver = owner()) => Promise.all(ids.map(async (id) => (await get(id, d)).forecastProbability));
    const before = await read();
    ok(await owner().call('pipelines.update', { id: own.id, ownProbability: true }), 'using each one’s own win %');
    const after = { rest: await read(), cli: await read(surface(OWNER, 'cli')), mcp: await read(surface(OWNER, 'mcp')) };
    ok(await owner().call('opportunities.update', { id: unset.id, probability: 15 }), 'giving the third its own');
    const listed = (await list(owner(), { filter: pipelineIs(own), columns: ['forecastProbability'] })).opportunities;
    const byId = Object.fromEntries(listed.map((o) => [o.id, [o.forecastProbability, o.fields['forecastProbability']]]));
    expect({ before, after, listed: ids.map((id) => byId[id]) }).toEqual({
      before: [40, 40, 40],
      after: { rest: [70, 0, 40], cli: [70, 0, 40], mcp: [70, 0, 40] },
      listed: [
        [70, 70],
        [0, 0],
        [15, 15],
      ],
    });
  });
});

describe('days since the last stage change, status change and update', () => {
  const daysOf = (o: Deal) => ({ stage: o.daysSinceStageChange, status: o.daysSinceStatusChange, update: o.daysSinceUpdate });

  it('counts whole days on every surface, and a stage move, a status change and an edit each start their own count again', async () => {
    const p = await pipeline(h, ['New', 'Proposal']);
    const o = await deal(p, {});
    const fresh0 = daysOf(await get(o.id));
    await backdate(o.id, { stage: 9, status: 7, update: 5 });
    const aged = Object.fromEntries(await Promise.all(driversOf(OWNER).map(async (d) => [d.surface, daysOf(await get(o.id, d))] as const)));
    ok(await owner().call('opportunities.move', { id: o.id, stageId: p.stages[1]?.id }), 'moving it to Proposal');
    const afterMove = daysOf(await get(o.id));
    await backdate(o.id, { stage: 4, update: 3 });
    ok(await owner().call('opportunities.status.set', { id: o.id, status: 'won' }), 'winning it');
    const afterWin = daysOf(await get(o.id));
    await backdate(o.id, { status: 2, update: 6 });
    ok(await owner().call('opportunities.update', { id: o.id, name: fresh('Renamed') }), 'renaming it');
    const afterEdit = daysOf(await get(o.id));
    await backdate(o.id, { update: 8 });
    ok(await owner().call('records.tags.add', { recordId: o.id, tags: [fresh('tagged')] }), 'tagging it');
    const afterTag = daysOf(await get(o.id));
    expect({ fresh0, aged, afterMove, afterWin, afterEdit, afterTag }).toEqual({
      fresh0: { stage: 0, status: 0, update: 0 },
      aged: { rest: { stage: 9, status: 7, update: 5 }, cli: { stage: 9, status: 7, update: 5 }, mcp: { stage: 9, status: 7, update: 5 } },
      afterMove: { stage: 0, status: 7, update: 0 },
      afterWin: { stage: 4, status: 0, update: 0 },
      afterEdit: { stage: 4, status: 2, update: 0 },
      afterTag: { stage: 4, status: 2, update: 0 },
    });
  });

  it('counts UTC days, not 24 hours: a change one second before today began (UTC) is 1 day ago, one at its start 0, and one in the future 0', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(p, {});
    const midnight = "(date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";
    await h.pools.migrator.query(
      `UPDATE opportunities SET stage_entered_at = ${midnight} - interval '1 second', status_changed_at = ${midnight}, updated_at = now() + interval '3 days' WHERE id = $1`,
      [o.id],
    );
    expect(daysOf(await get(o.id))).toEqual({ stage: 1, status: 0, update: 0 });
  });
});

describe('the six columns as filters, sorts, list columns, smart lists and export columns', () => {
  async function three() {
    const p = ok<PipelineOut>(
      await owner().call('pipelines.create', {
        name: fresh('Columns'),
        stages: [{ name: 'A', probability: 50 }, { name: 'B', probability: 33.333 }, { name: 'C' }, { name: 'D', probability: 75 }],
      }),
      'making a pipeline',
    );
    const [sa, sb, sc] = p.stages.map((s) => s.id);
    const a = await deal(p, { stageId: sa, expectedCloseDate: '2040-01-01' });
    await setDate(a.id, '2040-01-21');
    await setDate(a.id, '2040-02-10');
    const b = await deal(p, { stageId: sb, expectedCloseDate: '2040-01-01' });
    await setDate(b.id, '2040-01-06');
    const c = await deal(p, { stageId: sc });
    await backdate(a.id, { stage: 20, status: 30, update: 10 });
    await backdate(b.id, { stage: 2, status: 3, update: 1 });
    const values: Record<Column, [number, number, number]> = {
      closeDateSlips: [2, 1, 0],
      closeDateSlipDays: [40, 5, 0],
      forecastProbability: [50, 33.333, 0],
      daysSinceStageChange: [20, 2, 0],
      daysSinceStatusChange: [30, 3, 0],
      daysSinceUpdate: [10, 1, 0],
    };
    return { p, a: a.id, b: b.id, c: c.id, values };
  }

  it('the answers carry the values worked by hand', async () => {
    const { a, b, c, values } = await three();
    const got = await Promise.all([a, b, c].map(async (id) => columnsOf(await get(id))));
    expect(got).toEqual([0, 1, 2].map((i) => Object.fromEntries(COLUMNS.map((col) => [col, values[col][i]]))));
  });

  it('each filters with is, more than, less than and between and sorts both ways, on REST, the CLI and MCP', async () => {
    const { p, a, b, c, values } = await three();
    const ids = [a, b, c];
    const out: Record<string, unknown> = {};
    const hand: Record<string, unknown> = {};
    for (const d of driversOf(OWNER)) {
      for (const field of COLUMNS) {
        const [va, vb, vc] = values[field];
        const listIds = async (filter: Record<string, unknown> | null, sort?: 'asc' | 'desc') =>
          (await list(d, { filter: filter ? inPipeline(p, filter) : pipelineIs(p), ...(sort ? { sort: [{ field, direction: sort }] } : {}) })).opportunities.map((o) => o.id);
        const sorted = (xs: string[]) => [...xs].sort();
        out[`${d.surface} ${field}`] = {
          is: await listIds({ field, op: 'is', value: vb }),
          moreThan: sorted(await listIds({ field, op: 'more_than', value: vb })),
          lessThan: sorted(await listIds({ field, op: 'less_than', value: vb })),
          between: sorted(await listIds({ field, op: 'between', value: [vc, vb] })),
          asc: await listIds(null, 'asc'),
          desc: await listIds(null, 'desc'),
        };
        expect(va > vb && vb > vc, `guard: ${field} is ordered a > b > c`).toBe(true);
        hand[`${d.surface} ${field}`] = { is: [b], moreThan: [a], lessThan: [c], between: sorted([b, c]), asc: [c, b, a], desc: [a, b, c] };
      }
    }
    expect(ids.length).toBe(3);
    expect(out).toEqual(hand);
  });

  it('each is a list column carrying the answer’s own value, on REST, the CLI and MCP', async () => {
    const { p, a, b, c, values } = await three();
    const out: Record<string, unknown> = {};
    for (const d of driversOf(OWNER)) {
      const listed = (await list(d, { filter: pipelineIs(p), columns: [...COLUMNS], sort: [{ field: 'closeDateSlips', direction: 'desc' }] })).opportunities;
      out[d.surface] = listed.map((o) => [o.id, COLUMNS.map((col) => o.fields[col])]);
    }
    const hand = [a, b, c].map((id, i) => [id, COLUMNS.map((col) => values[col][i])]);
    expect(out).toEqual({ rest: hand, cli: hand, mcp: hand });
  });

  it('a smart list on each filters, sorts and shows it, and follows a change', async () => {
    const { p, a, b, c } = await three();
    const out: Record<string, unknown> = {};
    const saved: Record<string, string> = {};
    const conditions: Record<Column, Record<string, unknown>> = {
      closeDateSlips: { field: 'closeDateSlips', op: 'more_than', value: 0 },
      closeDateSlipDays: { field: 'closeDateSlipDays', op: 'more_than', value: 4 },
      forecastProbability: { field: 'forecastProbability', op: 'more_than', value: 5 },
      daysSinceStageChange: { field: 'daysSinceStageChange', op: 'more_than', value: 1 },
      daysSinceStatusChange: { field: 'daysSinceStatusChange', op: 'more_than', value: 1 },
      daysSinceUpdate: { field: 'daysSinceUpdate', op: 'more_than', value: 0 },
    };
    for (const field of COLUMNS) {
      const made = ok<{ id: string }>(
        await owner().call('records.smart-lists.save', { kind: 'opportunity', name: fresh(`On ${field}`), filter: inPipeline(p, conditions[field]), columns: [field], sort: [{ field, direction: 'asc' }] }),
        `saving a smart list on ${field}`,
      );
      saved[field] = made.id;
      const listed = (await list(owner(), { smartListId: made.id })).opportunities;
      out[field] = listed.map((o) => o.id);
    }
    expect(out).toEqual(Object.fromEntries(COLUMNS.map((f) => [f, [b, a]])));
    for (const date of ['2040-01-01', '2040-01-02', '2040-01-03', '2040-01-04']) await setDate(c, date);
    ok(await owner().call('opportunities.move', { id: c, stageId: p.stages[3]?.id }), 'moving c to D');
    const after: Record<string, string[]> = {};
    for (const field of COLUMNS) after[field] = (await list(owner(), { smartListId: saved[field] ?? '' })).opportunities.map((o) => o.id);
    expect(after).toEqual({
      closeDateSlips: [b, a, c],
      closeDateSlipDays: [b, a],
      forecastProbability: [b, a, c],
      daysSinceStageChange: [b, a],
      daysSinceStatusChange: [b, a],
      daysSinceUpdate: [b, a],
    });
  });

  it('exports each as a column with the value the Opportunity answers', async () => {
    const { a, b, c, values } = await three();
    const rows = await exported(owner(), [a, b, c], ['name', ...COLUMNS]);
    expect(rows[0]).toEqual(['name', ...COLUMNS]);
    const out: Record<string, string[]> = {};
    for (const id of [a, b, c]) {
      const o = await get(id);
      out[id] = rows.find((r) => r[0] === o.name)?.slice(1) ?? [];
    }
    expect(out).toEqual(Object.fromEntries([a, b, c].map((id, i) => [id, COLUMNS.map((col) => String(values[col][i]))])));
  });

  it('board cards offer and take each of the six', async () => {
    const offered = ok<{ offered: string[] }>(await owner().call('opportunities.board.cards.set', { fields: [] }), 'reading what cards offer').offered;
    const took = ok<{ fields: string[] }>(await owner().call('opportunities.board.cards.set', { fields: [...COLUMNS] }), 'choosing the six');
    ok(await owner().call('opportunities.board.cards.set', { fields: [] }), 'clearing the cards');
    expect({ offered: COLUMNS.filter((c) => offered.includes(c)), took: took.fields }).toEqual({ offered: [...COLUMNS], took: [...COLUMNS] });
  });

  it('a bulk update refuses to set any of them, as no tool writes them', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(p, {});
    const out: Record<string, string> = {};
    for (const field of COLUMNS) {
      const started = await bulk(owner(), [o.id], { type: 'update', field, value: 3 });
      out[field] = started.started.ok ? `started, ${JSON.stringify(started.job?.done)} done` : code(started.started);
    }
    const unchanged = columnsOf(await get(o.id));
    expect({ out, unchanged }).toEqual({
      out: Object.fromEntries(COLUMNS.map((f) => [f, 'invalid_input'])),
      unchanged: { closeDateSlips: 0, closeDateSlipDays: 0, forecastProbability: 0, daysSinceStageChange: 0, daysSinceStatusChange: 0, daysSinceUpdate: 0 },
    });
  });
});

describe('a Role that hides a field the columns tell of', () => {
  async function slipped() {
    const p = ok<PipelineOut>(await owner().call('pipelines.create', { name: fresh('Hidden'), stages: [{ name: 'New', probability: 20 }] }), 'making a pipeline');
    const o = await deal(p, { expectedCloseDate: '2044-01-10' });
    await setDate(o.id, '2044-02-10');
    await backdate(o.id, { stage: 6, status: 5, update: 4 });
    return { p, id: o.id };
  }

  async function probe(who: string, p: PipelineOut, id: string) {
    const answers: Record<string, unknown> = {};
    const refusals: Record<string, Record<string, string>> = {};
    for (const d of driversOf(who)) {
      const got = await get(id, d);
      const listed = (await list(d, { filter: pipelineIs(p) })).opportunities.find((o) => o.id === id);
      const seen = (o: Deal | undefined) => (o ? Object.fromEntries([...COLUMNS, 'closeDateLast'].map((c) => [c, o[c as Column] ?? null])) : null);
      answers[d.surface] = { get: seen(got), list: seen(listed) };
      const r: Record<string, string> = {};
      for (const field of COLUMNS) {
        r[`filter ${field}`] = refusal(await d.call('opportunities.list', { filter: inPipeline(p, { field, op: 'more_than', value: -1 }) }), field);
        r[`sort ${field}`] = refusal(await d.call('opportunities.list', { filter: pipelineIs(p), sort: [{ field, direction: 'desc' }] }), field);
        r[`column ${field}`] = refusal(await d.call('opportunities.list', { filter: pipelineIs(p), columns: [field] }), field);
      }
      refusals[d.surface] = r;
    }
    const d = rest(h, who);
    const other: Record<string, string> = {};
    const offered = ok<{ offered: string[] }>(await d.call('opportunities.board.cards.set', { fields: [] }), 'reading what cards offer').offered;
    for (const field of COLUMNS) {
      other[`smart list ${field}`] = refusal(await d.call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Hidden'), filter: null, columns: [field], sort: [] }), field);
      other[`export ${field}`] = refusal(await d.call('opportunities.export.start', { selection: { ids: [id] }, columns: ['name', field] }), field);
      other[`card ${field}`] = refusal(await d.call('opportunities.board.cards.set', { fields: [field] }), field);
      other[`offered ${field}`] = offered.includes(field) ? 'offered' : 'not offered';
    }
    ok(await d.call('opportunities.board.cards.set', { fields: [] }), 'clearing the cards');
    const unknown = await d.call('opportunities.list', { filter: { field: 'noSuchField', op: 'not_empty' } });
    const message = said(unknown);
    const named = [...COLUMNS, 'closeDateLast', 'expectedCloseDate', 'closedOn', 'statusChangedAt'].filter((f) => new RegExp(`\\b${f}\\b`).test(message));
    return { answers, refusals, other, unknown: code(unknown), named };
  }

  function expected(hidden: readonly Column[], extraHidden: readonly string[] = []) {
    const values: Record<Column, number> = { closeDateSlips: 1, closeDateSlipDays: 31, forecastProbability: 20, daysSinceStageChange: 6, daysSinceStatusChange: 5, daysSinceUpdate: 4 };
    const seen = { ...Object.fromEntries(COLUMNS.map((c) => [c, hidden.includes(c) ? null : values[c]])), closeDateLast: null };
    const refused = (field: Column) => (hidden.includes(field) ? 'invalid_input naming it' : 'ok');
    const r = Object.fromEntries(COLUMNS.flatMap((f) => [`filter ${f}`, `sort ${f}`, `column ${f}`].map((k) => [k, refused(f)])));
    return {
      answers: Object.fromEntries(['rest', 'cli', 'mcp'].map((s) => [s, { get: seen, list: seen }])),
      refusals: { rest: r, cli: r, mcp: r },
      other: Object.fromEntries(
        COLUMNS.flatMap((f) => [
          [`smart list ${f}`, refused(f)],
          [`export ${f}`, refused(f)],
          [`card ${f}`, refused(f)],
          [`offered ${f}`, hidden.includes(f) ? 'not offered' : 'offered'],
        ]),
      ),
      unknown: 'invalid_input',
      named: [...COLUMNS.filter((c) => !hidden.includes(c)), ...['expectedCloseDate', 'closedOn', 'statusChangedAt'].filter((f) => !extraHidden.includes(f))],
    };
  }

  it('the Owner reads all six and may use each; the unknown-field message names them all (closeDateLast, no field, is left out)', async () => {
    const { p, id } = await slipped();
    const seen = await probe(OWNER, p, id);
    expect(seen).toEqual(expected([]));
  });

  it('hiding expectedCloseDate loses closeDateSlips and closeDateSlipDays on every surface, and keeps daysSinceStatusChange', async () => {
    const { p, id } = await slipped();
    const seen = await asRole(h, 'Sam', { ...DEALS, hiddenFields: ['expectedCloseDate'] }, () => probe('Sam', p, id));
    expect(seen).toEqual(expected(['closeDateSlips', 'closeDateSlipDays'], ['expectedCloseDate']));
  });

  it('hiding closedOn loses daysSinceStatusChange on every surface, and keeps the slips', async () => {
    const { p, id } = await slipped();
    const seen = await asRole(h, 'Sam', { ...DEALS, hiddenFields: ['closedOn'] }, () => probe('Sam', p, id));
    expect(seen).toEqual(expected(['daysSinceStatusChange'], ['closedOn', 'statusChangedAt']));
  });

  it('hiding statusChangedAt loses daysSinceStatusChange on every surface, and keeps the slips', async () => {
    const { p, id } = await slipped();
    const seen = await asRole(h, 'Sam', { ...DEALS, hiddenFields: ['statusChangedAt'] }, () => probe('Sam', p, id));
    expect(seen).toEqual(expected(['daysSinceStatusChange'], ['statusChangedAt']));
  });

  it('hiding expectedCloseDate leaves the slip days out of the Activity log and out of an export by the Owner’s smart list', async () => {
    const { p, id } = await slipped();
    const ownerLog = JSON.stringify(ok(await owner().call('activity-log.list', { recordId: id }), 'the Owner reading its log'));
    expect(ownerLog.includes('closeDateSlipDays'), 'guard: the Owner reads the slip days in the log').toBe(true);
    const shared = ok<{ id: string }>(
      await owner().call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Slipped'), filter: inPipeline(p, { field: 'closeDateSlips', op: 'more_than', value: 0 }), columns: ['closeDateSlipDays'], sort: [] }),
      'saving a smart list on the slips',
    );
    ok(await owner().call('records.smart-lists.share', { id: shared.id, userIds: [userId(h, 'Sam')], wholeSubAccount: false }), 'sharing it with Sam');
    expect((await list(owner(), { smartListId: shared.id })).opportunities.map((o) => o.id), 'guard: the Owner lists it').toEqual([id]);
    const seen = await asRole(h, 'Sam', { ...DEALS, hiddenFields: ['expectedCloseDate'] }, async () => {
      const log = JSON.stringify(ok(await sam().call('activity-log.list', { recordId: id }), 'Sam reading its log'));
      const viaList = await list(sam(), { smartListId: shared.id });
      return { logKeys: ['closeDateSlips', 'closeDateSlipDays', 'closeDateLast'].filter((k) => log.includes(k)), viaList: viaList.opportunities.map((o) => o.id), leak: JSON.stringify(viaList).includes('closeDateSlip') };
    });
    expect(seen).toEqual({ logKeys: [], viaList: [], leak: false });
  });
});

describe('who sees the columns', () => {
  it('another Sub-account sees none of them: not found on every surface, and its filters, sorts, smart lists and exports list none of Acme’s', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(p, { expectedCloseDate: '2045-01-10' });
    await setDate(o.id, '2045-02-10');
    const out: Record<string, unknown> = {};
    for (const who of ['Birch Admin', OWNER]) {
      for (const d of driversOf(who, 'Birch')) {
        const listed = await list(d, { filter: { field: 'closeDateSlips', op: 'more_than', value: 0 }, sort: [{ field: 'closeDateSlipDays', direction: 'desc' }], columns: [...COLUMNS], limit: 500 });
        out[`${who} ${d.surface}`] = {
          get: code(await d.call('opportunities.get', { id: o.id })),
          acmeListed: listed.opportunities.filter((x) => x.id === o.id).length,
          leak: JSON.stringify(listed).includes(o.id),
        };
      }
      const d = rest(h, who, 'Birch');
      const exportedOne = await d.call('opportunities.export.start', { selection: { ids: [o.id] }, columns: ['name', ...COLUMNS] });
      const list_ = ok<{ id: string }>(
        await d.call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Birch slips'), filter: { field: 'closeDateSlipDays', op: 'more_than', value: 0 }, columns: [...COLUMNS], sort: [] }),
        'saving a smart list in Birch',
      );
      const viaList = await list(d, { smartListId: list_.id, limit: 500 });
      const exportsNothing = exportedOne.ok ? (exportedOne.data as { count: number }).count === 0 : code(exportedOne) === 'not_found';
      out[`${who} other`] = { exportsNothing, exportAnswer: said(exportedOne).includes(o.name) ? 'names it' : 'clean', smartList: viaList.opportunities.filter((x) => x.id === o.id).length };
    }
    const none = { get: 'not_found', acmeListed: 0, leak: false };
    const other = { exportsNothing: true, exportAnswer: 'clean', smartList: 0 };
    expect(out).toEqual({
      'Birch Admin rest': none,
      'Birch Admin cli': none,
      'Birch Admin mcp': none,
      'Birch Admin other': other,
      [`${OWNER} rest`]: none,
      [`${OWNER} cli`]: none,
      [`${OWNER} mcp`]: none,
      [`${OWNER} other`]: other,
    });
  });

  it('an "assigned to me only" User filters, sorts and counts only her own, on every surface; the Owner counts both', async () => {
    const p = await pipeline(h, ['New']);
    const make = async (ownerId: string) => {
      const o = await deal(p, { ownerId, expectedCloseDate: '2046-01-10' });
      await setDate(o.id, '2046-01-20');
      return o.id;
    };
    const hers = await make(userId(h, 'Kim'));
    const his = await make(userId(h, 'Sam'));
    const filter = inPipeline(p, { field: 'closeDateSlipDays', op: 'is', value: 10 });
    const read = async (d: Driver) => {
      const l = await list(d, { filter, sort: [{ field: 'daysSinceUpdate', direction: 'asc' }], columns: ['closeDateSlips'] });
      return { count: l.count, ids: l.opportunities.map((o) => o.id).sort() };
    };
    const kimSees = await asAssigned(h, 'Kim', async () => {
      const out: Record<string, unknown> = {};
      for (const d of driversOf('Kim')) out[d.surface] = await read(d);
      out['his'] = code(await kim().call('opportunities.get', { id: his }));
      return out;
    });
    const mine = { count: 1, ids: [hers] };
    expect({ kimSees, owner: await read(owner()) }).toEqual({
      kimSees: { rest: mine, cli: mine, mcp: mine, his: 'not_found' },
      owner: { count: 2, ids: [hers, his].sort() },
    });
  });
});
