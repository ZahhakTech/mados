// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantContext } from '@mados/shared';
import { defineTool, type AnyTool, type Runtime } from '@mados/tools';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, defaultTools, type Harness, type Outcome } from '../src/index.ts';
import { ADMIN, allDay, book, freshDay, roomCalendar } from './attack-calendars.ts';
import { download } from './attack-contacts.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { OWNER, STAFF_ACTIONS, asRole, entryOf, ok, rest } from './attack-records.ts';
import { key, live, type Step } from './attack-workflows.ts';

const COMPOUND = 'score-fixture.edit-and-score';

function compoundTool(): AnyTool {
  return defineTool({
    name: COMPOUND,
    title: "Edit a Contact and change its score",
    description: "Test only: sets a Contact's city (contacts.update) and adds points to its engagement score (contacts.engagement-score.modify), in one call.",
    input: z.object({ id: z.uuid(), city: z.string().min(1).max(100), points: z.number().int().min(1).max(1000) }),
    output: z.object({ done: z.boolean() }),
    scope: 'sub-account',
    tables: ['contacts'],
    actionClass: 'reversible',
    undo: { tool: 'activity-log.undo' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'edit' },
    principals: ['user'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    calls: ['contacts.update', 'contacts.engagement-score.modify'],
    examples: [{ id: '01890a5d-ac96-7a7e-8000-000000000000', city: 'Leiden', points: 5 }],
    handler: async (input, context) => {
      const edited = await context.tools.call('contacts.update', { id: input.id, city: input.city });
      if (!edited.ok) throw new Error(`contacts.update: ${edited.error.code} ${edited.error.message}`);
      const scored = await context.tools.call('contacts.engagement-score.modify', { id: input.id, action: 'add', points: input.points });
      if (!scored.ok) throw new Error(`contacts.engagement-score.modify: ${scored.error.code} ${scored.error.message}`);
      return { done: true };
    },
  });
}

let h: Harness;
let runtimeOf: (() => Runtime) | null = null;
beforeAll(async () => {
  h = await boot({
    template: await acceptanceTemplate(),
    engine: true,
    tools: (deps) => {
      runtimeOf = deps.runtime;
      return [...defaultTools(deps), compoundTool()];
    },
  });
  await h.pools.admin.query(`
    CREATE TABLE IF NOT EXISTS public.e2e_score_firings (seen_at timestamptz NOT NULL DEFAULT clock_timestamp(), row jsonb NOT NULL);
    CREATE OR REPLACE FUNCTION public.e2e_score_firing() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
    BEGIN
      IF NEW.tool = 'contacts.engagement-score.apply' AND NEW.key NOT LIKE '%:race:%' THEN INSERT INTO public.e2e_score_firings (row) VALUES (to_jsonb(NEW)); END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS e2e_score_firing ON engine.scheduled_event;
    CREATE TRIGGER e2e_score_firing AFTER INSERT ON engine.scheduled_event FOR EACH ROW EXECUTE FUNCTION public.e2e_score_firing();
  `);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 10 * 60_000;
const owner = () => rest(h, OWNER);
const admin = () => rest(h, ADMIN);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message.slice(0, 200)}`);
const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const log = (what: string, value: unknown) => console.log(`SCORE-EDGES ${what} ${JSON.stringify(value)}`);
let n = 0;

async function setRules(rules: Record<string, unknown>[]): Promise<void> {
  ok(await owner().call('contacts.engagement-score.rules.set', { rules }), 'the Owner setting the scoring rules');
}

async function patient(firstName: string, lastName: string): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase().replace(/[^a-z0-9.@-]/g, '');
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

async function scoreOf(id: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ score: number }>('SELECT score FROM contact_scores WHERE contact_id = $1', [id]);
  return rows[0]?.score ?? 0;
}

async function settle(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await h.engine?.settle();
    await pause(100);
  }
}

async function scoreReaching(id: string, want: number, ms = 30_000): Promise<number> {
  let now = await scoreOf(id);
  for (const until = Date.now() + ms; now !== want && Date.now() < until; ) {
    await settle(1);
    await pause(200);
    now = await scoreOf(id);
  }
  return now;
}

async function scoreRowsOf(id: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>(
    'SELECT ((SELECT count(*) FROM contact_scores WHERE contact_id = $1) + (SELECT count(*) FROM contact_score_events WHERE contact_id = $1))::text AS n',
    [id],
  );
  return Number(rows[0]?.n ?? 0);
}

async function leftOf(id: string): Promise<{ scores: number; events: number }> {
  const { rows } = await h.pools.admin.query<{ scores: string; events: string }>(
    'SELECT (SELECT count(*) FROM contact_scores WHERE contact_id = $1)::text AS scores, (SELECT count(*) FROM contact_score_events WHERE contact_id = $1)::text AS events',
    [id],
  );
  return { scores: Number(rows[0]?.scores ?? 0), events: Number(rows[0]?.events ?? 0) };
}

async function eventsOf(id: string): Promise<{ eventId: string; mergedFrom: string[] }[]> {
  const { rows } = await h.pools.admin.query<{ event_id: string; merged_from: string[] }>(
    'SELECT event_id::text, merged_from::text[] AS merged_from FROM contact_score_events WHERE contact_id = $1 ORDER BY event_id',
    [id],
  );
  return rows.map((r) => ({ eventId: r.event_id, mergedFrom: r.merged_from }));
}

async function eventsReaching(id: string, count: number, ms = 30_000): Promise<number> {
  let now = (await eventsOf(id)).length;
  for (const until = Date.now() + ms; now < count && Date.now() < until; ) {
    await settle(1);
    await pause(200);
    now = (await eventsOf(id)).length;
  }
  return now;
}

async function erase(id: string, what: string): Promise<void> {
  ok(await owner().call('contacts.erase', { id }), what);
  await erasureDone(id);
}
async function erasureDone(id: string): Promise<boolean> {
  const done = async () => (await h.pools.admin.query('SELECT 1 FROM contact_erasures WHERE contact_id = $1 AND completed_at IS NOT NULL', [id])).rows.length > 0;
  for (let i = 0; i < 100 && !(await done()); i++) await pause(200);
  return done();
}

async function linesHoldingScore(id: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM activity_log_lines WHERE record_id = $1 AND (before ? 'engagementScore' OR after ? 'engagementScore')",
    [id],
  );
  return Number(rows[0]?.n ?? 0);
}

async function purgeAcme(): Promise<string[]> {
  const acme = h.world.subAccount('Acme');
  const platform: TenantContext = { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'system', id: 'due-events' }, permissionVersion: 1 };
  return h.db.withTenantClient(platform, async (c: PoolClient) => (await c.query<{ ids: string[] }>('SELECT tenancy.purge_trash(now(), 1000)::text[] AS ids')).rows[0]?.ids ?? []);
}

async function countedFor(id: string): Promise<number[]> {
  const { rows } = await h.pools.admin.query<{ points: number }>('SELECT points FROM contact_score_events WHERE contact_id = $1', [id]);
  return rows.map((r) => r.points).sort((a, b) => a - b);
}

const modify = (id: string, action: 'add' | 'subtract' | 'set', points: number, who = owner()) => who.call('contacts.engagement-score.modify', { id, action, points });

async function workflow(trigger: { kind: string; options?: Record<string, unknown> }, steps: Step[]): Promise<string> {
  const linked = steps.map((s, i) => ({ ...s, next: steps[i + 1]?.id ?? null }));
  return (await live(h, { format: 1, triggers: [{ id: key('t'), kind: trigger.kind, options: trigger.options ?? {}, filter: null, start: linked[0]?.id ?? null }], steps: linked, settings: { reentry: true } })).id;
}
const noteStep = (body: string): Step => ({ id: key('n'), kind: 'note', body });
async function unpublish(ids: string[]): Promise<void> {
  for (const id of ids) await owner().call('workflows.unpublish', { id });
}
async function runsOf(workflowId: string, recordId: string): Promise<number> {
  const listed = ok<{ enrollments: { test?: boolean }[] }>(await owner().call('workflows.enrollments.list', { workflowId, recordId, limit: 50 }), 'listing the runs');
  return listed.enrollments.filter((e) => e.test !== true).length;
}
async function notesOn(id: string): Promise<string[]> {
  const listed = ok<{ entries: { summary: string }[] }>(await owner().call('records.timeline.list', { recordId: id, types: ['note'] }), 'reading the notes');
  return listed.entries.map((e) => e.summary).sort();
}
async function notesReaching(id: string, pattern: RegExp, count: number, ms = 30_000): Promise<string[]> {
  let now = (await notesOn(id)).filter((s) => pattern.test(s));
  for (const until = Date.now() + ms; now.length < count && Date.now() < until; ) {
    await settle(1);
    await pause(200);
    now = (await notesOn(id)).filter((s) => pattern.test(s));
  }
  await settle(2);
  return (await notesOn(id)).filter((s) => pattern.test(s));
}

const booking = (calendarId: string, contactId: string, day: string, time: string) => book(admin(), { calendarId, contactId, start: `${day}T${time}:00.000Z` }, `booking at ${time}`);

interface DueRow extends Record<string, unknown> {
  event_id: string;
  record_id: string;
  account_id: string;
  sub_account_id: string;
  type: string;
  record_kind: string;
  data: Record<string, unknown>;
}

async function firingOf(contactId: string): Promise<DueRow> {
  const { rows } = await h.pools.admin.query<{ row: DueRow }>("SELECT row FROM public.e2e_score_firings WHERE row ->> 'record_id' = $1 ORDER BY seen_at DESC LIMIT 1", [contactId]);
  const row = rows[0]?.row;
  if (!row) throw new Error(`no firing for ${contactId}`);
  return row;
}

async function dueRows(template: DueRow, contactId: string, count: number): Promise<DueRow[]> {
  const out: DueRow[] = [];
  for (let i = 0; i < count; i++) {
    const { rows } = await h.pools.admin.query<{ a: string; b: string }>('SELECT gen_random_uuid()::text AS a, gen_random_uuid()::text AS b');
    const facts = (template.data['facts'] ?? {}) as Record<string, unknown>;
    const row: DueRow = {
      ...template,
      key: `${String(template['key'])}:race:${++n}`,
      record_id: contactId,
      event_id: rows[0]?.a ?? '',
      attempts: 1,
      run_at: '2000-01-01T00:00:00.000Z',
      missed_at: null,
      data: { ...template.data, facts: { ...facts, eventId: rows[0]?.b ?? '' } },
    };
    await h.pools.admin.query('INSERT INTO engine.scheduled_event SELECT * FROM jsonb_populate_record(NULL::engine.scheduled_event, $1::jsonb)', [JSON.stringify(row)]);
    out.push(row);
  }
  return out;
}

async function applyOne(row: DueRow): Promise<string> {
  if (!runtimeOf) throw new Error('no runtime');
  const result = await runtimeOf().run(
    'contacts.engagement-score.apply',
    { eventId: row.event_id, type: row.type, recordKind: row.record_kind, recordId: row.record_id, data: row.data, activityId: null, occurredAt: new Date().toISOString() },
    { tenant: { accountId: row.account_id, subAccountId: row.sub_account_id, principal: { kind: 'system', id: 'due-events' }, permissionVersion: 1 }, surface: 'workflow', operationId: `due.${row.event_id}` },
  );
  return result.ok ? `ok ${JSON.stringify(result.data)}` : `${result.error.code}: ${result.error.message}`;
}

async function waiting(pattern: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1",
    [pattern],
  );
  return Number(rows[0]?.n ?? 0);
}
async function waitingFor(pattern: string, count: number, ms = 20_000): Promise<number> {
  let now = await waiting(pattern);
  for (const until = Date.now() + ms; now < count && Date.now() < until; ) {
    await pause(25);
    now = await waiting(pattern);
  }
  return now;
}

async function holding(sql: string, params: unknown[]): Promise<{ release: () => Promise<void> }> {
  const client: PoolClient = await h.pools.admin.connect();
  await client.query('BEGIN');
  await client.query(sql, params);
  return {
    release: async () => {
      try {
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    },
  };
}
const SCORE_ROW_LOCK = '%FROM contact_scores%FOR UPDATE%';
const RECORD_HOLD = '%FROM records%FOR SHARE%';

describe('two firings of a capped rule at once on one Contact', () => {
  it("regression: two or three firings of a rule (10 points, capped at 15 for good) handed to the apply tool at once on one Contact give the cap and no more: parked on the score's row, parked on the Contact with no score row yet, and fired at once over rounds; no deadlock", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 10, cap: { points: 15, days: null } }]);
    const nora = await patient('Nora', 'Haddad');
    await booking(cal.id, nora, freshDay(1), '09:00');
    const first = await scoreReaching(nora, 10);
    const template = await firingOf(nora);
    const deadlocksBefore = await deadlocksAtStart(h);
    const out: Record<string, unknown> = { first };
    await h.engine!.stop();
    try {
      {
        const rows = await dueRows(template, nora, 2);
        const held = await holding('SELECT 1 FROM contact_scores WHERE contact_id = $1 FOR UPDATE', [nora]);
        const calls = rows.map((r) => applyOne(r));
        const parked = await waitingFor(SCORE_ROW_LOCK, 2);
        await held.release();
        out['parkedOnScore'] = { parked, answers: (await Promise.all(calls)).map((a) => a.slice(0, 2)), score: await scoreOf(nora), counted: await countedFor(nora) };
      }
      {
        const ivo = await patient('Ivo', 'Marsh');
        const rows = await dueRows(template, ivo, 2);
        const held = await holding('SELECT 1 FROM records WHERE id = $1 FOR UPDATE', [ivo]);
        const calls = rows.map((r) => applyOne(r));
        const parked = await waitingFor(RECORD_HOLD, 2);
        await held.release();
        out['parkedOnContact'] = { parked, answers: (await Promise.all(calls)).map((a) => a.slice(0, 2)), score: await scoreOf(ivo), counted: await countedFor(ivo) };
      }
      const rounds: unknown[] = [];
      for (let round = 0; round < 6; round++) {
        const who = await patient('Round', `Patient${round}`);
        const rows = await dueRows(template, who, 3);
        const answers = await Promise.all(rows.map((r) => applyOne(r)));
        rounds.push({ answers: answers.map((a) => a.slice(0, 2)), score: await scoreOf(who), counted: await countedFor(who) });
      }
      out['atOnce'] = rounds;
    } finally {
      await h.engine!.deploy();
    }
    out['deadlocks'] = (await settledDeadlocks(h)) - deadlocksBefore;
    log('two firings at once', out);
    expect(out).toEqual({
      first: 10,
      parkedOnScore: { parked: 2, answers: ['ok', 'ok'], score: 15, counted: [0, 5, 10] },
      parkedOnContact: { parked: 2, answers: ['ok', 'ok'], score: 15, counted: [5, 10] },
      atOnce: Array.from({ length: 6 }, () => ({ answers: ['ok', 'ok', 'ok'], score: 15, counted: [0, 5, 10] })),
      deadlocks: 0,
    });
  }, SLOW);
});

interface MergeUndo {
  scores: { merged: number; moved: number; rosa: number; elena: number };
  undoLine: { from: unknown; to: unknown };
  undoNotes: string[];
  control: { scores: { ana: number; ben: number }; undoLine: { from: unknown; to: unknown }; undoNotes: string[] };
}

let mergeUndoRun: Promise<MergeUndo> | null = null;
function mergeUndo(): Promise<MergeUndo> {
  mergeUndoRun ??= (async () => {
    await setRules([]);
    const flows = [
      await workflow({ kind: 'engagement-score.changed' }, [noteStep('Changed {{trigger.from}} to {{trigger.to}} by {{trigger.change}}')]),
      await workflow({ kind: 'engagement-score.changed', options: { crosses: 'below', threshold: 20 } }, [noteStep('Below 20: {{trigger.from}} to {{trigger.to}}')]),
      await workflow({ kind: 'engagement-score.changed', options: { crosses: 'below', threshold: 70 } }, [noteStep('Below 70: {{trigger.from}} to {{trigger.to}}')]),
    ];
    const SCORE_NOTE = /^(Changed|Below)/;
    try {
      const pair = async (keep: string, other: string, move: number) => {
        const keepId = await patient(keep, 'Delgado');
        const otherId = await patient(other, 'Sokolova');
        ok(await modify(keepId, 'set', 10), `setting ${keep}'s score`);
        ok(await modify(otherId, 'set', 15), `setting ${other}'s score`);
        await notesReaching(keepId, SCORE_NOTE, 1);
        await notesReaching(otherId, SCORE_NOTE, 1);
        ok(await owner().call('contacts.merge.apply', { keepId, mergeId: otherId }), `merging ${other} into ${keep}`);
        const merged = await scoreOf(keepId);
        if (move !== 0) ok(await modify(keepId, 'add', move), `moving ${keep}'s score`);
        const moved = await scoreOf(keepId);
        await notesReaching(keepId, SCORE_NOTE, move === 0 ? 3 : 4);
        const before = await notesOn(keepId);
        const undoneBy = ok<{ entryId: string }>(await owner().call('activity-log.undo', { entryId: await entryOf(h, 'contacts.merge.apply', keepId) }), 'undoing the merge');
        const { rows } = await h.pools.admin.query<{ from: unknown; to: unknown }>(
          "SELECT before -> 'engagementScore' AS from, after -> 'engagementScore' AS to FROM activity_log_lines WHERE entry_id = $1 AND record_id = $2 AND record_kind = 'contact'",
          [undoneBy.entryId, keepId],
        );
        const after = await notesReaching(keepId, SCORE_NOTE, before.filter((s) => SCORE_NOTE.test(s)).length + 1);
        const undoNotes = after.filter((s) => SCORE_NOTE.test(s) && !before.includes(s));
        log(`merge undo notes of ${keep}`, { before, after: await notesOn(keepId), other: await notesOn(otherId) });
        return { keepId, otherId, merged, moved, undoLine: { from: rows[0]?.from ?? null, to: rows[0]?.to ?? null }, undoNotes };
      };
      const rosa = await pair('Rosa', 'Elena', 50);
      const ana = await pair('Ana', 'Ben', 0);
      const out: MergeUndo = {
        scores: { merged: rosa.merged, moved: rosa.moved, rosa: await scoreOf(rosa.keepId), elena: await scoreOf(rosa.otherId) },
        undoLine: rosa.undoLine,
        undoNotes: rosa.undoNotes,
        control: { scores: { ana: await scoreOf(ana.keepId), ben: await scoreOf(ana.otherId) }, undoLine: ana.undoLine, undoNotes: ana.undoNotes },
      };
      log('merge undo after a move', out);
      return out;
    } finally {
      await unpublish(flows);
    }
  })();
  return mergeUndoRun;
}

describe('undoing a merge after the kept Contact scored again', () => {
  it("regression: the undo takes back only the merged Contact's points (Rosa 75 less Elena's 15 is 60, Elena keeps 15); undone at once, the undo's change says the move it made (25 to 10) and starts the crossing below 20", async () => {
    const out = await mergeUndo();
    expect({ scores: out.scores, control: out.control }).toEqual({
      scores: { merged: 25, moved: 75, rosa: 60, elena: 15 },
      control: { scores: { ana: 10, ben: 15 }, undoLine: { from: 25, to: 10 }, undoNotes: ['Below 20: 25 to 10', 'Changed 25 to 10 by -15'] },
    });
  }, SLOW);

  it("regression: undoing a merge after the kept Contact's score moved says the move it made (75 to 60) on its line and to the trigger, which then starts the crossing below 70 and not the one below 20", async () => {
    const out = await mergeUndo();
    expect({ undoLine: out.undoLine, undoNotes: out.undoNotes }).toEqual({ undoLine: { from: 75, to: 60 }, undoNotes: ['Below 70: 75 to 60', 'Changed 75 to 60 by -15'] });
  }, SLOW);

  it("regression: after a merge is undone, each Contact's cap counts only their own events again: Rosa's next booking gives 10, Elena's next two give 10 and then nothing", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 10, cap: { points: 20, days: null } }]);
    const rosa = await patient('Rosa', 'Valdez');
    const elena = await patient('Elena', 'Marin');
    const day = freshDay(2);
    await booking(cal.id, rosa, day, '08:00');
    await booking(cal.id, elena, day, '09:00');
    const scored = { rosa: await scoreReaching(rosa, 10), elena: await scoreReaching(elena, 10) };
    ok(await owner().call('contacts.merge.apply', { keepId: rosa, mergeId: elena }), 'merging Elena into Rosa');
    const merged = await scoreOf(rosa);
    ok(await owner().call('activity-log.undo', { entryId: await entryOf(h, 'contacts.merge.apply', rosa) }), 'undoing the merge');
    const undone = { rosa: await scoreOf(rosa), elena: await scoreOf(elena), counted: { rosa: await countedFor(rosa), elena: await countedFor(elena) } };
    await booking(cal.id, rosa, day, '10:00');
    await booking(cal.id, elena, day, '11:00');
    await booking(cal.id, elena, day, '12:00');
    await scoreReaching(elena, 20);
    await settle(4);
    const after = { rosa: await scoreOf(rosa), elena: await scoreOf(elena) };
    log('merge undo and caps', { scored, merged, undone, after });
    expect({ scored, merged, undone: { rosa: undone.rosa, elena: undone.elena }, after }).toEqual({ scored: { rosa: 10, elena: 10 }, merged: 20, undone: { rosa: 10, elena: 10 }, after: { rosa: 20, elena: 20 } });
  }, SLOW);
});

describe('a merge of a merge, undone newest first and made again', () => {
  it("regression: Bea merged into Ama and Ama into Cal, undone newest first, made again oldest first and undone again: each undo gives every Contact exactly their own counted events back (one counted for Cal between stays hers), each making again moves them as the merge did, every undo with no conflict; then each cap counts their own alone", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 10, cap: { points: 30, days: null } }]);
    const day = freshDay(4);
    let hour = 7;
    const bookFor = async (id: string, count: number) => {
      for (let i = 0; i < count; i++) await booking(cal.id, id, day, `${String(++hour).padStart(2, '0')}:00`);
    };
    const ama = await patient('Ama', 'Osei');
    const bea = await patient('Bea', 'Osei');
    const cal3 = await patient('Cal', 'Osei');
    await bookFor(ama, 1);
    await bookFor(bea, 2);
    await bookFor(cal3, 3);
    const scored = { ama: await scoreReaching(ama, 10), bea: await scoreReaching(bea, 20), cal: await scoreReaching(cal3, 30) };
    const names = new Map<string, string>();
    const name = async (id: string, who: string) => {
      for (const e of await eventsOf(id)) if (!names.has(e.eventId)) names.set(e.eventId, `${who}${[...names.values()].filter((n) => n.startsWith(who)).length + 1}`);
    };
    await name(ama, 'Ama');
    await name(bea, 'Bea');
    await name(cal3, 'Cal');
    const where = async () => {
      const of = async (id: string) => (await eventsOf(id)).map((e) => names.get(e.eventId) ?? e.eventId).sort();
      return { ama: await of(ama), bea: await of(bea), cal: await of(cal3) };
    };
    const scores = async () => ({ ama: await scoreOf(ama), bea: await scoreOf(bea), cal: await scoreOf(cal3) });
    const mergeOf = async (keepId: string, mergeId: string, what: string) => {
      const merged = await owner().call('contacts.merge.apply', { keepId, mergeId });
      ok(merged, what);
      const entryId = merged.ok ? merged.operation?.entryId : undefined;
      if (entryId === undefined) throw new Error(`${what}: no entry`);
      return entryId;
    };
    const conflicts: Record<string, unknown[]> = {};
    const undo = async (entryId: string, what: string) => {
      const undone = ok<{ entryId: string; conflicts: unknown[] }>(await owner().call('activity-log.undo', { entryId }), what);
      conflicts[what] = undone.conflicts;
      return undone.entryId;
    };
    const steps: Record<string, unknown> = {};
    const mergeOne = await mergeOf(ama, bea, 'merging Bea into Ama');
    steps['merged into Ama'] = await where();
    const mergeTwo = await mergeOf(cal3, ama, 'merging Ama into Cal');
    steps['merged into Cal'] = await where();
    await bookFor(cal3, 1);
    await eventsReaching(cal3, 7);
    await name(cal3, 'Cal');
    steps['Cal booked again'] = await where();
    const scoresMerged = await scores();
    const undoTwo = await undo(mergeTwo, 'undoing the merge into Cal');
    steps['undone into Cal'] = await where();
    const undoOne = await undo(mergeOne, 'undoing the merge into Ama');
    steps['undone into Ama'] = await where();
    const scoresUndone = await scores();
    const againOne = await undo(undoOne, 'making the merge into Ama again');
    steps['made again into Ama'] = await where();
    const againTwo = await undo(undoTwo, 'making the merge into Cal again');
    steps['made again into Cal'] = await where();
    const scoresAgain = await scores();
    await undo(againTwo, 'undoing the merge into Cal again');
    steps['undone again into Cal'] = await where();
    await undo(againOne, 'undoing the merge into Ama again');
    steps['undone again into Ama'] = await where();
    const mergedFrom = [...(await eventsOf(ama)), ...(await eventsOf(bea)), ...(await eventsOf(cal3))].filter((e) => e.mergedFrom.length > 0).length;
    const scoresAtEnd = await scores();
    await bookFor(ama, 1);
    await bookFor(bea, 1);
    await bookFor(cal3, 1);
    await eventsReaching(cal3, 5);
    await scoreReaching(bea, 30);
    await scoreReaching(ama, 20);
    await settle(4);
    const capped = await scores();
    const out = { scored, steps, conflicts, scoresMerged, scoresUndone, scoresAgain, scoresAtEnd, mergedFrom, capped };
    log('merge of a merge', out);
    const own = { ama: ['Ama1'], bea: ['Bea1', 'Bea2'], cal: ['Cal1', 'Cal2', 'Cal3', 'Cal4'] };
    const intoAma = ['Ama1', 'Bea1', 'Bea2'];
    const all = ['Ama1', 'Bea1', 'Bea2', 'Cal1', 'Cal2', 'Cal3', 'Cal4'];
    expect({ scored, steps, conflicts: Object.values(conflicts).flat(), scoresUndone, scoresAtEnd, mergedFrom, capped }).toEqual({
      scored: { ama: 10, bea: 20, cal: 30 },
      steps: {
        'merged into Ama': { ama: intoAma, bea: [], cal: ['Cal1', 'Cal2', 'Cal3'] },
        'merged into Cal': { ama: [], bea: [], cal: all.filter((n) => n !== 'Cal4') },
        'Cal booked again': { ama: [], bea: [], cal: all },
        'undone into Cal': { ama: intoAma, bea: [], cal: own.cal },
        'undone into Ama': own,
        'made again into Ama': { ama: intoAma, bea: [], cal: own.cal },
        'made again into Cal': { ama: [], bea: [], cal: all },
        'undone again into Cal': { ama: intoAma, bea: [], cal: own.cal },
        'undone again into Ama': own,
      },
      conflicts: [],
      scoresUndone: { ama: 10, bea: 20, cal: 30 },
      scoresAtEnd: { ama: 10, bea: 20, cal: 30 },
      mergedFrom: 0,
      capped: { ama: 20, bea: 30, cal: 30 },
    });
  }, SLOW);
});

describe('one entry with a "contact" line and a "contact-score" line for one Contact', () => {
  it("regression: one call that sets a Contact's city and adds to its score starts a workflow on the score's change once, and one on the city's change once, though its two change notices reach the engine apart", async () => {
    await setRules([]);
    const flows = [
      await workflow({ kind: 'engagement-score.changed' }, [noteStep('Score {{trigger.from}} to {{trigger.to}}')]),
      await workflow({ kind: 'record.field-changed', options: { field: 'city' } }, [noteStep('City {{trigger.to}}')]),
    ];
    try {
      const maya = await patient('Maya', 'Lindqvist');
      const stop = h.engine!.relay.hold((e) => e.kind === 'change' && e.recordKind === 'contact-score' && e.recordId === maya);
      let released = 0;
      try {
        ok(await owner().call(COMPOUND, { id: maya, city: 'Leiden', points: 5 }), 'editing Maya and adding to her score in one call');
        await notesReaching(maya, /^(Score|City)/, 2);
      } finally {
        stop();
        released = await h.engine!.relay.release();
      }
      await notesReaching(maya, /^(Score|City)/, 4, 10_000);
      const out = { released, score: await runsOf(flows[0] ?? '', maya), city: await runsOf(flows[1] ?? '', maya), notes: await notesOn(maya) };
      log('compound triggers', out);
      expect({ score: out.score, city: out.city }).toEqual({ score: 1, city: 1 });
    } finally {
      await unpublish(flows);
    }
  }, SLOW);

  it('regression: the contact.updated webhook of one call that sets a city and adds to the score carries the Contact (its city), as a plain edit does', async () => {
    const hook = key('contact-updated-');
    const sub = ok<{ id: string }>(await owner().call('webhooks.subscriptions.create', { events: ['contact.updated'], url: h.fakes.hooks.url(hook) }), 'subscribing to contact.updated');
    try {
      const lena = await patient('Lena', 'Kowalski');
      ok(await owner().call(COMPOUND, { id: lena, city: 'Utrecht', points: 3 }), 'editing Lena and adding to her score in one call');
      const kai = await patient('Kai', 'Nakamura');
      ok(await owner().call('contacts.update', { id: kai, city: 'Utrecht' }), "setting Kai's city");
      const delivered = await deliveredTo(hook, 2);
      const of = (id: string) => delivered.find((d) => d.data['id'] === id)?.data ?? null;
      const out = { compound: of(lena), control: of(kai) };
      log('compound webhook', out);
      expect({ compound: out.compound?.['city'] ?? null, control: out.control?.['city'] ?? null }).toEqual({ compound: 'Utrecht', control: 'Utrecht' });
    } finally {
      await owner().call('webhooks.subscriptions.delete', { id: sub.id });
    }
  }, SLOW);

  it("regression: undoing a call that set a city and added to the score, while a change of the score queues behind it, ends with no deadlock", async () => {
    await setRules([]);
    const before = await deadlocksAtStart(h);
    const rounds: unknown[] = [];
    for (let round = 0; round < 2; round++) {
      const zoe = await patient('Zoe', `Brandt${round}`);
      ok(await owner().call(COMPOUND, { id: zoe, city: 'Delft', points: 5 }), 'editing Zoe and adding to her score in one call');
      const entryId = await entryOf(h, COMPOUND, zoe);
      const held = await holding('SELECT 1 FROM contact_scores WHERE contact_id = $1 FOR UPDATE', [zoe]);
      const undo = owner().call('activity-log.undo', { entryId });
      const undoParked = await waitingFor(SCORE_ROW_LOCK, 1);
      const change = modify(zoe, 'add', 1, admin());
      const bothParked = await waitingFor(SCORE_ROW_LOCK, 2);
      await held.release();
      const answers = [said(await undo), said(await change)];
      const { rows } = await h.pools.admin.query<{ city: string | null }>('SELECT city FROM contacts WHERE id = $1', [zoe]);
      rounds.push({ undoParked, bothParked, answers, city: rows[0]?.city ?? null, score: await scoreOf(zoe) });
    }
    const deadlocks = (await settledDeadlocks(h)) - before;
    log('compound undo racing a change', { rounds, deadlocks });
    expect(deadlocks).toBe(0);
  }, SLOW);

  it("regression: undoing a call that set a city and added to the score puts both back, the score less only that call's points", async () => {
    const jan = await patient('Jan', 'Visser');
    ok(await modify(jan, 'set', 20), "setting Jan's score");
    ok(await owner().call(COMPOUND, { id: jan, city: 'Gouda', points: 5 }), 'editing Jan and adding to his score in one call');
    ok(await modify(jan, 'add', 100), 'a change of the score since');
    const undone = said(await owner().call('activity-log.undo', { entryId: await entryOf(h, COMPOUND, jan) }));
    const { rows } = await h.pools.admin.query<{ city: string | null }>('SELECT city FROM contacts WHERE id = $1', [jan]);
    expect({ undone, city: rows[0]?.city ?? null, score: await scoreOf(jan) }).toEqual({ undone: 'ok', city: null, score: 120 });
  }, SLOW);
});

interface Delivered {
  event: string;
  data: Record<string, unknown>;
}
async function deliveredTo(name: string, count: number): Promise<Delivered[]> {
  const read = () => h.fakes.hooks.received(name).map((r) => JSON.parse(r.body) as Delivered);
  for (let i = 0; i < 40 && read().length < count; i++) {
    await settle(1);
    await pause(200);
  }
  await settle(2);
  await pause(500);
  return read();
}

describe('the Contacts list sorted by score, paged while scores move', () => {
  it('regression: paged by score, highest first, three at a time, while a score already seen drops between pages, each Contact whose score never moved shows exactly once', async () => {
    await setRules([]);
    const mark = `Pager${key('m')}`;
    const scores = [80, 70, 60, 50, 40, 30, 20, 10];
    const ids: string[] = [];
    for (const [i, s] of scores.entries()) {
      const id = await patient(`Score${s}`, mark);
      ok(await modify(id, 'set', s), `setting a score of ${s}`);
      ok(await owner().call('contacts.update', { id, city: `City ${String.fromCharCode(65 + i)}` }), 'setting a city');
      ids.push(id);
    }
    const nameOf = new Map(ids.map((id, i) => [id, `Score${scores[i] ?? 0}`]));
    const pagesBy = async (sort: Record<string, unknown>, move: () => Promise<void>) => {
      const pages: string[][] = [];
      const page = async (cursor: string | null) => {
        const listed = ok<{ contacts: { id: string }[]; cursor: string | null }>(
          await owner().call('contacts.list', { filter: { field: 'lastName', op: 'is', value: mark }, sort: [sort], limit: 3, ...(cursor === null ? {} : { cursor }) }),
          'paging',
        );
        pages.push(listed.contacts.map((c) => nameOf.get(c.id) ?? c.id));
        return listed.cursor;
      };
      let cursor = await page(null);
      await move();
      for (let i = 0; cursor !== null && i < 6; i++) cursor = await page(cursor);
      return pages;
    };
    const byScore = await pagesBy({ field: 'engagementScore', direction: 'desc' }, async () => {
      ok(await modify(ids[1] ?? '', 'set', 15), 'dropping 70 to 15');
    });
    const byCity = await pagesBy({ field: 'city', direction: 'asc' }, async () => {
      ok(await owner().call('contacts.update', { id: ids[1] ?? '', city: 'City Y' }), 'moving a city');
    });
    const unmoved = ['Score80', 'Score60', 'Score50', 'Score40', 'Score30', 'Score20', 'Score10'];
    const timesIn = (pages: string[][]) => Object.fromEntries(unmoved.map((name) => [name, pages.flat().filter((s) => s === name).length]));
    log('paged while moving', { byScore, byCity, timesByScore: timesIn(byScore), timesByCity: timesIn(byCity) });
    expect(timesIn(byScore)).toEqual(Object.fromEntries(unmoved.map((name) => [name, 1])));
  }, SLOW);

  async function pagedWhileMoving(mark: string, sort: Record<string, unknown>[], nameOf: Map<string, string>, moves: (() => Promise<void>)[], limit = 3): Promise<{ whole: string[]; pages: string[][] }> {
    const input = { filter: { field: 'lastName', op: 'is', value: mark }, sort, limit };
    const names = (listed: { contacts: { id: string }[] }) => listed.contacts.map((c) => nameOf.get(c.id) ?? c.id);
    const whole = names(ok<{ contacts: { id: string }[] }>(await owner().call('contacts.list', { ...input, limit: 100 }), 'listing them all'));
    const pages: string[][] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const listed: { contacts: { id: string }[]; cursor: string | null } = ok(await owner().call('contacts.list', { ...input, ...(cursor === null ? {} : { cursor }) }), `page ${i + 1}`);
      pages.push(names(listed));
      cursor = listed.cursor;
      if (cursor === null) break;
      await moves[i]?.();
    }
    return { whole, pages };
  }

  it("regression: paged by score then city, three at a time, while Contacts seen and not yet seen move between pages (a score alone, a city alone, both, a score moved twice, a first score for a Contact with none, up and down), the pages together are the list as it stood at the first page, each Contact once", async () => {
    await setRules([]);
    const mark = `Pair${key('m')}`;
    const plan: [string, number | null, string][] = [
      ['P1', 50, 'Cork'], ['P2', 50, 'Arles'], ['P3', 50, 'Bonn'], ['P4', 40, 'Bonn'], ['P5', 40, 'Arles'], ['P6', 30, 'Cork'],
      ['P7', 30, 'Arles'], ['P8', 30, 'Bonn'], ['P9', null, 'Arles'], ['P10', null, 'Bonn'], ['P11', 10, 'Arles'],
    ];
    const id = new Map<string, string>();
    for (const [name, score, city] of plan) {
      const made = await patient(name, mark);
      if (score !== null) ok(await modify(made, 'set', score), `setting ${name}'s score`);
      ok(await owner().call('contacts.update', { id: made, city }), `setting ${name}'s city`);
      id.set(name, made);
    }
    const of = (name: string) => id.get(name) ?? '';
    const nameOf = new Map([...id].map(([name, made]) => [made, name]));
    const city = async (name: string, to: string) => ok(await owner().call('contacts.update', { id: of(name), city: to }), `moving ${name}'s city`);
    const score = async (name: string, to: number) => ok(await modify(of(name), 'set', to), `moving ${name}'s score`);
    const noRows = { P9: await leftOf(of('P9')), P10: await leftOf(of('P10')) };
    const out = await pagedWhileMoving(mark, [{ field: 'engagementScore', direction: 'desc' }, { field: 'city', direction: 'asc' }], nameOf, [
      async () => {
        await score('P3', 5);
        await city('P1', 'Aachen');
        await score('P5', 60);
        await score('P8', 55);
        await city('P8', 'Zug');
        await score('P10', 45);
        await score('P7', 70);
        await score('P7', 20);
      },
      async () => {
        await score('P4', 41);
        await city('P4', 'Aachen');
        await score('P11', 99);
        await city('P11', 'Aalen');
        await score('P2', 0);
      },
    ]);
    const order = ['P2', 'P3', 'P1', 'P5', 'P4', 'P7', 'P8', 'P6', 'P11', 'P9', 'P10'];
    log('paged by score then city', { noRows, ...out });
    expect({ noRows, whole: out.whole, pages: out.pages.flat() }).toEqual({ noRows: { P9: { scores: 0, events: 0 }, P10: { scores: 0, events: 0 } }, whole: order, pages: order });
  }, SLOW);

  it("regression: paged by a custom number field, highest first, three at a time, while the field moves on Contacts seen and not yet seen (one twice, one with no value given one) and another field changes on others, the pages together are the list as it stood at the first page, each Contact once", async () => {
    const visits = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: `Visits ${key('f')}`, type: 'number' }), 'a number field').key;
    const note = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: `Visit note ${key('f')}`, type: 'text' }), 'a text field').key;
    const mark = `Field${key('m')}`;
    const plan: [string, number | null][] = [['V1', 9], ['V2', 8], ['V3', 8], ['V4', 7], ['V5', 6], ['V6', 5], ['V7', null], ['V8', 4], ['V9', 3]];
    const id = new Map<string, string>();
    for (const [name, value] of plan) {
      const made = await patient(name, mark);
      if (value !== null) ok(await owner().call('contacts.update', { id: made, fields: { [visits]: value } }), `setting ${name}'s visits`);
      id.set(name, made);
    }
    const of = (name: string) => id.get(name) ?? '';
    const nameOf = new Map([...id].map(([name, made]) => [made, name]));
    const set = async (name: string, field: string, value: unknown) => ok(await owner().call('contacts.update', { id: of(name), fields: { [field]: value } }), `setting ${name}'s ${field}`);
    const out = await pagedWhileMoving(mark, [{ field: visits, direction: 'desc' }], nameOf, [
      async () => {
        await set('V1', visits, 1);
        await set('V3', note, 'Asked for a recall');
        await set('V6', visits, 10);
        await set('V7', visits, 12);
        await set('V8', visits, 0);
        await set('V8', visits, 11);
        await set('V9', note, 'Prefers mornings');
      },
      async () => {
        await set('V4', visits, 2);
        await set('V9', visits, 20);
      },
    ]);
    const order = ['V1', 'V3', 'V2', 'V4', 'V5', 'V6', 'V8', 'V9', 'V7'];
    log('paged by a custom field', out);
    expect({ whole: out.whole, pages: out.pages.flat() }).toEqual({ whole: order, pages: order });
  }, SLOW);

  it("regression: a Role hiding the score sorting the list by it is told nothing of the order: refused, the sort named broken, or no rows (never the Contacts in score order); the Owner's list is in score order", async () => {
    await setRules([]);
    const mark = `Hider${key('m')}`;
    const plan: [string, number][] = [['Bea', 30], ['Cyd', 90], ['Abe', 10], ['Dov', 60]];
    const ids = new Map<string, string>();
    for (const [name, s] of plan) {
      const id = await patient(name, mark);
      ok(await modify(id, 'set', s), `setting ${name}'s score`);
      ids.set(id, name);
    }
    const input = { filter: { field: 'lastName', op: 'is', value: mark }, sort: [{ field: 'engagementScore', direction: 'desc' }], limit: 10 };
    const order = (o: Outcome) => (o.ok ? (o.data as { contacts: { id: string }[] }).contacts.map((c) => ids.get(c.id) ?? c.id) : []);
    const ownerOrder = order(await owner().call('contacts.list', input));
    const hidden = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, notes: STAFF_ACTIONS }, hiddenFields: ['engagementScore'] }, async () => {
      const got = await rest(h, 'Sam').call('contacts.list', input);
      const data = got.ok ? (got.data as { contacts: unknown[]; broken?: unknown[]; cursor: string | null }) : null;
      return { code: codeOf(got), order: order(got), broken: data?.broken ?? [], cursor: data?.cursor ?? null };
    });
    log('hidden sort', { ownerOrder, hidden });
    const scoreOrder = ['Cyd', 'Dov', 'Bea', 'Abe'];
    const toldNothing = hidden.code !== 'ok' || hidden.broken.length > 0 || hidden.order.length === 0 || (hidden.order.join() !== scoreOrder.join() && hidden.order.join() !== [...scoreOrder].reverse().join());
    expect({ ownerOrder, toldNothing }).toEqual({ ownerOrder: scoreOrder, toldNothing: true });
  }, SLOW);
});

describe('the Contacts list filtered by score', () => {
  it("regression: a filter on the score reads a Contact with no score row as 0, compares the score with fractions and negatives as numbers, and 'is not' keeps every other; a Role hiding the score learns nothing by any operator", async () => {
    await setRules([]);
    const mark = `Filter${key('m')}`;
    const plan: [string, number | null][] = [['None', null], ['Zero', 0], ['Minus3', -3], ['Ten', 10], ['Eleven', 11], ['Forty', 40]];
    const id = new Map<string, string>();
    for (const [name, score] of plan) {
      const made = await patient(name, mark);
      if (score === 0) ok(await modify(made, 'set', 5), `giving ${name} a score row`);
      if (score !== null) ok(await modify(made, 'set', score), `setting ${name}'s score`);
      id.set(made, name);
    }
    const everyone = plan.map(([name]) => name).sort();
    const cases: [string, Record<string, unknown>][] = [
      ['is 0', { op: 'is', value: 0 }],
      ['is not 0', { op: 'is_not', value: 0 }],
      ['more than 10.5', { op: 'more_than', value: 10.5 }],
      ['less than 10.5', { op: 'less_than', value: 10.5 }],
      ['more than -1', { op: 'more_than', value: -1 }],
      ['less than -0.5', { op: 'less_than', value: -0.5 }],
      ['between -3 and 10', { op: 'between', value: [-3, 10] }],
      ['between 0.5 and 10.5', { op: 'between', value: [0.5, 10.5] }],
      ['is 10.5', { op: 'is', value: 10.5 }],
      ['is not 10.5', { op: 'is_not', value: 10.5 }],
      ['empty', { op: 'empty' }],
      ['not empty', { op: 'not_empty' }],
    ];
    const found = async (d: ReturnType<typeof rest>, condition: Record<string, unknown>) => {
      const listed = await d.call('contacts.list', { filter: { all: [{ field: 'lastName', op: 'is', value: mark }, { field: 'engagementScore', ...condition }] }, limit: 50 });
      return listed.ok ? (listed.data as { contacts: { id: string }[] }).contacts.map((c) => id.get(c.id) ?? c.id).sort() : codeOf(listed);
    };
    const ownerFinds: Record<string, unknown> = {};
    for (const [what, condition] of cases) ownerFinds[what] = await found(owner(), condition);
    const hidden = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, notes: STAFF_ACTIONS }, hiddenFields: ['engagementScore'] }, async () => {
      const out: Record<string, unknown> = {};
      for (const [what, condition] of cases) out[what] = await found(rest(h, 'Sam'), condition);
      return out;
    });
    const told = Object.entries(hidden).filter(([, got]) => Array.isArray(got) && got.length > 0 && got.length < everyone.length);
    log('filtered by score', { ownerFinds, hidden });
    expect({ ownerFinds, told }).toEqual({
      ownerFinds: {
        'is 0': ['None', 'Zero'],
        'is not 0': ['Eleven', 'Forty', 'Minus3', 'Ten'],
        'more than 10.5': ['Eleven', 'Forty'],
        'less than 10.5': ['Minus3', 'None', 'Ten', 'Zero'],
        'more than -1': ['Eleven', 'Forty', 'None', 'Ten', 'Zero'],
        'less than -0.5': ['Minus3'],
        'between -3 and 10': ['Minus3', 'None', 'Ten', 'Zero'],
        'between 0.5 and 10.5': ['Ten'],
        'is 10.5': [],
        'is not 10.5': everyone,
        empty: [],
        'not empty': everyone,
      },
      told: [],
    });
  }, SLOW);
});

const HIDING = { rights: { contacts: STAFF_ACTIONS, notes: STAFF_ACTIONS, apps: ['view', 'manage-settings'] as const }, hiddenFields: ['engagementScore'] };
const mentionsScore = (value: unknown) => /engagement/i.test(JSON.stringify(value));

describe('a Role hiding the score', () => {
  it("regression: the Activity log and timeline show a Role hiding the score nothing of a change by hand or a merge's sum, where the Owner's log shows both; it may not undo a change of the score nor export it; its own webhook's deliveries never carry the score", async () => {
    await setRules([]);
    const pia = await patient('Pia', 'Laurent');
    const max = await patient('Max', 'Laurent');
    ok(await modify(pia, 'set', 40), "the Owner setting Pia's score");
    ok(await modify(max, 'set', 2), "the Owner setting Max's score");
    ok(await owner().call('contacts.merge.apply', { keepId: pia, mergeId: max }), 'merging Max into Pia');
    const modifyEntry = await entryOf(h, 'contacts.engagement-score.modify', pia);
    const ownerHook = key('owner-updates-');
    const ownerSub = ok<{ id: string }>(await owner().call('webhooks.subscriptions.create', { events: ['contact.updated'], url: h.fakes.hooks.url(ownerHook) }), 'the Owner subscribing');
    const samHook = key('sam-updates-');
    try {
      const reads = async (who: ReturnType<typeof rest>) => {
        const logged = await who.call('activity-log.list', { recordId: pia });
        const timeline = await who.call('records.timeline.list', { recordId: pia });
        return { log: logged.ok ? mentionsScore(logged.data) : codeOf(logged), timeline: timeline.ok ? mentionsScore(timeline.data) : codeOf(timeline) };
      };
      const ownerSees = { ...(await reads(owner())), exported: codeOf(await owner().call('contacts.export.start', { selection: { ids: [pia] }, columns: ['firstName', 'engagementScore'] })) };
      const hidden = await asRole(h, 'Sam', HIDING, async () => {
        const sam = rest(h, 'Sam');
        const sub = ok<{ id: string }>(await sam.call('webhooks.subscriptions.create', { events: ['contact.updated'], url: h.fakes.hooks.url(samHook) }), 'Sam subscribing');
        try {
          const seen = await reads(sam);
          const undo = codeOf(await sam.call('activity-log.undo', { entryId: modifyEntry }));
          const exported = codeOf(await sam.call('contacts.export.start', { selection: { ids: [pia] }, columns: ['firstName', 'engagementScore'] }));
          ok(await owner().call(COMPOUND, { id: pia, city: 'Lyon', points: 7 }), 'editing Pia and adding to her score in one call');
          ok(await owner().call('contacts.update', { id: pia, city: 'Nice' }), "setting Pia's city");
          const samGot = await deliveredTo(samHook, 2);
          return { ...seen, undo, exported, deliveries: samGot.length, deliveriesMentionScore: samGot.some((d) => mentionsScore(d.data)) };
        } finally {
          await sam.call('webhooks.subscriptions.delete', { id: sub.id });
        }
      });
      const ownerGot = await deliveredTo(ownerHook, 2);
      const out = { ownerSees, hidden, owner: { deliveries: ownerGot.length, deliveriesMentionScore: ownerGot.some((d) => mentionsScore(d.data)) }, score: await scoreOf(pia) };
      log('hidden role reads', out);
      expect({ ownerLog: out.ownerSees.log, hidden: out.hidden, ownerDeliveries: out.owner.deliveries, score: out.score }).toEqual({
        ownerLog: true,
        hidden: { log: false, timeline: false, undo: 'forbidden', exported: 'invalid_input', deliveries: 2, deliveriesMentionScore: false },
        ownerDeliveries: 2,
        score: 49,
      });
    } finally {
      await owner().call('webhooks.subscriptions.delete', { id: ownerSub.id });
    }
  }, SLOW);

  it("regression: a User whose Role hides the score hears no change of a Contact's score on their own live feed, while a change of the Contact's city reaches them", async () => {
    await setRules([]);
    const ola = await patient('Ola', 'Berg');
    const out = await asRole(h, 'Sam', HIDING, async () => {
      const token = ok<{ feed: string }>(await rest(h, 'Sam').call('live-updates.token', {}), 'Sam asking for live updates');
      const from = h.fakes.live.published.length;
      ok(await modify(ola, 'add', 9), "the Owner adding to Ola's score");
      ok(await owner().call('contacts.update', { id: ola, city: 'Bergen' }), "the Owner setting Ola's city");
      const heardNow = () => h.fakes.live.published.slice(from).filter((p) => p.feed === token.feed).flatMap((p) => p.notice.changes).filter((c) => c.id === ola);
      for (let i = 0; i < 40 && !heardNow().some((c) => c.kind === 'contact'); i++) {
        await settle(1);
        await pause(200);
      }
      await settle(2);
      const heard = heardNow();
      return { ownFeed: token.feed.includes('.'), kinds: [...new Set(heard.map((c) => c.kind))].sort() };
    });
    log('hidden role live', out);
    expect(out).toEqual({ ownFeed: true, kinds: ['contact'] });
  }, SLOW);
});

describe('the bulk export with the score', () => {
  it('regression: the Owner exports the chosen Contacts with the engagement score as a column', async () => {
    await setRules([]);
    const ivy = await patient('Ivy', 'Okonkwo');
    ok(await modify(ivy, 'set', 33), "setting Ivy's score");
    const exported = await owner().call('contacts.export.start', { selection: { ids: [ivy] }, columns: ['firstName', 'engagementScore'] });
    log('export with the score', said(exported));
    expect(said(exported).slice(0, 2)).toBe('ok');
    const fileId = exported.ok ? (exported.data as { fileId?: string }).fileId : undefined;
    const csv = fileId === undefined ? '' : await download(h, owner(), fileId);
    const [header, row] = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((l) => l.split(',').map((c) => c.replace(/^"|"$/g, '')));
    log('exported file', csv.slice(0, 300));
    expect({ header, row }).toEqual({ header: ['firstName', 'engagementScore'], row: ['Ivy', '33'] });
  }, SLOW);
});

describe('undoing a change of the score for a Contact now in the trash or erased', () => {
  let goneRun: Promise<{ control: string; trashed: string; tiaScore: number; erased: string; eliScore: number; eliRows: number }> | null = null;
  const gone = () =>
    (goneRun ??= (async () => {
      await setRules([]);
      const tia = await patient('Tia', 'Moreau');
      ok(await modify(tia, 'set', 12), "setting Tia's score");
      const tiaScore = await entryOf(h, 'contacts.engagement-score.modify', tia);
      ok(await owner().call('contacts.update', { id: tia, city: 'Rennes' }), "setting Tia's city");
      const tiaEdit = await entryOf(h, 'contacts.update', tia);
      ok(await owner().call('contacts.delete', { id: tia }), 'moving Tia to the trash');
      const control = said(await owner().call('activity-log.undo', { entryId: tiaEdit }));
      const trashed = said(await owner().call('activity-log.undo', { entryId: tiaScore }));
      const eli = await patient('Eli', 'Fontaine');
      ok(await modify(eli, 'set', 7), "setting Eli's score");
      const eliScore = await entryOf(h, 'contacts.engagement-score.modify', eli);
      ok(await owner().call('contacts.erase', { id: eli }), 'erasing Eli');
      const erasedDone = async () => (await h.pools.admin.query('SELECT 1 FROM contact_erasures WHERE contact_id = $1 AND completed_at IS NOT NULL', [eli])).rows.length > 0;
      const doneAtOnce = await erasedDone();
      for (let i = 0; i < 100 && !(await erasedDone()); i++) await pause(200);
      const erased = said(await owner().call('activity-log.undo', { entryId: eliScore }));
      const { rows: eliLines } = await h.pools.admin.query<{ kind: string; before: unknown; after: unknown }>(
        'SELECT record_kind AS kind, before, after FROM activity_log_lines WHERE record_id = $1 ORDER BY version_after NULLS LAST, line',
        [eli],
      );
      log('erased Contact lines', { doneAtOnce, done: await erasedDone(), eliLines });
      const out = { control, trashed, tiaScore: await scoreOf(tia), erased, eliScore: await scoreOf(eli), eliRows: await scoreRowsOf(eli) };
      log('undo for a Contact gone away', out);
      return out;
    })());

  it("regression: the undo of an edit made before the Contact went to the trash is refused as changed since; once an erasure has finished, the undo of a change of the score made before it leaves him no score (0, no row)", async () => {
    const out = await gone();
    expect({ control: out.control.slice(0, 13), eliScore: out.eliScore, eliRows: out.eliRows }).toEqual({ control: 'invalid_input', eliScore: 0, eliRows: 0 });
  }, SLOW);

  it('regression: undoing a change of the score made before the Contact went to the trash changes nothing (refused, as the undo of an edit made before the trash is)', async () => {
    const out = await gone();
    expect({ trashed: out.trashed === 'ok' ? 'ok' : 'refused', tiaScore: out.tiaScore }).toEqual({ trashed: 'refused', tiaScore: 12 });
  }, SLOW);
});

describe('an erased or purged Contact keeps no score', () => {
  const ERASE_LOCK = '%FROM records%FOR NO KEY UPDATE%';

  it("regression: an erasure takes the score's row and every event the rules counted, by hand and by a rule; a firing handed on after it, or parked on the Contact with the erasure, counts nothing; the undo of a change by hand or of a rule's count made before it is refused, bringing back no row and logging no score", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 10 }]);
    const day = freshDay(5);
    const eli = await patient('Eli', 'Brandt');
    await booking(cal.id, eli, day, '08:00');
    const counted = await scoreReaching(eli, 10);
    ok(await modify(eli, 'add', 5), "adding to Eli's score");
    const byHand = await entryOf(h, 'contacts.engagement-score.modify', eli);
    const byRule = await entryOf(h, 'contacts.engagement-score.apply', eli);
    const template = await firingOf(eli);
    const noa = await patient('Noa', 'Brandt');
    const ida = await patient('Ida', 'Brandt');
    ok(await modify(noa, 'set', 8), "setting Noa's score");
    ok(await modify(ida, 'set', 9), "setting Ida's score");
    const before = { eli: await leftOf(eli), noa: await leftOf(noa), ida: await leftOf(ida) };
    const out: Record<string, unknown> = { counted, before };
    await h.engine!.stop();
    try {
      const [late] = await dueRows(template, eli, 1);
      await erase(eli, 'erasing Eli');
      out['late'] = late === undefined ? 'none' : (await applyOne(late)).slice(0, 2);
      for (const [who, firingFirst] of [[noa, true], [ida, false]] as const) {
        const [row] = await dueRows(template, who, 1);
        if (row === undefined) throw new Error('no due row');
        const held = await holding('SELECT 1 FROM records WHERE id = $1 FOR UPDATE', [who]);
        let firing: Promise<string>;
        let erasing: Promise<Outcome>;
        const parked = { firing: 0, erasure: 0 };
        if (firingFirst) {
          firing = applyOne(row);
          parked.firing = await waitingFor(RECORD_HOLD, 1);
          erasing = owner().call('contacts.erase', { id: who });
          parked.erasure = await waitingFor(ERASE_LOCK, 1);
        } else {
          erasing = owner().call('contacts.erase', { id: who });
          parked.erasure = await waitingFor(ERASE_LOCK, 1);
          firing = applyOne(row);
          parked.firing = await waitingFor(RECORD_HOLD, 1);
        }
        await held.release();
        out[who === noa ? 'noa' : 'ida'] = { parked, firing: (await firing).slice(0, 2), erased: codeOf(await erasing), done: await erasureDone(who) };
      }
    } finally {
      await h.engine!.deploy();
    }
    await settle(2);
    out['undo'] = { byHand: codeOf(await owner().call('activity-log.undo', { entryId: byHand })), byRule: codeOf(await owner().call('activity-log.undo', { entryId: byRule })) };
    await settle(2);
    out['left'] = { eli: await leftOf(eli), noa: await leftOf(noa), ida: await leftOf(ida) };
    out['eliLinesHoldingScore'] = await linesHoldingScore(eli);
    log('erasure takes the score', out);
    expect({ ...out, undo: Object.values(out['undo'] as Record<string, string>).map((c) => (c === 'ok' ? 'ok' : 'refused')) }).toEqual({
      counted: 10,
      before: { eli: { scores: 1, events: 1 }, noa: { scores: 1, events: 0 }, ida: { scores: 1, events: 0 } },
      late: 'ok',
      noa: { parked: { firing: 1, erasure: 1 }, firing: 'ok', erased: 'ok', done: true },
      ida: { parked: { firing: 1, erasure: 1 }, firing: 'ok', erased: 'ok', done: true },
      undo: ['refused', 'refused'],
      left: { eli: { scores: 0, events: 0 }, noa: { scores: 0, events: 0 }, ida: { scores: 0, events: 0 } },
      eliLinesHoldingScore: 0,
    });
  }, SLOW);

  it("regression: a merged Contact erased in the trash keeps no score row and no counted event, whatever the merge's undo then answers", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 10 }]);
    const day = freshDay(5);
    const kim = await patient('Kim', 'Laine');
    const lou = await patient('Lou', 'Laine');
    await booking(cal.id, kim, day, '10:00');
    await booking(cal.id, lou, day, '11:00');
    const scored = { kim: await scoreReaching(kim, 10), lou: await scoreReaching(lou, 10) };
    const merged = await owner().call('contacts.merge.apply', { keepId: kim, mergeId: lou });
    ok(merged, 'merging Lou into Kim');
    const entryId = merged.ok ? merged.operation?.entryId : undefined;
    if (entryId === undefined) throw new Error('the merge named no entry');
    await erase(lou, 'erasing Lou in the trash');
    const erased = await leftOf(lou);
    const undoing = await owner().call('activity-log.undo', { entryId });
    const undone = undoing.ok ? { conflicts: (undoing.data as { conflicts: unknown[] }).conflicts } : said(undoing);
    await settle(2);
    const { rows: louNow } = await h.pools.admin.query<{ deleted: boolean; erased: boolean; name: string | null }>(
      'SELECT r.deleted_at IS NOT NULL AS deleted, c.erased_at IS NOT NULL AS erased, c.first_name AS name FROM records r JOIN contacts c ON c.id = r.id WHERE r.id = $1',
      [lou],
    );
    const out = { scored, erased, undone, louNow, lou: await leftOf(lou), louLinesHoldingScore: await linesHoldingScore(lou), kim: { left: await leftOf(kim), score: await scoreOf(kim), events: await eventsOf(kim) } };
    log('merged then erased', out);
    expect({ erased: out.erased, lou: out.lou, louLinesHoldingScore: out.louLinesHoldingScore }).toEqual({ erased: { scores: 0, events: 0 }, lou: { scores: 0, events: 0 }, louLinesHoldingScore: 0 });
  }, SLOW);

  it("regression: the trash's purge takes the score's row and every counted event with the Contact; a merged Contact's purge leaves the kept Contact the events the merge moved to it", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 10 }]);
    const day = freshDay(6);
    const ada = await patient('Ada', 'Quint');
    const bo = await patient('Bo', 'Quint');
    const cy = await patient('Cy', 'Quint');
    await booking(cal.id, ada, day, '08:00');
    await booking(cal.id, bo, day, '09:00');
    await booking(cal.id, cy, day, '10:00');
    const scored = { ada: await scoreReaching(ada, 10), bo: await scoreReaching(bo, 10), cy: await scoreReaching(cy, 10) };
    ok(await modify(ada, 'add', 3), "adding to Ada's score");
    ok(await owner().call('contacts.merge.apply', { keepId: bo, mergeId: cy }), 'merging Cy into Bo');
    ok(await owner().call('contacts.delete', { id: ada }), 'moving Ada to the trash');
    const before = { ada: await leftOf(ada), bo: await leftOf(bo), cy: await leftOf(cy) };
    log('before the purge', before);
    await h.pools.admin.query("UPDATE records SET deleted_at = now() - interval '31 days' WHERE id = ANY ($1::uuid[])", [[ada, cy]]);
    const purged = await purgeAcme();
    const there = async (id: string) => ((await h.pools.admin.query('SELECT 1 FROM records WHERE id = $1', [id])).rowCount ?? 0) > 0;
    const out = {
      scored,
      before: { ada: before.ada, bo: before.bo },
      purged: { ada: purged.includes(ada), cy: purged.includes(cy) },
      there: { ada: await there(ada), bo: await there(bo), cy: await there(cy) },
      left: { ada: await leftOf(ada), bo: await leftOf(bo), cy: await leftOf(cy) },
      bo: { score: await scoreOf(bo), mergedFrom: (await eventsOf(bo)).map((e) => e.mergedFrom.length).sort() },
    };
    log('purge takes the score', out);
    expect(out).toEqual({
      scored: { ada: 10, bo: 10, cy: 10 },
      before: { ada: { scores: 1, events: 1 }, bo: { scores: 1, events: 2 } },
      purged: { ada: true, cy: true },
      there: { ada: false, bo: true, cy: false },
      left: { ada: { scores: 0, events: 0 }, bo: { scores: 1, events: 2 }, cy: { scores: 0, events: 0 } },
      bo: { score: 20, mergedFrom: [0, 1] },
    });
  }, SLOW);
});
