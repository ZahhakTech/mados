// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appendAction, type JsonObject } from '@mados/outbox';
import { ROLE_ACTIONS } from '@mados/tools';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { OWNER, asRole, ok, rest } from './attack-records.ts';
import { key, live, manual, type Step } from './attack-workflows.ts';
import { ADMIN, userId } from './attack-calendars.ts';
import { ADDRESS, callsFor } from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await h.pools.admin.query("UPDATE accounts SET created_at = now() - interval '31 days' WHERE id = $1", [h.world.account('Harbor').id]);
  ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 500_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-sight-3.${++tests}`;
});

const SLOW = 300_000;
const SAM = 'Sam';
const KIM = 'Kim';
const owner = () => rest(h, OWNER);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);

const MODULES = ['contacts', 'companies', 'opportunities', 'tasks', 'projects', 'custom-objects', 'notes', 'workflows', 'conversations', 'calendars', 'payments', 'phone', 'email', 'memberships', 'marketing', 'reputation'];
const every = (except: readonly string[] = []) => Object.fromEntries(MODULES.filter((m) => !except.includes(m)).map((m) => [m, ROLE_ACTIONS]));

interface Run {
  id: string;
  status: string;
  record: { kind: string; id: string } | null;
  currentStepId: string | null;
  waitingOn: { kind: string } | null;
  log: { stepId: string | null; outcome: string; reason: string | null; input?: unknown; output?: unknown }[];
  test?: boolean;
}

function def(triggers: { kind: string; options?: Record<string, unknown> }[], steps: Step[]): Record<string, unknown> {
  const linked = steps.map((s, i) => ('next' in s ? s : { ...s, next: steps[i + 1]?.id ?? null }));
  return { format: 1, triggers: triggers.map((t) => ({ id: key('t'), kind: t.kind, options: t.options ?? {}, filter: null, start: steps[0]?.id ?? null })), steps: linked, settings: {} };
}
const note = (body: string): Step => ({ id: key('note'), kind: 'note', body });
const waitDays = (amount: number): Step => ({ id: key('wait'), kind: 'wait', for: { amount, unit: 'days' } });

async function listening(kind: string, options: Record<string, unknown>, steps: Step[], who = SAM): Promise<string> {
  return (await live(h, def([{ kind, options }], steps), rest(h, who))).id;
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
}

async function settle(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await h.engine?.settle();
    await sleep(150);
  }
}

async function runsOf(workflowId: string, recordId?: string): Promise<Run[]> {
  const out = ok<{ enrollments: Run[] }>(await owner().call('workflows.enrollments.list', { workflowId, ...(recordId === undefined ? {} : { recordId }), limit: 200 }), 'listing Enrollments');
  return out.enrollments.filter((e) => e.test !== true);
}

async function runOf(workflowId: string, recordId?: string, rounds = 30): Promise<Run | null> {
  for (let i = 0; i < rounds; i++) {
    await settle(1);
    const found = (await runsOf(workflowId, recordId))[0];
    if (found) return found;
  }
  return null;
}

async function enrolled(workflowId: string, recordId: string | undefined, what: string): Promise<Run> {
  const found = await runOf(workflowId, recordId);
  expect(found, `guard: ${what}`).toBeTruthy();
  return found as Run;
}

const read = async (id: string): Promise<Run> => ok<Run>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');

async function rested(id: string, until: (e: Run) => boolean = (e) => e.status !== 'active' || e.waitingOn !== null): Promise<Run> {
  for (let i = 0; i < 40; i++) {
    await settle(1);
    const e = await read(id);
    if (until(e)) return e;
  }
  return read(id);
}

async function held(workflowId: string, enrollmentId: string): Promise<string> {
  await rested(enrollmentId);
  const { rows: e } = await h.pools.admin.query<{ row: string }>('SELECT row_to_json(e)::text AS row FROM workflow_enrollments e WHERE id = $1', [enrollmentId]);
  const { rows: n } = await h.pools.migrator.query<{ row: string }>("SELECT row_to_json(n)::text AS row FROM record_notes n WHERE created_by_kind = 'workflow' AND created_by_id = $1", [workflowId]);
  return [...e, ...n].map((r) => r.row).join(' ').toLowerCase();
}

async function raise(type: string, data: JsonObject, record?: { kind: string; id: string }, who = OWNER): Promise<void> {
  const tenant = await h.tenant(who, 'Acme');
  await h.db.withTenantClient(tenant, (c: pg.PoolClient) =>
    appendAction(c, tenant, { action: 'attack.raise', actionClass: 'irreversible', lines: [], events: [{ type, schemaVersion: 1, data, ...(record === undefined ? {} : { recordKind: record.kind, recordId: record.id }) }] }, { tenantEntered: true }),
  );
}

async function lastMerge(): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'contacts.merge.apply' AND undo_of IS NULL ORDER BY at DESC, id DESC LIMIT 1");
  expect(rows[0], 'guard: the merge is logged').toBeTruthy();
  return rows[0]?.id as string;
}
async function merge(keepId: string, mergeId: string): Promise<string> {
  const preview = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId, mergeId }), 'previewing the merge');
  ok(await owner().call('contacts.merge.apply', { previewId: preview.id }), 'merging');
  await settle();
  return lastMerge();
}
const undo = (entryId: string) => owner().call('activity-log.undo', { entryId });
const isLive = async (id: string) => id !== '' && codeOf(await owner().call('contacts.get', { id })) === 'ok';
async function notesOn(workflowId: string): Promise<Record<string, number>> {
  const { rows } = await h.pools.migrator.query<{ record_id: string; n: string }>(
    "SELECT l.record_id::text, count(*)::text AS n FROM record_notes n JOIN record_note_records l ON l.account_id = n.account_id AND l.note_id = n.id WHERE n.created_by_kind = 'workflow' AND n.created_by_id = $1 GROUP BY l.record_id",
    [workflowId],
  );
  return Object.fromEntries(rows.map((r) => [r.record_id, Number(r.n)]));
}
async function noteOn(noteId: string): Promise<string[]> {
  const { rows } = await h.pools.migrator.query<{ record_id: string }>('SELECT record_id::text FROM record_note_records WHERE note_id = $1 ORDER BY 1', [noteId]);
  return rows.map((r) => r.record_id);
}
async function days(n: number): Promise<void> {
  for (let i = 0; i < n * 4; i++) {
    await h.clock.advance(6 * 60 * 60_000);
    await settle(1);
  }
}
async function enrol(workflowId: string, recordId: string): Promise<string> {
  const id = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling').enrollments[0]?.id as string;
  await rested(id);
  return id;
}
const personNote = async (recordIds: string[], body: string): Promise<string> => ok<{ id: string }>(await owner().call('records.notes.create', { recordIds, body }), `the note "${body}"`).id;

async function twoMerges() {
  const first = waitDays(2);
  const after = note('Recall check after the merge');
  const wf = (await live(h, def([], [first, after, waitDays(5)]))).id;
  const ana = await person('Ana', 'Ruiz');
  const lena = await person('Lena', 'Okafor');
  const marcus = await person('Marcus', 'Whitfield');
  const run = await enrol(wf, ana);
  const one = await merge(lena, ana);
  const two = await merge(marcus, lena);
  expect((await read(run)).record?.id, 'guard: the run follows both merges to Marcus').toBe(marcus);
  const names: Record<string, string> = { [ana]: 'Ana', [lena]: 'Lena', [marcus]: 'Marcus' };
  const where = async (label: string, done: Outcome | null): Promise<{ line: string; wrong: boolean }> => {
    await settle();
    const e = await read(run);
    const on = e.record?.id ?? '';
    const onLive = await isLive(on);
    const anaLive = await isLive(ana);
    const wrong = !onLive || (anaLive && on !== ana);
    return { line: `${label} (${done === null ? '' : codeOf(done)}): on ${names[on] ?? on}${onLive ? '' : ' in the trash'}; Ana ${anaLive ? 'live' : 'merged'}`, wrong };
  };
  return { wf, run, ana, lena, marcus, one, two, first, after, names, where };
}

function refusal(o: Outcome): { code: string; field: string; message: string } {
  return o.ok ? { code: 'ok', field: '', message: '' } : { code: o.error.code, field: (o.error.fields ?? []).map((f) => f.path).join(' '), message: o.error.message };
}
const entryIdOf = (o: Outcome): string => (o.ok ? (o.data as { entryId: string }).entryId : '');

async function oneFirst(s: Awaited<ReturnType<typeof twoMerges>>) {
  const at = async () => {
    await settle();
    const on = (await read(s.run)).record?.id ?? '';
    return { on: s.names[on] ?? on, anaLive: await isLive(s.ana) };
  };
  const refused = refusal(await undo(s.one));
  const first = { code: refused.code, field: refused.field, namesTwo: refused.message.includes(s.two), ...(await at()) };
  const two = await undo(s.two);
  const second = { code: codeOf(two), ...(await at()) };
  const one = await undo(s.one);
  const third = { code: codeOf(one), ...(await at()) };
  return { steps: { first, second, third }, said: refused.message, undoneOne: entryIdOf(one), undoneTwo: entryIdOf(two) };
}
const ONE_FIRST = {
  first: { code: 'invalid_input', field: 'entryId', namesTwo: true, on: 'Marcus', anaLive: false },
  second: { code: 'ok', on: 'Lena', anaLive: false },
  third: { code: 'ok', on: 'Ana', anaLive: true },
};

describe('undoing and redoing merges that moved a run', () => {
  async function inOrder(undos: ('one' | 'two')[], redos: ('one' | 'two')[]): Promise<void> {
    const s = await twoMerges();
    const trace: { line: string; wrong: boolean }[] = [];
    const undone: Record<string, string> = {};
    for (const which of undos) {
      const done = await undo(which === 'one' ? s.one : s.two);
      if (done.ok) undone[which] = (done.data as { entryId: string }).entryId;
      trace.push(await s.where(`undo ${which}`, done));
    }
    for (const which of redos) {
      const entry = undone[which];
      if (entry === undefined) continue;
      const done = await undo(entry);
      trace.push(await s.where(`redo ${which}`, done));
    }
    await days(3);
    const end = await read(s.run);
    const notes = Object.values(await notesOn(s.wf)).reduce((a, b) => a + b, 0);
    expect(
      { wrong: trace.filter((t) => t.wrong).map((t) => t.line), notes, onLive: await isLive(end.record?.id ?? '') },
      `${trace.map((t) => t.line).join(' | ')}; log ${JSON.stringify(end.log.map((l) => [l.stepId, l.outcome, l.reason]))}`,
    ).toEqual({ wrong: [], notes: 1, onLive: true });
  }

  it('undo the first while the second holds Lena: refused whole, the run still on Marcus; then the second, then the first; redo the first, then the second: the run is always on a live Contact, on Ana while she is live, and its next step runs once', async () => {
    const s = await twoMerges();
    const undone = await oneFirst(s);
    const trace = [await s.where('redo one', await undo(undone.undoneOne)), await s.where('redo two', await undo(undone.undoneTwo))];
    await days(3);
    const end = await read(s.run);
    const notes = Object.values(await notesOn(s.wf)).reduce((a, b) => a + b, 0);
    expect(
      { steps: undone.steps, redos: trace.map((t) => t.line.replace(/:.*/, '')), wrong: trace.filter((t) => t.wrong).map((t) => t.line), notes, onLive: await isLive(end.record?.id ?? '') },
      `${undone.said} | ${trace.map((t) => t.line).join(' | ')}`,
    ).toEqual({ steps: ONE_FIRST, redos: ['redo one (ok)', 'redo two (ok)'], wrong: [], notes: 1, onLive: true });
  }, 600_000);

  it('regression: undoing the first merge first is refused whole with nothing moved; newest first then brings the run back to Ana, where it goes on and writes its Note on her once', async () => {
    const s = await twoMerges();
    const undone = await oneFirst(s);
    await days(3);
    const end = await read(s.run);
    expect({ steps: undone.steps, on: s.names[end.record?.id ?? ''] ?? end.record?.id, notes: await notesOn(s.wf) }, undone.said).toEqual({ steps: ONE_FIRST, on: 'Ana', notes: { [s.ana]: 1 } });
  }, 600_000);

  it('undo the second, then the first; redo the first, then the second', async () => {
    await inOrder(['two', 'one'], ['one', 'two']);
  }, 600_000);

  it('undo the second, then the first; redo the second, then the first', async () => {
    await inOrder(['two', 'one'], ['two', 'one']);
  }, 600_000);

  it("regression: a merge redone after its merged Contact was merged elsewhere: Ana's run stays on Marcus, who holds her, never moved to Lena", async () => {
    const wf = (await live(h, def([], [waitDays(2), note('Recall check'), waitDays(5)]))).id;
    const ana = await person('Ana', 'Ruiz');
    const lena = await person('Lena', 'Okafor');
    const marcus = await person('Marcus', 'Whitfield');
    const run = await enrol(wf, ana);
    const one = await merge(lena, ana);
    const back = await undo(one);
    expect(codeOf(back), `guard: the first merge undone: ${JSON.stringify(back).slice(0, 300)}`).toBe('ok');
    await settle();
    expect((await read(run)).record?.id, 'guard: the run is back on Ana').toBe(ana);
    await merge(marcus, ana);
    expect((await read(run)).record?.id, 'guard: the run follows Ana into Marcus').toBe(marcus);
    const redo = await undo((back as { data: { entryId: string } }).data.entryId);
    await settle();
    const e = await read(run);
    const names: Record<string, string> = { [ana]: 'Ana', [lena]: 'Lena', [marcus]: 'Marcus' };
    expect({ on: names[e.record?.id ?? ''] ?? e.record?.id, anaLive: await isLive(ana) }, `the redo (${JSON.stringify(redo).slice(0, 400)})`).toEqual({ on: 'Marcus', anaLive: false });
  }, 600_000);

  describe('record-move lines kept before moves were named', () => {
    const seen = { stripped: 0, steps: { first: {}, second: {}, third: {} } as Awaited<ReturnType<typeof oneFirst>>['steps'], said: '' };
    beforeAll(async () => {
      const s = await twoMerges();
      const { rowCount } = await h.pools.migrator.query(
        "UPDATE activity_log_lines SET before = before - 'move', after = after - 'move' WHERE record_kind = 'workflow-enrollment-record' AND record_id = $1",
        [s.run],
      );
      seen.stripped = rowCount ?? 0;
      const undone = await oneFirst(s);
      seen.steps = undone.steps;
      seen.said = undone.said;
    }, 600_000);

    it('regression: the first merge undone first is refused whole with the run still on Marcus, and the second undone then puts it on Lena', () => {
      expect({ stripped: seen.stripped, first: seen.steps.first, second: seen.steps.second }, seen.said).toEqual({ stripped: 2, first: ONE_FIRST.first, second: ONE_FIRST.second });
    });
    it('regression: then the first merge undone puts the run back on Ana, live again', () => {
      expect(seen.steps.third, seen.said).toEqual(ONE_FIRST.third);
    });
  });

  it("the refusal names the later merge that took the kept Contact: with Ana into Lena, Lena into Marcus and Marcus into Theo, undoing the first names the second, the second names the third, and newest first all three undo", async () => {
    const ana = await person('Ana', 'Ruiz');
    const lena = await person('Lena', 'Okafor');
    const marcus = await person('Marcus', 'Whitfield');
    const theo = await person('Theo', 'Lindqvist');
    const one = await merge(lena, ana);
    const two = await merge(marcus, lena);
    const three = await merge(theo, marcus);
    const named = (o: Outcome) => {
      const r = refusal(o);
      return { code: r.code, field: r.field, names: [['one', one], ['two', two], ['three', three]].filter(([, id]) => r.message.includes(id as string)).map(([n]) => n) };
    };
    const tried = { one: named(await undo(one)), two: named(await undo(two)) };
    const newestFirst = [codeOf(await undo(three)), codeOf(await undo(two)), codeOf(await undo(one))];
    const live = { ana: await isLive(ana), lena: await isLive(lena), marcus: await isLive(marcus), theo: await isLive(theo) };
    expect({ tried, newestFirst, live }).toEqual({
      tried: { one: { code: 'invalid_input', field: 'entryId', names: ['two'] }, two: { code: 'invalid_input', field: 'entryId', names: ['three'] } },
      newestFirst: ['ok', 'ok', 'ok'],
      live: { ana: true, lena: true, marcus: true, theo: true },
    });
  }, 600_000);

  it('a merge undone while the Contact it kept is in the trash (deleted, not merged): refused whole, saying to restore her first, with nothing moved; once she is restored it undoes', async () => {
    const ana = await person('Ana', 'Ruiz');
    const lena = await person('Lena', 'Okafor');
    const anas = await personNote([ana], 'Ana prefers early morning cleanings');
    const one = await merge(lena, ana);
    ok(await owner().call('contacts.delete', { id: lena }), 'Lena to the trash');
    const r = refusal(await undo(one));
    const after = { ana: await isLive(ana), note: (await noteOn(anas)).map((id) => (id === lena ? 'lena' : id === ana ? 'ana' : id)) };
    ok(await owner().call('contacts.restore', { id: lena }), 'Lena restored');
    const again = await undo(one);
    expect(
      { refused: { code: r.code, field: r.field, restoreFirst: r.message.includes('restore it first') }, after, again: codeOf(again), anaLive: await isLive(ana) },
      `${r.message} | ${JSON.stringify(again).slice(0, 400)}`,
    ).toEqual({ refused: { code: 'invalid_input', field: 'entryId', restoreFirst: true }, after: { ana: false, note: ['lena'] }, again: 'ok', anaLive: true });
  }, 600_000);

  it("a merge undone after the kept Contact was edited: her line is a conflict and keeps the edit; Ana comes back with her run", async () => {
    const wf = (await live(h, def([], [waitDays(2), note('Recall check'), waitDays(5)]))).id;
    const ana = await person('Ana', 'Ruiz');
    const lena = await person('Lena', 'Okafor');
    const run = await enrol(wf, ana);
    const one = await merge(lena, ana);
    ok(await owner().call('contacts.update', { id: lena, lastName: 'Okafor-Brandt' }), 'Lena edited after the merge');
    const done = await undo(one);
    await settle();
    const lenaNow = ok<{ lastName?: string }>(await owner().call('contacts.get', { id: lena }), 'reading Lena');
    const conflicts = done.ok ? (done.data as { conflicts: { recordId: string }[] }).conflicts.map((c) => c.recordId) : [];
    expect(
      { undone: codeOf(done), lenaConflict: conflicts.includes(lena), lastName: lenaNow.lastName, ana: await isLive(ana), on: (await read(run)).record?.id === ana },
      JSON.stringify(done).slice(0, 600),
    ).toEqual({ undone: 'ok', lenaConflict: true, lastName: 'Okafor-Brandt', ana: true, on: true });
  }, 600_000);
});

describe("notes across a merge's undo", () => {
  it("those it moved go back, those on both stay on both, and one written on Lena after it stays on Lena", async () => {
    const ana = await person('Ana', 'Ruiz');
    const lena = await person('Lena', 'Okafor');
    const anas = await personNote([ana], 'Ana prefers early morning cleanings');
    const lenas = await personNote([lena], 'Lena is allergic to latex');
    const both = await personNote([ana, lena], 'Sisters, book them back to back');
    const one = await merge(lena, ana);
    const later = await personNote([lena], 'Lena asked about whitening');
    expect({ anas: await noteOn(anas), later: await noteOn(later) }, 'guard: the merge moved Ana\'s note to Lena').toEqual({ anas: [lena], later: [lena] });
    ok(await undo(one), 'undoing the merge');
    const names: Record<string, string> = { [ana]: 'ana', [lena]: 'lena' };
    const on = async (id: string) => (await noteOn(id)).map((r) => names[r] ?? r).sort();
    expect({ anas: await on(anas), lenas: await on(lenas), both: await on(both), later: await on(later) }).toEqual({ anas: ['ana'], lenas: ['lena'], both: ['ana', 'lena'], later: ['lena'] });
  }, SLOW);

  it("regression: a note in the trash when Ana merged goes back to Ana with the undo, and comes back from the trash on her alone", async () => {
    const ana = await person('Ana', 'Ruiz');
    const lena = await person('Lena', 'Okafor');
    const trashed = await personNote([ana], 'Ana disputed the March invoice');
    ok(await owner().call('records.notes.delete', { id: trashed }), 'the note to the trash');
    const { rows } = await h.pools.migrator.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'records.notes.delete' AND undo_of IS NULL ORDER BY at DESC, id DESC LIMIT 1");
    const deleted = rows[0]?.id as string;
    const one = await merge(lena, ana);
    ok(await undo(one), 'undoing the merge');
    ok(await undo(deleted), 'the note back from the trash');
    const names: Record<string, string> = { [ana]: 'ana', [lena]: 'lena' };
    expect((await noteOn(trashed)).map((r) => names[r] ?? r)).toEqual(['ana']);
  }, SLOW);

  it("two Companies: the merged one's note goes back with the undo, one written on the kept one after it stays there", async () => {
    const company = async (name: string) => ok<{ id: string }>(await owner().call('companies.create', { name }), `the Company ${name}`).id;
    const north = await company(`Northside Family Dental ${key('c')}`);
    const south = await company(`Southside Family Dental ${key('c')}`);
    const before = await personNote([south], 'Southside wants the hygienist rota by Friday');
    const preview = ok<{ id: string }>(await owner().call('companies.merge.preview', { keepId: north, mergeId: south }), 'previewing the Company merge');
    ok(await owner().call('companies.merge.apply', { previewId: preview.id }), 'merging the Companies');
    const { rows } = await h.pools.migrator.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'companies.merge.apply' AND undo_of IS NULL ORDER BY at DESC, id DESC LIMIT 1");
    const after = await personNote([north], 'Northside signed the group plan');
    expect(await noteOn(before), "guard: the merge moved Southside's note").toEqual([north]);
    ok(await undo(rows[0]?.id as string), 'undoing the Company merge');
    const names: Record<string, string> = { [north]: 'north', [south]: 'south' };
    expect({ before: (await noteOn(before)).map((r) => names[r] ?? r), after: (await noteOn(after)).map((r) => names[r] ?? r) }).toEqual({ before: ['south'], after: ['north'] });
  }, SLOW);

  async function noted() {
    const ana = await person('Ana', 'Ruiz');
    const lena = await person('Lena', 'Okafor');
    const marcus = await person('Marcus', 'Whitfield');
    const notes = {
      ana: await personNote([ana], 'Ana prefers early morning cleanings'),
      lena: await personNote([lena], 'Lena is allergic to latex'),
      marcus: await personNote([marcus], 'Marcus pays by card on file'),
    };
    const one = await merge(lena, ana);
    const two = await merge(marcus, lena);
    const later = await personNote([marcus], 'Marcus moved to the Harbor Street office');
    const names: Record<string, string> = { [ana]: 'ana', [lena]: 'lena', [marcus]: 'marcus' };
    const on = async (id: string) => (await noteOn(id)).map((r) => names[r] ?? r).sort();
    const where = async () => ({ ana: await on(notes.ana), lena: await on(notes.lena), marcus: await on(notes.marcus), later: await on(later) });
    return { ana, lena, marcus, one, two, where };
  }
  const HOME = { ana: ['ana'], lena: ['lena'], marcus: ['marcus'], later: ['marcus'] };

  it('two merges undone newest first: each note ends on the Contact it was written on', async () => {
    const s = await noted();
    const done = [codeOf(await undo(s.two)), codeOf(await undo(s.one))];
    expect({ done, notes: await s.where() }).toEqual({ done: ['ok', 'ok'], notes: HOME });
  }, SLOW);

  it('regression: the first merge undone first is refused whole with every note still on Marcus; then the second and the first undone end each note on the Contact it was written on', async () => {
    const s = await noted();
    const r = refusal(await undo(s.one));
    const refused = { code: r.code, field: r.field, namesTwo: r.message.includes(s.two), notes: await s.where() };
    const done = [codeOf(await undo(s.two)), codeOf(await undo(s.one))];
    expect({ refused, done, notes: await s.where() }, r.message).toEqual({
      refused: { code: 'invalid_input', field: 'entryId', namesTwo: true, notes: { ana: ['marcus'], lena: ['marcus'], marcus: ['marcus'], later: ['marcus'] } },
      done: ['ok', 'ok'],
      notes: HOME,
    });
  }, SLOW);

  it("three Companies, South into North, then North into East: undoing the first is refused whole, naming the second's entry and the Company, with South's note still on East; newest first it goes back to South", async () => {
    const company = async (name: string) => ok<{ id: string }>(await owner().call('companies.create', { name }), `the Company ${name}`).id;
    const companyMerge = async (keepId: string, mergeId: string) => {
      const preview = ok<{ id: string }>(await owner().call('companies.merge.preview', { keepId, mergeId }), 'previewing the Company merge');
      ok(await owner().call('companies.merge.apply', { previewId: preview.id }), 'merging the Companies');
      const { rows } = await h.pools.migrator.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'companies.merge.apply' AND undo_of IS NULL ORDER BY at DESC, id DESC LIMIT 1");
      return rows[0]?.id as string;
    };
    const north = await company(`Northside Family Dental ${key('c')}`);
    const south = await company(`Southside Family Dental ${key('c')}`);
    const east = await company(`Eastside Family Dental ${key('c')}`);
    const souths = await personNote([south], 'Southside wants the hygienist rota by Friday');
    const one = await companyMerge(north, south);
    const two = await companyMerge(east, north);
    const names: Record<string, string> = { [north]: 'north', [south]: 'south', [east]: 'east' };
    const liveCompany = async (id: string) => codeOf(await owner().call('companies.get', { id })) === 'ok';
    const r = refusal(await undo(one));
    const refused = { code: r.code, field: r.field, namesTwo: r.message.includes(two), company: r.message.includes('Company'), note: (await noteOn(souths)).map((id) => names[id] ?? id), southLive: await liveCompany(south) };
    const done = [codeOf(await undo(two)), codeOf(await undo(one))];
    expect({ refused, done, note: (await noteOn(souths)).map((id) => names[id] ?? id) }, r.message).toEqual({
      refused: { code: 'invalid_input', field: 'entryId', namesTwo: true, company: true, note: ['east'], southLive: false },
      done: ['ok', 'ok'],
      note: ['south'],
    });
  }, SLOW);

  describe('the newer merge redone while the older is undone', () => {
    const seen = { undone: [] as string[], home: {} as unknown, redo: { code: '', field: '', message: '' }, namesOne: false, after: {} as unknown, lenaLive: false };
    beforeAll(async () => {
      const s = await noted();
      const two = await undo(s.two);
      const one = await undo(s.one);
      seen.undone = [codeOf(two), codeOf(one)];
      seen.home = await s.where();
      seen.redo = refusal(await undo(entryIdOf(two)));
      seen.namesOne = seen.redo.message.includes(s.one) || seen.redo.message.includes(entryIdOf(one));
      seen.after = await s.where();
      seen.lenaLive = await isLive(s.lena);
    }, SLOW);

    it('the scene: both merges undone newest first, each note back on the Contact it was written on', () => {
      expect({ undone: seen.undone, home: seen.home }).toEqual({ undone: ['ok', 'ok'], home: HOME });
    });
    it('regression: redoing the second merge while the first is undone is refused whole, naming the first merge to redo first, and every note stays where it was written', () => {
      expect({ code: seen.redo.code, field: seen.redo.field, namesOne: seen.namesOne, notes: seen.after, lenaLive: seen.lenaLive }, seen.redo.message).toEqual({
        code: 'invalid_input',
        field: 'entryId',
        namesOne: true,
        notes: HOME,
        lenaLive: true,
      });
    });
  });
});

describe('a Task under a Role hiding one of its fields', () => {
  async function underHidden(): Promise<{ out: Record<string, Record<string, string>>; errors: string[] }> {
    const marcus = await person('Marcus', 'Whitfield');
    const task = ok<{ id: string }>(
      await owner().call('tasks.create', { title: 'Call Marcus about his crown fitting', description: 'Lab says the crown ships Thursday', recordIds: [marcus], assigneeIds: [userId(h, SAM)], priority: 'high', dueAt: '2027-03-02T15:00:00.000Z' }),
      'a Task about Marcus',
    ).id;
    const mark = h.unexpectedErrors.length;
    const out: Record<string, Record<string, string>> = {};
    for (const hidden of ['priority', 'statusId', 'status', 'dueAt', 'assigneeIds', 'done', 'completedAt', 'projectId', 'recordIds', 'reminders']) {
      await asRole(h, SAM, { rights: every(), hiddenFields: [hidden] }, async () => {
        const sam = rest(h, SAM);
        out[hidden] = {
          get: codeOf(await sam.call('tasks.get', { id: task })),
          list: codeOf(await sam.call('tasks.list', {})),
          grouped: codeOf(await sam.call('tasks.list', { groupBy: hidden === 'statusId' || hidden === 'status' ? 'status' : 'priority' })),
          update: codeOf(await sam.call('tasks.update', { id: task, description: `Lab says the crown ships Thursday (${hidden})` })),
        };
      });
    }
    return { out, errors: h.unexpectedErrors.slice(mark).map((e) => `${e.tool}: ${String(e.error)}`) };
  }
  const allOk = (out: Record<string, unknown>) => Object.fromEntries(Object.keys(out).map((k) => [k, { get: 'ok', list: 'ok', grouped: 'ok', update: 'ok' }]));

  it('regression: each of priority, status, due date, assignees, done, project, Records and reminders hidden: get, list, a group by and an update all answer without it, none internal', async () => {
    const { out, errors } = await underHidden();
    expect({ out, errors }).toEqual({ out: allOk(out), errors: [] });
  }, SLOW);
});

describe("a phone menu's own hours where another target names it", () => {
  let numbers = 0;
  const stamp = String(Date.now()).slice(-3);
  async function number(): Promise<{ id: string; number: string }> {
    const n = `+1415555${stamp}${++numbers}`.slice(0, 12);
    return ok<{ id: string; number: string }>(await owner().call('phone-numbers.buy', { number: n, emergencyAddress: ADDRESS }), `buying ${n}`);
  }
  async function menu(numberId: string, name: string, extra: Record<string, unknown> = {}): Promise<string> {
    const made = ok<{ id: string }>(
      await owner().call('ivr.create', { numberId, name, menu: { greeting: { text: 'Thanks for calling Bayside Dental. Press 1 for appointments.' }, options: [{ key: '1', target: { kind: 'voicemail' } }], holdMusic: true, retries: 1, noInput: { kind: 'voicemail' }, ...extra } }),
      `the menu ${name}`,
    );
    ok(await owner().call('ivr.publish', { id: made.id }), `publishing ${name}`);
    return made.id;
  }
  let callers = 0;
  async function caller(first: string, last: string): Promise<{ id: string; phone: string }> {
    const phone = `+1617555${String(1000 + ((Number(stamp) * 7 + ++callers) % 9000)).padStart(4, '0')}`;
    return { id: await person(first, last, { phone }), phone };
  }
  const ring = async (from: string, to: string) => (await h.fakes.voice.ring({ from, to })).externalId;
  function closed() {
    const names = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
    const day = names[(new Date(h.clock.now()).getUTCDay() + 3) % 7] ?? 'mon';
    return { timeZone: 'UTC', weekly: [{ day, windows: [{ opens: '03:00', closes: '03:01' }] }], exceptions: [] };
  }
  const reached = (numberId: string) => listening('phone-menu.reached', { channelAccountId: numberId }, [waitDays(1)]);

  it("regression: the number shut, its after-hours menu shut by its own hours and set to voicemail then: the call goes to voicemail and starts nothing", async () => {
    const line = await number();
    const night = await menu(line.id, 'After hours', { hours: closed(), outsideHours: { kind: 'voicemail' } });
    const wf = await reached(line.id);
    ok(await rest(h, ADMIN).call('phone-numbers.update', { id: line.id, routing: { hours: closed(), outsideHours: { kind: 'menu', ivrId: night } } }), 'the number shut, its after-hours menu named');
    const rosa = await caller('Rosa', 'Delgado');
    const carrierId = await ring(rosa.phone, line.number);
    await settle(8);
    const status = (await callsFor(h, carrierId)).map((c) => c.data['status']);
    expect({ status, runs: (await runsOf(wf, rosa.id)).length }, `the call out of both hours`).toEqual({ status: ['voicemail'], runs: 0 });
  }, SLOW);
});

describe('trigger facts and the log, by the shared sight rule', () => {
  it("regression: record.created on a Company: a publisher whose Role hides the domain field is handed its id, never its domain", async () => {
    await asRole(h, SAM, { rights: every(), hiddenFields: ['domain'] }, async () => {
      const wf = await listening('record.created', { kind: 'company' }, [waitDays(1)]);
      const company = ok<{ id: string }>(await owner().call('companies.create', { name: 'Brightsmile Orthodontics', domain: 'brightsmile-ortho.example' }), 'a Company').id;
      const seen = JSON.stringify(await rest(h, SAM).call('companies.get', { id: company }));
      expect({ read: seen.includes(company), domain: seen.includes('brightsmile-ortho') }, `guard: Sam reads the Company without its domain: ${seen.slice(0, 300)}`).toEqual({ read: true, domain: false });
      const run = await enrolled(wf, company, 'the Company enrolled');
      const text = await held(wf, run.id);
      expect(text.includes(company), `guard: the Company's id is handed: ${text.slice(0, 300)}`).toBe(true);
      expect(text.includes('brightsmile-ortho'), `the domain reaches the workflow: ${text.slice(0, 900)}`).toBe(false);
    });
  }, SLOW);

  it("note.added: an \"assigned to me only\" publisher with view in Notes is never handed the body of a note on a Contact he may not see", async () => {
    const rosa = await person('Rosa', 'Delgado', { ownerId: userId(h, KIM) });
    await asRole(h, SAM, { rights: every(), onlyAssigned: true }, async () => {
      const wf = await listening('note.added', {}, [waitDays(1)]);
      const body = 'Rosa asked us not to tell her husband about the implant plan';
      const noteId = await personNote([rosa], body);
      expect(codeOf(await rest(h, SAM).call('records.notes.get', { id: noteId })), 'guard: Sam may not read the note').not.toBe('ok');
      const run = await runOf(wf, rosa, 12);
      const text = run === null ? '' : await held(wf, run.id);
      expect(text.includes('implant plan'), `the body reaches the workflow: ${text.slice(0, 900)}`).toBe(false);
    });
  }, SLOW);

  it("message.received: a publisher with no view in Conversations is never handed the message's body", async () => {
    const rosa = await person('Rosa', 'Delgado');
    await asRole(h, SAM, { rights: every(['conversations']) }, async () => {
      const wf = await listening('message.received', {}, [waitDays(1)]);
      const messageId = key('m');
      await raise('conversations.message.received', { contactId: rosa, conversationId: key('c'), messageId, channel: 'sms', body: 'Can I move my root canal to Friday, the swelling is worse', subject: 'Root canal swelling' }, { kind: 'contact', id: rosa });
      const run = await runOf(wf, rosa, 12);
      const text = run === null ? '' : await held(wf, run.id);
      expect({ body: text.includes('swelling is worse'), subject: text.includes('root canal swelling') }, `what reaches the workflow: ${text.slice(0, 900)}`).toEqual({ body: false, subject: false });
    });
  }, SLOW);

  it('regression: a step that reads a trigger fact its reader may not see shows nothing of it to that reader', async () => {
    const router: Step = { id: key('router'), kind: 'router', value: '{{trigger.email}}', branches: [{ id: 'vip', name: 'VIP', values: ['vip@baysidedental.example'], next: null }] };
    const wf = await listening('contact.created', {}, [router], OWNER);
    const rosa = await person('Rosa', 'Delgado');
    const email = ok<{ email: string }>(await owner().call('contacts.get', { id: rosa }), 'reading Rosa').email;
    const run = await enrolled(wf, rosa, 'Rosa enrolled when added');
    const e = await rested(run.id);
    expect(JSON.stringify(e.log.filter((l) => l.stepId === router.id)).includes(email), `guard: the router's entry names her address for the Owner: ${JSON.stringify(e.log)}`).toBe(true);
    await asRole(h, KIM, { rights: every(), hiddenFields: ['email'] }, async () => {
      const kim = rest(h, KIM);
      expect(JSON.stringify(await kim.call('contacts.get', { id: rosa })).includes(email), "guard: Kim's Role hides Rosa's email").toBe(false);
      const reads = {
        enrollment: JSON.stringify(await kim.call('workflows.enrollments.get', { id: run.id })),
        list: JSON.stringify(await kim.call('workflows.logs.list', { workflowId: wf })),
      };
      expect(reads.enrollment.includes(run.id), `guard: Kim reads the run: ${reads.enrollment.slice(0, 300)}`).toBe(true);
      expect(Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, v.includes(email)])), reads.enrollment.slice(0, 1500)).toEqual({ enrollment: false, list: false });
    });
  }, SLOW);

  it("regression: a step that reads another step's value of a hidden field shows nothing of it to the reader whose Role hides the field", async () => {
    const field = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: `Insurance member number ${key('f')}`, type: 'text' }), 'the field').key;
    const value = `bx4471${key('v')}`;
    const rosa = await person('Rosa', 'Delgado', { fields: { [field]: value } });
    const shout: Step = { id: key('fmt'), kind: 'formatter', op: 'text.upper', inputs: [`{{contact.${field}}}`], output: 'member' };
    const router: Step = { id: key('router'), kind: 'router', value: `{{steps.${shout.id}.member}}`, branches: [{ id: 'gold', name: 'Gold plan', values: ['GOLD'], next: null }] };
    const wf = (await live(h, manual([shout, router]))).id;
    const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [rosa] }), 'enrolling').enrollments[0]?.id as string;
    const e = await rested(run, (x) => x.status !== 'active');
    const routed = JSON.stringify(e.log.filter((l) => l.stepId === router.id)).toLowerCase();
    expect(routed.includes(value), `guard: the router's entry names the value for the Owner: ${JSON.stringify(e.log)}`).toBe(true);
    await asRole(h, KIM, { rights: every(), hiddenFields: [field] }, async () => {
      const kim = rest(h, KIM);
      const reads = {
        enrollment: JSON.stringify(await kim.call('workflows.enrollments.get', { id: run })).toLowerCase(),
        list: JSON.stringify(await kim.call('workflows.logs.list', { workflowId: wf })).toLowerCase(),
      };
      expect(reads.enrollment.includes(run), `guard: Kim reads the run: ${reads.enrollment.slice(0, 300)}`).toBe(true);
      expect(Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, v.includes(value)])), reads.enrollment.slice(0, 1500)).toEqual({ enrollment: false, list: false });
    });
  }, SLOW);
});
