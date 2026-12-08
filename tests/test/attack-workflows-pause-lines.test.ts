// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { OWNER, entryOf, ok, rest } from './attack-records.ts';
import { key, said, type Step } from './attack-workflows.ts';

const LONG = 6 * 60_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TAG = newId().slice(-5).toLowerCase();
const ZONE = 'Australia/Adelaide';

let h: Harness;
let ownerName = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: ZONE }), `putting Acme on ${ZONE}`);
  const { rows } = await h.pools.admin.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [h.world.user(OWNER).id]);
  ownerName = rows[0]?.name.trim() ?? '';
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (): Driver => rest(h, OWNER, 'Acme');
const atAccount = (): Driver => rest(h, OWNER, null);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PATIENTS = ['Rosa Delgado', 'Marcus Bell', 'Elena Sokolova', 'Priya Natarajan', 'Tom Fischer', 'Hannah Okafor'];
let met = 0;
async function patient(tags: string[] = []): Promise<string> {
  const [firstName, lastName] = (PATIENTS[met % PATIENTS.length] ?? 'Rosa Delgado').split(' ');
  const email = `${firstName}.${lastName}.${TAG}${met++}@baysidedental.example`.toLowerCase();
  const id = ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
  if (tags.length > 0) ok(await owner().call('records.tags.add', { recordId: id, tags }), `tagging ${firstName}`);
  return id;
}

interface Entry {
  stepId: string | null;
  at: string;
  outcome: string;
  reason: string | null;
}
interface Run {
  id: string;
  status: string;
  log: Entry[];
}
interface LogRow extends Entry {
  enrollmentId: string;
}

function recallSteps(wait: Record<string, unknown> = { amount: 2, unit: 'hours' }) {
  const visit: Step = { id: key('visit'), kind: 'note', body: 'Recall visit due', next: null };
  const rest: Step = { id: key('rest'), kind: 'wait', for: wait, next: visit.id };
  const sent: Step = { id: key('sent'), kind: 'note', body: 'Recall reminder sent', next: rest.id };
  return { sent, rest, visit, steps: [sent, rest, visit], names: new Map([[sent.id, 'sent'], [rest.id, 'rest'], [visit.id, 'visit']]) };
}

let flows = 0;
async function live(steps: Step[], d: Driver = owner(), triggers: Record<string, unknown>[] = [], settings: Record<string, unknown> = {}): Promise<string> {
  const from = { format: 1, triggers, steps, settings };
  const id = ok<{ id: string }>(await d.call('workflows.create', { name: `Recall ${TAG}-${++flows}`, type: 'marketing', from }), 'making the workflow').id;
  ok(await d.call('workflows.publish', { id }), 'publishing it');
  return id;
}

async function read(id: string, d: Driver = owner()): Promise<Run> {
  return ok<Run>(await d.call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function enrolled(workflowId: string, waitId: string, recordId?: string): Promise<string> {
  const who = recordId ?? (await patient());
  const id = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [who] }), 'enrolling her').enrollments[0]?.id ?? '';
  expect(id, 'guard: she was enrolled').not.toBe('');
  await resting(id, waitId);
  return id;
}

async function resting(id: string, waitId: string, d: Driver = owner()): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    if ((await read(id, d)).log.some((e) => e.stepId === waitId)) return;
    await pause(150);
  }
  throw new Error(`the run ${id} never reached its wait`);
}

const shape = (log: readonly Entry[], names: ReadonlyMap<string, string>) => log.map((e) => (e.stepId === null ? e.outcome : `${names.get(e.stepId) ?? e.stepId}:${e.outcome}`));

const linesOf = (log: readonly Entry[]) => log.filter((e) => e.stepId === null && (e.outcome === 'paused' || e.outcome === 'resumed')).map((e) => ({ outcome: e.outcome, at: e.at, reason: e.reason }));

function when(at: string, zone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })
      .formatToParts(new Date(at))
      .map((x) => [x.type, x.value]),
  );
  return `${p['weekday']} ${p['day']} ${p['month']}, ${p['hour']}:${p['minute']} ${String(p['dayPeriod']).toLowerCase()}`;
}

const NONE = { outcome: 'none', at: '1970-01-01T00:00:00.000Z', reason: null as string | null };

const pausedLine = (line: { at: string }, who: string, zone = ZONE) => ({ outcome: 'paused', at: line.at, reason: `Workflow paused ${who} · ${when(line.at, zone)}` });
const resumedLine = (line: { at: string }, who: string, zone = ZONE, verb = 'resumed') => ({ outcome: 'resumed', at: line.at, reason: `Workflow ${verb} ${who} · ${when(line.at, zone)}` });

const within = (at: string, from: number, to: number) => Date.parse(at) >= from && Date.parse(at) <= to;

async function logged(workflowId: string, enrollmentId: string, filter: Record<string, unknown> = {}, d: Driver = owner()): Promise<LogRow[]> {
  return ok<{ entries: LogRow[] }>(await d.call('workflows.logs.list', { workflowId, enrollmentId, limit: 100, ...filter }), 'reading the step log').entries;
}

function csvRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && csv[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length > 0) rows.push([...row, cell]);
  return rows;
}

async function exported(workflowId: string, enrollmentId: string, filter: Record<string, unknown> = {}) {
  const csv = ok<{ csv: string }>(await owner().call('workflows.logs.export', { workflowId, enrollmentId, ...filter }), 'exporting the step log').csv;
  const [head, ...rows] = csvRows(csv);
  const col = (name: string) => head?.indexOf(name) ?? -1;
  return rows.map((r) => ({ step: r[col('Step')], stepId: r[col('Step id')], outcome: r[col('Outcome')], reason: r[col('Reason')] }));
}

async function stored(id: string): Promise<{ outcomes: string[]; lines: number }> {
  const { rows } = await h.pools.admin.query<{ log: Entry[] }>('SELECT log FROM workflow_enrollments WHERE id = $1', [id]);
  const log = rows[0]?.log ?? [];
  return { outcomes: log.map((e) => e.outcome), lines: log.filter((e) => e.outcome === 'paused' || e.outcome === 'resumed').length };
}

describe('a run waiting across a pause by hand', () => {
  it("reads waiting, then paused, then resumed, then done: each line between the steps it came between, naming the Owner and its time in Acme's zone, alike in the Enrollment, the step log and its export; the stored log holds no line; a run started after the resume shows none", async () => {
    const r = recallSteps();
    const wf = await live(r.steps);
    const id = await enrolled(wf, r.rest.id);
    const waiting = shape((await read(id)).log, r.names);

    await h.clock.advance(10 * MINUTE);
    const beforePause = h.clock.now();
    ok(await owner().call('workflows.pause', { id: wf }), 'pausing the workflow');
    const afterPause = h.clock.now();
    const paused = await read(id);

    await h.clock.advance(25 * MINUTE);
    const beforeResume = h.clock.now();
    ok(await owner().call('workflows.resume', { id: wf }), 'resuming the workflow');
    const afterResume = h.clock.now();
    const resumed = await read(id);
    const later = await enrolled(wf, r.rest.id);

    await h.clock.advance(2 * HOUR);
    await h.engine?.settle();
    const done = await read(id);
    const doneLines = linesOf(done.log);
    const [pauseAt = NONE, resumeAt = NONE] = doneLines;
    const list = (await logged(wf, id)).slice().reverse();
    const rows = await exported(wf, id);
    const own = await stored(id);
    const laterRun = await read(later);

    expect({
      waiting: waiting.filter((s) => s === 'paused' || s === 'resumed'),
      paused: shape(paused.log, r.names),
      resumed: shape(resumed.log, r.names),
    }).toEqual({ waiting: [], paused: [...waiting, 'paused'], resumed: [...waiting, 'paused', 'resumed'] });
    expect(waiting.slice(-2), 'guard: the run rested at its wait after the first note').toEqual(['sent:done', 'rest:waiting']);
    expect({ done: done.status, lines: doneLines, pausedAt: within(pauseAt.at, beforePause, afterPause), resumedAt: within(resumeAt.at, beforeResume, afterResume) }).toEqual({
      done: 'finished',
      lines: [pausedLine(pauseAt, `by ${ownerName}`), resumedLine(resumeAt, `by ${ownerName}`)],
      pausedAt: true,
      resumedAt: true,
    });
    const s = shape(done.log, r.names);
    expect(s.indexOf('paused') > s.indexOf('sent:done') && s.indexOf('resumed') === s.indexOf('paused') + 1 && s.indexOf('visit:done') > s.indexOf('resumed'), `the lines between the steps (${s.join(', ')})`).toBe(true);
    expect({
      list: list.map((e) => (e.stepId === null ? e.outcome : `${r.names.get(e.stepId) ?? e.stepId}:${e.outcome}`)),
      listLines: linesOf(list),
      exportLines: rows
        .filter((x) => x.outcome === 'paused' || x.outcome === 'resumed')
        .reverse()
        .map((x) => ({ step: x.step, stepId: x.stepId, outcome: x.outcome, reason: x.reason })),
    }).toEqual({
      list: s,
      listLines: doneLines,
      exportLines: doneLines.map((l) => ({ step: 'Workflow', stepId: '', outcome: l.outcome, reason: l.reason })),
    });
    expect({ own, later: linesOf(laterRun.log) }, "the run's own log keeps no line, and one started after the resume shows none").toEqual({ own: { outcomes: own.outcomes, lines: 0 }, later: [] });
    expect(own.outcomes.length, "guard: the read shows the stored log's entries and two lines").toBe(done.log.length - 2);
    expect(when(pauseAt.at, 'UTC') === when(pauseAt.at, ZONE), "guard: Acme's zone reads another time than UTC").toBe(false);
  }, LONG);

  it('a step log filtered by a step shows no line; filtered by outcome paused it shows the pause alone, by paused and resumed both, in the list and the export', async () => {
    const r = recallSteps();
    const wf = await live(r.steps);
    const id = await enrolled(wf, r.rest.id);
    await h.clock.advance(5 * MINUTE);
    ok(await owner().call('workflows.pause', { id: wf }), 'pausing the workflow');
    await h.clock.advance(5 * MINUTE);
    ok(await owner().call('workflows.resume', { id: wf }), 'resuming the workflow');
    await h.clock.advance(2 * HOUR);
    await h.engine?.settle();
    const byStep = await Promise.all([r.sent.id, r.rest.id, r.visit.id].map(async (stepId) => (await logged(wf, id, { stepId })).map((e) => e.outcome)));
    const byStepExport = await Promise.all([r.sent.id, r.visit.id].map(async (stepId) => (await exported(wf, id, { stepId })).map((e) => e.outcome)));
    const onlyPaused = await logged(wf, id, { outcome: ['paused'] });
    const both = await logged(wf, id, { outcome: ['paused', 'resumed'] });
    const exportPaused = await exported(wf, id, { outcome: ['paused'] });
    expect({
      byStep: byStep.map((outcomes) => outcomes.filter((o) => o === 'paused' || o === 'resumed')),
      byStepExport: byStepExport.map((outcomes) => outcomes.filter((o) => o === 'paused' || o === 'resumed')),
      onlyPaused: onlyPaused.map((e) => ({ stepId: e.stepId, outcome: e.outcome, reason: e.reason?.startsWith(`Workflow paused by ${ownerName} · `) })),
      both: both.map((e) => e.outcome),
      exportPaused: exportPaused.map((e) => ({ step: e.step, outcome: e.outcome })),
    }).toEqual({
      byStep: [[], [], []],
      byStepExport: [[], []],
      onlyPaused: [{ stepId: null, outcome: 'paused', reason: true }],
      both: ['resumed', 'paused'],
      exportPaused: [{ step: 'Workflow', outcome: 'paused' }],
    });
    expect(byStep.map((o) => o.length > 0), "guard: each step's own entries are still there").toEqual([true, true, true]);
  }, LONG);
});

describe('a pause no person chose, an unpublish and an undo', () => {
  it("a scheduled pause: its start and end read \"Workflow paused on schedule (<its name>)\" and \"Workflow resumed on schedule (<its name>)\" with their times in Acme's zone", async () => {
    const r = recallSteps({ amount: 1, unit: 'days' });
    const wf = await live(r.steps);
    const id = await enrolled(wf, r.rest.id);
    const name = `Staff training ${TAG}`;
    const from = Math.ceil((h.clock.now() + 10 * MINUTE) / MINUTE) * MINUTE;
    const to = from + 2 * HOUR;
    ok(await owner().call('workflows.scheduled-pauses.update', { pauses: [{ name, from: new Date(from).toISOString(), to: new Date(to).toISOString(), workflowIds: [wf] }] }), 'pausing it for staff training');
    await h.clock.advance(from + MINUTE - h.clock.now());
    const during = ok<{ status: string }>(await owner().call('workflows.get', { id: wf }), 'reading it').status;
    const pausedRead = linesOf((await read(id)).log);
    await h.clock.advance(to + MINUTE - h.clock.now());
    const lines = linesOf((await read(id)).log);
    ok(await owner().call('workflows.scheduled-pauses.update', { pauses: [] }), 'clearing the pauses');
    ok(await owner().call('workflows.unpublish', { id: wf }), 'unpublishing it');
    const [p = NONE, q = NONE] = lines;
    expect({ during, pausedRead: pausedRead.map((l) => l.outcome), lines, at: [within(p.at, from, from + 2 * MINUTE), within(q.at, to, to + 2 * MINUTE)] }, `paused at ${p.at} for ${new Date(from).toISOString()}, resumed at ${q.at} for ${new Date(to).toISOString()}`).toEqual({
      during: 'paused',
      pausedRead: ['paused'],
      lines: [pausedLine(p, `on schedule (${name})`), resumedLine(q, `on schedule (${name})`)],
      at: [true, true],
    });
  }, LONG);

  it('a paused workflow unpublished: its run reads "Workflow unpublished by <the Owner>" (outcome resumed) after the pause, and ends there ("workflow unpublished") without running the step after its wait', async () => {
    const r = recallSteps();
    const wf = await live(r.steps);
    const id = await enrolled(wf, r.rest.id);
    await h.clock.advance(5 * MINUTE);
    ok(await owner().call('workflows.pause', { id: wf }), 'pausing the workflow');
    await h.clock.advance(5 * MINUTE);
    ok(await owner().call('workflows.unpublish', { id: wf }), 'unpublishing it while paused');
    const status = ok<{ status: string }>(await owner().call('workflows.get', { id: wf }), 'reading it').status;
    await h.clock.advance(2 * HOUR);
    await h.engine?.settle();
    const done = await read(id);
    const lines = linesOf(done.log);
    const [p = NONE, q = NONE] = lines;
    const own = done.log.filter((e) => e.stepId !== null);
    expect({ run: done.status, last: shape(own, r.names).at(-1), reason: own.at(-1)?.reason, visited: own.some((e) => e.stepId === r.visit.id), lines }).toEqual({
      run: 'ended',
      last: 'rest:ended',
      reason: 'workflow unpublished',
      visited: false,
      lines: [pausedLine(p, `by ${ownerName}`), resumedLine(q, `by ${ownerName}`, ZONE, 'unpublished')],
    });
    expect(['unpublished', 'draft'], 'guard: the workflow was unpublished').toContain(status);
  }, LONG);

  it('the loop guard: a waiting run of a workflow the guard paused reads "Workflow paused to stop a loop", then "Workflow resumed by <the Owner>" once she resumes it', async () => {
    const loopTag = `reminder-${TAG}-loop`;
    const waitTag = `recall-${TAG}-loop`;
    const off: Step = { id: key('off'), kind: 'tags', action: 'remove', tags: [loopTag], next: null };
    const on: Step = { id: key('on'), kind: 'tags', action: 'add', tags: [loopTag], next: null };
    off['next'] = on.id;
    const r = recallSteps({ amount: 1, unit: 'days' });
    const wf = await live(
      [off, on, ...r.steps],
      owner(),
      [
        { id: key('t'), kind: 'tag.added', options: { tag: loopTag }, filter: null, start: off.id },
        { id: key('t'), kind: 'tag.added', options: { tag: waitTag }, filter: null, start: r.sent.id },
      ],
      { reentry: true },
    );
    const hannah = await patient([waitTag]);
    let id = '';
    for (let i = 0; i < 40 && id === ''; i++) {
      await h.engine?.settle();
      id = (await h.pools.admin.query<{ id: string }>('SELECT id FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2', [wf, hannah])).rows[0]?.id ?? '';
      if (id === '') await pause(150);
    }
    expect(id, 'guard: the recall tag enrolled her').not.toBe('');
    await resting(id, r.rest.id);
    const beforeLoop = h.clock.now();
    await patient([loopTag]);
    let status = '';
    for (let i = 0; i < 40 && status !== 'paused'; i++) {
      await h.engine?.settle();
      status = ok<{ status: string }>(await owner().call('workflows.get', { id: wf }), 'reading the workflow').status;
      if (status !== 'paused') await pause(150);
    }
    expect(status, 'guard: the loop guard paused the workflow').toBe('paused');
    const afterLoop = h.clock.now();
    await h.clock.advance(5 * MINUTE);
    ok(await owner().call('workflows.resume', { id: wf }), 'resuming the workflow');
    const lines = linesOf((await read(id)).log);
    ok(await owner().call('workflows.unpublish', { id: wf }), 'unpublishing it');
    const [p = NONE, q = NONE] = lines;
    expect({ lines, at: within(p.at, beforeLoop, afterLoop) }).toEqual({
      lines: [pausedLine(p, 'to stop a loop'), resumedLine(q, `by ${ownerName}`)],
      at: true,
    });
  }, LONG);

  it('an undo of a pause: the workflow is published again, and its run reads the pause and then "Workflow resumed by <the Owner>", who undid it, at the time of the undo', async () => {
    const r = recallSteps();
    const wf = await live(r.steps);
    const id = await enrolled(wf, r.rest.id);
    await h.clock.advance(5 * MINUTE);
    ok(await owner().call('workflows.pause', { id: wf }), 'pausing the workflow');
    await h.clock.advance(15 * MINUTE);
    const beforeUndo = h.clock.now();
    const undone = await owner().call('activity-log.undo', { entryId: await entryOf(h, 'workflows.pause', wf) });
    await h.engine?.settle();
    const afterUndo = h.clock.now();
    const status = ok<{ status: string }>(await owner().call('workflows.get', { id: wf }), 'reading it').status;
    const lines = linesOf((await read(id)).log);
    ok(await owner().call('workflows.unpublish', { id: wf }), 'unpublishing it');
    const [p = NONE, q = NONE] = lines;
    expect({ undone: undone.ok ? 'ok' : said(undone), status, lines, at: within(q.at, beforeUndo, afterUndo) }).toEqual({
      undone: 'ok',
      status: 'published',
      lines: [pausedLine(p, `by ${ownerName}`), resumedLine(q, `by ${ownerName}`)],
      at: true,
    });
  }, LONG);
});

describe('an Account workflow', () => {
  it("its run on an Acme patient, read at Account scope: paused and resumed at Account scope, it reads both lines by the Owner with their times in the Account's zone, in the Enrollment and the step log", async () => {
    const account = atAccount();
    const accountZone = ok<{ value: unknown }>(await account.call('settings.get', { key: 'general.time-zone' }), "reading the Account's zone").value;
    const zone = typeof accountZone === 'string' && accountZone !== '' ? accountZone : 'UTC';
    const startTag = `recall-${TAG}-account`;
    const r = recallSteps();
    const wf = await live(r.steps, account, [{ id: key('t'), kind: 'tag.added', options: { tag: startTag }, filter: null, start: r.sent.id }]);
    try {
      const who = await patient([startTag]);
      let id = '';
      for (let i = 0; i < 40 && id === ''; i++) {
        await h.engine?.settle();
        id = (await h.pools.admin.query<{ id: string }>('SELECT id FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2', [wf, who])).rows[0]?.id ?? '';
        if (id === '') await pause(150);
      }
      expect(id, 'guard: the Account workflow enrolled her').not.toBe('');
      await resting(id, r.rest.id, account);
      await h.clock.advance(5 * MINUTE);
      ok(await account.call('workflows.pause', { id: wf }), 'pausing the Account workflow');
      await h.clock.advance(20 * MINUTE);
      ok(await account.call('workflows.resume', { id: wf }), 'resuming the Account workflow');
      const lines = linesOf((await read(id, account)).log);
      const listLines = linesOf((await logged(wf, id, {}, account)).slice().reverse());
      const [p = NONE, q = NONE] = lines;
      expect({ lines, listLines }).toEqual({
        lines: [pausedLine(p, `by ${ownerName}`, zone), resumedLine(q, `by ${ownerName}`, zone)],
        listLines: lines,
      });
      expect(when(p.at, zone) === when(p.at, ZONE), "guard: the Account's zone reads another time than Acme's").toBe(false);
    } finally {
      await account.call('workflows.unpublish', { id: wf });
    }
  }, LONG);
});
