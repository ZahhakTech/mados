// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appendAction } from '@mados/outbox';
import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { OWNER, code, entryOf, ok, rest, tagNamesOf } from './attack-records.ts';
import { key, said, type Step } from './attack-workflows.ts';

const LONG = 6 * 60_000;
const MINUTE = 60_000;
const TAG = newId().slice(-5).toLowerCase();
const TRASHED = 'Its Contact is in the trash.';
const PAUSED = 'The workflow is paused.';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount: string | null = 'Acme'): Driver => rest(h, OWNER, subAccount);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const internals = (since: number) => h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${(e.error instanceof Error ? e.error.message : JSON.stringify(e.error)).slice(0, 400)}`);

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
];
let met = 0;

async function person(subAccount = 'Acme', tags: readonly string[] = []): Promise<string> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const id = ok<{ id: string }>(await owner(subAccount).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
  if (tags.length > 0) ok(await owner(subAccount).call('records.tags.add', { recordId: id, tags: [...tags] }), `tagging ${firstName}`);
  return id;
}

let pipeline: { id: string; stageId: string } | null = null;
async function opportunity(contactId: string): Promise<string> {
  if (!pipeline) {
    const made = ok<{ id: string; stages: { id: string }[] }>(
      await owner().call('pipelines.create', { name: `Treatment plans ${TAG}`, stages: [{ name: 'Proposed', probability: 20 }, { name: 'Booked', probability: 80 }] }),
      'adding the treatment plans pipeline',
    );
    pipeline = { id: made.id, stageId: made.stages[0]?.id ?? '' };
  }
  return ok<{ id: string }>(await owner().call('opportunities.create', { name: `Implant plan ${TAG}-${met++}`, pipelineId: pipeline.id, stageId: pipeline.stageId, contactId }), 'adding a treatment plan').id;
}

interface Flow {
  workflowId: string;
  tag: string;
  tagStep: string;
  rest: string;
}

let flows = 0;
async function flow(d: Driver = owner(), before: Step[] = [], trigger?: Record<string, unknown>): Promise<Flow> {
  const tag = `recall-${TAG}-${++flows}`;
  const soon: Step = { id: key('soon'), kind: 'wait', for: { amount: 5, unit: 'minutes' } };
  const tagging: Step = { id: key('tag'), kind: 'tags', action: 'add', tags: [tag] };
  const month: Step = { id: key('rest'), kind: 'wait', for: { amount: 30, unit: 'days' } };
  const last: Step = { id: key('note'), kind: 'note', body: 'Recall visit due' };
  const all = [...before, soon, tagging, month, last];
  const steps = all.map((s, i) => ({ ...s, next: all[i + 1]?.id ?? null }));
  const triggers = trigger ? [{ id: key('t'), filter: null, ...trigger, start: all[0]?.id }] : [];
  const made = ok<{ id: string }>(await d.call('workflows.create', { name: `Recall ${TAG}-${flows}`, type: 'marketing', from: { format: 1, triggers, steps, settings: {} } }), 'making a workflow');
  ok(await d.call('workflows.publish', { id: made.id }), 'publishing it');
  return { workflowId: made.id, tag, tagStep: tagging.id, rest: month.id };
}

interface Run {
  id: string;
  status: string;
  endReason: string | null;
  currentStepId: string | null;
  waitingOn: { kind: string; reason: string | null } | null;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}

const read = async (id: string, d: Driver = owner()): Promise<Run> => ok<Run>(await d.call('workflows.enrollments.get', { id }), 'reading the Enrollment');

async function rests(id: string, d: Driver = owner()): Promise<void> {
  for (let i = 0; i < 40 && (await read(id, d)).waitingOn === null; i++) {
    await h.engine?.settle();
    await pause(100);
  }
}

async function enrolled(f: Flow, recordId: string, d: Driver = owner()): Promise<string> {
  const id = ok<{ enrollments: { id: string }[] }>(await d.call('workflows.enrol', { workflowId: f.workflowId, recordIds: [recordId] }), 'enrolling').enrollments[0]?.id ?? '';
  await rests(id, d);
  return id;
}

async function engineStatus(id: string): Promise<string> {
  return (await h.pools.admin.query<{ status: string }>('SELECT status FROM engine.enrollments WHERE id = $1', [id])).rows[0]?.status ?? 'none';
}

async function engineSteps(id: string): Promise<string[]> {
  const row = (await h.pools.admin.query<{ steps: { stepId: string; outcome: number; detail: { reason?: string } | null }[] }>('SELECT steps FROM engine.enrollments WHERE id = $1', [id])).rows[0];
  return (row?.steps ?? []).map((s) => `${s.stepId} ${s.outcome}: ${s.detail?.reason ?? ''}`);
}

interface State {
  status: string;
  engine: string;
  why: string;
  tagged: boolean;
  tagRuns: string[];
}

const whyOf = (e: Run) => (e.waitingOn === null ? 'nothing' : e.waitingOn.kind === 'paused' ? `held: ${e.waitingOn.reason ?? ''}` : e.waitingOn.kind);

async function stateOf(f: Flow, id: string, recordId: string, d: Driver = owner()): Promise<State> {
  const e = await read(id, d);
  return {
    status: e.status,
    engine: await engineStatus(id),
    why: whyOf(e),
    tagged: (await tagNamesOf(h, recordId)).includes(f.tag),
    tagRuns: e.log.filter((l) => l.stepId === f.tagStep).map((l) => l.outcome),
  };
}

const atWait: State = { status: 'active', engine: 'waiting', why: 'wait', tagged: false, tagRuns: [] };
const held = (reason: string, ran = false): State => ({ status: 'active', engine: 'held', why: `held: ${reason}`, tagged: ran, tagRuns: ran ? ['done'] : [] });
const wentOn: State = { status: 'active', engine: 'waiting', why: 'wait', tagged: true, tagRuns: ['done'] };

async function pastItsTime(f: Flow, id: string, recordId: string, d: Driver = owner()): Promise<State> {
  await h.clock.advance(6 * MINUTE);
  await h.engine?.settle();
  return stateOf(f, id, recordId, d);
}

async function onceGoneOn(f: Flow, id: string, recordId: string, d: Driver = owner()): Promise<State> {
  for (let i = 0; i < 50; i++) {
    const e = await read(id, d);
    if (e.status !== 'active' || (e.currentStepId === f.rest && e.waitingOn !== null)) break;
    await h.engine?.settle();
    await pause(200);
  }
  return stateOf(f, id, recordId, d);
}

const trash = async (id: string, subAccount = 'Acme') => ok(await owner(subAccount).call('contacts.delete', { id }), 'to the trash');
const restore = async (id: string, subAccount = 'Acme') => ok(await owner(subAccount).call('contacts.restore', { id }), 'restoring her');
const undo = async (entryId: string, what: string) => ok(await owner().call('activity-log.undo', { entryId }), what);

describe("a Contact's runs as she goes to the trash and comes back", () => {
  it('a move to the trash holds her run, still active, one Enrollment and the list both saying "Its Contact is in the trash."; its step comes due and runs nothing; restored, the run goes on from there and the step runs once', async () => {
    const mark = h.unexpectedErrors.length;
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    const before = await stateOf(f, id, who);
    await trash(who);
    const inTrash = await stateOf(f, id, who);
    const listed = ok<{ enrollments: { id: string; status: string; waitingOn: { kind: string; reason: string | null } | null }[] }>(await owner().call('workflows.enrollments.list', { workflowId: f.workflowId, limit: 50 }), 'listing the Enrollments').enrollments.find((e) => e.id === id);
    const due = await pastItsTime(f, id, who);
    await restore(who);
    const back = await onceGoneOn(f, id, who);
    expect({ before, inTrash, listed: listed ? { status: listed.status, waitingOn: listed.waitingOn } : null, due, back, internals: internals(mark) }).toEqual({
      before: atWait,
      inTrash: held(TRASHED),
      listed: { status: 'active', waitingOn: { kind: 'paused', until: null, reason: TRASHED, requestId: null } },
      due: held(TRASHED),
      back: wentOn,
      internals: [],
    });
  }, LONG);

  it("a workflow unpublished goes on running the runs it has: one moved to the trash holds, and restored it goes on", async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    ok(await owner().call('workflows.unpublish', { id: f.workflowId }), 'unpublishing the workflow');
    const unpublished = await stateOf(f, id, who);
    await trash(who);
    const due = await pastItsTime(f, id, who);
    await restore(who);
    const back = await onceGoneOn(f, id, who);
    expect({ unpublished, due, back }).toEqual({ unpublished: atWait, due: held(TRASHED), back: wentOn });
  }, LONG);

  it('restored while her workflow is paused, her run stays held, saying the workflow is paused, and runs nothing; the workflow resumed, it goes on and the step runs once', async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    await trash(who);
    ok(await owner().call('workflows.pause', { id: f.workflowId }), 'pausing the workflow');
    const both = await stateOf(f, id, who);
    await restore(who);
    const restored = await stateOf(f, id, who);
    const due = await pastItsTime(f, id, who);
    ok(await owner().call('workflows.resume', { id: f.workflowId }), 'resuming the workflow');
    const resumed = await onceGoneOn(f, id, who);
    expect({ both, restored, due, resumed }).toEqual({ both: held(TRASHED), restored: held(PAUSED), due: held(PAUSED), resumed: wentOn });
  }, LONG);

  it('her workflow resumed while she is in the trash: her run stays held, saying her Contact is in the trash, and runs nothing; restored, it goes on and the step runs once', async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    ok(await owner().call('workflows.pause', { id: f.workflowId }), 'pausing the workflow');
    await trash(who);
    ok(await owner().call('workflows.resume', { id: f.workflowId }), 'resuming the workflow');
    const resumed = await stateOf(f, id, who);
    const due = await pastItsTime(f, id, who);
    await restore(who);
    const back = await onceGoneOn(f, id, who);
    expect({ resumed, due, back }).toEqual({ resumed: held(TRASHED), due: held(TRASHED), back: wentOn });
  }, LONG);

  it("an Account workflow's run on an Acme Contact: restored in Acme while the workflow is paused at Account scope, it stays held and runs nothing; resumed at Account scope while she is in the trash again, it stays held; restored, it goes on", async () => {
    const account = owner(null);
    const startTag = `recall-${TAG}-account`;
    const f = await flow(account, [], { kind: 'tag.added', options: { tag: startTag } });
    try {
      const who = await person('Acme', [startTag]);
      let id = '';
      for (let i = 0; i < 40 && id === ''; i++) {
        await h.engine?.settle();
        id = (await h.pools.admin.query<{ id: string }>('SELECT id FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2', [f.workflowId, who])).rows[0]?.id ?? '';
        if (id === '') await pause(200);
      }
      expect(id, 'the Account workflow enrolled her').not.toBe('');
      await rests(id, account);
      const started = await stateOf(f, id, who, account);
      await trash(who);
      ok(await account.call('workflows.pause', { id: f.workflowId }), 'pausing the Account workflow');
      await restore(who);
      const restored = await stateOf(f, id, who, account);
      const due = await pastItsTime(f, id, who, account);
      await trash(who);
      ok(await account.call('workflows.resume', { id: f.workflowId }), 'resuming the Account workflow');
      const resumed = await stateOf(f, id, who, account);
      await restore(who);
      const back = await onceGoneOn(f, id, who, account);
      expect({ started, restored, due, resumed, back }).toEqual({ started: atWait, restored: held(PAUSED), due: held(PAUSED), resumed: held(TRASHED), back: wentOn });
    } finally {
      await account.call('workflows.unpublish', { id: f.workflowId });
    }
  }, LONG);
});

describe('an undo that moves her into or out of the trash', () => {
  it('undo of her move to the trash lets her run go on, and the step runs once; undo of that undo, made before the step ran, holds it again, and the step runs nothing until she is restored', async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    await trash(who);
    const inTrash = await stateOf(f, id, who);
    await undo(await entryOf(h, 'contacts.delete', who), 'undoing the move to the trash');
    await h.engine?.settle();
    const undone = await stateOf(f, id, who);
    await h.clock.advance(6 * MINUTE);
    const back = await onceGoneOn(f, id, who);

    const who2 = await person();
    const id2 = await enrolled(f, who2);
    await trash(who2);
    await undo(await entryOf(h, 'contacts.delete', who2), 'undoing the move to the trash');
    await h.engine?.settle();
    await undo(await entryOf(h, 'activity-log.undo', who2), 'undoing the undo');
    await h.engine?.settle();
    const again = await stateOf(f, id2, who2);
    const due = await pastItsTime(f, id2, who2);
    await restore(who2);
    const restored = await onceGoneOn(f, id2, who2);
    expect({ inTrash, undone, back, again, due, restored }).toEqual({ inTrash: held(TRASHED), undone: atWait, back: wentOn, again: held(TRASHED), due: held(TRASHED), restored: wentOn });
  }, LONG);

  it('undo of her restore holds her run again, and its step runs nothing; restored again, it goes on and the step runs once', async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    await trash(who);
    await restore(who);
    const restored = await stateOf(f, id, who);
    await undo(await entryOf(h, 'contacts.restore', who), 'undoing the restore');
    await h.engine?.settle();
    const undone = await stateOf(f, id, who);
    const due = await pastItsTime(f, id, who);
    await restore(who);
    const back = await onceGoneOn(f, id, who);
    expect({ restored, undone, due, back }).toEqual({ restored: atWait, undone: held(TRASHED), due: held(TRASHED), back: wentOn });
  }, LONG);

  it('an enrolled treatment plan (an Opportunity): moved to the trash its run holds, saying "Its Opportunity is in the trash."; undo of that lets it go on; undo of its restore holds it again', async () => {
    const f = await flow();
    const plan = await opportunity(await person());
    const id = await enrolled(f, plan);
    ok(await owner().call('opportunities.delete', { id: plan }), 'the plan to the trash');
    const inTrash = await stateOf(f, id, plan);
    await undo(await entryOf(h, 'opportunities.delete', plan), 'undoing the move to the trash');
    await h.engine?.settle();
    const undone = await stateOf(f, id, plan);
    await h.clock.advance(6 * MINUTE);
    const back = await onceGoneOn(f, id, plan);
    ok(await owner().call('opportunities.delete', { id: plan }), 'the plan to the trash again');
    ok(await owner().call('opportunities.restore', { id: plan }), 'restoring the plan');
    await undo(await entryOf(h, 'opportunities.restore', plan), 'undoing the restore');
    await h.engine?.settle();
    const restoreUndone = await stateOf(f, id, plan);
    const ITS = 'Its Opportunity is in the trash.';
    expect({ inTrash, undone, back, restoreUndone }).toEqual({ inTrash: held(ITS), undone: atWait, back: wentOn, restoreUndone: held(ITS, true) });
  }, LONG);
  it("undo of the making of an enrolled treatment plan, whose undo writes it to the trash without the trash's own follow-on: the job the undo plans holds its run at once, before its step's time and with no step holding itself; undo of that undo lets it go on, and its step runs once", async () => {
    const f = await flow();
    const plan = await opportunity(await person());
    const id = await enrolled(f, plan);
    await undo(await entryOf(h, 'opportunities.create', plan), 'undoing the making of the plan');
    await h.engine?.settle();
    const ITS = 'Its Opportunity is in the trash.';
    const undone = { state: await stateOf(f, id, plan), stepsHeld: (await engineSteps(id)).filter((s) => s.includes('Held, as')) };
    await undo(await entryOf(h, 'activity-log.undo', plan), 'undoing the undo');
    await h.engine?.settle();
    const redone = await stateOf(f, id, plan);
    await h.clock.advance(6 * MINUTE);
    const back = await onceGoneOn(f, id, plan);
    expect({ undone, redone, back }).toEqual({ undone: { state: held(ITS), stepsHeld: [] }, redone: atWait, back: wentOn });
  }, LONG);
});

describe('a step whose Contact is in the trash', () => {
  it('her run not held (moved to the trash straight in the database, as no path of ours does): the step coming due holds its own run, runs nothing and logs nothing; restored, the step runs once', async () => {
    const mark = h.unexpectedErrors.length;
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    await h.pools.admin.query('UPDATE records SET deleted_at = now() WHERE id = $1', [who]);
    const unheld = await stateOf(f, id, who);
    const due = await pastItsTime(f, id, who);
    const history = await engineSteps(id);
    await restore(who);
    const back = await onceGoneOn(f, id, who);
    expect({ unheld, due, heldAtItsStep: history.some((s) => s.startsWith(`${f.tagStep} `) && s.endsWith(': Held, as its Contact is in the trash.')), back, internals: internals(mark) }, history.join(' | ')).toEqual({
      unheld: atWait,
      due: held(TRASHED),
      heldAtItsStep: true,
      back: wentOn,
      internals: [],
    });
  }, LONG);

  it("a workflow's own delete step: its run holds at the step after it (a wait not yet begun) while she is in the trash, and goes on once she is restored, the wait then beginning", async () => {
    const remove: Step = { id: key('del'), kind: 'delete' };
    const f = await flow(owner(), [remove]);
    const who = await person();
    const id = await enrolled(f, who);
    const deleted = { contact: code(await owner().call('contacts.get', { id: who })), removed: (await read(id)).log.filter((l) => l.stepId === remove.id).map((l) => l.outcome) };
    const due = await pastItsTime(f, id, who);
    await restore(who);
    await h.engine?.settle();
    const restored = await stateOf(f, id, who);
    await h.clock.advance(6 * MINUTE);
    const back = await onceGoneOn(f, id, who);
    expect({ deleted, due, restored, back }).toEqual({ deleted: { contact: 'not_found', removed: ['done'] }, due: held(TRASHED), restored: atWait, back: wentOn });
  }, LONG);
});

describe('the purge and an erasure end her runs', () => {
  it("purged from the trash 30 days on: her held run ends in the engine ('Record purged from the trash'), its row goes with her, its step never ran, and the purge's job names the run it ended", async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    await trash(who);
    const inTrash = await stateOf(f, id, who);
    await h.pools.admin.query("UPDATE records SET deleted_at = now() - interval '31 days' WHERE id = $1", [who]);
    await h.pools.admin.query('SELECT engine.raise_platform_due(100)');
    let status = await engineStatus(id);
    for (let i = 0; i < 20 && status !== 'ended'; i++) {
      await h.clock.advance(5_000);
      await h.engine?.settle();
      status = await engineStatus(id);
    }
    const history = await engineSteps(id);
    const rows = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM workflow_enrollments WHERE id = $1', [id])).rows[0]?.n ?? 0);
    const told = (await h.pools.admin.query<{ data: { enrollmentIds?: string[] } }>("SELECT data FROM outbox_events WHERE kind = 'business' AND event_type = 'workflows.purge.runs-ended'")).rows.filter((r) => r.data.enrollmentIds?.includes(id)).length;
    expect({ inTrash, status, endedBy: history.at(-1)?.endsWith(': Record purged from the trash') ?? false, tagStepRan: history.some((s) => s.startsWith(`${f.tagStep} `) && !s.endsWith(': Record purged from the trash')), rows, told }, history.join(' | ')).toEqual({
      inTrash: held(TRASHED),
      status: 'ended',
      endedBy: true,
      tagStepRan: false,
      rows: 0,
      told: 1,
    });
  }, LONG);

  it('erased while in the trash: her held run ends, "Contact erased", and its step never runs', async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    await trash(who);
    ok(await owner().call('contacts.erase', { id: who }), 'erasing her');
    await h.engine?.settle();
    await h.clock.advance(6 * MINUTE);
    const e = await read(id);
    expect({ status: e.status, endReason: e.endReason, engine: await engineStatus(id), tagRuns: e.log.filter((l) => l.stepId === f.tagStep).length }).toEqual({ status: 'ended', endReason: 'Contact erased', engine: 'ended', tagRuns: 0 });
  }, LONG);

  it('erased while her workflow is paused: her run ends, "Contact erased"', async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    ok(await owner().call('workflows.pause', { id: f.workflowId }), 'pausing the workflow');
    ok(await owner().call('contacts.erase', { id: who }), 'erasing her');
    await h.engine?.settle();
    const e = await read(id);
    ok(await owner().call('workflows.resume', { id: f.workflowId }), 'resuming the workflow');
    expect({ status: e.status, endReason: e.endReason, engine: await engineStatus(id) }).toEqual({ status: 'ended', endReason: 'Contact erased', engine: 'ended' });
  }, LONG);

  it('regression: erased where no published workflow listens (her one run in a workflow since unpublished, in Birch): her run still ends, "Contact erased"', async () => {
    const birch = owner('Birch');
    const f = await flow(birch);
    const who = await person('Birch');
    const id = await enrolled(f, who, birch);
    ok(await birch.call('workflows.unpublish', { id: f.workflowId }), 'unpublishing the workflow');
    const listening = Number(
      (
        await h.pools.admin.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM workflows WHERE account_id = $1 AND (sub_account_id = $2 OR sub_account_id IS NULL) AND status IN ('published', 'paused') AND deleted_at IS NULL",
          [h.world.subAccount('Birch').accountId, h.world.subAccount('Birch').id],
        )
      ).rows[0]?.n ?? 0,
    );
    expect(listening, 'guard: no published or paused workflow listens in Birch').toBe(0);
    ok(await birch.call('contacts.erase', { id: who }), 'erasing her');
    await h.engine?.settle();
    await h.clock.advance(6 * MINUTE);
    const e = await read(id, birch);
    expect({ status: e.status, endReason: e.endReason }, `${said(await birch.call('workflows.enrollments.get', { id }))} ${(await engineSteps(id)).join(' | ')}`).toEqual({ status: 'ended', endReason: 'Contact erased' });
  }, LONG);

  it('erased where her one workflow is paused and no published workflow listens (in Birch): her run ends, "Contact erased", and resumed it runs nothing for her', async () => {
    const birch = owner('Birch');
    const f = await flow(birch);
    try {
      const who = await person('Birch');
      const id = await enrolled(f, who, birch);
      ok(await birch.call('workflows.pause', { id: f.workflowId }), 'pausing the workflow');
      const published = Number(
        (
          await h.pools.admin.query<{ n: string }>(
            "SELECT count(*)::text AS n FROM workflows WHERE account_id = $1 AND (sub_account_id = $2 OR sub_account_id IS NULL) AND status = 'published' AND deleted_at IS NULL",
            [h.world.subAccount('Birch').accountId, h.world.subAccount('Birch').id],
          )
        ).rows[0]?.n ?? 0,
      );
      expect(published, 'guard: no published workflow listens in Birch').toBe(0);
      ok(await birch.call('contacts.erase', { id: who }), 'erasing her');
      await h.engine?.settle();
      const erased = await read(id, birch);
      ok(await birch.call('workflows.resume', { id: f.workflowId }), 'resuming the workflow');
      await h.clock.advance(6 * MINUTE);
      const e = await read(id, birch);
      expect({ erased: { status: erased.status, endReason: erased.endReason }, engine: await engineStatus(id), tagRuns: e.log.filter((l) => l.stepId === f.tagStep).length }).toEqual({
        erased: { status: 'ended', endReason: 'Contact erased' },
        engine: 'ended',
        tagRuns: 0,
      });
    } finally {
      await birch.call('workflows.unpublish', { id: f.workflowId });
    }
  }, LONG);
});

describe('one erasure, heard by a live workflow and by its own job', () => {
  async function endings(ids: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    for (const id of ids) {
      const e = await read(id);
      out.push(`${e.status}/${e.endReason ?? ''} ended-entries:${e.log.filter((l) => l.outcome === 'ended').length} engine:${await engineStatus(id)}`);
    }
    return out;
  }
  const ENDED = 'ended/Contact erased ended-entries:1 engine:ended';

  async function enrolledInMany(n: number): Promise<{ who: string; runs: string[]; flows: Flow[] }> {
    const who = await person();
    const many: Flow[] = [];
    for (let i = 0; i <= n; i++) many.push(await flow());
    const runs: string[] = [];
    for (const f of many) runs.push(await enrolled(f, who));
    const last = many.at(-1);
    if (last) ok(await owner().call('workflows.unpublish', { id: last.workflowId }), 'unpublishing one of them');
    return { who, runs, flows: many };
  }

  it('erased once while enrolled in three live workflows and one unpublished: each run ends once, "Contact erased", and no deadlock is broken', async () => {
    const mark = h.unexpectedErrors.length;
    const before = await deadlocksAtStart(h);
    const seen: string[][] = [];
    for (let round = 0; round < 3; round++) {
      const { who, runs } = await enrolledInMany(3);
      ok(await owner().call('contacts.erase', { id: who }), 'erasing her');
      await h.engine?.settle();
      await h.engine?.settle();
      seen.push(await endings(runs));
    }
    expect({ seen, deadlocks: (await settledDeadlocks(h)) - before, internals: internals(mark) }).toEqual({ seen: [0, 1, 2].map(() => [ENDED, ENDED, ENDED, ENDED]), deadlocks: 0, internals: [] });
  }, LONG);

  it('erased twice at once: each erasure answers or is refused saying why, each run ends once, and no deadlock is broken', async () => {
    const mark = h.unexpectedErrors.length;
    const before = await deadlocksAtStart(h);
    const seen: unknown[] = [];
    for (let round = 0; round < 3; round++) {
      const { who, runs } = await enrolledInMany(3);
      const answers = await Promise.all([owner().call('contacts.erase', { id: who }), pause(round * 5).then(() => owner().call('contacts.erase', { id: who }))]);
      await h.engine?.settle();
      await h.engine?.settle();
      seen.push({ answers: answers.map((a) => (a.ok || !['internal', 'operation_in_progress'].includes(a.error.code) ? 'clean' : said(a))), runs: await endings(runs) });
    }
    expect({ seen, deadlocks: (await settledDeadlocks(h)) - before, internals: internals(mark) }).toEqual({
      seen: [0, 1, 2].map(() => ({ answers: ['clean', 'clean'], runs: [ENDED, ENDED, ENDED, ENDED] })),
      deadlocks: 0,
      internals: [],
    });
  }, LONG);

  it('erased as her steps in three workflows come due: each run ends once, "Contact erased", and no deadlock is broken', async () => {
    const mark = h.unexpectedErrors.length;
    const before = await deadlocksAtStart(h);
    const seen: string[][] = [];
    for (let round = 0; round < 3; round++) {
      const { who, runs } = await enrolledInMany(3);
      await h.clock.advance(5 * MINUTE - 20_000);
      const [, erased] = await Promise.all([h.clock.advance(40_000), pause(round * 10).then(() => owner().call('contacts.erase', { id: who }))]);
      expect(erased.ok, said(erased)).toBe(true);
      await h.engine?.settle();
      await h.engine?.settle();
      seen.push(await endings(runs));
    }
    expect({ seen, deadlocks: (await settledDeadlocks(h)) - before, internals: internals(mark) }).toEqual({ seen: [0, 1, 2].map(() => [ENDED, ENDED, ENDED, ENDED]), deadlocks: 0, internals: [] });
  }, LONG);
});

describe('contacts.erased, reserved to those who erase', () => {
  async function raiseErased(tenant: TenantContext, contactId: string): Promise<string> {
    try {
      await h.db.withTenantClient(tenant, (c) =>
        appendAction(
          c,
          tenant,
          { action: 'attack.raise', actionClass: 'irreversible', lines: [], events: [{ type: 'contacts.erased', schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, erasedAt: new Date(h.clock.now()).toISOString() } }] },
          { tenantEntered: true },
        ),
      );
      return 'committed';
    } catch (error) {
      return `refused: ${(error as Error).message}`;
    }
  }

  async function standing(id: string, who: string) {
    const e = await read(id);
    return { status: e.status, endReason: e.endReason, started: e.log[0]?.reason ?? null, contact: code(await owner().call('contacts.get', { id: who })) };
  }
  const GOING = { status: 'active', endReason: null, started: 'Added by hand.', contact: 'ok' };

  it("a visitor's, a Member's, an import's, a Live AI agent's and a provider's transaction may not append it: each is refused naming the type, and the live Contact it names keeps her run going and her log as it was; a real erasure then ends it", async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    const acme = h.world.subAccount('Acme');
    const { account } = ok<{ account: { id: string } }>(await owner().call('payments.accounts.connect', { provider: 'fake' }), "connecting Acme's Payment account");
    const connection = (await h.pools.admin.query<{ id: string }>('SELECT id::text FROM tenancy.provider_connections WHERE ref = $1 AND revoked_at IS NULL', [account.id])).rows[0]?.id ?? '';
    const as = (kind: string, principalId: string): TenantContext => ({ accountId: acme.accountId, subAccountId: acme.id, principal: { kind, id: principalId } as TenantContext['principal'], permissionVersion: 1 });
    const tries: [string, TenantContext][] = [
      ['a visitor', as('visitor', `page-${newId().slice(-6)}`)],
      ['a Member', as('member', who)],
      ['an import', as('import', newId())],
      ['a Live AI agent', as('live-ai-agent', newId())],
      ["Acme's payment provider", as('provider', connection)],
    ];
    const answers: Record<string, string> = {};
    for (const [label, tenant] of tries) {
      const out = await raiseErased(tenant, who);
      answers[label] = out.startsWith('refused') && out.includes('contacts.erased') ? 'refused, naming it' : out.slice(0, 300);
    }
    await h.engine?.settle();
    await h.engine?.settle();
    const after = await standing(id, who);
    ok(await owner().call('contacts.erase', { id: who }), 'erasing her');
    await h.engine?.settle();
    const erased = await read(id);
    expect({ answers, after, erased: { status: erased.status, endReason: erased.endReason } }).toEqual({
      answers: Object.fromEntries(tries.map(([label]) => [label, 'refused, naming it'])),
      after: GOING,
      erased: { status: 'ended', endReason: 'Contact erased' },
    });
  }, LONG);

  class Rolled extends Error {
    readonly value: string;
    constructor(value: string) {
      super('rolled back on purpose');
      this.value = value;
    }
  }

  async function door(tenant: TenantContext, which: 'append' | 'schedule', type: string, contactId: string, keep = false): Promise<string> {
    let did = 'nothing';
    try {
      await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => {
        if (which === 'append') {
          await appendAction(
            c,
            tenant,
            { action: 'attack.raise', actionClass: 'irreversible', lines: [], events: [{ type, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, erasedAt: new Date(h.clock.now()).toISOString() } }] },
            { tenantEntered: true },
          );
          did = 'appended';
        } else {
          const at = `attack-erased-${newId()}`;
          await c.query(`SELECT engine.schedule_event($1, $2, NULL, NULL, '{}'::jsonb, '2100-01-01T00:00:00Z', NULL)`, [at, type]);
          const { rowCount } = await c.query('SELECT 1 FROM engine.scheduled_event WHERE key = $1 AND type = $2', [at, type]);
          did = rowCount === 1 ? 'scheduled' : 'not kept';
        }
        if (!keep) throw new Rolled(did);
      });
      return did;
    } catch (error) {
      if (error instanceof Rolled) return error.value;
      const message = (error as Error).message;
      return message.includes(type) ? 'refused, naming it' : `refused: ${message.slice(0, 300)}`;
    }
  }

  it("contacts 0021: the row names only those who can erase (a User, their assistants and routines, an App), so a workflow's and a workflow AI step's transaction may neither append nor schedule contacts.erased, each refused naming the type, while a type no row reserves still goes from both; the Owner's still goes; the live Contact named keeps her run going with her log as it was; a real erasure then ends it", async () => {
    const f = await flow();
    const who = await person();
    const id = await enrolled(f, who);
    const before = await read(id);
    const acme = h.world.subAccount('Acme');
    const as = (kind: string, principalId: string): TenantContext => ({ accountId: acme.accountId, subAccountId: acme.id, principal: { kind, id: principalId } as TenantContext['principal'], permissionVersion: 1 });
    const UNRESERVED = 'calendars.reminder.due';
    const cells: [string, TenantContext, boolean][] = [
      ['the workflow', as('workflow', f.workflowId), true],
      ["the workflow's AI step", as('workflow-ai-step', `${f.workflowId}/${f.tagStep}`), true],
      ['the Owner', await h.tenant(OWNER, 'Acme'), false],
    ];
    const seen: Record<string, Record<string, string>> = {};
    for (const [label, tenant, keep] of cells) {
      seen[label] = {
        appendErased: await door(tenant, 'append', 'contacts.erased', who, keep),
        scheduleErased: await door(tenant, 'schedule', 'contacts.erased', who),
        appendUnreserved: await door(tenant, 'append', UNRESERVED, who),
        scheduleUnreserved: await door(tenant, 'schedule', UNRESERVED, who),
      };
    }
    const row = (await h.pools.admin.query<{ principals: string[] }>("SELECT principals FROM outbox_reserved_events WHERE event_type = 'contacts.erased'")).rows[0]?.principals ?? [];
    const eraseTakes = h.registry.get('contacts.erase')?.principals ?? [];
    await h.engine?.settle();
    await h.engine?.settle();
    const after = await standing(id, who);
    const log = (e: Run) => e.log.map((l) => `${l.stepId ?? 'trigger'} ${l.outcome}: ${l.reason ?? ''}`);
    const kept = log(await read(id));
    ok(await owner().call('contacts.erase', { id: who }), 'erasing her');
    await h.engine?.settle();
    await h.engine?.settle();
    const erased = await read(id);
    const refused = { appendErased: 'refused, naming it', scheduleErased: 'refused, naming it', appendUnreserved: 'appended', scheduleUnreserved: 'scheduled' };
    expect({ row: [...row].sort(), eachTakesErase: row.every((k) => (eraseTakes as readonly string[]).includes(k)), seen, after, kept, erased: { status: erased.status, endReason: erased.endReason } }).toEqual({
      row: ['app', 'connected-assistant', 'in-app-assistant', 'routine', 'user'],
      eachTakesErase: true,
      seen: {
        'the workflow': refused,
        "the workflow's AI step": refused,
        'the Owner': { appendErased: 'appended', scheduleErased: 'scheduled', appendUnreserved: 'appended', scheduleUnreserved: 'scheduled' },
      },
      after: GOING,
      kept: log(before),
      erased: { status: 'ended', endReason: 'Contact erased' },
    });
    expect(before.waitingOn?.kind, 'guard: the run was waiting at its wait').toBe('wait');
  }, LONG);

  it("the Owner's raw contacts.erased for a live Contact with a run in a published workflow and one in a workflow since unpublished: both runs stay active and waiting, their logs as they were with no new entry; a real erasure then ends both, \"Contact erased\"", async () => {
    const live = await flow();
    const unheard = await flow();
    const who = await person();
    const ids = [await enrolled(live, who), await enrolled(unheard, who)];
    ok(await owner().call('workflows.unpublish', { id: unheard.workflowId }), 'unpublishing one of them');
    const before = await Promise.all(ids.map((x) => read(x)));
    const ownerAt = await h.tenant(OWNER, 'Acme');
    const raised = await raiseErased(ownerAt, who);
    await h.engine?.settle();
    await h.engine?.settle();
    const after = await Promise.all(ids.map((x) => read(x)));
    const asRead = (e: Run) => ({ status: e.status, waiting: e.waitingOn?.kind ?? null, log: e.log.map((l) => `${l.stepId ?? 'trigger'} ${l.outcome}: ${l.reason ?? ''}`) });
    const alive = code(await owner().call('contacts.get', { id: who }));
    ok(await owner().call('contacts.erase', { id: who }), 'erasing her');
    await h.engine?.settle();
    await h.engine?.settle();
    const erased = await Promise.all(ids.map((x) => read(x)));
    expect({ raised, alive, after: after.map(asRead), contact: code(await owner().call('contacts.get', { id: who })), erased: erased.map((e) => `${e.status}/${e.endReason ?? ''}`) }).toEqual({
      raised: 'committed',
      alive: 'ok',
      after: before.map(asRead),
      contact: 'not_found',
      erased: ['ended/Contact erased', 'ended/Contact erased'],
    });
    expect(after.map(asRead)[0]?.waiting, 'guard: the runs were waiting at their wait').toBe('wait');
  }, LONG);

  it('a workflow may never erase her: a tool step naming contacts.erase or erasure-requests.complete is refused as it is saved, saying so', async () => {
    const who = await person();
    const request = ok<{ id: string }>(await owner().call('erasure-requests.create', { contactId: who, source: 'letter', note: 'Signed letter received at the front desk' }), 'logging her request').id;
    const seen: Record<string, string> = {};
    for (const [tool, input] of [
      ['contacts.erase', { id: '{{record.id}}' }],
      ['erasure-requests.complete', { id: request }],
    ] as const) {
      const step: Step = { id: key('erase'), kind: 'tool', tool, input, next: null };
      const made = await owner().call('workflows.create', { name: `Erasure ${TAG}-${tool}`, type: 'marketing', from: { format: 1, triggers: [], steps: [step], settings: {} } });
      seen[tool] = made.ok ? 'saved' : `${made.error.code}: ${made.error.message}`;
    }
    const complete = seen['erasure-requests.complete'] ?? '';
    expect({ erase: seen['contacts.erase'], complete: /^invalid_input: erasure-requests\.complete .*a workflow may never run it\.$/.test(complete), contact: code(await owner().call('contacts.get', { id: who })) }, complete).toEqual({
      erase: 'invalid_input: contacts.erase erases data for good, and a workflow may never run it.',
      complete: true,
      contact: 'ok',
    });
  }, LONG);
});

it('restoring a Contact starts one full monthly wait, and only its durable due timer runs the final note', async () => {
  await h.clock.advance(4 * 60 * MINUTE);
  const f = await flow();
  const who = await person();
  const id = await enrolled(f, who);
  await expect.poll(() => stateOf(f, id, who)).toEqual(atWait);
  await trash(who);
  await expect.poll(() => engineStatus(id)).toBe('held');
  await h.clock.advance(6 * MINUTE);
  expect((await tagNamesOf(h, who)).includes(f.tag)).toBe(false);
  await restore(who);
  const timer = async () => (await h.pools.admin.query<{ status: string; remaining_ms: number | null }>(
    'SELECT status, (extract(epoch FROM run_at - now()) * 1000)::float8 AS remaining_ms FROM engine.enrollments WHERE id = $1', [id],
  )).rows[0];
  await expect.poll(async () => {
    const [e, row] = await Promise.all([read(id), timer()]);
    return { step: e.currentStepId, kind: e.waitingOn?.kind, status: row?.status, days: row?.remaining_ms == null ? null : Math.round(row.remaining_ms / (24 * 60 * MINUTE)) };
  }, { timeout: 15_000 }).toEqual({ step: f.rest, kind: 'wait', status: 'waiting', days: 30 });
  const row = await timer();
  if (row?.remaining_ms == null) throw new Error('The restored Enrollment has no timer');
  const beforeDue = row.remaining_ms - 60 * MINUTE;
  expect(beforeDue).toBeGreaterThan(0);
  await h.clock.advance(beforeDue);
  expect(await stateOf(f, id, who)).toEqual(wentOn);
  await h.clock.advance(2 * 60 * MINUTE);
  await expect.poll(() => engineStatus(id), { timeout: 15_000 }).toBe('finished');
  const completed = await read(id);
  expect(completed.status).toBe('finished');
  expect(completed.log.filter(line => line.stepId === f.tagStep).map(line => line.outcome)).toEqual(['done']);
  expect(completed.log.filter(line => line.stepId?.startsWith('note') && line.outcome === 'done')).toHaveLength(1);
  expect((await tagNamesOf(h, who)).filter(name => name === f.tag)).toEqual([f.tag]);
}, LONG);
