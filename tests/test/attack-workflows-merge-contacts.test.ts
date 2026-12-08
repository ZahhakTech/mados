// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { importCsv } from './attack-contacts.ts';
import { approvalOf, connect } from './attack-prompt-injection.ts';
import { OWNER, code, field, ok, rest } from './attack-records.ts';
import { asRole, draft, key, live, role, said, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-merge-contacts.${++tests}`;
});

const SLOW = 300_000;
const owner = (subAccount = 'Acme'): Driver => rest(h, OWNER, subAccount);
const ENROLLED = '{{contact.id}}';

interface Enrollment {
  id: string;
  status: string;
  endReason: string | null;
  record: { kind: string; id: string } | null;
  currentStepId: string | null;
  waitingOn: { kind: string } | null;
  log: { stepId: string | null; outcome: string; reason: string | null; input?: unknown; output?: unknown }[];
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner(subAccount).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
}

const alive = async (id: string, subAccount = 'Acme'): Promise<boolean> => (await owner(subAccount).call('contacts.get', { id })).ok;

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

async function pending(id: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM engine.pending WHERE enrollment_id = $1', [id]);
  return Number(rows[0]?.n ?? 0);
}

async function mergesOf(workflowId: string, mergedId: string): Promise<string[]> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    `SELECT e.id FROM activity_log e
      WHERE e.principal_kind = 'workflow' AND e.principal_id = $1 AND e.action = 'workflows.steps.run' AND e.undo_of IS NULL
        AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
      ORDER BY e.at DESC, e.id DESC`,
    [workflowId, mergedId],
  );
  return rows.map((r) => r.id);
}

async function pairMerges(workflowId: string, a: string, b: string): Promise<number> {
  const aboutB = new Set(await mergesOf(workflowId, b));
  return (await mergesOf(workflowId, a)).filter((id) => aboutB.has(id)).length;
}

async function notes(workflowId: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM record_notes WHERE created_by_kind = 'workflow' AND created_by_id::text = $1", [workflowId]);
  return Number(rows[0]?.n ?? 0);
}

const runs = (e: Enrollment, stepId: string) => e.log.filter((l) => l.stepId === stepId && l.outcome !== 'ended').map((l) => l.outcome);
const entry = (e: Enrollment, stepId: string) => e.log.find((l) => l.stepId === stepId);
const unexpectedSince = (mark: number) => h.unexpectedErrors.slice(mark).map((e) => `${e.tool}: ${String(e.error)}`);

const merging = (keepId: string, mergeId: string): Step => ({ id: key('merge'), kind: 'tool', tool: 'contacts.merge.apply', input: { keepId, mergeId } });
const noting = (body: string): Step => ({ id: key('note'), kind: 'tool', tool: 'records.notes.create', input: { recordIds: ['{{record.id}}'], body } });
const resting = (days: number): Step => ({ id: key('wait'), kind: 'wait', for: { amount: days, unit: 'days' } });
const finding = (by: { field: string; value: string }, next: string | null): Step => ({
  id: key('find'),
  kind: 'find-create',
  recordKind: 'contact',
  by,
  branches: [
    { id: 'found', next },
    { id: 'created', next: null },
    { id: 'several', next },
  ],
});
const foundBy = (find: Step) => `{{steps.${find.id}.id}}`;

function definition(steps: Step[]): Record<string, unknown> {
  const linked = steps.map((s, i) => ('next' in s || 'branches' in s ? s : { ...s, next: steps[i + 1]?.id ?? null }));
  return { format: 1, triggers: [], steps: linked, settings: {} };
}

async function flow(after: Step[], d: Driver = owner()) {
  const first = resting(2);
  const wf = await live(h, definition([first, ...after]), d);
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

const paths = (outcome: Outcome) => (outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path));

describe('a run of the Merge Contacts preset', () => {
  it('the enrolled Contact kept: the picked Contact is merged into her once, the run goes on for her, each later step once', async () => {
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const merge = merging(ENROLLED, lena);
    const after = noting('One record for this patient now');
    const rest3 = resting(3);
    const f = await flow([merge, after, rest3]);
    const mark = h.unexpectedErrors.length;
    const run = await f.enrol(rosa);
    await f.go(run);
    await longer();
    const e = await read(run);
    expect(
      { status: e.status, record: e.record?.id, at: e.currentStepId, merge: runs(e, merge.id), note: runs(e, after.id), merges: (await mergesOf(f.wf.id, lena)).length, notes: await notes(f.wf.id), rosa: await alive(rosa), lena: await alive(lena) },
      JSON.stringify(e.log),
    ).toEqual({ status: 'active', record: rosa, at: rest3.id, merge: ['done'], note: ['done'], merges: 1, notes: 1, rosa: true, lena: false });
    expect(unexpectedSince(mark), 'no step failed unexpectedly').toEqual([]);
  }, SLOW);

  it('the enrolled Contact merged away into a picked Contact not in the workflow: the run goes on for him, each later step once', async () => {
    const ana = await person('Ana', 'Ruiz');
    const marcus = await person('Marcus', 'Whitfield');
    const merge = merging(marcus, ENROLLED);
    const after = noting('Merged into the older record');
    const rest3 = resting(3);
    const f = await flow([merge, after, rest3]);
    const mark = h.unexpectedErrors.length;
    const run = await f.enrol(ana);
    await f.go(run);
    await longer();
    const e = await read(run);
    expect(
      { status: e.status, record: e.record?.id, at: e.currentStepId, merge: runs(e, merge.id), note: runs(e, after.id), merges: (await mergesOf(f.wf.id, ana)).length, notes: await notes(f.wf.id), ana: await alive(ana), marcus: await alive(marcus) },
      JSON.stringify(e.log),
    ).toEqual({ status: 'active', record: marcus, at: rest3.id, merge: ['done'], note: ['done'], merges: 1, notes: 1, ana: false, marcus: true });
    expect(unexpectedSince(mark), 'no step failed unexpectedly').toEqual([]);
  }, SLOW);

  it('the enrolled Contact merged away into a Contact running in the same workflow: her run ends "merged" once, his runs on, nothing left to run', async () => {
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Whitfield');
    const merge = merging(marcus, ENROLLED);
    const after = noting('Merged into the older record');
    const f = await flow([merge, after, resting(3)]);
    const marcusRun = await f.enrol(marcus);
    const run = await f.enrol(rosa);
    const mark = h.unexpectedErrors.length;
    const out = await f.go(run, (e) => e.status !== 'active');
    await longer();
    const e = await read(run);
    const his = await read(marcusRun);
    expect(
      { status: e.status, endReason: e.endReason, merge: runs(e, merge.id), note: runs(e, after.id), later: e.log.length - out.log.length, pending: await pending(run), merges: (await mergesOf(f.wf.id, rosa)).length, notes: await notes(f.wf.id), his: [his.status, his.waitingOn?.kind ?? null] },
      JSON.stringify(e.log),
    ).toEqual({ status: 'ended', endReason: 'merged', merge: ['done'], note: [], later: 0, pending: 0, merges: 1, notes: 0, his: ['active', 'wait'] });
    expect(unexpectedSince(mark), 'no step failed unexpectedly').toEqual([]);
  }, SLOW);

  it('undo of the merge that kept the enrolled Contact: the picked Contact comes back, the run stays on her where it stands, nothing runs again', async () => {
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const merge = merging(ENROLLED, lena);
    const after = noting('One record for this patient now');
    const rest3 = resting(3);
    const f = await flow([merge, after, rest3]);
    const run = await f.enrol(rosa);
    await f.go(run);
    const [entryId] = await mergesOf(f.wf.id, lena);
    expect(entryId, 'guard: the merge is logged').toBeTruthy();
    const undone = await owner().call('activity-log.undo', { entryId });
    expect(undone.ok, `the merge is undone: ${said(undone)}`).toBe(true);
    await longer();
    const e = await read(run);
    expect({ lena: await alive(lena), rosa: await alive(rosa), record: e.record?.id, status: e.status, at: e.currentStepId, notes: await notes(f.wf.id), merge: runs(e, merge.id) }, said(undone)).toEqual({
      lena: true,
      rosa: true,
      record: rosa,
      status: 'active',
      at: rest3.id,
      notes: 1,
      merge: ['done'],
    });
  }, SLOW);

  it('undo of the merge that moved the run: it goes back to the enrolled Contact where it stands, and the merge never runs again', async () => {
    const ana = await person('Ana', 'Ruiz');
    const marcus = await person('Marcus', 'Whitfield');
    const merge = merging(marcus, ENROLLED);
    const rest3 = resting(3);
    const f = await flow([merge, noting('Merged into the older record'), rest3]);
    const run = await f.enrol(ana);
    const moved = await f.go(run);
    expect({ record: moved.record?.id, at: moved.currentStepId }, 'guard: the run goes on for Marcus at the three-day wait').toEqual({ record: marcus, at: rest3.id });
    const [entryId] = await mergesOf(f.wf.id, ana);
    const undone = await owner().call('activity-log.undo', { entryId });
    expect(undone.ok, `the merge is undone: ${said(undone)}`).toBe(true);
    await longer();
    const e = await read(run);
    expect({ ana: await alive(ana), record: e.record?.id, status: e.status, at: e.currentStepId, notes: await notes(f.wf.id), merges: (await mergesOf(f.wf.id, ana)).length }, said(undone).slice(0, 1500)).toEqual({
      ana: true,
      record: ana,
      status: 'active',
      at: rest3.id,
      notes: 1,
      merges: 1,
    });
  }, SLOW);
});

describe('both Contacts enrolled in the same workflow', () => {
  it('a picked Contact enrolled beside the one who keeps her, both released in one pass: one merge, his run skipped as the same Contact twice or ended "merged", nothing stuck', async () => {
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const merge = merging(ENROLLED, lena);
    const after = noting('One record for this patient now');
    const f = await flow([merge, after, resting(3)]);
    const hers = await f.enrol(rosa);
    const theirs = await f.enrol(lena);
    const mark = h.unexpectedErrors.length;
    await h.clock.advance(2 * 86_400_000 + 60_000);
    await settle(hers, (e) => e.currentStepId !== f.first.id);
    await settle(theirs, (e) => e.currentStepId !== f.first.id || e.status !== 'active');
    await longer();
    const [r, l] = [await read(hers), await read(theirs)];
    expect(
      { rosa: await alive(rosa), lena: await alive(lena), merges: await pairMerges(f.wf.id, rosa, lena), hers: [r.status, r.record?.id, r.waitingOn?.kind ?? null], theirs: l.status, pending: await pending(theirs) },
      JSON.stringify({ r: r.log, l: l.log }),
    ).toEqual({ rosa: true, lena: false, merges: 1, hers: ['active', rosa, 'wait'], theirs: 'ended', pending: 0 });
    expect(unexpectedSince(mark), 'no step failed unexpectedly').toEqual([]);
  }, SLOW);

  it('two Contacts each finding the other (a Find step by a field holding the other\'s email), released in one engine pass: one merge, neither run stuck', async () => {
    const partner = await field(h, { name: `Partner email ${key('f')}`, type: 'text' });
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const emailOf = async (id: string) => ok<{ email: string }>(await owner().call('contacts.get', { id }), 'reading the email').email;
    ok(await owner().call('contacts.update', { id: rosa, fields: { [partner.key]: await emailOf(lena) } }), "Rosa's partner is Lena");
    ok(await owner().call('contacts.update', { id: lena, fields: { [partner.key]: await emailOf(rosa) } }), "Lena's partner is Rosa");
    const merge = merging(ENROLLED, '');
    const find = finding({ field: 'email', value: `{{contact.${partner.key}}}` }, merge.id);
    merge['input'] = { keepId: ENROLLED, mergeId: foundBy(find) };
    const f = await flow([find, merge, noting('Partners share one record'), resting(3)]);
    const hers = await f.enrol(rosa);
    const theirs = await f.enrol(lena);
    const mark = h.unexpectedErrors.length;
    await h.clock.advance(2 * 86_400_000 + 60_000);
    await settle(hers, (e) => e.currentStepId !== f.first.id || e.status !== 'active');
    await settle(theirs, (e) => e.currentStepId !== f.first.id || e.status !== 'active');
    await longer();
    const [r, l] = [await read(hers), await read(theirs)];
    const livers = [(await alive(rosa)) ? 'rosa' : null, (await alive(lena)) ? 'lena' : null].filter((x) => x !== null);
    const merges = await pairMerges(f.wf.id, rosa, lena);
    const states = [r, l].map((e) => (e.status === 'active' ? `active:${e.waitingOn?.kind ?? 'running'}` : e.status)).sort();
    const ended = [{ id: hers, e: r }, { id: theirs, e: l }].filter((x) => x.e.status !== 'active');
    let left = 0;
    for (const x of ended) left += await pending(x.id);
    expect({ live: livers.length, merges, states, pending: left }, JSON.stringify({ r: r.log, l: l.log })).toEqual({
      live: 1,
      merges: 1,
      states: ['active:wait', 'ended'],
      pending: 0,
    });
    expect(unexpectedSince(mark), 'no step failed unexpectedly').toEqual([]);
  }, SLOW);
});

describe('the other Contact', () => {
  it("a picked Contact of another Sub-account is refused at the publish, naming the field, kept or merged away", async () => {
    const birch = await person('Ines', 'Moreau', {}, 'Birch');
    const got: Record<string, unknown> = {};
    for (const [side, step] of [
      ['mergeId', merging(ENROLLED, birch)],
      ['keepId', merging(birch, ENROLLED)],
    ] as const) {
      const wf = await draft(h, definition([step]));
      const published = await owner().call('workflows.publish', { id: wf.id });
      got[side] = { code: code(published), paths: paths(published) };
    }
    expect(got).toEqual({
      mergeId: { code: 'invalid_input', paths: [expect.stringMatching(/steps\.[^.]+\.input\.mergeId$/)] },
      keepId: { code: 'invalid_input', paths: [expect.stringMatching(/steps\.[^.]+\.input\.keepId$/)] },
    });
    expect(await alive(birch, 'Birch'), 'Ines stays in Birch').toBe(true);
  }, SLOW);

  it("another Sub-account's Contact reaching the step through an earlier step's answer: not found at run, skipped, nothing merged; and not found when named to contacts.merge.apply directly", async () => {
    const holds = await field(h, { name: `Referred by id ${key('f')}`, type: 'text' });
    const birch = await person('Ines', 'Moreau', {}, 'Birch');
    const rosa = await person('Rosa', 'Delgado', { fields: { [holds.key]: birch } });
    const carry = noting(`{{contact.${holds.key}}}`);
    const merge = merging(ENROLLED, `{{steps.${carry.id}.body}}`);
    const after = noting('Checked for a duplicate');
    const f = await flow([carry, merge, after, resting(3)]);
    const mark = h.unexpectedErrors.length;
    const run = await f.enrol(rosa);
    await f.go(run);
    const e = await read(run);
    const direct = await owner().call('contacts.merge.apply', { keepId: rosa, mergeId: birch });
    expect(
      { carried: (entry(e, carry.id)?.output as { body?: string } | null)?.body, merge: runs(e, merge.id), note: runs(e, after.id), ines: await alive(birch, 'Birch'), rosa: await alive(rosa), direct: code(direct) },
      JSON.stringify(e.log),
    ).toEqual({ carried: birch, merge: ['skipped'], note: ['done'], ines: true, rosa: true, direct: 'not_found' });
    expect(unexpectedSince(mark), 'no step failed unexpectedly').toEqual([]);
  }, SLOW);

  it('the Find step finding the enrolled Contact herself: the same Contact twice is refused, the step skipped saying so, the run goes on, both ways round', async () => {
    const got: Record<string, unknown> = {};
    for (const side of ['merge', 'keep'] as const) {
      const rosa = await person('Rosa', 'Delgado');
      const merge = merging(ENROLLED, '');
      const find = finding({ field: 'email', value: '{{contact.email}}' }, merge.id);
      merge['input'] = side === 'merge' ? { keepId: ENROLLED, mergeId: foundBy(find) } : { keepId: foundBy(find), mergeId: ENROLLED };
      const after = noting('Checked for a duplicate');
      const f = await flow([find, merge, after, resting(3)]);
      const run = await f.enrol(rosa);
      await f.go(run);
      const e = await read(run);
      const m = entry(e, merge.id);
      got[side] = { find: runs(e, find.id), merge: m?.outcome, same: /same Contact/i.test(m?.reason ?? ''), note: runs(e, after.id), rosa: await alive(rosa), status: e.status };
    }
    const want = { find: ['branched'], merge: 'skipped', same: true, note: ['done'], rosa: true, status: 'active' };
    expect(got).toEqual({ merge: want, keep: want });
  }, SLOW);

  it('an empty found id on the "several" branch: the step is skipped, nothing merged, nobody removed, the run goes on, both ways round', async () => {
    const got: Record<string, unknown> = {};
    for (const side of ['merge', 'keep'] as const) {
      const rosa = await person('Rosa', 'Delgado');
      const twins = [await person('Lena', 'Okafor'), await person('Ana', 'Okafor')];
      const merge = merging(ENROLLED, '');
      const find = finding({ field: 'lastName', value: 'Okafor' }, merge.id);
      merge['input'] = side === 'merge' ? { keepId: ENROLLED, mergeId: foundBy(find) } : { keepId: foundBy(find), mergeId: ENROLLED };
      const after = noting('Checked for a duplicate');
      const f = await flow([find, merge, after, resting(3)]);
      const mark = h.unexpectedErrors.length;
      const run = await f.enrol(rosa);
      await f.go(run);
      const e = await read(run);
      got[side] = {
        branch: e.log.find((l) => l.stepId === find.id)?.outcome,
        merge: runs(e, merge.id),
        note: runs(e, after.id),
        alive: [await alive(rosa), ...(await Promise.all(twins.map((t) => alive(t))))],
        status: e.status,
        unexpected: unexpectedSince(mark),
      };
    }
    const want = { branch: 'branched', merge: ['skipped'], note: ['done'], alive: [true, true, true], status: 'active', unexpected: [] };
    expect(got).toEqual({ merge: want, keep: want });
  }, SLOW);

  it('the preset as first added (no Contact picked) and a mergeId that is no id: the publish names the field, never an internal error', async () => {
    const got: Record<string, unknown> = {};
    for (const [name, mergeId] of [
      ['untouched', ''],
      ['not an id', 'Lena Okafor'],
    ] as const) {
      const step = merging(ENROLLED, mergeId);
      const wf = await draft(h, definition([step]));
      const published = await owner().call('workflows.publish', { id: wf.id });
      got[name] = { code: code(published), named: paths(published).some((p) => p.endsWith(`steps.${step.id}.input.mergeId`)) };
    }
    expect(got).toEqual({ untouched: { code: 'invalid_input', named: true }, 'not an id': { code: 'invalid_input', named: true } });
  }, SLOW);
});

describe('a publisher whose Role reaches only the Records assigned to her', () => {
  const KIM_ROLE = { ...role(), onlyAssigned: true };

  it('Kim picks a Contact assigned to Sam: the publish refuses it as not found, naming the field', async () => {
    const samId = h.world.user('Sam').id;
    const lena = await person('Lena', 'Okafor');
    ok(await owner().call('records.owner.set', { recordId: lena, ownerId: samId }), 'Sam owns Lena');
    await asRole(h, 'Kim', KIM_ROLE, async () => {
      const kim = rest(h, 'Kim');
      expect(code(await kim.call('contacts.get', { id: lena })), 'guard: Kim does not see Lena').toBe('not_found');
      const step = merging(ENROLLED, lena);
      const wf = await draft(h, definition([step]), kim);
      const published = await kim.call('workflows.publish', { id: wf.id });
      expect({ code: code(published), paths: paths(published) }, said(published)).toEqual({ code: 'invalid_input', paths: [expect.stringMatching(new RegExp(`steps\\.${step.id}\\.input\\.mergeId$`))] });
    });
  }, SLOW);

  it("Kim's picked Contact handed to Sam after the publish, and the enrolled Contact not hers: the step is skipped, nothing merged", async () => {
    const kimId = h.world.user('Kim').id;
    const samId = h.world.user('Sam').id;
    await asRole(h, 'Kim', KIM_ROLE, async () => {
      const kim = rest(h, 'Kim');
      const got: Record<string, unknown> = {};
      for (const scene of ['picked handed to Sam', 'enrolled not hers'] as const) {
        const rosa = await person('Rosa', 'Delgado');
        const lena = await person('Lena', 'Okafor');
        ok(await owner().call('records.owner.set', { recordId: lena, ownerId: kimId }), 'Kim owns Lena');
        ok(await owner().call('records.owner.set', { recordId: rosa, ownerId: scene === 'enrolled not hers' ? samId : kimId }), 'Rosa is assigned');
        const merge = merging(ENROLLED, lena);
        const after = noting('Checked for a duplicate');
        const f = await flow([merge, after, resting(3)], kim);
        if (scene === 'picked handed to Sam') ok(await owner().call('records.owner.set', { recordId: lena, ownerId: samId }), 'Lena goes to Sam');
        const mark = h.unexpectedErrors.length;
        const enrolled = await owner().call('workflows.enrol', { workflowId: f.wf.id, recordIds: [rosa] });
        const runId = enrolled.ok ? (enrolled.data as { enrollments: { id: string }[] }).enrollments[0]?.id : undefined;
        let merged: string[] = [];
        if (runId !== undefined) {
          await settle(runId, (e) => e.waitingOn !== null);
          const e = await f.go(runId);
          merged = runs(e, merge.id);
        }
        const stopped = !enrolled.ok || (merged.length > 0 && merged.every((o) => o === 'skipped'));
        got[scene] = { stopped, rosa: await alive(rosa), lena: await alive(lena), unexpected: unexpectedSince(mark) };
      }
      const want = { stopped: true, rosa: true, lena: true, unexpected: [] };
      expect(got).toEqual({ 'picked handed to Sam': want, 'enrolled not hers': want });
    });
  }, SLOW);

  it("regression: the step on a picked Contact Kim no longer reaches is skipped as a setup problem saying so, never as \"Not found\" (a publish acts with the publisher's Role)", async () => {
    const kimId = h.world.user('Kim').id;
    const samId = h.world.user('Sam').id;
    await asRole(h, 'Kim', KIM_ROLE, async () => {
      const rosa = await person('Rosa', 'Delgado');
      const lena = await person('Lena', 'Okafor');
      ok(await owner().call('records.owner.set', { recordId: lena, ownerId: kimId }), 'Kim owns Lena');
      ok(await owner().call('records.owner.set', { recordId: rosa, ownerId: kimId }), 'Kim owns Rosa');
      const merge = merging(ENROLLED, lena);
      const f = await flow([merge, noting('Checked for a duplicate'), resting(3)], rest(h, 'Kim'));
      ok(await owner().call('records.owner.set', { recordId: lena, ownerId: samId }), 'Lena goes to Sam');
      const run = await f.enrol(rosa);
      const e = await f.go(run);
      const m = entry(e, merge.id);
      expect({ outcome: m?.outcome, notFound: /^not found/i.test(m?.reason ?? ''), lena: await alive(lena) }, JSON.stringify(m)).toEqual({ outcome: 'skipped', notFound: false, lena: true });
    });
  }, SLOW);
});

describe('what blocks the merge, and who must approve it', () => {
  it('two Members of the Client portal: refused on mergeId naming the portal; a run of the preset skips the step saying so, and both stay', async () => {
    const pair = await attackCheck<{ keepId: string; mergeId: string }>('workflows-merge-contacts.ts', 'two Members are refused by keepId and mergeId on mergeId, naming the portal, and both stay', { h, expect: acceptanceExpect });
    const merge = merging(ENROLLED, pair.mergeId);
    const after = noting('Checked for a duplicate');
    const f = await flow([merge, after, resting(3)]);
    const run = await f.enrol(pair.keepId);
    await f.go(run);
    const e = await read(run);
    const m = entry(e, merge.id);
    expect({ merge: m?.outcome, portal: /portal/i.test(m?.reason ?? ''), note: runs(e, after.id), keep: await alive(pair.keepId), other: await alive(pair.mergeId) }, JSON.stringify(e.log)).toEqual({
      merge: 'skipped',
      portal: true,
      note: ['done'],
      keep: true,
      other: true,
    });
  }, 600_000);

  let pastHundred: Promise<{ driver: Driver }> | undefined;
  function agentPastHundred(): Promise<{ driver: Driver }> {
    pastHundred ??= (async () => {
      const { driver } = await connect(h, 'Sam', { access: 'full', sendLimit: 'off' });
      const firsts = ['Maria', 'James', 'Priya', 'Tomas', 'Grace', 'Omar', 'Hannah', 'Daniel', 'Sofia', 'Kwame'];
      const lasts = ['Lopez', 'Carter', 'Raman', 'Novak', 'Bennett', 'Haddad', 'Fischer', 'Reyes', 'Moretti', 'Mensah'];
      const rows = Array.from({ length: 100 }, (_, i) => {
        const [first, last] = [firsts[i % 10] ?? 'Maria', lasts[Math.floor(i / 10)] ?? 'Lopez'];
        return `${first},${last},${first}.${last}.${key('a')}@baysidedental.example`.toLowerCase();
      });
      const csv = ['firstName,lastName,email', ...rows].join('\n');
      const job = await importCsv(owner(), csv, { firstName: 'firstName', lastName: 'lastName', email: 'email' });
      const ids = (job.results ?? []).map((r) => r.contactId ?? '').filter((id) => id !== '');
      expect(ids.length, 'guard: 100 Contacts imported').toBe(100);
      for (const id of ids) ok(await driver.call('contacts.delete', { id }), 'one of 100 deletes');
      return { driver };
    })();
    return pastHundred;
  }

  it("an agent past 100 deletes in 30 days merging by keepId and mergeId needs a person, and nothing merges meanwhile", async () => {
    const { driver } = await agentPastHundred();
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const merged = await driver.call('contacts.merge.apply', { keepId: rosa, mergeId: lena });
    expect({ code: code(merged), lena: await alive(lena) }, said(merged)).toEqual({ code: 'approval_required', lena: true });
  }, SLOW);

  it("regression: a workflow that agent published: its Merge Contacts step past the agent's 100 deletes waits for a person, and nothing merges meanwhile", async () => {
    const { driver } = await agentPastHundred();
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const merge = merging(ENROLLED, lena);
    const made = ok<{ id: string }>(await driver.call('workflows.create', { name: `Duplicate check ${key('w')}`, type: 'marketing', from: definition([merge]) }), 'the assistant drafting the workflow');
    const first = await driver.call('workflows.publish', { id: made.id });
    if (!first.ok) {
      const approvalId = approvalOf(first);
      expect(approvalId, `the publish waits for a person: ${said(first)}`).toBeTruthy();
      ok(await rest(h, 'Acme Admin').call('approvals.decide', { id: approvalId, decision: 'approve' }), 'the Admin approving the publish');
      ok(await driver.call('workflows.publish', { id: made.id }, { approvalId: approvalId ?? '' }), 'the approved publish');
    }
    const id = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: made.id, recordIds: [rosa] }), 'enrolling Rosa').enrollments[0]?.id as string;
    const e = await settle(id);
    expect({ waiting: e.waitingOn?.kind ?? null, lena: await alive(lena) }, JSON.stringify({ status: e.status, log: e.log })).toEqual({ waiting: 'approval', lena: true });
  }, SLOW);
});

describe('workflows.test.start of the preset', () => {
  type Tested = { id: string; steps: { stepId: string; outcome: string; reason: string | null }[] };

  it("a real test with a picked Contact merges her into the tested Contact once, and the next step reads the merge's answer; a dry test merges nothing", async () => {
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const merge = merging(ENROLLED, lena);
    const after = noting(`Kept record {{steps.${merge.id}.id}}`);
    const wf = await draft(h, definition([merge, after]));
    const dry = ok<Tested>(await owner().call('workflows.test.start', { workflowId: wf.id, recordId: rosa }), 'a dry test');
    const afterDry = await alive(lena);
    const real = ok<Tested>(await owner().call('workflows.test.start', { workflowId: wf.id, recordId: rosa, real: true }), 'a real test');
    const kept = JSON.stringify(ok(await owner().call('workflows.test.get', { id: real.id }), 'reading the test'));
    expect(
      { dry: afterDry, steps: real.steps.map((s) => [s.stepId, s.outcome]), lena: await alive(lena), rosa: await alive(rosa), read: kept.includes(`Kept record ${rosa}`) },
      JSON.stringify({ dry: dry.steps, real: real.steps }),
    ).toEqual({
      dry: true,
      steps: [
        [merge.id, 'done'],
        [after.id, 'done'],
      ],
      lena: false,
      rosa: true,
      read: true,
    });
  }, SLOW);

  it('regression: a real test: the Find step finds Lena, the merge step gets her id and merges her into Rosa; a dry test merges nothing', async () => {
    const lenaEmail = `lena.okafor.${key('e')}@baysidedental.example`;
    const merge = merging(ENROLLED, '');
    const find = finding({ field: 'email', value: lenaEmail }, merge.id);
    merge['input'] = { keepId: ENROLLED, mergeId: foundBy(find) };
    const wf = await draft(h, definition([find, merge]));
    const rosa = await person('Rosa', 'Delgado');
    const lena = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Lena', lastName: 'Okafor', email: lenaEmail }), 'adding Lena').id;
    const dry = ok<Tested>(await owner().call('workflows.test.start', { workflowId: wf.id, recordId: rosa }), 'a dry test');
    const afterDry = await alive(lena);
    const real = ok<Tested>(await owner().call('workflows.test.start', { workflowId: wf.id, recordId: rosa, real: true }), 'a real test');
    const kept = JSON.stringify(ok(await owner().call('workflows.test.get', { id: real.id }), 'reading the test'));
    expect(
      { dry: afterDry, steps: real.steps.map((s) => [s.stepId, s.outcome]), lena: await alive(lena), rosa: await alive(rosa), named: kept.includes(lena) },
      JSON.stringify({ dry: dry.steps, real: real.steps }),
    ).toEqual({
      dry: true,
      steps: [
        [find.id, 'branched'],
        [merge.id, 'done'],
      ],
      lena: false,
      rosa: true,
      named: true,
    });
  }, SLOW);
});

describe('contacts.merge.apply by keepId and mergeId, and by a preview', () => {
  it('a preview and the Contacts named together are refused on previewId; none, one or the same twice are refused on the field missing; nothing merges', async () => {
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const preview = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: rosa, mergeId: lena }), 'previewing');
    const tries: Record<string, Record<string, unknown>> = {
      'previewId and keepId': { previewId: preview.id, keepId: rosa },
      'previewId and mergeId': { previewId: preview.id, mergeId: lena },
      'previewId and pick': { previewId: preview.id, pick: {} },
      none: {},
      'keepId only': { keepId: rosa },
      'mergeId only': { mergeId: lena },
      'the same twice': { keepId: rosa, mergeId: rosa },
    };
    const got: Record<string, unknown> = {};
    for (const [name, input] of Object.entries(tries)) {
      const out = await owner().call('contacts.merge.apply', input);
      got[name] = `${code(out)} ${paths(out).join(',')}`;
    }
    expect({ got, rosa: await alive(rosa), lena: await alive(lena) }).toEqual({
      got: {
        'previewId and keepId': 'invalid_input previewId',
        'previewId and mergeId': 'invalid_input previewId',
        'previewId and pick': 'invalid_input previewId',
        none: 'invalid_input keepId',
        'keepId only': 'invalid_input mergeId',
        'mergeId only': 'invalid_input keepId',
        'the same twice': 'invalid_input mergeId',
      },
      rosa: true,
      lena: true,
    });
  });

  it('a merge by ids makes an earlier preview of one of them stale, refused on previewId; the preview path still merges', async () => {
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const ana = await person('Ana', 'Ruiz');
    const marcus = await person('Marcus', 'Whitfield');
    const kept = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: marcus, mergeId: ana }), 'previewing Ana into Marcus');
    const stale = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: rosa, mergeId: ana }), 'previewing Ana into Rosa');
    const byIds = await owner().call('contacts.merge.apply', { keepId: rosa, mergeId: lena });
    const late = await owner().call('contacts.merge.apply', { previewId: stale.id });
    const applied = await owner().call('contacts.merge.apply', { previewId: kept.id });
    expect(
      { byIds: code(byIds), late: `${code(late)} ${paths(late).join(',')}`, applied: code(applied), rosa: await alive(rosa), lena: await alive(lena), ana: await alive(ana), marcus: await alive(marcus) },
      said(late),
    ).toEqual({ byIds: 'ok', late: 'invalid_input previewId', applied: 'ok', rosa: true, lena: false, ana: false, marcus: true });
  });

  it("a pick by ids is honoured; an unknown field, or one the caller's Role hides, is refused at pick.<field> and nothing merges", async () => {
    const plan = await field(h, { name: `Insurance plan ${key('f')}`, type: 'text' });
    const rosa = await person('Rosa', 'Delgado', { city: 'Bayside' });
    const lena = await person('Lena', 'Okafor', { city: 'Harbourside' });
    const unknown = await owner().call('contacts.merge.apply', { keepId: rosa, mergeId: lena, pick: { shoeSize: 'merge' } });
    const hidden = await asRole(h, 'Kim', { ...role(), hiddenFields: [plan.key] }, () => rest(h, 'Kim').call('contacts.merge.apply', { keepId: rosa, mergeId: lena, pick: { [plan.key]: 'merge' } }));
    const both = [await alive(rosa), await alive(lena)];
    const picked = await owner().call('contacts.merge.apply', { keepId: rosa, mergeId: lena, pick: { city: 'merge' } });
    expect(
      { unknown: `${code(unknown)} ${paths(unknown).join(',')}`, hidden: `${code(hidden)} ${paths(hidden).join(',')}`, both, city: picked.ok ? (picked.data as { city?: string | null }).city : said(picked), lena: await alive(lena) },
      said(hidden),
    ).toEqual({ unknown: 'invalid_input pick.shoeSize', hidden: `invalid_input pick.${plan.key}`, both: [true, true], city: 'Harbourside', lena: false });
  });

  it('a run reaching its merge step while a person merges the same pair the other way round: one merge, the run not stuck, nothing failed unexpectedly', async () => {
    const rosa = await person('Rosa', 'Delgado');
    const lena = await person('Lena', 'Okafor');
    const merge = merging(ENROLLED, lena);
    const f = await flow([merge, noting('Checked for a duplicate'), resting(3)]);
    const run = await f.enrol(rosa);
    const mark = h.unexpectedErrors.length;
    ok(await owner().call('workflows.enrollments.move', { id: run, stepId: merge.id }), 'moving the run onto its merge step');
    const [, direct] = await Promise.all([h.engine?.settle(), owner().call('contacts.merge.apply', { keepId: lena, mergeId: rosa })]);
    await settle(run);
    await longer();
    const e = await read(run);
    const merges = (await pairMerges(f.wf.id, rosa, lena)) + (direct.ok ? 1 : 0);
    expect(
      { live: [await alive(rosa), await alive(lena)].filter(Boolean).length, merges, stuck: e.status === 'active' && e.waitingOn === null, direct: ['ok', 'not_found', 'invalid_input'].includes(code(direct)), unexpected: unexpectedSince(mark) },
      JSON.stringify({ direct: said(direct), e }),
    ).toEqual({ live: 1, merges: 1, stuck: false, direct: true, unexpected: [] });
  }, SLOW);

  it('races on one pair: a preview applied against a merge by ids the other way round, and merges by ids both ways at once: one merge each time, the other refused cleanly, no deadlock', async () => {
    const mark = h.unexpectedErrors.length;
    const got: Record<string, unknown> = {};
    for (const scene of ['preview against ids', 'ids both ways'] as const) {
      const rosa = await person('Rosa', 'Delgado');
      const lena = await person('Lena', 'Okafor');
      const first =
        scene === 'preview against ids'
          ? { previewId: ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: rosa, mergeId: lena }), 'previewing').id }
          : { keepId: rosa, mergeId: lena };
      const outs = await Promise.all([owner().call('contacts.merge.apply', first), owner().call('contacts.merge.apply', { keepId: lena, mergeId: rosa })]);
      const codes = outs.map((o) => code(o));
      got[scene] = {
        merged: codes.filter((c) => c === 'ok').length,
        clean: codes.every((c) => c === 'ok' || c === 'not_found' || c === 'invalid_input'),
        live: [await alive(rosa), await alive(lena)].filter(Boolean).length,
      };
    }
    const want = { merged: 1, clean: true, live: 1 };
    expect({ got, unexpected: unexpectedSince(mark) }).toEqual({ got: { 'preview against ids': want, 'ids both ways': want }, unexpected: [] });
  });
});
