// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, asRole, code, entryOf, ok, rest } from './attack-records.ts';
import { key, note, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const UPDATE = 'workflows.scheduled-pauses.update';

interface Pause {
  id: string;
  name: string;
  from: string;
  to: string;
  yearly: boolean;
  timeZone: string;
  workflowIds: string[];
  active: boolean;
  pausedWorkflowIds: string[];
}
type PauseIn = { id?: string; name?: string; from: string; to: string; yearly?: boolean; timeZone?: string; workflowIds: string[] };

async function settled(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) await h.engine?.settle();
}

async function passTo(at: string): Promise<void> {
  const ms = Date.parse(at) - h.clock.now();
  expect(ms, `guard: the clock is before ${at}`).toBeGreaterThan(0);
  await h.clock.advance(ms);
  await settled();
}

const pauses = async (subAccount = 'Acme') => ok<{ pauses: Pause[]; most: number }>(await owner(subAccount).call('workflows.scheduled-pauses.list', {}), `listing ${subAccount}'s pauses`).pauses;
const setPauses = async (list: PauseIn[], subAccount = 'Acme') => {
  const out = ok<{ pauses: Pause[] }>(await owner(subAccount).call(UPDATE, { pauses: list }), `setting ${list.length} pauses`).pauses;
  await settled();
  return out;
};
const statusOf = async (id: string, subAccount = 'Acme') => ok<{ status: string }>(await owner(subAccount).call('workflows.get', { id }), 'reading the workflow').status;

async function liveOne(word = `recall-${key('v')}`.toLowerCase(), subAccount = 'Acme'): Promise<string> {
  const step: Step = note('Recall reminder sent');
  const definition = { format: 1, triggers: [{ id: key('t'), kind: 'tag.added', options: { tag: word }, filter: null, start: step.id }], steps: [step], settings: {} };
  const id = ok<{ id: string }>(await owner(subAccount).call('workflows.create', { name: `Recall ${key('w')}`, type: 'informational:account', from: definition }), 'making a workflow').id;
  ok(await owner(subAccount).call('workflows.publish', { id }), 'publishing it');
  return id;
}

const januaries = (n: number, workflowId: string): PauseIn[] =>
  Array.from({ length: n }, (_, i) => ({ name: `Staff day ${i + 1}`, from: `2031-01-${String(i + 1).padStart(2, '0')}T09:00:00.000Z`, to: `2031-01-${String(i + 1).padStart(2, '0')}T17:00:00.000Z`, workflowIds: [workflowId] }));
const asIn = (p: Pause): PauseIn => ({ id: p.id, name: p.name, from: p.from, to: p.to, yearly: p.yearly, timeZone: p.timeZone, workflowIds: p.workflowIds });

describe('who may set the pauses', () => {
  it('a Role with every Workflows right but manage-settings is forbidden; it still reads them', async () => {
    const wf = await liveOne();
    await setPauses([{ name: 'Christmas closing', from: '2030-12-24T17:00:00.000Z', to: '2030-12-27T08:00:00.000Z', workflowIds: [wf] }]);
    const before = await pauses();
    const spec = { rights: { workflows: ROLE_ACTIONS.filter((a) => a !== 'manage-settings'), contacts: ROLE_ACTIONS } };
    await asRole(h, 'Kim', spec, async () => {
      const kim = rest(h, 'Kim');
      expect(code(await kim.call(UPDATE, { pauses: [] })), 'Kim clearing the pauses').toBe('forbidden');
      expect(ok<{ pauses: Pause[] }>(await kim.call('workflows.scheduled-pauses.list', {}), 'Kim reading them').pauses.map((p) => p.id), 'Kim reads them').toEqual(before.map((p) => p.id));
    });
    expect(await pauses(), 'nothing changed').toEqual(before);
    await setPauses([]);
  });

  it("another Sub-account's workflow is refused at its field, and another Sub-account's pause id is not found; nothing is saved", async () => {
    const acme = await liveOne();
    const birch = await liveOne(undefined, 'Birch');
    const birchPause = (await setPauses([{ name: 'Birch inventory day', from: '2030-03-02T09:00:00.000Z', to: '2030-03-02T17:00:00.000Z', workflowIds: [birch] }], 'Birch'))[0];
    const birchBefore = await pauses('Birch');
    const foreign = await owner().call(UPDATE, { pauses: [{ name: 'Inventory', from: '2030-03-01T09:00:00.000Z', to: '2030-03-01T17:00:00.000Z', workflowIds: [acme, birch] }] });
    expect(code(foreign), "naming Birch's workflow in Acme").toBe('invalid_input');
    expect(JSON.stringify(foreign), 'the refusal names the field').toContain('pauses.0.workflowIds');
    const stolen = await owner().call(UPDATE, { pauses: [{ id: birchPause?.id, name: 'Inventory', from: '2030-03-01T09:00:00.000Z', to: '2030-03-01T17:00:00.000Z', workflowIds: [acme] }] });
    expect(code(stolen), "naming Birch's pause in Acme").toBe('invalid_input');
    expect(JSON.stringify(stolen), 'the refusal names the id').toContain('pauses.0.id');
    expect(await pauses(), 'Acme has none').toEqual([]);
    expect(await pauses('Birch'), "Birch's is untouched").toEqual(birchBefore);
    await setPauses([], 'Birch');
  });
});

describe("the set's rules", () => {
  it('15 ranges are taken and a 16th is refused', async () => {
    const wf = await liveOne();
    expect(code(await owner().call(UPDATE, { pauses: januaries(16, wf) })), '16 ranges').toBe('invalid_input');
    expect(await pauses(), 'none saved').toEqual([]);
    expect((await setPauses(januaries(15, wf))).length, '15 saved').toBe(15);
    await setPauses([]);
  });

  it('two ranges that share a moment and a workflow are refused; ranges that only touch, or name other workflows, are taken', async () => {
    const [one, two] = [await liveOne(), await liveOne()];
    const a = { name: 'Morning', from: '2030-05-01T09:00:00.000Z', to: '2030-05-01T12:00:00.000Z', workflowIds: [one] };
    const overlapping = await owner().call(UPDATE, { pauses: [a, { name: 'Late morning', from: '2030-05-01T11:59:00.000Z', to: '2030-05-01T14:00:00.000Z', workflowIds: [two, one] }] });
    expect(code(overlapping), 'overlapping ranges sharing a workflow').toBe('invalid_input');
    expect(JSON.stringify(overlapping), 'the refusal is at the second range').toContain('pauses.1.workflowIds');
    const yearlyAndOnce = await owner().call(UPDATE, {
      pauses: [
        { name: 'Christmas closing', from: '2030-12-24T17:00:00.000Z', to: '2030-12-27T08:00:00.000Z', yearly: true, timeZone: 'Europe/London', workflowIds: [one] },
        { name: 'Boxing Day 2033', from: '2033-12-26T09:00:00.000Z', to: '2033-12-26T17:00:00.000Z', workflowIds: [one] },
      ],
    });
    expect(code(yearlyAndOnce), 'a once range in a later year of a yearly one').toBe('invalid_input');
    const saved = await setPauses([a, { name: 'Afternoon', from: '2030-05-01T12:00:00.000Z', to: '2030-05-01T15:00:00.000Z', workflowIds: [one] }, { name: 'Other team', from: '2030-05-01T10:00:00.000Z', to: '2030-05-01T11:00:00.000Z', workflowIds: [two] }]);
    expect(saved.length, 'touching ranges, and an overlap naming another workflow, are taken').toBe(3);
    await setPauses([]);
  });

  it("regression: two yearly ranges on the same dates sharing a workflow overlap every year, though their first years are three apart (overlap() in tools/pauses.ts compares two yearly ranges only a year either side)", async () => {
    const wf = await liveOne();
    const out = await owner().call(UPDATE, {
      pauses: [
        { name: 'Christmas closing', from: '2030-12-24T17:00:00.000Z', to: '2030-12-27T08:00:00.000Z', yearly: true, timeZone: 'Europe/London', workflowIds: [wf] },
        { name: 'Holiday closing', from: '2033-12-24T17:00:00.000Z', to: '2033-12-27T08:00:00.000Z', yearly: true, timeZone: 'Europe/London', workflowIds: [wf] },
      ],
    });
    await setPauses([]);
    expect(code(out), 'two yearly ranges on the same dates, one workflow').toBe('invalid_input');
  });

  it("regression: an undo of a removed range brings back none that breaks the rules: no 16th, no overlap on one workflow (scheduledPauseUndoTarget.restore in tools/pauses.ts restores the row with none of the update tool's checks)", async () => {
    const wf = await liveOne();
    const fifteen = await setPauses(januaries(15, wf));
    const gone = fifteen[0] as Pause;
    await setPauses(fifteen.slice(1).map(asIn));
    const removal = await entryOf(h, UPDATE, gone.id);
    await setPauses([...fifteen.slice(1).map(asIn), { name: 'Deep clean', from: gone.from, to: gone.to, workflowIds: [wf] }]);
    const undone = await owner().call('activity-log.undo', { entryId: removal });
    const after = await pauses();
    await setPauses([]);
    const onDay = after.filter((p) => p.from === gone.from && p.workflowIds.includes(wf));
    expect({ ranges: after.length, onThatDay: onDay.length }, `at most 15 ranges, and one on that day for the workflow (${undone.ok ? 'the undo went through' : JSON.stringify(undone.error)})`).toEqual({ ranges: 15, onThatDay: 1 });
  });
});

describe('running ranges', () => {
  const hour = 3_600_000;
  const around = (now: number) => ({ from: new Date(now - hour).toISOString(), to: new Date(now + 3 * hour).toISOString() });

  it('removing a running range resumes its workflows at once; taking one workflow out of a running range resumes that one only', async () => {
    const [one, two] = [await liveOne(), await liveOne()];
    const [range] = await setPauses([{ name: 'Fire drill', ...around(h.clock.now()), workflowIds: [one, two] }]);
    expect([await statusOf(one), await statusOf(two)], 'guard: the running range paused both').toEqual(['paused', 'paused']);
    expect(range?.active, 'guard: it says it runs').toBe(true);
    await setPauses([{ ...asIn(range as Pause), workflowIds: [two] }]);
    expect([await statusOf(one), await statusOf(two)], 'the one taken out resumes, the other stays paused').toEqual(['published', 'paused']);
    expect((await pauses())[0]?.pausedWorkflowIds, 'the range holds the other').toEqual([two]);
    await setPauses([]);
    expect(await statusOf(two), 'removing the range resumes the other at once').toBe('published');
  });

  it('a workflow paused by hand before a running range starts stays paused when the range is removed', async () => {
    const [mine, theirs] = [await liveOne(), await liveOne()];
    ok(await owner().call('workflows.pause', { id: mine }), 'pausing one by hand');
    await setPauses([{ name: 'Fire drill', ...around(h.clock.now()), workflowIds: [mine, theirs] }]);
    expect((await pauses())[0]?.pausedWorkflowIds, 'guard: the range paused only the published one').toEqual([theirs]);
    await setPauses([]);
    expect([await statusOf(mine), await statusOf(theirs)], 'the one paused by hand stays paused').toEqual(['paused', 'published']);
  });

  it('regression: an undo of adding a running range resumes what it paused, as removing it does (scheduledPauseUndoTarget.restore in tools/pauses.ts deletes the range and cancels its end, and never resumes paused_ids)', async () => {
    const wf = await liveOne();
    const [range] = await setPauses([{ name: 'Fire drill', ...around(h.clock.now()), workflowIds: [wf] }]);
    expect(await statusOf(wf), 'guard: the running range paused it').toBe('paused');
    ok(await owner().call('activity-log.undo', { entryId: await entryOf(h, UPDATE, range?.id) }), 'undoing the pause added');
    await settled();
    expect(await pauses(), 'guard: the range is gone').toEqual([]);
    expect(await statusOf(wf), 'the workflow it paused goes on').toBe('published');
  });
});

describe('edges and years', () => {
  it('a range pauses from its first moment to its end: not two minutes before, still half a minute before its end, then resumed', async () => {
    const wf = await liveOne();
    const later = ok<{ id: string }>(await owner().call('workflows.create', { name: `Recall ${key('w')}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [note('Recall reminder sent')], settings: {} } }), 'a draft').id;
    await setPauses([{ name: 'Practice closed', from: '2027-01-10T09:00:00.000Z', to: '2027-01-10T17:00:00.000Z', workflowIds: [wf, later] }]);
    await passTo('2027-01-10T08:58:00Z');
    expect([await statusOf(wf), (await pauses())[0]?.active], 'two minutes before its start').toEqual(['published', false]);
    await passTo('2027-01-10T09:00:00Z');
    expect([await statusOf(wf), (await pauses())[0]?.active], 'at its start').toEqual(['paused', true]);
    await passTo('2027-01-10T16:59:30Z');
    ok(await owner().call('workflows.publish', { id: later }), 'publishing a workflow the range names half a minute before its end');
    expect([await statusOf(wf), await statusOf(later)], 'half a minute before its end both are held').toEqual(['paused', 'paused']);
    await passTo('2027-01-10T17:00:00Z');
    expect([await statusOf(wf), await statusOf(later), (await pauses())[0]?.active], 'at its end both go on').toEqual(['published', 'published', false]);
    await setPauses([]);
  });

  it('a yearly range across the March 2027 clock change moves on to the same local times in 2028', async () => {
    const wf = await liveOne();
    await setPauses([{ name: 'Spring training', from: '2027-03-27T09:00:00.000Z', to: '2027-03-29T08:00:00.000Z', yearly: true, timeZone: 'Europe/London', workflowIds: [wf] }]);
    await passTo('2027-03-27T09:00:30Z');
    expect(await statusOf(wf), 'guard: paused at its start').toBe('paused');
    await passTo('2027-03-29T08:00:30Z');
    expect(await statusOf(wf), 'resumed at its end').toBe('published');
    const [next] = await pauses();
    expect([next?.from, next?.to, next?.active], 'its next year, at the same local times').toEqual(['2028-03-27T08:00:00.000Z', '2028-03-29T08:00:00.000Z', false]);
    await setPauses([]);
  });

  it('regression: a yearly range saved after this year\'s dates pauses on its next year (plan() in tools/pauses.ts plans no events for a range already over, and only the end event moves a yearly one on)', async () => {
    const wf = await liveOne();
    await setPauses([{ name: 'Christmas closing', from: '2026-12-24T17:00:00.000Z', to: '2026-12-27T08:00:00.000Z', yearly: true, timeZone: 'Europe/London', workflowIds: [wf] }]);
    await passTo('2027-12-25T12:00:00Z');
    const status = await statusOf(wf);
    const listed = (await pauses())[0];
    await setPauses([]);
    expect({ status, from: listed?.from, active: listed?.active }, "paused over Christmas 2027, the list showing that Christmas running").toEqual({ status: 'paused', from: '2027-12-24T17:00:00.000Z', active: true });
  });

  it('yearly ranges across 29 February 2028, and on it alone, move on to 28 February 2029 at the same local times', async () => {
    const [across, leapDay] = [await liveOne(), await liveOne()];
    await setPauses([
      { name: 'Leap day audit', from: '2028-02-28T09:00:00.000Z', to: '2028-03-01T09:00:00.000Z', yearly: true, timeZone: 'Europe/London', workflowIds: [across] },
      { name: 'Leap day', from: '2028-02-29T09:00:00.000Z', to: '2028-02-29T17:00:00.000Z', yearly: true, timeZone: 'Europe/London', workflowIds: [leapDay] },
    ]);
    await passTo('2028-02-29T12:00:00Z');
    expect([await statusOf(across), await statusOf(leapDay)], 'both paused on 29 February').toEqual(['paused', 'paused']);
    await passTo('2028-03-01T09:00:30Z');
    expect([await statusOf(across), await statusOf(leapDay)], 'both resumed at their ends').toEqual(['published', 'published']);
    const next = Object.fromEntries((await pauses()).map((p) => [p.name, [p.from, p.to]]));
    expect(next, 'their next years').toEqual({
      'Leap day audit': ['2029-02-28T09:00:00.000Z', '2029-03-01T09:00:00.000Z'],
      'Leap day': ['2029-02-28T09:00:00.000Z', '2029-02-28T17:00:00.000Z'],
    });
    await setPauses([]);
  });
});
