// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { In, Out } from '../contracts/shared.ts';
import * as R from '../contracts/records.ts';
import { LOGO, b64 } from '../../tests/src/images.ts';
import * as M from '../contracts/media.ts';
import { aiReservationIds, aiUsage, aiUsageUntil, charged, newSince, reservationsSince, settleUsage } from '../_support/ai-gateway.ts';
import { wallet } from '../_support/phone.ts';
import { ADMIN, S, USER, asKim, call, done, forbiddenEach, getProject, poll, refused, rest, shaped, without } from './helpers.ts';
import {
  HERO_WORDS, STUDIO_SETUP, StudioAsk, StudioRunDiscard, StudioRunGet, changedPaths, filesOf, home, modelAnswers, modelMark, pagePath, pairs, partsOf, says, type Home,
} from './studio-support.ts';

const RUNS = ['sites.studio.runs.get', 'sites.studio.runs.discard'];
const UNDO = ['activity-log.undo'];

export const uses: BindingFile['uses'] = {
  'sites.studio.runs.ac1': [...STUDIO_SETUP, ...RUNS],
  'sites.studio.runs.ac2': [...STUDIO_SETUP, ...RUNS, 'wallet.get', 'wallet.reservations.get'],
  'sites.studio.runs.ac3': [...STUDIO_SETUP, ...RUNS, 'media.files.upload'],
  'sites.studio.runs.ac4': [...STUDIO_SETUP, ...RUNS],
  'sites.studio.runs.ac5': [...STUDIO_SETUP, ...RUNS],
  'sites.studio.runs.ac6': [...STUDIO_SETUP, ...RUNS],
  'sites.studio.runs.ac7': [...STUDIO_SETUP, ...RUNS],
  'sites.studio.runs.ac8': [...STUDIO_SETUP, ...RUNS, ...UNDO],
  'sites.studio.runs.ac9': [...STUDIO_SETUP, ...RUNS, ...UNDO, 'wallet.get', 'wallet.reservations.get'],
  'sites.studio.runs.ac10': [...STUDIO_SETUP, ...RUNS, ...UNDO, 'wallet.get', 'wallet.reservations.get'],
  'sites.studio.runs.ac11': [...STUDIO_SETUP, ...RUNS, ...UNDO, 'sites.pages.update'],
  'sites.studio.runs.ac12': [...STUDIO_SETUP, ...RUNS, ...UNDO, 'sites.versions.list'],
  'sites.studio.runs.ac13': [...STUDIO_SETUP, ...RUNS, ...UNDO],
  'sites.studio.runs.ac14': [...STUDIO_SETUP, ...RUNS, ...UNDO],
  'sites.studio.runs.ac15': [...STUDIO_SETUP, ...RUNS, ...UNDO, 'sites.versions.list'],
  'sites.studio.runs.ac16': [...STUDIO_SETUP, ...RUNS, ...UNDO],
  'sites.studio.runs.ac17': [...STUDIO_SETUP, ...RUNS, ...UNDO],
  'sites.studio.runs.ac18': [...STUDIO_SETUP, ...RUNS, ...UNDO],
};

const NEW_HERO = 'Same-day plumbing in Denver';
const REQUEST = `Make the hero say '${NEW_HERO}'`;

const heroAnswer = (wait?: Promise<unknown>) => says({ reply: `The hero now says "${NEW_HERO}".`, updates: [{ target: 'n0', props: pairs({ headline: NEW_HERO }) }] }, wait);

const answeredSince = (h: Harness, mark: number) => h.fakes.ai.calls.slice(mark).filter((c) => c.result === 'answered');

async function startedAsk(h: Harness, expect: Expect, at: Home, extra: Partial<In<typeof StudioAsk>> = {}, what = 'Sam asking in the background') {
  const outcome = await call(rest(h, USER), StudioAsk, { projectId: at.site.id, pageId: at.pageId, version: at.version, request: REQUEST, background: true, ...extra });
  const asked = shaped(expect, StudioAsk, outcome, what);
  if (!asked.run) throw new Error(`${what}: the ask did not go on as a run: ${JSON.stringify(asked).slice(0, 300)}`);
  expect.equal(asked.project.version, at.version, `${what}: nothing is saved before the run works`);
  const entryId = outcome.ok ? outcome.operation?.entryId : undefined;
  if (entryId === undefined) throw new Error(`${what}: the ask left no Activity log entry`);
  return { run: asked.run, entryId };
}

async function started(h: Harness, expect: Expect, at: Home, extra: Partial<In<typeof StudioAsk>> = {}, what = 'Sam asking in the background') {
  return (await startedAsk(h, expect, at, extra, what)).run;
}

async function ended(h: Harness, expect: Expect, projectId: string, runId: string, what: string) {
  for (let i = 0; i < 60; i++) {
    const read = await done(expect, rest(h, USER), StudioRunGet, { projectId, runId }, `${what}: reading the run`);
    if (read.run.status !== 'running') return read;
    await h.clock.advance(5_000);
  }
  throw new Error(`${what}: the run is still running after 5 minutes on the clock`);
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function heldRun(h: Harness, expect: Expect, at: Home, what: string) {
  const held = gate();
  const mark = modelMark(h);
  modelAnswers(h, heroAnswer(held.wait));
  try {
    const { run, entryId } = await startedAsk(h, expect, at, {}, what);
    await poll(async () => (h.fakes.ai.calls.length > mark ? true : null), `${what}: the run's model is asked`, 60_000);
    return { run, entryId, mark, open: held.open };
  } catch (error) {
    held.open();
    throw error;
  }
}

async function statusOf(h: Harness, runId: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM sites_generations WHERE id = $1', [runId]);
  return rows[0]?.status ?? null;
}

async function openTransactions(h: Harness): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    "SELECT count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'",
  );
  return rows[0]?.n ?? -1;
}

async function heldOpen(h: Harness): Promise<number> {
  let fewest = await openTransactions(h);
  for (let look = 1; look < 8 && fewest > 0; look++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    fewest = Math.min(fewest, await openTransactions(h));
  }
  return fewest;
}

async function runCalls(h: Harness, runId: string): Promise<{ id: string; open: boolean; waived: boolean }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; turn_open: boolean; waived: boolean }>('SELECT id::text, turn_open, waived FROM ai_calls WHERE turn_id = $1 ORDER BY at, id', [`sites.studio:${runId}`]);
  return rows.map((r) => ({ id: r.id, open: r.turn_open, waived: r.waived }));
}

async function draftEntryNames(h: Harness, callId: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id::text FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE e.action = 'ai.turns.draft' AND l.record_kind = 'ai-call' AND l.record_id::text = $1`,
    [callId],
  );
  return rows.length > 0;
}

async function stepPlanned(h: Harness, runId: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query('SELECT 1 FROM engine.scheduled_event WHERE key = $1', [`sites.generation:${runId}`]);
  return rows.length > 0;
}

const undo = (h: Harness, entryId: string) => call(rest(h, USER), R.ActivityUndo, { entryId });

async function goneRun(h: Harness, expect: Expect, at: Home, runId: string, what: string): Promise<void> {
  refused(expect, await call(rest(h, USER), StudioRunGet, { projectId: at.site.id, runId }), 'not_found', `${what}: reading the run`);
  expect.equal(await statusOf(h, runId), null, `${what}: no row is left of it`);
}

async function undoneBeforeItsStep(h: Harness, expect: Expect) {
  const other = await home(h, expect);
  const at = await home(h, expect);
  await settleUsage();
  const usage = await aiUsage(h, expect);
  const blocker = await heldRun(h, expect, other, "another Site's run whose model is answering");
  let run: Awaited<ReturnType<typeof startedAsk>>['run'];
  let undone: Out<typeof R.ActivityUndo>;
  try {
    const asked = await startedAsk(h, expect, at, {}, 'Sam asking in the background');
    run = asked.run;
    expect.ok(await stepPlanned(h, run.id), "given its run's step planned and not yet started");
    undone = shaped(expect, R.ActivityUndo, await undo(h, asked.entryId), 'Sam undoing the ask from the Activity log');
  } finally {
    blocker.open();
  }
  await ended(h, expect, other.site.id, blocker.run.id, "the other Site's run");
  return { at, run, undone, usage, mark: blocker.mark };
}

async function versionsListed(h: Harness, expect: Expect, projectId: string): Promise<number[]> {
  const read = await done(expect, rest(h, USER), S.VersionsList, { projectId, limit: 100 }, 'reading the version history');
  return read.versions.map((v) => v.version);
}

async function finishedAsk(h: Harness, expect: Expect) {
  const at = await home(h, expect);
  const before = await filesOf(h, expect, at.site.id);
  modelAnswers(h, heroAnswer());
  const asked = await startedAsk(h, expect, at);
  const read = await ended(h, expect, at.site.id, asked.run.id, 'the run');
  expect.equal(read.run.status, 'done', `given the run finished (${read.run.error ?? ''})`);
  const saved = (await getProject(h, expect, at.site.id)).version;
  expect.equal(saved, at.version + 1, 'and saved its change as a version');
  const after = await filesOf(h, expect, at.site.id);
  expect.equal(changedPaths(before, after), [pagePath(at.pageId)], 'its change is on the home page');
  return { at, asked, saved, before, after };
}

async function stopWhileHeld(h: Harness, expect: Expect, at: Home, held: Awaited<ReturnType<typeof heldRun>>, what: string) {
  let stopping: ReturnType<typeof call> | null = null;
  try {
    stopping = call(rest(h, USER), StudioRunDiscard, { projectId: at.site.id, runId: held.run.id });
    await poll(async () => ((await statusOf(h, held.run.id)) === 'discarded' ? true : null), `${what}: the run is discarded`, 30_000);
  } finally {
    held.open();
  }
  expect.done(await stopping, `${what}: Sam stopping the run`);
  return ended(h, expect, at.site.id, held.run.id, what);
}

export default {
  'sites.studio.runs.ac1': async ({ h, expect }) => {
    const at = await home(h, expect);
    const before = await filesOf(h, expect, at.site.id);
    await settleUsage();
    const usage = await aiUsage(h, expect);
    const mark = modelMark(h);
    modelAnswers(h, heroAnswer());
    const run = await started(h, expect, at);
    const read = await ended(h, expect, at.site.id, run.id, 'the run');
    expect.equal(read.run.status, 'done', `the run finishes (${read.run.error ?? ''})`);
    const project = await getProject(h, expect, at.site.id);
    expect.equal(project.version, at.version + 1, 'exactly one new version is saved');
    const after = await filesOf(h, expect, at.site.id);
    expect.equal(changedPaths(before, after), [pagePath(at.pageId)], 'only the home page file changed');
    expect.equal(partsOf(after, at.pageId)[0]?.props?.['headline'], NEW_HERO, 'the hero holds the new words');
    expect.ok(!(after[pagePath(at.pageId)] ?? '').includes(HERO_WORDS), 'the old words are gone');
    expect.equal(read.result?.before, at.version, 'the run names the version it was asked on');
    const answered = answeredSince(h, mark).length;
    expect.equal(answered, 1, 'the model answered once');
    await aiUsageUntil(h, expect, (events) => charged(newSince(events, usage)).length >= answered, 'the run charged');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, answered, 'the ask is charged once, one charge for its one model answer');
  },

  'sites.studio.runs.ac2': async ({ h, expect }) => {
    const at = await home(h, expect);
    const before = await filesOf(h, expect, at.site.id);
    await settleUsage();
    const usage = await aiUsage(h, expect);
    const money = await wallet(h, expect);
    const holds = await aiReservationIds(h);
    const held = await heldRun(h, expect, at, 'a run Sam stops');
    const read = await stopWhileHeld(h, expect, at, held, 'a run Sam stops');
    expect.equal(read.run.status, 'discarded', 'the run is discarded');
    expect.equal(read.result, null, 'it came to nothing');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'no new version is saved');
    expect.equal(changedPaths(before, await filesOf(h, expect, at.site.id)), [], 'the files are as they were');
    await h.clock.advance(6 * 60_000);
    expect.equal(h.fakes.ai.calls.length - held.mark, 1, 'the model is not asked again after its answer came');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 0, 'nothing is charged');
    expect.equal(await wallet(h, expect), money, 'the Wallet is as it was');
    expect.equal((await reservationsSince(h, expect, holds)).filter((r) => r.state === 'held').map((r) => r.id), [], 'no AI hold is left held');
  },

  'sites.studio.runs.ac3': async ({ h, expect }) => {
    const at = await home(h, expect);
    const sketch = await done(expect, rest(h, ADMIN), M.MediaUpload, { name: 'hero-sketch.png', contentType: 'image/png', contentBase64: b64(LOGO) }, 'the Admin uploading a sketch of the hero');
    const mark = modelMark(h);
    modelAnswers(h, heroAnswer());
    const run = await started(h, expect, at, { request: `Build the hero from this sketch and make it say '${NEW_HERO}'`, background: false, fileIds: [sketch.id] }, 'Sam asking with the sketch');
    const read = await ended(h, expect, at.site.id, run.id, 'the run with the sketch');
    expect.equal(read.run.status, 'done', `the run finishes (${read.run.error ?? ''})`);
    const sent = answeredSince(h, mark);
    expect.ok(sent.length > 0, 'the model is asked');
    expect.equal(sent[0]?.files, 1, "the run's model is sent the picture");
    expect.ok(sent[0]?.prompt.includes('hero-sketch.png') === true, 'by its name in the media library');
  },

  'sites.studio.runs.ac6': async ({ h, expect }) => {
    const at = await home(h, expect);
    const held = await heldRun(h, expect, at, "Sam's run");
    try {
      await asKim(h, without('edit'), async (kim) => {
        forbiddenEach(expect, await call(kim, StudioRunDiscard, { projectId: at.site.id, runId: held.run.id }), "stopping Sam's run without edit in Sites");
      });
      expect.equal(await statusOf(h, held.run.id), 'running', 'the run goes on');
    } finally {
      held.open();
    }
    const read = await ended(h, expect, at.site.id, held.run.id, "Sam's run");
    expect.equal(read.run.status, 'done', `the run finishes (${read.run.error ?? ''})`);
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version + 1, 'and saves its version');
  },
  'sites.studio.runs.ac7': async ({ h, expect }) => {
    const at = await home(h, expect);
    await settleUsage();
    const usage = await aiUsage(h, expect);
    h.fakes.ai.outage('all');
    try {
      const run = await started(h, expect, at, {}, 'Sam asking while the model cannot answer');
      const read = await ended(h, expect, at.site.id, run.id, 'the run whose model cannot answer');
      expect.equal(read.run.status, 'failed', 'the run ends failed');
      expect.ok((read.run.error ?? '').length > 0, `saying why (${read.run.error ?? ''})`);
    } finally {
      h.fakes.ai.restore();
    }
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'no version is saved');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 0, 'nothing is charged');
  },

  'sites.studio.runs.ac4': async ({ h, expect }) => {
    const at = await home(h, expect);
    const held = await heldRun(h, expect, at, 'a run whose model is answering');
    let seen = -1;
    try {
      seen = await heldOpen(h);
    } finally {
      held.open();
    }
    const read = await ended(h, expect, at.site.id, held.run.id, 'the run');
    expect.equal(read.run.status, 'done', `the run finishes (${read.run.error ?? ''})`);
    expect.equal(seen, 0, "no connection waits idle in a transaction while the run's model answers");
  },

  'sites.studio.runs.ac5': async ({ h, expect }) => {
    const at = await home(h, expect);
    modelAnswers(h, heroAnswer());
    const run = await started(h, expect, at);
    const read = await ended(h, expect, at.site.id, run.id, 'the run that finishes');
    expect.equal(read.run.status, 'done', `the run finishes (${read.run.error ?? ''})`);
    const calls = await runCalls(h, run.id);
    expect.equal(calls.length, 1, `its one model call is kept under its turn, sites.studio:${run.id}`);
    expect.ok(calls.every((c) => !c.open && !c.waived), `charged with its change, none waived (${JSON.stringify(calls)})`);
    expect.ok(await draftEntryNames(h, calls[0]?.id ?? '-'), "ai.turns.draft's Activity log entry holds the call's ai-call line");
    const next = { ...at, version: at.version + 1 };
    const held = await heldRun(h, expect, next, 'a run Sam stops');
    const stopped = await stopWhileHeld(h, expect, next, held, 'a run Sam stops');
    expect.equal(stopped.run.status, 'discarded', 'the run is discarded');
    await poll(async () => {
      const rows = await runCalls(h, held.run.id);
      return rows.length > 0 && rows.every((c) => !c.open && c.waived) ? rows : null;
    }, `the stopped run's model call kept and waived, sites.studio:${held.run.id}`, 30_000).catch(() => null);
    const dropped = await runCalls(h, held.run.id);
    expect.ok(dropped.length > 0, `its model call is kept under its turn, sites.studio:${held.run.id}`);
    expect.ok(dropped.every((c) => !c.open && c.waived), `and waived, charging nothing (${JSON.stringify(dropped)})`);
  },

  'sites.studio.runs.ac8': async ({ h, expect }) => {
    const { at, run, usage, mark } = await undoneBeforeItsStep(h, expect);
    await goneRun(h, expect, at, run.id, 'the undone run');
    expect.equal(await stepPlanned(h, run.id), false, "its next step is no longer planned (no due event sites.generation:<run id>)");
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'the Site stays at its version');
    expect.equal(answeredSince(h, mark).length, 1, "the model answered the other Site's run alone");
    expect.equal(await runCalls(h, run.id), [], 'no model call is kept under its turn');
    await aiUsageUntil(h, expect, (events) => charged(newSince(events, usage)).length >= 1, "the other Site's run charged");
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 1, "nothing is charged for it: the one charge is the other Site's run");
  },

  'sites.studio.runs.ac9': async ({ h, expect }) => {
    const at = await home(h, expect);
    await settleUsage();
    const usage = await aiUsage(h, expect);
    const money = await wallet(h, expect);
    const holds = await aiReservationIds(h);
    const held = await heldRun(h, expect, at, 'a run whose model is answering');
    try {
      expect.done(await undo(h, held.entryId), 'Sam undoing the ask while its model answers');
      expect.equal(await statusOf(h, held.run.id), null, 'the run is gone at once');
    } finally {
      held.open();
    }
    await poll(async () => (answeredSince(h, held.mark).length > 0 ? true : null), "the model's answer comes", 30_000);
    await h.clock.advance(1_000);
    await goneRun(h, expect, at, held.run.id, 'the undone run, once the answer came');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'no version is saved');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 0, 'nothing is charged');
    expect.equal(await wallet(h, expect), money, 'the Wallet is as it was');
    expect.equal((await reservationsSince(h, expect, holds)).filter((r) => r.state === 'held').map((r) => r.id), [], 'no AI hold is left held');
  },

  'sites.studio.runs.ac10': async ({ h, expect }) => {
    const at = await home(h, expect);
    await settleUsage();
    const usage = await aiUsage(h, expect);
    const money = await wallet(h, expect);
    const holds = await aiReservationIds(h);
    const held = gate();
    const mark = modelMark(h);
    modelAnswers(h, says({ reply: 'plumbing '.repeat(30) }), heroAnswer(held.wait));
    let runId = '';
    try {
      const asked = await startedAsk(h, expect, at, {}, 'Sam asking in the background');
      runId = asked.run.id;
      await poll(async () => (h.fakes.ai.calls.length - mark >= 2 ? true : null), 'the run asking the model again with what did not fit', 60_000);
      const before = await runCalls(h, runId);
      expect.ok(before.length === 1 && before.every((c) => c.open && !c.waived), `given its first answer kept under its turn, open and not waived (${JSON.stringify(before)})`);
      expect.done(await undo(h, asked.entryId), 'Sam undoing the ask between its steps');
      const after = await runCalls(h, runId);
      expect.ok(after.length >= 1 && after.every((c) => !c.open && c.waived), `right after the undo every call of its turn is closed and waived (${JSON.stringify(after)})`);
    } finally {
      held.open();
    }
    await poll(async () => (answeredSince(h, mark).length >= 2 ? true : null), "the second answer comes", 30_000);
    await h.clock.advance(1_000);
    await goneRun(h, expect, at, runId, 'the undone run, once the second answer came');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'no version is saved');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), usage)).length, 0, 'nothing is charged');
    expect.equal(await wallet(h, expect), money, 'the Wallet is as it was');
    expect.equal((await reservationsSince(h, expect, holds)).filter((r) => r.state === 'held').map((r) => r.id), [], 'no AI hold is left held');
  },

  'sites.studio.runs.ac11': async ({ h, expect }) => {
    const { at, asked, saved } = await finishedAsk(h, expect);
    const resaved = await done(expect, rest(h, USER), S.PageUpdate, { projectId: at.site.id, pageId: at.pageId, name: 'Welcome' }, 'Sam saving the page again');
    const now = resaved.project.version;
    expect.equal(now, saved + 1, 'given the page saved again since, as the next version');
    const message = refused(expect, await undo(h, asked.entryId), 'invalid_input', 'Sam undoing the ask from the Activity log');
    expect.ok(new RegExp(`\\bversion ${now}\\b`).test(message), `it names the draft's version now, ${now}: ${message}`);
    expect.ok(/\bnothing (was|has been) undone\b/i.test(message), `it says nothing was undone: ${message}`);
    expect.ok(new RegExp(`\\brestore version ${at.version}\\b`, 'i').test(message) && /\bversion history\b/i.test(message), `and to restore version ${at.version}, the one before the ask, in the version history: ${message}`);
    expect.equal((await getProject(h, expect, at.site.id)).version, now, 'the draft stays at its version');
  },

  'sites.studio.runs.ac13': async ({ h, expect }) => {
    const { at, run, undone } = await undoneBeforeItsStep(h, expect);
    const message = refused(expect, await undo(h, undone.entryId), 'invalid_input', 'Sam undoing the undo');
    expect.ok(/\bask(ed)? (it )?again\b/i.test(message), `it says to ask again: ${message}`);
    await goneRun(h, expect, at, run.id, 'the run after the refused undo');
    expect.equal(await stepPlanned(h, run.id), false, 'no step is planned for it');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'the Site stays at its version');
  },

  'sites.studio.runs.ac14': async ({ h, expect }) => {
    const at = await home(h, expect);
    modelAnswers(h, says({ reply: 'plumbing '.repeat(30) }), says({ reply: 'plumbing '.repeat(30) }));
    const asked = await startedAsk(h, expect, at);
    const read = await ended(h, expect, at.site.id, asked.run.id, 'the run');
    expect.ok(read.run.status !== 'running' && (read.result?.changes.length ?? 0) === 0, `given the run ended with no change (${read.run.status}, ${read.run.error ?? ''})`);
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'and saved no version');
    const message = refused(expect, await undo(h, asked.entryId), 'invalid_input', 'Sam undoing the ask from the Activity log');
    expect.ok(/\bended without changing\b/i.test(message) && /\bnothing to undo\b/i.test(message), `it says the ask ended without changing the Site, so there is nothing to undo: ${message}`);
  },

  'sites.studio.runs.ac12': async ({ h, expect }) => {
    const { at, asked, saved, before } = await finishedAsk(h, expect);
    expect.ok((await versionsListed(h, expect, at.site.id)).includes(saved), `given version ${saved} in the version history`);
    expect.done(await undo(h, asked.entryId), 'Sam undoing the finished ask from the Activity log');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, `the draft is back at version ${at.version}, the one before the ask`);
    expect.equal(changedPaths(before, await filesOf(h, expect, at.site.id)), [], "with its files as they were before the ask, as the editor's undo leaves them");
    expect.ok(!(await versionsListed(h, expect, at.site.id)).includes(saved), `and version ${saved}, the one the run saved, no longer shows in the version history`);
  },

  'sites.studio.runs.ac15': async ({ h, expect }) => {
    const { at, asked, saved, after } = await finishedAsk(h, expect);
    const undone = shaped(expect, R.ActivityUndo, await undo(h, asked.entryId), 'Sam undoing the finished ask from the Activity log');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'given the draft back at the version before the ask');
    await settleUsage();
    const usage = await aiUsage(h, expect);
    const mark = modelMark(h);
    expect.done(await undo(h, undone.entryId), 'Sam undoing that undo');
    expect.equal((await getProject(h, expect, at.site.id)).version, saved, `version ${saved}, the one the run saved, is back`);
    expect.equal(changedPaths(after, await filesOf(h, expect, at.site.id)), [], 'with its change');
    expect.ok((await versionsListed(h, expect, at.site.id)).includes(saved), 'and shows in the version history again');
    expect.equal(modelMark(h), mark, 'the AI is asked nothing');
    await settleUsage();
    expect.equal(newSince(await aiUsage(h, expect), usage).length, 0, 'and nothing is charged');
  },

  'sites.studio.runs.ac16': async ({ h, expect }) => {
    const { at, asked, before } = await finishedAsk(h, expect);
    const undone = shaped(expect, R.ActivityUndo, await undo(h, asked.entryId), 'Sam undoing the finished ask from the Activity log');
    const redone = shaped(expect, R.ActivityUndo, await undo(h, undone.entryId), 'Sam undoing that undo');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version + 1, 'given its change brought back');
    expect.done(await undo(h, redone.entryId), 'Sam undoing bringing it back');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, `the draft is back at version ${at.version}, the one before the ask`);
    expect.equal(changedPaths(before, await filesOf(h, expect, at.site.id)), [], 'with its files as they were');
  },

  'sites.studio.runs.ac17': async ({ h, expect }) => {
    await settleUsage();
    const start = await aiUsage(h, expect);
    const { at, asked } = await finishedAsk(h, expect);
    const afterRun = await aiUsageUntil(h, expect, (events) => charged(newSince(events, start)).length > 0, 'the run charged');
    await settleUsage();
    const runCharges = charged(newSince(await aiUsage(h, expect), start));
    expect.equal(runCharges.length, 1, `given the run charged once for its answer (${afterRun.length} events)`);
    const beforeUndo = await aiUsage(h, expect);
    expect.done(await undo(h, asked.entryId), 'Sam undoing the finished ask from the Activity log');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'given the draft back at the version before the ask');
    await settleUsage();
    const now = await aiUsage(h, expect);
    expect.equal(newSince(now, beforeUndo).map((u) => `${u.item} ${u.outcome}`), [], 'AI usage shows no new charge and no refund');
    const kept = now.find((u) => u.id === runCharges[0]?.id);
    expect.equal([kept?.outcome, kept?.charge?.amountMicros], [runCharges[0]?.outcome, runCharges[0]?.charge?.amountMicros], "and the run's charge is still there, as it was");
  },

  'sites.studio.runs.ac18': async ({ h, expect }) => {
    const at = await home(h, expect);
    modelAnswers(h, says({ reply: 'Which colour should the button be?', question: { text: 'Which colour should the button be?', options: ['Blue', 'Green'] } }));
    const asked = await startedAsk(h, expect, at);
    const read = await ended(h, expect, at.site.id, asked.run.id, 'the run');
    expect.equal([read.run.status, read.result?.question?.options, read.result?.changes.length], ['done', ['Blue', 'Green'], 0], 'given the run finished asking a question back, saving nothing');
    expect.done(await undo(h, asked.entryId), 'Sam undoing the ask from the Activity log');
    await goneRun(h, expect, at, asked.run.id, 'the run after the undo');
    expect.equal((await getProject(h, expect, at.site.id)).version, at.version, 'the Site stays at its version');
  },
} satisfies Bindings;
