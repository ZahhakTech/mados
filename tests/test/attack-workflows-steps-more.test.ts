// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key, live, type Step } from './attack-workflows.ts';
import { fund } from './attack-email.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h, 'Acme');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-steps-more.${++tests}`;
});

const SLOW = 300_000;
const owner = () => rest(h, OWNER);
const check = (name: string) => attackCheck('workflows-steps-more.ts', name, { h, expect: acceptanceExpect });

interface Enrollment {
  id: string;
  status: string;
  endReason: string | null;
  record: { kind: string; id: string } | null;
  currentStepId: string | null;
  waitingOn: { kind: string } | null;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}

async function person(firstName: string, lastName: string): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

const read = async (id: string): Promise<Enrollment> => ok<Enrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');

async function settle(id: string, until: (e: Enrollment) => boolean = (e) => e.status !== 'active' || e.waitingOn !== null): Promise<Enrollment> {
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const e = await read(id);
    if (until(e)) return e;
    await new Promise((r) => setTimeout(r, 200));
  }
  return read(id);
}

async function longer(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await h.clock.advance(60_000);
    await h.engine?.settle();
  }
}

async function engine(id: string): Promise<{ status: string | null; pending: number }> {
  const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM engine.enrollments WHERE id = $1', [id]);
  const { rows: pending } = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM engine.pending WHERE enrollment_id = $1', [id]);
  return { status: rows[0]?.status ?? null, pending: Number(pending[0]?.n ?? 0) };
}

async function stepEntries(workflowId: string, recordId: string, beforeStep?: string): Promise<string[]> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    `SELECT e.id FROM activity_log e
      WHERE e.principal_kind = 'workflow' AND e.principal_id = $1 AND e.action = 'workflows.steps.run' AND e.undo_of IS NULL
        AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2
                     AND ($3::text IS NULL OR l.before->>'currentStepId' = $3))
      ORDER BY e.at DESC, e.id DESC`,
    [workflowId, recordId, beforeStep ?? null],
  );
  return rows.map((r) => r.id);
}

async function stepEntry(workflowId: string, recordId: string, beforeStep?: string): Promise<string> {
  const found = await stepEntries(workflowId, recordId, beforeStep);
  expect(found.length, `guard: one step's entry changed ${recordId}`).toBe(1);
  return found[0] as string;
}

const noting = (body: string): Step => ({ id: key('note'), kind: 'tool', tool: 'records.notes.create', input: { recordIds: ['{{record.id}}'], body } });
async function notes(workflowId: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM record_notes WHERE created_by_kind = 'workflow' AND created_by_id::text = $1", [workflowId]);
  return Number(rows[0]?.n ?? 0);
}

const runs = (e: Enrollment, stepId: string) => e.log.filter((l) => l.stepId === stepId && l.outcome !== 'skipped' && l.outcome !== 'ended').map((l) => l.outcome);

async function flow(after: Step[]) {
  const first: Step = { id: key('wait'), kind: 'wait', for: { amount: 2, unit: 'days' } };
  const steps = [first, ...after].map((s, i, all) => ({ ...s, next: 'next' in s ? s['next'] : (all[i + 1]?.id ?? null) }));
  const wf = await live(h, { format: 1, triggers: [], steps, settings: {} });
  const enrol = async (recordId: string): Promise<string> => {
    const id = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf.id, recordIds: [recordId] }), 'enrolling').enrollments[0]?.id;
    expect(id, 'guard: an Enrollment was made').toBeTruthy();
    await settle(id as string, (e) => e.waitingOn !== null);
    return id as string;
  };
  const go = async (id: string, until?: (e: Enrollment) => boolean): Promise<Enrollment> => {
    ok(await owner().call('workflows.enrollments.move', { id, stepId: after[0]?.id }), 'moving the run on');
    return settle(id, until ?? ((e) => e.status !== 'active' || (e.waitingOn !== null && e.currentStepId !== first.id)));
  };
  return { wf, first, enrol, go };
}

describe('a tool step merging the enrolled Contact', () => {
  function merging(keepId: string) {
    const preview: Step = { id: key('prev'), kind: 'tool', tool: 'contacts.merge.preview', input: { keepId, mergeId: '{{record.id}}' } };
    const apply: Step = { id: key('apply'), kind: 'tool', tool: 'contacts.merge.apply', input: { previewId: `{{steps.${preview.id}.id}}` } };
    const tagged: Step = noting('Merged: one record for this patient');
    const rest3: Step = { id: key('wait3'), kind: 'wait', for: { amount: 3, unit: 'days' } };
    return { steps: [preview, apply, tagged, rest3], preview, apply, tagged, rest3 };
  }

  async function intoOneInTheWorkflow() {
    const marcus = await person('Marcus', 'Whitfield');
    const rosa = await person('Rosa', 'Delgado');
    const m = merging(marcus);
    const f = await flow(m.steps);
    const recall = await flow([{ id: key('tag'), kind: 'tags', action: 'add', tags: ['recall due'] }]);
    const marcusRun = await f.enrol(marcus);
    const recallRun = await recall.enrol(rosa);
    const run = await f.enrol(rosa);
    const errors = h.unexpectedErrors.length;
    const out = await f.go(run, (e) => e.status !== 'active');
    await longer();
    return { marcus, rosa, m, wf: f.wf.id, run, marcusRun, recallRun, out, errors };
  }

  it('into a Contact already in the workflow: the run ends "merged" once, the merge is applied once, Marcus runs on, her other workflow follows him', async () => {
    const s = await intoOneInTheWorkflow();
    const after = await read(s.run);
    expect({ status: after.status, endReason: after.endReason, preview: runs(after, s.m.preview.id), apply: runs(after, s.m.apply.id), tag: runs(after, s.m.tagged.id) }, JSON.stringify(after.log)).toEqual({
      status: 'ended',
      endReason: 'merged',
      preview: ['done'],
      apply: ['done'],
      tag: [],
    });
    expect(after.log.length, 'nothing is written to the ended run later').toBe(s.out.log.length);
    expect((await engine(s.run)).pending, 'the engine has nothing of hers left to run').toBe(0);
    expect({ merges: (await stepEntries(s.wf, s.rosa)).length, notes: await notes(s.wf) }, 'the merge is applied once, and the step after it never runs').toEqual({ merges: 1, notes: 0 });
    const marcusRun = await read(s.marcusRun);
    expect({ status: marcusRun.status, waiting: marcusRun.waitingOn?.kind ?? null }, "Marcus's own run waits on").toEqual({ status: 'active', waiting: 'wait' });
    const recall = await read(s.recallRun);
    expect({ status: recall.status, record: recall.record?.id }, 'her recall run goes on for Marcus').toEqual({ status: 'active', record: s.marcus });
    expect(h.unexpectedErrors.slice(s.errors).map((e) => `${e.tool}: ${String(e.error)}`), 'no step failed unexpectedly').toEqual([]);
  }, SLOW);

  it('into a Contact not in the workflow: the run goes on for the kept Contact, each step after the merge once', async () => {
    const lena = await person('Lena', 'Okafor');
    const ana = await person('Ana', 'Ruiz');
    const m = merging(lena);
    const f = await flow(m.steps);
    const run = await f.enrol(ana);
    await f.go(run);
    await longer();
    const after = await read(run);
    expect(
      { status: after.status, record: after.record?.id, at: after.currentStepId, apply: runs(after, m.apply.id), tag: runs(after, m.tagged.id), merges: (await stepEntries(f.wf.id, ana)).length, notes: await notes(f.wf.id) },
      JSON.stringify(after.log),
    ).toEqual({ status: 'active', record: lena, at: m.rest3.id, apply: ['done'], tag: ['done'], merges: 1, notes: 1 });
  }, SLOW);

  it('undoing the merge that ended the run: Rosa comes back, her run stays ended on her, nothing runs again', async () => {
    const s = await intoOneInTheWorkflow();
    expect(s.out.status, 'guard: the merge ended her run').toBe('ended');
    const undone = await owner().call('activity-log.undo', { entryId: await stepEntry(s.wf, s.rosa) });
    expect(undone.ok, `the merge is undone: ${JSON.stringify(undone)}`).toBe(true);
    await longer();
    const after = await read(s.run);
    const rosa = await owner().call('contacts.get', { id: s.rosa });
    expect(
      { rosa: rosa.ok, status: after.status, record: after.record?.id, pending: (await engine(s.run)).pending, marcus: (await read(s.marcusRun)).status, merges: (await stepEntries(s.wf, s.rosa)).length, notes: await notes(s.wf) },
      JSON.stringify(after.log),
    ).toEqual({ rosa: true, status: 'ended', record: s.rosa, pending: 0, marcus: 'active', merges: 1, notes: 0 });
  }, SLOW);

  it('regression: undoing the merge that moved the run: it goes back to Ana where it stands, and the merge step never runs again', async () => {
    const lena = await person('Lena', 'Okafor');
    const ana = await person('Ana', 'Ruiz');
    const m = merging(lena);
    const f = await flow(m.steps);
    const run = await f.enrol(ana);
    const moved = await f.go(run);
    expect({ record: moved.record?.id, at: moved.currentStepId }, 'guard: the run goes on for Lena at the three-day wait').toEqual({ record: lena, at: m.rest3.id });
    expect(await notes(f.wf.id), 'guard: the step after the merge ran once').toBe(1);
    const undone = await owner().call('activity-log.undo', { entryId: await stepEntry(f.wf.id, ana) });
    expect(undone.ok, `the merge is undone: ${JSON.stringify(undone)}`).toBe(true);
    await longer();
    const after = await read(run);
    expect({ record: after.record?.id, status: after.status, at: after.currentStepId, notes: await notes(f.wf.id) }, `undo ${JSON.stringify(undone).slice(0, 1500)}`).toEqual({
      record: ana,
      status: 'active',
      at: m.rest3.id,
      notes: 1,
    });
  }, SLOW);
});

describe('a tool step moving or removing its own Enrollment', () => {
  const list = (): Step => ({ id: key('ls'), kind: 'tool', tool: 'workflows.enrollments.list', input: { recordId: '{{record.id}}', status: 'active' } });
  const own = (l: Step) => `{{steps.${l.id}.enrollments.0.id}}`;
  const tagStep = (name: string): Step => ({ id: key('tag'), kind: 'tags', action: 'add', tags: [name] });
  const days = (amount: number): Step => ({ id: key('wait'), kind: 'wait', for: { amount, unit: 'days' } });

  it('moving itself forward: it goes to the step named, the step between never runs, the step it goes to runs once', async () => {
    const l = list();
    const target = tagStep('cleaning booked');
    const skipped = tagStep('skipped by the move');
    const rest4 = days(4);
    const move: Step = { id: key('mv'), kind: 'tool', tool: 'workflows.enrollments.move', input: { id: own(l), stepId: target.id } };
    const f = await flow([l, move, skipped, target, rest4]);
    const run = await f.enrol(await person('Priya', 'Raman'));
    await f.go(run);
    await longer();
    const after = await read(run);
    expect({ status: after.status, at: after.currentStepId, waiting: after.waitingOn?.kind ?? null, move: runs(after, move.id), skipped: runs(after, skipped.id), target: runs(after, target.id) }, JSON.stringify(after.log)).toEqual({
      status: 'active',
      at: rest4.id,
      waiting: 'wait',
      move: ['done'],
      skipped: [],
      target: ['done'],
    });
  }, SLOW);

  it('moving itself to the very next step: that step runs once, not twice', async () => {
    const l = list();
    const target = tagStep('reminder sent');
    const rest4 = days(4);
    const move: Step = { id: key('mv'), kind: 'tool', tool: 'workflows.enrollments.move', input: { id: own(l), stepId: target.id } };
    const f = await flow([l, move, target, rest4]);
    const run = await f.enrol(await person('Tomasz', 'Nowak'));
    await f.go(run);
    await longer();
    const after = await read(run);
    expect({ at: after.currentStepId, move: runs(after, move.id), target: runs(after, target.id) }, JSON.stringify(after.log)).toEqual({ at: rest4.id, move: ['done'], target: ['done'] });
  }, SLOW);

  it('moving itself back round to an earlier step stops at the runaway limit and ends; it never goes on for ever', async () => {
    const l = list();
    const lap = tagStep('lap');
    const move: Step = { id: key('mv'), kind: 'tool', tool: 'workflows.enrollments.move', input: { id: own(l), stepId: lap.id } };
    const f = await flow([l, lap, move]);
    const run = await f.enrol(await person('Hannah', 'Okafor'));
    await f.go(run, (e) => e.status !== 'active');
    for (let i = 0; i < 10 && (await read(run)).status === 'active'; i++) await longer();
    const after = await read(run);
    expect({ status: after.status === 'active' ? 'active' : 'over', pending: (await engine(run)).pending, bounded: after.log.length <= 520 }, `${after.status} ${after.log.length} entries`).toEqual({ status: 'over', pending: 0, bounded: true });
  }, 600_000);

  it('moving itself onto its own step keeps it there, as the tool says, and the run goes on once, never repeating or sticking', async () => {
    const l = list();
    const next = tagStep('after the move onto itself');
    const rest4 = days(4);
    const move: Step = { id: key('mv'), kind: 'tool', tool: 'workflows.enrollments.move', input: {} };
    move['input'] = { id: own(l), stepId: move.id };
    const f = await flow([l, move, next, rest4]);
    const run = await f.enrol(await person('Luis', 'Carvalho'));
    await f.go(run);
    await longer();
    const after = await read(run);
    expect({ at: after.currentStepId, waiting: after.waitingOn?.kind ?? null, move: runs(after, move.id), next: runs(after, next.id) }, JSON.stringify(after.log)).toEqual({ at: rest4.id, waiting: 'wait', move: ['done'], next: ['done'] });
  }, SLOW);

  it('removing itself: it ends at once, the steps after never run, nothing is left in the engine', async () => {
    const l = list();
    const after1 = noting('After the remove');
    const remove: Step = { id: key('rm'), kind: 'tool', tool: 'workflows.enrollments.remove', input: { ids: [own(l)] } };
    const f = await flow([l, remove, after1, days(4)]);
    const grace = await person('Grace', 'Mbeki');
    const run = await f.enrol(grace);
    await f.go(run, (e) => e.status !== 'active');
    await longer();
    const after = await read(run);
    expect({ status: after.status, remove: runs(after, remove.id), after: runs(after, after1.id), notes: await notes(f.wf.id), pending: (await engine(run)).pending }, JSON.stringify(after.log)).toEqual({
      status: 'ended',
      remove: ['done'],
      after: [],
      notes: 0,
      pending: 0,
    });
  }, SLOW);

  it('undoing its own remove is refused as an ended run, and nothing runs again', async () => {
    const l = list();
    const after1 = noting('After the remove');
    const remove: Step = { id: key('rm'), kind: 'tool', tool: 'workflows.enrollments.remove', input: { ids: [own(l)] } };
    const f = await flow([l, remove, after1, days(4)]);
    const owen = await person('Owen', 'Fitzgerald');
    const run = await f.enrol(owen);
    const ended = await f.go(run, (e) => e.status !== 'active');
    expect(ended.status, 'guard: the step removed its run').toBe('ended');
    const undone = await owner().call('activity-log.undo', { entryId: await stepEntry(f.wf.id, run, remove.id) });
    await longer();
    const after = await read(run);
    expect(
      { undone: undone.ok, code: undone.ok ? null : undone.error.code, status: after.status, notes: await notes(f.wf.id), pending: (await engine(run)).pending },
      JSON.stringify(undone),
    ).toEqual({ undone: false, code: 'invalid_input', status: 'ended', notes: 0, pending: 0 });
  }, SLOW);

  it('undoing its own move: refused, or put back without the step it moved to running a second time', async () => {
    const l = list();
    const target = noting('Moved here by its own step');
    const skipped = noting('Skipped by the move');
    const rest4 = days(4);
    const move: Step = { id: key('mv'), kind: 'tool', tool: 'workflows.enrollments.move', input: { id: own(l), stepId: target.id } };
    const f = await flow([l, move, skipped, target, rest4]);
    const sofia = await person('Sofia', 'Lindqvist');
    const run = await f.enrol(sofia);
    const moved = await f.go(run);
    expect({ at: moved.currentStepId, notes: await notes(f.wf.id) }, 'guard: the move took her past one Note to the four-day wait').toEqual({ at: rest4.id, notes: 1 });
    const undone = await owner().call('activity-log.undo', { entryId: await stepEntry(f.wf.id, run, move.id) });
    await longer();
    const after = await read(run);
    expect({ notes: await notes(f.wf.id), at: after.currentStepId, status: after.status }, `undo ${JSON.stringify(undone).slice(0, 300)}; log ${JSON.stringify(after.log)}`).toEqual({
      notes: 1,
      at: undone.ok ? after.currentStepId : rest4.id,
      status: 'active',
    });
  }, SLOW);
});

describe('trigger facts and filters', () => {
  it('an email opened or clicked hands the workflow its ids and the link, never the address: {{trigger.to}} reads nothing', () => check('an email opened or clicked hands the workflow its ids and the link, never the address: {{trigger.to}} reads nothing'), SLOW);

  it('regression: an unsubscribe hands the workflow its ids, never the address: {{trigger.address}} reads nothing', () => check('an unsubscribe hands the workflow its ids, never the address: {{trigger.address}} reads nothing'), SLOW);

  it("regression: a completed Task's title reaches a workflow that may read it, as the catalogue says", () => check("a completed Task's title reaches a workflow that may read it, as the catalogue says"), SLOW);

  it("the trigger filter of an Opportunity trigger and of a Company trigger lists that Record's fields, not the Contact's", () => check("the trigger filter of an Opportunity trigger and of a Company trigger lists that Record's fields, not the Contact's"), SLOW);
});

describe('workflows.triggers.list', () => {
  interface Listed {
    catalogueVersion: string;
    triggers: { kind: string; description: string; module?: string; facts?: { name: string }[]; options?: { name: string }[]; noRecord?: boolean }[];
  }
  const drivers = () => [
    ['rest', owner()],
    ['mcp', h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp')],
  ] as const;

  it('with no kinds: every kind by its line only, the same over REST and MCP, well under what MCP keeps of one answer', async () => {
    const seen: Record<string, Listed> = {};
    for (const [name, d] of drivers()) seen[name] = ok<Listed>(await d.call('workflows.triggers.list', {}), `the list over ${name}`);
    const restList = seen['rest'] as Listed;
    const mcpList = seen['mcp'] as Listed;
    expect(restList.triggers.length, 'guard: the catalogue has kinds').toBeGreaterThan(40);
    expect(mcpList.triggers.map((t) => t.kind), 'MCP lists every kind REST lists, none trimmed').toEqual(restList.triggers.map((t) => t.kind));
    expect(restList.triggers.filter((t) => Object.keys(t).sort().join() !== 'description,kind').map((t) => t.kind), 'each kind is its name and line only').toEqual([]);
    expect(JSON.stringify(restList).length, 'the answer is at most half of the 24,000 characters MCP keeps').toBeLessThan(12_000);
  }, SLOW);

  it('unknown kinds are left out; a known one beside them comes in full; the same over REST and MCP', async () => {
    for (const [name, d] of drivers()) {
      const mixed = ok<Listed>(await d.call('workflows.triggers.list', { kinds: ['contact.created', 'patient.teeth-whitened'] }), `a known and an unknown kind over ${name}`);
      const none = ok<Listed>(await d.call('workflows.triggers.list', { kinds: ['patient.teeth-whitened', ''.padEnd(300, 'x')] }), `unknown kinds only over ${name}`);
      expect({ kinds: mixed.triggers.map((t) => t.kind), facts: (mixed.triggers[0]?.facts ?? []).length > 0, options: Array.isArray(mixed.triggers[0]?.options), module: mixed.triggers[0]?.module, none: none.triggers }, name).toEqual({
        kinds: ['contact.created'],
        facts: true,
        options: true,
        module: 'contacts',
        none: [],
      });
    }
  }, SLOW);

  it('more than 20 kinds is refused naming kinds; the 20 largest kinds in full fit MCP untrimmed, as REST answers them', async () => {
    const all = ok<Listed>(await owner().call('workflows.triggers.list', {}), 'the list').triggers.map((t) => t.kind);
    const whole: Listed['triggers'] = [];
    for (let i = 0; i < all.length; i += 20) whole.push(...ok<Listed>(await owner().call('workflows.triggers.list', { kinds: all.slice(i, i + 20) }), 'kinds in full').triggers);
    expect(whole.map((t) => t.kind).sort(), 'guard: every kind read in full, 20 at a time').toEqual([...all].sort());
    const largest = [...whole].sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length).slice(0, 20).map((t) => t.kind);
    const answers: Record<string, Listed> = {};
    for (const [name, d] of drivers()) {
      const over = await d.call('workflows.triggers.list', { kinds: [...largest, all.find((k) => !largest.includes(k)) ?? 'contact.created'] });
      expect({ ok: over.ok, code: over.ok ? null : over.error.code, names: over.ok ? false : JSON.stringify(over.error).includes('kinds') }, `21 kinds over ${name}: ${JSON.stringify(over).slice(0, 300)}`).toEqual({ ok: false, code: 'invalid_input', names: true });
      answers[name] = ok<Listed>(await d.call('workflows.triggers.list', { kinds: largest }), `the 20 largest over ${name}`);
    }
    expect(answers['mcp']?.triggers, 'MCP answers all 20 in full, as REST does').toEqual(answers['rest']?.triggers);
    expect(JSON.stringify(answers['rest']).length, 'within what MCP keeps of one answer').toBeLessThan(24_000);
  }, SLOW);
});
