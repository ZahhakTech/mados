// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { OWNER, entryOf, loggedBy, ok, rest } from './attack-records.ts';
import { SLOW, built, fileTag, lessonOf, outcomeOf, overlapped, pause, progressId, progressRow, raisedBy, said, type Built, type Kit, type Member } from './attack-workflows-started.ts';

const TAG = fileTag();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MISSING = '00000000-0000-4000-8000-000000000000';

let h: Harness;
let Ms: Kit;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  Ms = await attackCheck<Kit>('workflows-started.ts', 'the portal kit', { h, expect: acceptanceExpect });
  await Ms.openPortal();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-started.${++tests}`;
});

const owner = () => rest(h, OWNER);
const course = (alias: string, outline: Parameters<typeof built>[3]) => built(h, TAG, alias, outline);

async function calm(): Promise<void> {
  await Ms.settle();
  await pause(1_000);
  await Ms.settle();
}

const start = (m: Member, lessonId: string) => m.d.call('memberships.lessons.start', { lessonId });
const update = (m: Member, lessonId: string, input: Record<string, unknown>) => m.d.call('memberships.progress.update', { lessonId, ...input });

async function act(m: Member, tool: string, input: Record<string, unknown>): Promise<{ outcome: string; entries: number; raised: string[]; data: Record<string, unknown> }> {
  let outcome = 'not called';
  let entries = -1;
  let data: Record<string, unknown> = {};
  const raised = await raisedBy(h, m.contactId, async () => {
    const logged = await loggedBy(h, tool, () => m.d.call(tool, input));
    outcome = outcomeOf(logged.outcome);
    entries = logged.entries;
    if (logged.outcome.ok) data = logged.outcome.data as Record<string, unknown>;
  });
  return { outcome, entries, raised, data };
}

async function undoEntry(entryId: string): Promise<string> {
  return outcomeOf(await owner().call('activity-log.undo', { entryId }));
}

describe('a first start raises its course, module and lesson once each', () => {
  it("opening lessons (memberships.lessons.start): the first raises the course's, its module's and its own start; another of the same module only its own; the first of another module its module's and its own; one opened again nothing, kept with no entry and the same start time", async () => {
    const c = await course('open', { A: ['L1', 'L2'], B: ['L3'] });
    const ada = await Ms.member('Ada Lovelace', [c.offerId]);
    const first = await act(ada, 'memberships.lessons.start', { lessonId: lessonOf(c, 'L1') });
    const kept = await progressRow(h, ada.contactId, lessonOf(c, 'L1'));
    const second = await act(ada, 'memberships.lessons.start', { lessonId: lessonOf(c, 'L2') });
    const other = await act(ada, 'memberships.lessons.start', { lessonId: lessonOf(c, 'L3') });
    await h.clock.advance(MINUTE);
    const again = await act(ada, 'memberships.lessons.start', { lessonId: lessonOf(c, 'L1') });
    expect({
      first: { outcome: first.outcome, entries: first.entries, raised: first.raised, answer: first.data, kept: typeof kept?.startedAt },
      second: [second.outcome, second.entries, second.raised],
      other: [other.outcome, other.entries, other.raised],
      again: { outcome: again.outcome, entries: again.entries, raised: again.raised, startedAt: again.data['startedAt'], row: (await progressRow(h, ada.contactId, lessonOf(c, 'L1')))?.startedAt },
    }).toEqual({
      first: { outcome: 'ok', entries: 1, raised: ['course open', 'module open.A', 'lesson open.A.L1'], answer: { lessonId: lessonOf(c, 'L1'), courseId: c.id, startedAt: kept?.startedAt }, kept: 'string' },
      second: ['ok', 1, ['lesson open.A.L2']],
      other: ['ok', 1, ['module open.B', 'lesson open.B.L3']],
      again: { outcome: 'ok', entries: 0, raised: [], startedAt: kept?.startedAt, row: kept?.startedAt },
    });
  }, SLOW);

  it('saving a video position on a lesson never opened starts it (memberships.progress.update), a position of 0 too; a second save raises nothing; marking one never opened not complete starts it without a completion', async () => {
    const c = await course('save', { A: ['L1', 'L2'], B: ['L3'] });
    const bob = await Ms.member('Bob', [c.offerId]);
    const position = await raisedBy(h, bob.contactId, async () => ok(await update(bob, lessonOf(c, 'L1'), { positionSeconds: 30 }), "Bob saving his place in 'L1'"));
    const startedAt = (await progressRow(h, bob.contactId, lessonOf(c, 'L1')))?.startedAt;
    await h.clock.advance(MINUTE);
    const later = await raisedBy(h, bob.contactId, async () => ok(await update(bob, lessonOf(c, 'L1'), { positionSeconds: 45 }), "Bob saving a later place in 'L1'"));
    const notDone = await raisedBy(h, bob.contactId, async () => ok(await update(bob, lessonOf(c, 'L2'), { completed: false }), "Bob marking 'L2' not complete"));
    const zero = await raisedBy(h, bob.contactId, async () => ok(await update(bob, lessonOf(c, 'L3'), { positionSeconds: 0 }), "Bob's player saving 'L3' at its start"));
    const rows = await Promise.all(['L1', 'L2', 'L3'].map((l) => progressRow(h, bob.contactId, lessonOf(c, l))));
    expect({ position, later, notDone, zero, rows: rows.map((r) => r && { started: r.startedAt !== null, completed: r.completedAt !== null, position: r.positionSeconds }), l1Kept: rows[0]?.startedAt === startedAt }).toEqual({
      position: ['course save', 'module save.A', 'lesson save.A.L1'],
      later: [],
      notDone: ['lesson save.A.L2'],
      zero: ['module save.B', 'lesson save.B.L3'],
      rows: [
        { started: true, completed: false, position: 45 },
        { started: true, completed: false, position: 0 },
        { started: true, completed: false, position: 0 },
      ],
      l1Kept: true,
    });
  }, SLOW);

  it("completing a lesson never opened raises its start first (course, module, lesson), then its completion, in one Activity log line; another module's raises its module's and its own; completing again and opening after raise nothing; a lesson opened, then completed, raises its completion alone", async () => {
    const c = await course('done', { A: ['L1', 'L2'], B: ['L3'] });
    const cy = await Ms.member('Cy', [c.offerId]);
    const complete = (lesson: string) => act(cy, 'memberships.progress.update', { lessonId: lessonOf(c, lesson), completed: true });
    let line: unknown[] = [];
    const first = await raisedBy(h, cy.contactId, async () => {
      const logged = await loggedBy(h, 'memberships.progress.update', () => update(cy, lessonOf(c, 'L1'), { completed: true }));
      ok(logged.outcome, "Cy completing 'L1'");
      line = logged.lines.filter((l) => l.kind === 'membership-progress').map((l) => ({ kind: l.kind, before: l.before, started: (l.after as Record<string, unknown> | null)?.['startedAt'] !== null, completed: (l.after as Record<string, unknown> | null)?.['completedAt'] !== null }));
    });
    const other = await complete('L3');
    await h.clock.advance(MINUTE);
    const again = await complete('L1');
    const opened = await act(cy, 'memberships.lessons.start', { lessonId: lessonOf(c, 'L1') });
    const openThenComplete = [...(await act(cy, 'memberships.lessons.start', { lessonId: lessonOf(c, 'L2') })).raised, '|', ...(await complete('L2')).raised];
    expect({ first, line, other: [other.outcome, other.raised], again: [again.outcome, again.entries, again.raised], opened: [opened.outcome, opened.entries, opened.raised], openThenComplete }).toEqual({
      first: ['course done', 'module done.A', 'lesson done.A.L1', 'completed done.A.L1'],
      line: [{ kind: 'membership-progress', before: null, started: true, completed: true }],
      other: ['ok', ['module done.B', 'lesson done.B.L3', 'completed done.B.L3']],
      again: ['ok', 0, []],
      opened: ['ok', 0, []],
      openThenComplete: ['lesson done.A.L2', '|', 'completed done.A.L2'],
    });
  }, SLOW);

  it("a watch report on a video lesson never opened starts it (memberships.videos.events); a second report raises nothing; one watched to the end that was never started raises its start, then its completion", async () => {
    const video = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(256, 7)]).toString('base64');
    const uploaded = ok<{ id: string }>(await owner().call('memberships.videos.upload', { name: `Lesson video ${TAG}`, contentType: 'video/mp4', contentBase64: video }), 'uploading the lesson video');
    await Ms.settle();
    const c = await course('watch', { A: [{ name: 'V1', videoId: uploaded.id }, { name: 'V2', videoId: uploaded.id }] });
    const end = ok<{ durationSeconds: number | null }>(await owner().call('memberships.videos.get', { id: uploaded.id }), 'reading the video').durationSeconds ?? 60;
    const cy = await Ms.member('Cy', [c.offerId]);
    const report = async (lesson: string, events: { kind: string; positionSeconds: number }[], what: string) => {
      const stream = ok<{ session: string }>(await cy.d.call('memberships.videos.stream', { lessonId: lessonOf(c, lesson) }), `Cy opening the video of '${lesson}'`);
      let answer: unknown = null;
      const raised = await raisedBy(h, cy.contactId, async () => {
        answer = ok(await cy.d.call('memberships.videos.events', { videoId: uploaded.id, session: stream.session, events }), what);
      });
      return { answer, raised };
    };
    const streamed = await raisedBy(h, cy.contactId, async () => ok(await cy.d.call('memberships.videos.stream', { lessonId: lessonOf(c, 'V1') }), "Cy asking for 'V1''s stream"));
    const watched = await report('V1', [{ kind: 'play', positionSeconds: 0 }, { kind: 'progress', positionSeconds: end / 4 }], "Cy's player reporting a quarter of 'V1'");
    const more = await report('V1', [{ kind: 'progress', positionSeconds: end / 2 }], "Cy's player reporting half of 'V1'");
    const toTheEnd = await report('V2', [{ kind: 'play', positionSeconds: 0 }, { kind: 'ended', positionSeconds: end }], "Cy's player reporting 'V2' watched to the end");
    expect({ streamed, watched, more, toTheEnd }).toEqual({
      streamed: [],
      watched: { answer: { accepted: 2, lessonCompleted: false }, raised: ['course watch', 'module watch.A', 'lesson watch.A.V1'] },
      more: { answer: { accepted: 1, lessonCompleted: false }, raised: [] },
      toTheEnd: { answer: { accepted: 2, lessonCompleted: true }, raised: ['lesson watch.A.V2', 'completed watch.A.V2'] },
    });
  }, SLOW);
});

describe('first starts at once', () => {
  it("calls held until they overlap (two opens of one lesson, a completion and an open of another in its module, an open and a position save of a lesson of another module) raise the course's start once, each module's once and each lesson's once, the course's first, and break no deadlock", async () => {
    const ada = await Ms.member('Ada Lovelace');
    const rounds: Built[] = [];
    for (let i = 1; i <= 3; i++) rounds.push(await course(`race${i}`, { A: ['L1', 'L2'], B: ['L3'] }));
    for (const c of rounds) ok(await owner().call('memberships.entitlements.grant', { offerId: c.offerId, contactIds: [ada.contactId] }), `granting Ada the Offer for '${c.name}'`);
    await calm();
    const before = await deadlocksAtStart(h);
    const seen: { outcomes: string[]; waited: number; raised: string[]; first: string | undefined }[] = [];
    for (const c of rounds) {
      let held = { outcomes: [] as string[], waited: 0 };
      const raised = await raisedBy(h, ada.contactId, async () => {
        const out = await overlapped(h, ada.contactId, [
          () => start(ada, lessonOf(c, 'L1')),
          () => start(ada, lessonOf(c, 'L1')),
          () => update(ada, lessonOf(c, 'L2'), { completed: true }),
          () => start(ada, lessonOf(c, 'L3')),
          () => update(ada, lessonOf(c, 'L3'), { positionSeconds: 5 }),
        ]);
        held = { outcomes: out.outcomes.map(outcomeOf), waited: out.waited };
      });
      seen.push({ ...held, raised: [...raised].sort(), first: raised[0] });
    }
    await calm();
    const after = await settledDeadlocks(h);
    expect({ rounds: seen, deadlocks: after - before }).toEqual({
      rounds: rounds.map((_c, i) => {
        const r = `race${i + 1}`;
        return { outcomes: ['ok', 'ok', 'ok', 'ok', 'ok'], waited: 5, raised: [`completed ${r}.A.L2`, `course ${r}`, `lesson ${r}.A.L1`, `lesson ${r}.A.L2`, `lesson ${r}.B.L3`, `module ${r}.A`, `module ${r}.B`], first: `course ${r}` };
      }),
      deadlocks: 0,
    });
  }, SLOW);
});

describe('memberships.lessons.start', () => {
  it("staff calling it are forbidden, a lesson of hers scheduled later is refused as locked, one of a course she does not hold is not found as for an id that never existed, and none raises anything; her first start answers its time and leaves one entry, and a repeat is kept: the same time, no entry, no second event", async () => {
    const c = await course('start', { A: ['L1', { name: 'L2', days: 60 }] });
    const ada = await Ms.member('Ada Lovelace', [c.offerId]);
    const bob = await Ms.member('Bob');
    const sam = outcomeOf(await rest(h, 'Sam').call('memberships.lessons.start', { lessonId: lessonOf(c, 'L1') }));
    const own = outcomeOf(await owner().call('memberships.lessons.start', { lessonId: lessonOf(c, 'L1') }));
    const viewAs = outcomeOf(await owner().call('memberships.portal.view-as', { contactId: ada.contactId }));
    const locked = await start(ada, lessonOf(c, 'L2'));
    const notHers = await start(bob, lessonOf(c, 'L1'));
    const missing = await start(bob, MISSING);
    const nothing = [...(await said(h, ada.contactId)), ...(await said(h, bob.contactId))];
    const first = await act(ada, 'memberships.lessons.start', { lessonId: lessonOf(c, 'L1') });
    await h.clock.advance(MINUTE);
    const again = await act(ada, 'memberships.lessons.start', { lessonId: lessonOf(c, 'L1') });
    const row = await progressRow(h, ada.contactId, lessonOf(c, 'L1'));
    expect({
      sam: sam.split(':')[0],
      own: own.split(':')[0],
      viewAs,
      locked: outcomeOf(locked).replace(/"[^"]*"/, '<lesson>').slice(0, 29),
      notHers: outcomeOf(notHers).split(':')[0],
      asMissing: JSON.stringify(notHers) === JSON.stringify(missing),
      nothing,
      first: { outcome: first.outcome, entries: first.entries, raised: first.raised, startedAt: first.data['startedAt'] },
      again: { outcome: again.outcome, entries: again.entries, raised: again.raised, startedAt: again.data['startedAt'] },
      row: typeof row?.startedAt,
    }).toEqual({
      sam: 'forbidden',
      own: 'forbidden',
      viewAs: 'ok',
      locked: 'forbidden: <lesson> is locked',
      notHers: 'not_found',
      asMissing: true,
      nothing: [],
      first: { outcome: 'ok', entries: 1, raised: ['course start', 'module start.A', 'lesson start.A.L1'], startedAt: row?.startedAt },
      again: { outcome: 'ok', entries: 0, raised: [], startedAt: row?.startedAt },
      row: 'string',
    });
  }, SLOW);
});

describe('a start is never taken back', () => {
  it("a position, a completion, un-completing it and the Owner's undo of that leave a lesson's start time as it was and raise no start again; a completion that started a lesson, undone, keeps its start, and opening and completing it again raise its completion alone", async () => {
    const c = await course('keep', { A: ['L1', 'L2'] });
    const cy = await Ms.member('Cy', [c.offerId]);
    const L1 = lessonOf(c, 'L1');
    const L2 = lessonOf(c, 'L2');
    const opened = await raisedBy(h, cy.contactId, async () => ok(await start(cy, L1), "Cy opening 'L1'"));
    const startedAt = (await progressRow(h, cy.contactId, L1))?.startedAt ?? null;
    const times: (string | null | undefined)[] = [];
    const raised: string[] = [];
    const step = async (what: string, act: () => Promise<string>) => {
      await h.clock.advance(MINUTE);
      raised.push(...(await raisedBy(h, cy.contactId, async () => raised.push(`${what}: ${await act()}`))));
      times.push((await progressRow(h, cy.contactId, L1))?.startedAt);
    };
    await step('position', async () => outcomeOf(await update(cy, L1, { positionSeconds: 40 })));
    await step('complete', async () => outcomeOf(await update(cy, L1, { completed: true })));
    await step('not complete', async () => outcomeOf(await update(cy, L1, { completed: false })));
    await step('undo', async () => undoEntry(await entryOf(h, 'memberships.progress.update', progressId(cy.contactId, L1))));
    const l1 = await progressRow(h, cy.contactId, L1);

    const completedUnopened = await raisedBy(h, cy.contactId, async () => ok(await update(cy, L2, { completed: true }), "Cy completing 'L2' unopened"));
    const l2Started = (await progressRow(h, cy.contactId, L2))?.startedAt ?? null;
    await h.clock.advance(MINUTE);
    const undone = await undoEntry(await entryOf(h, 'memberships.progress.update', progressId(cy.contactId, L2)));
    const l2Undone = await progressRow(h, cy.contactId, L2);
    const reopened = await act(cy, 'memberships.lessons.start', { lessonId: L2 });
    const recompleted = await raisedBy(h, cy.contactId, async () => ok(await update(cy, L2, { completed: true }), "Cy completing 'L2' again"));
    expect({
      opened,
      startedAt: startedAt !== null,
      times: times.map((t) => t === startedAt),
      raised,
      l1: { completed: l1?.completedAt !== null, position: l1?.positionSeconds },
      completedUnopened,
      undone,
      l2Undone: { kept: l2Undone?.startedAt === l2Started && l2Started !== null, completed: l2Undone?.completedAt ?? null },
      reopened: { outcome: reopened.outcome, entries: reopened.entries, raised: reopened.raised, kept: reopened.data['startedAt'] === l2Started },
      recompleted,
    }).toEqual({
      opened: ['course keep', 'module keep.A', 'lesson keep.A.L1'],
      startedAt: true,
      times: [true, true, true, true],
      raised: ['position: ok', 'complete: ok', 'completed keep.A.L1', 'not complete: ok', 'undo: ok'],
      l1: { completed: true, position: 40 },
      completedUnopened: ['lesson keep.A.L2', 'completed keep.A.L2'],
      undone: 'ok',
      l2Undone: { kept: true, completed: null },
      reopened: { outcome: 'ok', entries: 0, raised: [], kept: true },
      recompleted: ['completed keep.A.L2'],
    });
  }, SLOW);
});

describe("staff opening a lesson early is no start (memberships.lessons.unlock)", () => {
  it("a lesson scheduled later is refused to him as locked; the Owner's unlock of it, then of a module, raises nothing and leaves no start time, and his first open of each then raises its start; the Owner's unlock of a lesson he started already and the undo of that unlock keep its start time, and opening it again raises nothing", async () => {
    const c = await course('unlock', { A: ['L1', { name: 'L2', days: 60 }], B: [{ name: 'L3', days: 60 }, { name: 'L4', days: 60 }] });
    const bob = await Ms.member('Bob', [c.offerId]);
    const L1 = lessonOf(c, 'L1');
    const unlock = (id: string) => owner().call('memberships.lessons.unlock', { id, contactId: bob.contactId });
    const lockedBefore = outcomeOf(await start(bob, lessonOf(c, 'L2'))).split(':')[0];
    const one = await raisedBy(h, bob.contactId, async () => ok(await unlock(lessonOf(c, 'L2')), "the Owner opening 'L2' early for Bob"));
    const l2Unlocked = await progressRow(h, bob.contactId, lessonOf(c, 'L2'));
    const l2Opened = await raisedBy(h, bob.contactId, async () => ok(await start(bob, lessonOf(c, 'L2')), "Bob opening 'L2'"));
    await h.clock.advance(MINUTE);
    const moduleB = await raisedBy(h, bob.contactId, async () => ok(await unlock(c.modules['B'] ?? MISSING), "the Owner opening module 'B' early for Bob"));
    const bRows = await Promise.all(['L3', 'L4'].map((l) => progressRow(h, bob.contactId, lessonOf(c, l))));
    const l3Opened = await raisedBy(h, bob.contactId, async () => ok(await start(bob, lessonOf(c, 'L3')), "Bob opening 'L3'"));
    const l1Opened = await raisedBy(h, bob.contactId, async () => ok(await start(bob, L1), "Bob opening 'L1'"));
    const l1Started = (await progressRow(h, bob.contactId, L1))?.startedAt ?? null;
    await h.clock.advance(MINUTE);
    const l1Unlock = await raisedBy(h, bob.contactId, async () => ok(await unlock(L1), "the Owner opening 'L1' (started already) for Bob"));
    const l1Unlocked = await progressRow(h, bob.contactId, L1);
    await h.clock.advance(MINUTE);
    const undo = await undoEntry(await entryOf(h, 'memberships.lessons.unlock', progressId(bob.contactId, L1)));
    const l1Undone = await progressRow(h, bob.contactId, L1);
    const again = await act(bob, 'memberships.lessons.start', { lessonId: L1 });
    expect({
      lockedBefore,
      one,
      l2Unlocked: l2Unlocked && { started: l2Unlocked.startedAt, unlocked: l2Unlocked.unlockedEarlyAt !== null },
      l2Opened,
      moduleB,
      bRows: bRows.map((r) => r && { started: r.startedAt, unlocked: r.unlockedEarlyAt !== null }),
      l3Opened,
      l1Opened,
      l1Unlock,
      l1Unlocked: { kept: l1Unlocked?.startedAt === l1Started && l1Started !== null, unlocked: l1Unlocked?.unlockedEarlyAt !== null },
      undo,
      l1Undone: { kept: l1Undone?.startedAt === l1Started, unlocked: l1Undone?.unlockedEarlyAt ?? null },
      again: { outcome: again.outcome, entries: again.entries, raised: again.raised, kept: again.data['startedAt'] === l1Started },
    }).toEqual({
      lockedBefore: 'forbidden',
      one: [],
      l2Unlocked: { started: null, unlocked: true },
      l2Opened: ['course unlock', 'module unlock.A', 'lesson unlock.A.L2'],
      moduleB: [],
      bRows: [
        { started: null, unlocked: true },
        { started: null, unlocked: true },
      ],
      l3Opened: ['module unlock.B', 'lesson unlock.B.L3'],
      l1Opened: ['lesson unlock.A.L1'],
      l1Unlock: [],
      l1Unlocked: { kept: true, unlocked: true },
      undo: 'ok',
      l1Undone: { kept: true, unlocked: null },
      again: { outcome: 'ok', entries: 0, raised: [], kept: true },
    });
  }, SLOW);
});

describe('memberships migration 0018 over progress kept before starts were', () => {
  const MIGRATION = path.join(workspaceRoot(), 'packages/modules/memberships/migrations/0018_lesson_starts.sql');

  it("rows the release before wrote (no start time) get their earliest progress time when they hold a completion or a video position, raising nothing and changing no version; an unlock-only row and one with neither stay unstarted; opening a backfilled lesson then raises nothing, and opening an unstarted one raises its own start", async () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    const c = await course('old', { A: ['L1', 'L2', { name: 'L3', days: 60 }, 'L4', 'L5'], B: ['L6'] });
    const bob = await Ms.member('Bob', [c.offerId]);
    const now = h.clock.now();
    const at = (ms: number) => new Date(now - ms).toISOString();
    const old = [
      { lesson: 'L1', completedAt: at(2 * HOUR), position: 30, unlockedAt: null, updatedAt: at(HOUR) },
      { lesson: 'L2', completedAt: null, position: 15, unlockedAt: null, updatedAt: at(3 * HOUR) },
      { lesson: 'L3', completedAt: null, position: 0, unlockedAt: at(4 * HOUR), updatedAt: at(4 * HOUR) },
      { lesson: 'L4', completedAt: null, position: 0, unlockedAt: null, updatedAt: at(5 * HOUR) },
    ];
    const place = h.world.subAccount('Acme');
    const db = await h.pools.migrator.connect();
    let inTransaction: number | undefined;
    try {
      await db.query('BEGIN');
      await db.query("SET LOCAL lock_timeout = '30s'");
      await db.query('LOCK TABLE membership_progress IN ACCESS EXCLUSIVE MODE');
      const others = (await db.query<{ sub_account_id: string; account_id: string; id: string; started_at: string | null }>('SELECT sub_account_id, account_id, id, started_at::text AS started_at FROM membership_progress')).rows;
      await db.query('ALTER TABLE membership_progress DROP COLUMN started_at');
      for (const r of old) {
        const lessonId = lessonOf(c, r.lesson);
        await db.query(
          `INSERT INTO membership_progress AS p (sub_account_id, account_id, id, contact_id, lesson_id, course_id, completed_at, position_seconds, unlocked_early_at, updated_at)
           VALUES ($1, $2, $10, $3, $4, $5, $6, $7, $8, $9)`,
          [place.id, place.accountId, bob.contactId, lessonId, c.id, r.completedAt, r.position, r.unlockedAt, r.updatedAt, progressId(bob.contactId, lessonId)],
        );
      }
      await db.query(sql);
      inTransaction = Number((await db.query<{ n: string }>('SELECT count(*)::text AS n FROM outbox_events WHERE txid = pg_current_xact_id()')).rows[0]?.n ?? -1);
      await db.query(
        `UPDATE membership_progress p SET started_at = s.started_at::timestamptz
           FROM jsonb_to_recordset($1::jsonb) AS s(sub_account_id uuid, account_id uuid, id uuid, started_at text)
          WHERE p.sub_account_id = s.sub_account_id AND p.account_id = s.account_id AND p.id = s.id`,
        [JSON.stringify(others)],
      );
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
    const rows = await Promise.all(old.map((r) => progressRow(h, bob.contactId, lessonOf(c, r.lesson))));
    const raisedByMigration = await said(h, bob.contactId);
    const open = async (lesson: string) => {
      const out = await act(bob, 'memberships.lessons.start', { lessonId: lessonOf(c, lesson) });
      return { outcome: out.outcome, entries: out.entries, raised: out.raised, startedAt: out.data['startedAt'] ?? null };
    };
    const opens = { L1: await open('L1'), L2: await open('L2'), L4: await open('L4'), L3: await open('L3'), L6: await open('L6') };
    expect({
      inTransaction,
      raisedByMigration,
      rows: rows.map((r) => r && { startedAt: r.startedAt, version: r.version, updatedAt: r.updatedAt }),
      opens: { ...opens, L4: { ...opens.L4, startedAt: opens.L4.startedAt !== null }, L3: { ...opens.L3, startedAt: opens.L3.startedAt !== null }, L6: { ...opens.L6, startedAt: opens.L6.startedAt !== null } },
    }).toEqual({
      inTransaction: 0,
      raisedByMigration: [],
      rows: [
        { startedAt: at(2 * HOUR), version: '1', updatedAt: at(HOUR) },
        { startedAt: at(3 * HOUR), version: '1', updatedAt: at(3 * HOUR) },
        { startedAt: null, version: '1', updatedAt: at(4 * HOUR) },
        { startedAt: null, version: '1', updatedAt: at(5 * HOUR) },
      ],
      opens: {
        L1: { outcome: 'ok', entries: 0, raised: [], startedAt: at(2 * HOUR) },
        L2: { outcome: 'ok', entries: 0, raised: [], startedAt: at(3 * HOUR) },
        L4: { outcome: 'ok', entries: 1, raised: ['lesson old.A.L4'], startedAt: true },
        L3: { outcome: 'ok', entries: 1, raised: ['lesson old.A.L3'], startedAt: true },
        L6: { outcome: 'ok', entries: 1, raised: ['module old.B', 'lesson old.B.L6'], startedAt: true },
      },
    });
  }, SLOW);
});
