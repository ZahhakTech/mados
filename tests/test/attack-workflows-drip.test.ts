// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, code, entryOf as activityEntry, ok, rest } from './attack-records.ts';
import { key, live, manual, must, publish, setDraft, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const owner = (subAccount: string | null = 'Acme'): Driver => rest(h, OWNER, subAccount);
const internals = (since: number) => h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${String(e.error)}`);

interface Entry {
  stepId: string | null;
  at: string;
  outcome: string;
  reason: string | null;
  output?: unknown;
}
interface Enrollment {
  id: string;
  status: string;
  version: number;
  currentStepId: string | null;
  record: { kind: string; id: string } | null;
  waitingOn: { kind: string; until: string | null } | null;
  log: Entry[];
}

const drip = (batchSize: number, amount: number, unit: 'minutes' | 'hours' | 'days', id = key('drip')): Step => ({ id, kind: 'drip', batchSize, every: { amount, unit } });
const tagStep = (name: string, id = key('tag')): Step => ({ id, kind: 'tags', action: 'add', tags: [name] });

async function contacts(n: number, subAccount = 'Acme'): Promise<string[]> {
  const first = ['Rosa', 'Omar', 'Lena', 'Tomas', 'Ines', 'Malik', 'Priya', 'Jonah', 'Aiko', 'Farah', 'Diego', 'Nora'];
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const name = first[i % first.length] ?? 'Rosa';
    const email = `${name}.delgado.${key('p')}@example.com`.toLowerCase();
    ids.push(ok<{ id: string }>(await owner(subAccount).call('contacts.create', { firstName: name, lastName: 'Delgado', email }), `adding ${name}`).id);
  }
  return ids;
}

async function enrollment(id: string, d: Driver = owner()): Promise<Enrollment> {
  return ok<Enrollment>(await d.call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function settled(ids: string[], d: Driver = owner()): Promise<Enrollment[]> {
  let all: Enrollment[] = [];
  for (let i = 0; i < 60; i++) {
    await h.engine?.settle();
    all = await Promise.all(ids.map((id) => enrollment(id, d)));
    if (all.every((e) => e.status !== 'active' || e.waitingOn !== null)) break;
    await pause(250);
  }
  return all;
}

async function enrol(workflowId: string, recordIds: string[]): Promise<string[]> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds }), 'enrolling');
  must(out.enrollments.length === recordIds.length, `enrolled ${out.enrollments.length} of ${recordIds.length}`);
  return out.enrollments.map((e) => e.id);
}

async function advance(ms: number): Promise<void> {
  await h.clock.advance(ms);
  await h.engine?.settle();
}

function releaseOf(e: Enrollment, step: Step): number | null {
  const entries = e.log.filter((x) => x.stepId === step.id);
  for (const x of [...entries].reverse()) {
    const out = x.output as { release?: unknown } | null | undefined;
    if (out && typeof out.release === 'string') return Date.parse(out.release);
    const said = /let on at (\S+?)\.?$/.exec(x.reason ?? '')?.[1];
    if (said) return Date.parse(said);
  }
  return e.waitingOn?.until ? Date.parse(e.waitingOn.until) : null;
}

const wentOnAt = (e: Enrollment, after: Step): number | null => {
  const x = e.log.find((entry) => entry.stepId === after.id && entry.outcome === 'done');
  return x ? Date.parse(x.at) : null;
};

function batches(list: Enrollment[], step: Step): { at: number; n: number }[] {
  const counts = new Map<number, number>();
  for (const e of list) {
    const at = releaseOf(e, step);
    if (at !== null) counts.set(at, (counts.get(at) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([at, n]) => ({ at, n }));
}

function holds(list: Enrollment[], step: Step, after: Step, size: number, interval: number): string[] {
  const out: string[] = [];
  const b = batches(list, step);
  for (const x of b) if (x.n > size) out.push(`${x.n} in the batch at ${new Date(x.at).toISOString()}`);
  for (let i = 1; i < b.length; i++) {
    const gap = (b[i]?.at ?? 0) - (b[i - 1]?.at ?? 0);
    if (gap < interval) out.push(`batches ${gap / MINUTE} minutes apart`);
  }
  for (const e of list) {
    const at = releaseOf(e, step);
    const went = wentOnAt(e, after);
    if (at === null && went !== null) out.push(`${e.id} went on with no batch time`);
    if (at !== null && went !== null && went + 1_000 < at) out.push(`${e.id} went on ${(at - went) / MINUTE} minutes before its batch`);
  }
  return out;
}

const shown = (list: Enrollment[], step: Step) => JSON.stringify(list.map((e) => [e.status, releaseOf(e, step) === null ? null : new Date(releaseOf(e, step) ?? 0).toISOString(), e.log.map((x) => [x.stepId, x.outcome]).slice(-3)]));

describe('concurrent arrivals', () => {
  it('ten Contacts enrolled in one call go on three an hour, never four in one batch, and each only at its batch time', async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(3, 1, 'hours');
    const after = tagStep('cleaning-reminder-due');
    const wf = await live(h, manual([d, after]));
    const ids = await enrol(wf.id, await contacts(10));
    let list = await settled(ids);
    const sizes = batches(list, d).map((b) => b.n);
    expect({ sizes, wentOn: list.filter((e) => wentOnAt(e, after) !== null).length, broken: holds(list, d, after, 3, HOUR) }, shown(list, d)).toEqual({ sizes: [3, 3, 3, 1], wentOn: 3, broken: [] });
    for (let hour = 1; hour <= 3; hour++) {
      await advance(HOUR + 5_000);
      list = await settled(ids);
      expect({ wentOn: list.filter((e) => wentOnAt(e, after) !== null).length, broken: holds(list, d, after, 3, HOUR) }, `after ${hour} hours: ${shown(list, d)}`).toEqual({ wentOn: Math.min(10, 3 * (hour + 1)), broken: [] });
    }
    expect(list.map((e) => e.status)).toEqual(Array(10).fill('finished'));
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);

  it('five enrol calls at once, two Contacts each, still fill batches of four and no more', async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(4, 30, 'minutes');
    const after = tagStep('whitening-offer-due');
    const wf = await live(h, manual([d, after]));
    const people = await contacts(10);
    const groups = [0, 2, 4, 6, 8].map((i) => people.slice(i, i + 2));
    const ids = (await Promise.all(groups.map((g) => enrol(wf.id, g)))).flat();
    const list = await settled(ids);
    expect({ sizes: batches(list, d).map((b) => b.n), broken: holds(list, d, after, 4, 30 * MINUTE) }, shown(list, d)).toEqual({ sizes: [4, 4, 2], broken: [] });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);
});

describe('moving by hand', () => {
  it('a Contact moved away from her drip wait goes on at once, and the drip timer she left, a day later, runs nothing again', async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(1, 1, 'days');
    const after = tagStep('recall-due');
    const wf = await live(h, manual([d, after]));
    const [first, second] = await enrol(wf.id, await contacts(2));
    must(first !== undefined && second !== undefined, 'two Enrollments');
    let [, waiting] = await settled([first, second]);
    must(waiting !== undefined, 'the second Enrollment');
    expect({ status: waiting.status, waiting: waiting.waitingOn !== null }, shown([waiting], d)).toEqual({ status: 'active', waiting: true });
    ok(await owner().call('workflows.enrollments.move', { id: second, stepId: after.id }), 'moving her to the tag step');
    [waiting] = await settled([second]);
    must(waiting !== undefined, 'the moved Enrollment');
    const dripRuns = (e: Enrollment) => e.log.filter((x) => x.stepId === d.id).length;
    const before = { status: waiting.status, tags: waiting.log.filter((x) => x.stepId === after.id && x.outcome === 'done').length, drips: dripRuns(waiting) };
    expect(before, shown([waiting], d)).toEqual({ status: 'finished', tags: 1, drips: before.drips });
    await advance(DAY + MINUTE);
    [waiting] = await settled([second]);
    must(waiting !== undefined, 'the moved Enrollment');
    expect({ status: waiting.status, tags: waiting.log.filter((x) => x.stepId === after.id).length, drips: dripRuns(waiting) }, `the drip's timer, a day later: ${shown([waiting], d)}`).toEqual({
      status: 'finished',
      tags: 1,
      drips: before.drips,
    });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);

  it('an undo of a move away from a drip wait is refused once the step she was moved to has started, and she goes on from there, never back to the drip', async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(1, 1, 'days');
    const hold: Step = { id: key('wait'), kind: 'wait', for: { amount: 2, unit: 'hours' } };
    const after = tagStep('recall-due');
    const wf = await live(h, manual([d, hold, after]));
    const [first, second] = await enrol(wf.id, await contacts(2));
    must(first !== undefined && second !== undefined, 'two Enrollments');
    let [, mia] = await settled([first, second]);
    must(mia !== undefined && mia.waitingOn !== null, 'the second waits at the drip');
    const batchAt = releaseOf(mia, d);
    must(batchAt !== null && batchAt > h.clock.now(), `her batch is later: ${shown([mia], d)}`);
    ok(await owner().call('workflows.enrollments.move', { id: second, stepId: hold.id }), 'moving her to the wait');
    [mia] = await settled([second]);
    must(mia !== undefined, 'the moved Enrollment');
    expect(mia.currentStepId, shown([mia], d)).toBe(hold.id);
    const entry = await activityEntry(h, 'workflows.enrollments.move', second);
    const undone = await owner().call('activity-log.undo', { entryId: entry });
    [mia] = await settled([second]);
    must(mia !== undefined, 'the Enrollment after the undo');
    const at = mia.currentStepId;
    await advance(3 * HOUR);
    [mia] = await settled([second]);
    must(mia !== undefined, 'the Enrollment three hours on');
    const tagThreeHoursOn = wentOnAt(mia, after) !== null;
    for (let i = 0; i < 3 && mia.status === 'active'; i++) {
      await advance(12 * HOUR);
      [mia] = await settled([second]);
      must(mia !== undefined, 'the Enrollment');
    }
    const tags = mia.log.filter((x) => x.stepId === after.id && x.outcome === 'done').length;
    const said = `${JSON.stringify(undone).slice(0, 300)} ${shown([mia], d)}`;
    expect({ undone: code(undone), at, tagThreeHoursOn, status: mia.status, tags, drips: mia.log.filter((x) => x.stepId === d.id && x.outcome === 'done').length }, said).toEqual({
      undone: 'invalid_input',
      at: hold.id,
      tagThreeHoursOn: true,
      status: 'finished',
      tags: 1,
      drips: 0,
    });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);
});

describe('pause and resume', () => {
  it('nothing goes on from the drip while the workflow is paused; a resume three hours later lets them on two at a time again', async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(2, 1, 'hours');
    const after = tagStep('hygiene-visit-due');
    const wf = await live(h, manual([d, after]));
    const ids = await enrol(wf.id, await contacts(6));
    let list = await settled(ids);
    expect(list.filter((e) => wentOnAt(e, after) !== null).length, shown(list, d)).toBe(2);
    ok(await owner().call('workflows.pause', { id: wf.id }), 'pausing');
    await advance(3 * HOUR);
    list = await settled(ids);
    expect(list.filter((e) => wentOnAt(e, after) !== null).length, `while paused: ${shown(list, d)}`).toBe(2);
    const resumedAt = h.clock.now();
    ok(await owner().call('workflows.resume', { id: wf.id }), 'resuming');
    list = await settled(ids);
    const onAtResume = list.filter((e) => wentOnAt(e, after) !== null && (wentOnAt(e, after) ?? 0) >= resumedAt).length;
    expect({ onAtResume, broken: holds(list, d, after, 2, HOUR) }, `at the resume: ${shown(list, d)}`).toEqual({ onAtResume: 2, broken: [] });
    await advance(HOUR + 5_000);
    list = await settled(ids);
    expect({ statuses: list.map((e) => e.status), broken: holds(list, d, after, 2, HOUR) }, `an hour after the resume: ${shown(list, d)}`).toEqual({ statuses: Array(6).fill('finished'), broken: [] });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);
});

describe('republish', () => {
  it('a republish that lowers batchSize from 3 to 1 puts the next arrival in a new batch, while those already placed keep theirs', async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(3, 1, 'hours');
    const after = tagStep('review-request-due');
    const wf = await live(h, manual([d, after]));
    const placed = await enrol(wf.id, await contacts(2));
    let list = await settled(placed);
    expect(batches(list, d).map((b) => b.n), shown(list, d)).toEqual([2]);
    await setDraft(owner(), wf.id, manual([{ ...d, batchSize: 1 }, after]));
    await publish(owner(), wf.id);
    const late = await enrol(wf.id, await contacts(2));
    list = await settled([...placed, ...late]);
    const lateBatches = batches(list.slice(2), d);
    const first = batches(list, d)[0]?.at;
    expect({ lateInFirst: lateBatches.filter((b) => b.at === first).length, lateSizes: lateBatches.map((b) => b.n) }, shown(list, d)).toEqual({ lateInFirst: 0, lateSizes: [1, 1] });
    for (let hour = 0; hour < 3; hour++) await advance(HOUR + 5_000);
    list = await settled([...placed, ...late]);
    expect({ statuses: list.map((e) => e.status), broken: holds(list.slice(2), d, after, 1, HOUR) }, shown(list, d)).toEqual({ statuses: Array(4).fill('finished'), broken: [] });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);

  it('a republish that removes the drip: one waiting on the old version still waits for her batch; a new arrival goes straight on', async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(1, 1, 'days');
    const after = tagStep('referral-ask-due');
    const wf = await live(h, manual([d, after]));
    const [a, b] = await enrol(wf.id, await contacts(2));
    must(a !== undefined && b !== undefined, 'two Enrollments');
    let [, waiting] = await settled([a, b]);
    must(waiting !== undefined, 'the second Enrollment');
    const batchAt = releaseOf(waiting, d);
    must(batchAt !== null && waiting.waitingOn !== null, `the second waits: ${shown([waiting], d)}`);
    await setDraft(owner(), wf.id, manual([after]));
    await publish(owner(), wf.id);
    const [c] = await enrol(wf.id, await contacts(1));
    must(c !== undefined, 'a third Enrollment');
    const [newcomer] = await settled([c]);
    [waiting] = await settled([b]);
    must(newcomer !== undefined && waiting !== undefined, 'both read');
    expect({ newcomer: newcomer.status, newcomerTag: wentOnAt(newcomer, after) !== null, waiting: waiting.status, waitingTag: wentOnAt(waiting, after) }, `${shown([waiting], d)} ${shown([newcomer], d)}`).toEqual({
      newcomer: 'finished',
      newcomerTag: true,
      waiting: 'active',
      waitingTag: null,
    });
    await advance(DAY + MINUTE);
    [waiting] = await settled([b]);
    must(waiting !== undefined, 'the waiting one');
    expect({ status: waiting.status, broken: holds([waiting], d, after, 1, DAY) }, shown([waiting], d)).toEqual({ status: 'finished', broken: [] });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);
});

describe('delete', () => {
  it('a workflow moved to the trash ends its waiting Enrollments, which never go on, however long the clock runs', async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(1, 1, 'hours');
    const after = tagStep('lapsed-patient-call');
    const wf = await live(h, manual([d, after]));
    const ids = await enrol(wf.id, await contacts(3));
    let list = await settled(ids);
    expect(list.filter((e) => wentOnAt(e, after) !== null).length, shown(list, d)).toBe(1);
    ok(await owner().call('workflows.delete', { id: wf.id, confirm: true }), 'moving the workflow to the trash');
    await advance(4 * HOUR);
    list = await settled(ids);
    expect({ wentOn: list.filter((e) => wentOnAt(e, after) !== null).length, active: list.filter((e) => e.status === 'active').length }, shown(list, d)).toEqual({ wentOn: 1, active: 0 });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);
});

describe('an Account workflow', () => {
  it("Acme's and Birch's arrivals each take a place in their own Sub-account's batch: with a batch of one a day, the first in each goes at once", async () => {
    const errors = h.unexpectedErrors.length;
    const d = drip(1, 1, 'days');
    const after = tagStep('welcome-call-due');
    const definition = { format: 1, triggers: [{ id: key('t'), kind: 'contact.created', options: {}, filter: null, start: d.id }], steps: [{ ...d, next: after.id }, { ...after, next: null }], settings: {} };
    const account = owner(null);
    const wf = ok<{ id: string }>(await account.call('workflows.create', { name: `Bayside welcome ${key('w')}`, type: 'marketing', from: definition }), 'making the Account workflow');
    ok(await account.call('workflows.publish', { id: wf.id }), 'publishing it');
    const acmeFirst = (await contacts(2, 'Acme'))[0];
    const birchFirst = (await contacts(1, 'Birch'))[0];
    must(acmeFirst !== undefined && birchFirst !== undefined, 'the Contacts');
    let mine: Enrollment[] = [];
    for (let i = 0; i < 60; i++) {
      await h.engine?.settle();
      const listed = ok<{ enrollments: { id: string }[] }>(await account.call('workflows.enrollments.list', { workflowId: wf.id, limit: 50 }), 'listing').enrollments;
      mine = await Promise.all(listed.map((e) => enrollment(e.id, account)));
      if (mine.length >= 3 && mine.every((e) => e.status !== 'active' || e.waitingOn !== null)) break;
      await pause(250);
    }
    const birch = mine.find((e) => e.record?.id === birchFirst);
    const acme = mine.filter((e) => e.record?.id !== birchFirst);
    expect(
      { enrolled: mine.length, birchWentOn: birch ? wentOnAt(birch, after) !== null : null, acmeWentOn: acme.filter((e) => wentOnAt(e, after) !== null).length, acmeBatches: batches(acme, d).map((b) => b.n) },
      shown(mine, d),
    ).toEqual({ enrolled: 3, birchWentOn: true, acmeWentOn: 1, acmeBatches: [1, 1] });
    const { rows } = await h.pools.admin.query<{ sub_account_id: string; taken: number }>('SELECT sub_account_id, taken FROM workflow_drip_batches WHERE workflow_id = $1 ORDER BY taken', [wf.id]);
    expect(rows.map((r) => r.sub_account_id).sort(), 'one row per Sub-account').toEqual([h.world.subAccount('Acme').id, h.world.subAccount('Birch').id].sort());
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);
});
