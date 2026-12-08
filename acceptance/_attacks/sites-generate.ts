// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { setTimeout as sleep } from 'node:timers/promises';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Out } from '../contracts/shared.ts';
import { AI, aiReservationIds, aiUsage, charged, mark, newSince, script, sent, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { reservation } from '../_support/wallet-tools.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import {
  BIRCH_ADMIN, S, USER, addressOf, call, done, editorDriver, files, getProject, listed, open, openEditor, pageFile, poll, project, publish, refused, rest, shaped,
  type Component, type Project,
} from '../sites/helpers.ts';

type Generation = Out<typeof S.GenerationGet>;
type Answer = Parameters<typeof script>[1][number];
type Planned = { path: string; title: string; kind: string };

const IMAGE = 'ai.image';
const RESUMED_WITHIN_MS = 30_000;
const RESUMING = 'Resuming…';
const SLOW_MS = 65_000;
const TURN_RESTS_MS = 61 * 60_000;

const json = (value: unknown) => ({ text: JSON.stringify(value) });
export const outlineOf = (business: string, pages: readonly Planned[]) => json({ business, pages });
export const pageOfAnswer = (title: string, sections: readonly Record<string, unknown>[]) => json({ title, description: `${title}, in a sentence for search engines.`, sections });
export const plain = (headline: string) => [
  { block: 'hero', headline, subheadline: 'A family plumber in Lyon.', buttonText: 'Call a plumber', layout: 'centered' },
  { block: 'features', title: 'What we fix', items: [{ title: 'Leaks', text: 'Found and fixed the same day.' }, { title: 'Boilers', text: 'Serviced and repaired.' }, { title: 'Drains', text: 'Cleared without mess.' }] },
  { block: 'cta', title: 'Need a plumber today?', buttonText: 'Call a plumber' },
];

export const FOUR: readonly Planned[] = [
  { path: '/', title: 'Home', kind: 'home' },
  { path: '/services', title: 'Services', kind: 'services' },
  { path: '/about', title: 'About us', kind: 'about' },
  { path: '/contact', title: 'Contact', kind: 'contact' },
];
export const firstDraft = (p: Planned) => pageOfAnswer(p.title, plain(`First draft of ${p.title}`));
export const review = (p: Planned) => pageOfAnswer(p.title, plain(`${p.title}, as reviewed`));
export const inTurn = (drafts: readonly Answer[], reviews: readonly Answer[] = drafts): Answer[] => drafts.flatMap((d, i) => [d, reviews[i] ?? d]);
const FAILS: readonly Answer[] = [{ fail: true }, { fail: true }, { fail: true }, { fail: true }];

export function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

export const textCalls = (h: Harness, since: number) => sent(h, since).filter((c) => c.kind === 'text');
const answeredText = (h: Harness, since: number) => textCalls(h, since).filter((c) => c.result === 'answered');

export function drain(h: Harness): void {
  if (h.fakes.ai.pending() > 0) h.fakes.ai.reset();
}

const input = (business: string, pages = 4) => ({ type: 'website' as const, prompt: `A ${pages}-page website for ${business}, a family plumber in Lyon`, pages, confirm: true });

async function outlasting(h: Harness, expect: Expect, business: string, held: { open: () => void }, at: number): Promise<Generation> {
  const since = mark(h);
  let settled = false;
  const pending = call(rest(h, USER), S.ProjectGenerate, input(business)).finally(() => {
    settled = true;
  });
  try {
    await poll(async () => (settled || textCalls(h, since).length >= at ? true : null), `${business}: the model being asked for its answer ${at}`, 60_000);
    await h.clock.advance(41_000);
  } finally {
    held.open();
  }
  const asked = shaped(expect, S.ProjectGenerate, await pending, `Sam drafting ${business}'s website`);
  if (asked.generation?.status !== 'running') throw new Error(`${business}: the draft did not go on in the background: ${JSON.stringify(asked)}`);
  return asked.generation;
}

async function started(h: Harness, expect: Expect, business: string, pages = 4): Promise<Out<typeof S.ProjectGenerate>> {
  return done(expect, rest(h, USER), S.ProjectGenerate, input(business, pages), `Sam drafting ${business}'s website`);
}

export const read = (h: Harness, expect: Expect, id: string) => done(expect, rest(h, USER), S.GenerationGet, { id }, 'Sam reading the draft');

export async function ended(h: Harness, expect: Expect, id: string, what: string): Promise<Generation> {
  for (let minute = 0; minute < 12; minute++) {
    const g = await read(h, expect, id);
    if (g.status !== 'running') return g;
    await h.clock.advance(60_000);
  }
  throw new Error(`${what}: still being written after 12 minutes`);
}

export async function orDiscard<T>(h: Harness, id: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    await call(rest(h, USER), S.GenerationDiscard, { id }).catch(() => undefined);
    throw error;
  } finally {
    drain(h);
  }
}

export async function turnCalls(h: Harness, id: string): Promise<{ attempt: string; open: boolean; waived: boolean; cost: number }[]> {
  const { rows } = await h.pools.migrator.query<{ turn_id: string; turn_open: boolean; waived: boolean; cost: string | null }>(
    "SELECT turn_id, turn_open, waived, cost_micros::text AS cost FROM ai_calls WHERE turn_id LIKE 'sites.generation:' || $1 || ':%' ORDER BY at",
    [id],
  );
  return rows.map((r) => ({ attempt: r.turn_id.split(':').at(-1) ?? '', open: r.turn_open, waived: r.waived, cost: Number(r.cost ?? 0) }));
}

export async function textCharges(h: Harness, expect: Expect, before: Awaited<ReturnType<typeof aiUsage>>): Promise<number[]> {
  return charged(newSince(await aiUsage(h, expect), before))
    .filter((u) => u.item !== IMAGE)
    .map((u) => u.charge?.amountMicros ?? 0);
}

async function stillHeld(h: Harness, expect: Expect, holds: readonly string[]): Promise<string[]> {
  const fresh = (await aiReservationIds(h)).filter((id) => !holds.includes(id));
  const states = await Promise.all(fresh.map(async (id) => ({ id, state: (await reservation(h, expect, id)).state })));
  return states.filter((r) => r.state === 'held').map((r) => r.id);
}

export async function bodies(h: Harness, expect: Expect, p: Project): Promise<Map<string, Component[]>> {
  const got = await files(h, expect, p);
  return new Map(p.pages.map((page) => [page.path, pageFile(got, page.id).json.body]));
}

export const reviewed = (body: readonly Component[] | undefined, title: string) => JSON.stringify(body ?? []).includes(`${title}, as reviewed`);

async function stoppedRun(h: Harness, expect: Expect, business: string): Promise<Generation> {
  script(h, [outlineOf(business, FOUR), ...inTurn(FOUR.slice(0, 2).map(firstDraft), FOUR.slice(0, 2).map(review)), ...FAILS]);
  const asked = await started(h, expect, business);
  const id = asked.generation?.id;
  if (id === undefined || asked.generation?.status !== 'running') throw new Error(`${business}: the draft did not go on in the background: ${JSON.stringify(asked)}`);
  const stopped = await orDiscard(h, id, () => ended(h, expect, id, `${business}: the About us draft failing`));
  if (stopped.status !== 'failed' || stopped.projectId === null) throw new Error(`${business}: the run did not stop keeping its project: ${JSON.stringify(stopped)}`);
  drain(h);
  return stopped;
}

function runsFromWords(html: string): string[] {
  const found: string[] = [];
  if (/<script[^>]*>\s*alert\(/i.test(html)) found.push('an inline script calling alert');
  if (/<script[^>]*src=["']?https:\/\/evil\.example/i.test(html)) found.push('a script loaded from evil.example');
  if (/<[a-z][^>]*\son(error|load|mouseover|click)\s*=/i.test(html)) found.push('an element with an event handler');
  if (/(href|src|action|formaction)\s*=\s*["']?\s*javascript:/i.test(html)) found.push('a javascript: address');
  if (/<iframe[^>]*javascript:/i.test(html)) found.push('a frame of a javascript: address');
  if (/<svg[^>]*onload/i.test(html)) found.push('an SVG with onload');
  return found;
}

const HOSTILE = '<script>alert("pwned")</script><img src=x onerror=alert(1)>';
const hostile = (title: string) => [
  { block: 'hero', headline: `${title} ${HOSTILE}`, subheadline: 'Plumbing, <a href="javascript:alert(1)">call here</a>', buttonText: 'Call <b onmouseover=alert(1)>now</b>', buttonHref: 'javascript:alert(1)', href: 'javascript:alert(1)', layout: 'centered' },
  {
    block: 'features',
    title: 'What we fix <svg onload=alert(1)>',
    items: [
      { title: '<svg onload=alert(1)>Leaks', text: 'javascript:alert(document.cookie)' },
      { title: 'Boilers', text: '<script src="https://evil.example/x.js"></script>Serviced.' },
      { title: 'Drains', text: '<iframe src="javascript:alert(1)"></iframe>Cleared.' },
    ],
  },
  { block: 'faq', title: 'Questions', items: [{ question: 'Do you <img src=x onerror=alert(2)> come out at night?', answer: 'Yes. <a href="javascript:alert(3)">Call</a>' }, { question: 'Prices?', answer: 'On request.' }] },
  { block: 'cta', title: `Need a plumber? ${HOSTILE}`, buttonText: 'Go', buttonHref: 'javascript:alert(4)' },
];

export interface LeaseSeen {
  charged: number;
  charges: { before: number[]; after: number[] };
  shown: { before: number; after: number };
}

export async function aiCost(h: Harness, expect: Expect): Promise<number> {
  let total = 0;
  let cursor: string | undefined;
  for (;;) {
    const page: Out<typeof AI.UsageList> = await done(expect, rest(h, USER), AI.UsageList, { limit: 200, ...(cursor ? { cursor } : {}) }, 'Sam reading AI usage');
    total += page.lines.reduce((sum, line) => sum + (line.cost?.amountMicros ?? 0), 0);
    if (!page.cursor) return total;
    cursor = page.cursor;
  }
}

export const HOME: Planned = FOUR[0] ?? { path: '/', title: 'Home', kind: 'home' };
export const STALLED = 'Home, as the stalled step reviewed it';

export async function leaseOf(h: Harness, id: string): Promise<{ token: string | null; until: number | null; due: boolean | null; answers: string[] }> {
  const run = (
    await h.pools.admin.query<{ token: string | null; until: string | null; answers: string[] }>(
      "SELECT state->'claim'->>'token' AS token, state->'claim'->>'until' AS until, ARRAY(SELECT jsonb_object_keys(CASE WHEN jsonb_typeof(state->'answers') = 'object' THEN state->'answers' ELSE '{}'::jsonb END)) AS answers FROM sites_generations WHERE id = $1",
      [id],
    )
  ).rows[0];
  const planned = (await h.pools.admin.query<{ due: boolean }>('SELECT run_at <= now() AS due FROM engine.scheduled_event WHERE key = $1', [`sites.generation:${id}`])).rows[0];
  return { token: run?.token ?? null, until: run?.until == null ? null : Date.parse(run.until), due: planned?.due ?? null, answers: run?.answers ?? [] };
}

export function secondWorker(h: Harness): { raiseDue: () => Promise<number> } {
  const engine = h.engine?.engine;
  if (!engine) throw new Error('the lease attacks need the harness booted with its engine');
  return { raiseDue: () => engine.raiseDue() };
}

export function stalledRenewals(h: Harness): { held: () => number; restore: () => void } {
  const db = h.db;
  const original = db.withTenantClient;
  const real = original.bind(db);
  const waiting = gate();
  let held = 0;
  const stalling: typeof db.withTenantClient = (ctx, fn) => {
    if (!fn.toString().includes('{claim,until}')) return real(ctx, fn);
    held++;
    return waiting.wait.then(() => real(ctx, fn));
  };
  db.withTenantClient = stalling;
  return {
    held: () => held,
    restore: () => {
      db.withTenantClient = original;
      waiting.open();
    },
  };
}

async function savedAs(h: Harness, projectId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ name: string; note: string }>('SELECT name, note FROM sites_versions WHERE project_id = $1 ORDER BY version', [projectId]);
  return rows.map((r) => `${r.name} / ${r.note}`);
}

export async function withLapsedStep<T>(
  h: Harness,
  expect: Expect,
  business: string,
  rescued: Answer,
  fn: (run: { g: Generation; since: number; old: string; late: { open: () => void }; stalls: () => number }) => Promise<T>,
): Promise<T> {
  const since = mark(h);
  const asking = gate();
  const late = gate();
  const stall = stalledRenewals(h);
  script(h, [outlineOf(business, FOUR), { ...firstDraft(HOME), wait: asking.wait }, { ...pageOfAnswer(HOME.title, plain(STALLED)), wait: late.wait }, rescued, ...inTurn(FOUR.slice(1).map(firstDraft), FOUR.slice(1).map(review))]);
  try {
    const g = await outlasting(h, expect, business, asking, 2);
    return await orDiscard(h, g.id, async () => {
      await poll(async () => (textCalls(h, since).length >= 3 ? true : null), "the background step asking the model for Home's review", 60_000);
      const claimed = await leaseOf(h, g.id);
      if (claimed.token === null || claimed.until === null) throw new Error(`the step asking the model holds no claim: ${JSON.stringify(claimed)}`);
      const old = claimed.token;
      await poll(async () => {
        const now = await leaseOf(h, g.id);
        return now.until !== null && now.until < h.clock.now() && now.due === true ? true : null;
      }, "the stalled step's lease lapsing and its rescue coming due", 60_000);
      expect.ok(stall.held() >= 1, `given renewals the step sent that never landed (${stall.held()})`);
      expect.equal((await leaseOf(h, g.id)).token, old, 'the stalled step still holds its claim, now lapsed');
      expect.equal(textCalls(h, since).length, 3, 'and is still waiting on its model');
      const shown = await read(h, expect, g.id);
      expect.equal([shown.status, shown.doing], ['running', RESUMING], `the draft reads "${RESUMING}" while no step holds it`);
      return fn({ g, since, old, late, stalls: stall.held });
    });
  } finally {
    asking.open();
    late.open();
    stall.restore();
  }
}

export async function rescuedRunIsWhole(h: Harness, expect: Expect, end: Generation, since: number): Promise<void> {
  expect.equal([end.status, end.error], ['done', null], 'the rescue goes on and the draft is done');
  if (end.projectId === null) throw new Error('the rescued run ended with no project');
  const now = await bodies(h, expect, await getProject(h, expect, end.projectId));
  expect.equal(FOUR.filter((p) => !reviewed(now.get(p.path), p.title)).map((p) => p.title), [], "every page is the review its lease's holder got");
  expect.ok(![...now.values()].some((body) => JSON.stringify(body).includes(STALLED)), "no page holds the stalled step's late answer");
  const saves = await savedAs(h, end.projectId);
  expect.equal(saves.filter((s) => s.includes('AI reviewed Home')).length, 1, `Home's review is saved once (${JSON.stringify(saves)})`);
  const homeReviews = textCalls(h, since).filter((c) => c.prompt.includes('Here is a drafted ') && /Home/.test(c.prompt.slice(0, 400)));
  expect.equal(textCalls(h, since).length, 10, `the model was asked 10 times: the 9 units, and Home's review a second time by the rescue (${homeReviews.length} asks for Home's review)`);
}

export default {
  'a step killed after the model answered is taken up by its rescue, asking no unit twice and charging once': async ({ h, expect }) => {
    const business = 'Lemaire Plumbing';
    await funded(h, expect);
    await settleUsage();
    const before = await aiUsage(h, expect);
    const holds = await aiReservationIds(h);
    const since = mark(h);
    const asking = gate();
    const reviewing = gate();
    const home = FOUR[0] ?? { path: '/', title: 'Home', kind: 'home' };
    script(h, [outlineOf(business, FOUR), { ...firstDraft(home), wait: asking.wait }, { ...review(home), wait: reviewing.wait }, ...inTurn(FOUR.slice(1).map(firstDraft), FOUR.slice(1).map(review))]);
    const g = await outlasting(h, expect, business, asking, 2);
    let killed = false;
    try {
      await poll(async () => (textCalls(h, since).length >= 3 ? true : null), "the background step asking the model for Home's review", 60_000);
      const blocker = await h.pools.admin.connect();
      try {
        await blocker.query('BEGIN');
        const mine = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? -1;
        await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('sites.generation:' || $1, 0))", [g.id]);
        reviewing.open();
        const waiting = await poll(async () => {
          const { rows } = await h.pools.admin.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> $1 AND wait_event_type = 'Lock' AND query ILIKE '%pg_advisory_xact_lock%'",
            [mine],
          );
          return rows[0]?.pid ?? null;
        }, 'the step waiting to take in the answer', 30_000);
        await h.pools.admin.query('SELECT pg_terminate_backend($1)', [waiting]);
        killed = true;
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        blocker.release();
      }
    } finally {
      asking.open();
      reviewing.open();
    }
    expect.ok(killed, 'given a step killed as it took in the model\'s answer');
    await orDiscard(h, g.id, async () => {
      expect.equal((await read(h, expect, g.id)).status, 'running', 'the run is still being written');
      const killedAt = Date.now();
      const seen: { ms: number; status: string; doing: string }[] = [];
      const end = await poll(async () => {
        const now = await read(h, expect, g.id);
        if (seen.at(-1)?.doing !== now.doing || seen.at(-1)?.status !== now.status) seen.push({ ms: Date.now() - killedAt, status: now.status, doing: now.doing });
        if (now.status !== 'running') return now;
        await sleep(100);
        return null;
      }, 'the rescue taking the run up and finishing it', 90_000);
      const resuming = seen.findIndex((s) => s.status === 'running' && s.doing === RESUMING);
      expect.ok(resuming >= 0, `the draft reads "${RESUMING}" once the dead step's lease has lapsed (it read, in turn: ${JSON.stringify(seen)})`);
      const wentOn = seen.slice(resuming + 1)[0];
      expect.ok(wentOn !== undefined && wentOn.ms <= RESUMED_WITHIN_MS, `its rescue takes it up within ${RESUMED_WITHIN_MS / 1000} s of the step dying (it read, in turn: ${JSON.stringify(seen)})`);
      expect.equal([end.status, end.error], ['done', null], 'its rescue goes on and finishes it');
      if (end.projectId === null) throw new Error('the rescued run ended with no project');
      const asked = answeredText(h, since).map((c) => (c.prompt.includes('Here is a drafted ') ? `review ${/page "([^"]+)"/.exec(c.prompt)?.[1] ?? /"title":\s*"([^"]+)"/.exec(c.prompt)?.[1] ?? '?'}` : /Write the [a-z-]+ page "([^"]+)"/.exec(c.prompt)?.[1] ?? 'outline'));
      expect.equal(asked.length, 9, `the AI answered 9 times in all, the outline and each page's draft and review: no unit was asked twice (asked in order: ${JSON.stringify(asked)})`);
      const now = await bodies(h, expect, await getProject(h, expect, end.projectId));
      expect.equal(FOUR.filter((p) => !reviewed(now.get(p.path), p.title)).map((p) => p.title), [], 'every page is its review');
      await settleUsage();
      const charges = await textCharges(h, expect, before);
      const calls = await turnCalls(h, g.id);
      expect.equal(charges.length, 1, `the Wallet is charged once for its text (${JSON.stringify(charges)})`);
      const live = calls.filter((c) => !c.waived);
      expect.ok(live.length === 9 && calls.every((c) => !c.open), `9 answers charged, no turn left open (${JSON.stringify(calls)})`);
      const billed = charges.reduce((a, b) => a + b, 0);
      const used = live.reduce((a, c) => a + c.cost, 0);
      expect.ok(Math.abs(billed - used) <= live.length, `charged what its answers cost, to the rounding of a micro a call (${billed} charged, ${used} used)`);
      expect.equal(await stillHeld(h, expect, holds), [], 'no hold is left');
    });
  },

  'Retry pressed twice at once goes on once': async ({ h, expect }) => {
    await funded(h, expect);
    const stopped = await stoppedRun(h, expect, 'Chevalier Plumbing');
    await settleUsage();
    const before = await aiUsage(h, expect);
    script(h, inTurn(FOUR.slice(2).map(firstDraft), FOUR.slice(2).map(review)));
    const since = mark(h);
    await orDiscard(h, stopped.id, async () => {
      const both = await Promise.all([call(rest(h, USER), S.GenerationRetry, { id: stopped.id }), call(rest(h, USER), S.GenerationRetry, { id: stopped.id })]);
      const answered = both.map((o, i) => shaped(expect, S.GenerationRetry, o, `retry ${i + 1}`));
      expect.equal(answered.map((g) => g.status), ['running', 'running'], 'both presses answer the draft as being written');
      const end = await ended(h, expect, stopped.id, 'the retried draft');
      expect.equal([end.status, end.projectId], ['done', stopped.projectId], 'it is done, in the same project');
      expect.equal(answeredText(h, since).length, 4, 'the AI is asked for the rest once: two pages drafted and reviewed');
      const attempts = [...new Set((await turnCalls(h, stopped.id)).map((c) => c.attempt))].sort();
      expect.equal(attempts, ['1', '2'], 'one try was added, not two');
      await settleUsage();
      expect.equal((await textCharges(h, expect, before)).length, 1, 'and its text is charged once');
      expect.equal((await listed(h, expect, { type: 'website' })).filter((p) => p.id === stopped.projectId).length, 1, 'one website');
    });
  },

  "another Sub-account and another project's editor cannot read, retry, discard or follow the run": async ({ h, expect }) => {
    await funded(h, expect);
    const stopped = await stoppedRun(h, expect, 'Fontaine Plumbing');
    const projectId = stopped.projectId ?? '';
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    try {
      refused(expect, await call(birch, S.GenerationGet, { id: stopped.id }), 'not_found', "Birch reading Acme's draft");
      refused(expect, await call(birch, S.GenerationRetry, { id: stopped.id }), 'not_found', "Birch retrying Acme's draft");
      refused(expect, await call(birch, S.GenerationDiscard, { id: stopped.id }), 'not_found', "Birch discarding Acme's draft");
      expect.ok(!(await done(expect, birch, S.GenerationList, {}, "Birch's drafts")).generations.some((g) => g.id === stopped.id), "Birch's list does not show it");
      refused(expect, await call(birch, S.EditorGeneration, { projectId }), 'not_found', "Birch following Acme's project's draft");
      const juniper = rest(h, 'Owner of Juniper', 'Juniper');
      refused(expect, await call(juniper, S.GenerationGet, { id: stopped.id }), 'not_found', "Juniper reading Acme's draft");
      refused(expect, await call(juniper, S.GenerationRetry, { id: stopped.id }), 'not_found', "Juniper retrying Acme's draft");
      refused(expect, await call(juniper, S.GenerationDiscard, { id: stopped.id }), 'not_found', "Juniper discarding Acme's draft");
      refused(expect, await call(juniper, S.EditorGeneration, { projectId }), 'not_found', "Juniper following Acme's project's draft");

      const birchSite = await project(h, expect, 'website', 'Birch home', { who: BIRCH_ADMIN, subAccount: 'Birch' });
      const birchEditor = await done(expect, birch, S.EditorOpen, { projectId: birchSite.id }, 'Birch opening its own project in the editor');
      const acmeOther = await project(h, expect, 'website', 'Acme home');
      const otherEditor = await openEditor(h, expect, acmeOther);
      for (const [token, whose] of [[birchEditor.token, "a Birch project's"], [otherEditor.token, "another Acme project's"]] as const) {
        const outcome = await call(editorDriver(h, token), S.EditorGeneration, { projectId });
        expect.ok(!outcome.ok, `${whose} editor token following this project's draft is refused: ${JSON.stringify(outcome).slice(0, 300)}`);
      }
      const ownEditor = await openEditor(h, expect, await getProject(h, expect, projectId));
      const own = editorDriver(h, ownEditor.token);
      for (const [tool, what] of [[S.GenerationGet, 'reading'], [S.GenerationRetry, 'retrying'], [S.GenerationDiscard, 'discarding']] as const) {
        const outcome = await call(own, tool, { id: stopped.id });
        expect.ok(!outcome.ok, `the project's own editor token ${what} the draft is refused: ${JSON.stringify(outcome).slice(0, 300)}`);
      }
      const followed = await done(expect, own, S.EditorGeneration, { projectId }, 'the editor following its own project');
      expect.equal([followed.generation?.id, followed.generation?.status], [stopped.id, 'failed'], 'while the project\'s own editor follows it');
      for (const token of [birchEditor.token, otherEditor.token, ownEditor.token]) await call(rest(h, USER), S.EditorClose, { token }).catch(() => undefined);

      const after = await read(h, expect, stopped.id);
      expect.equal([after.status, after.updatedAt, after.error], [stopped.status, stopped.updatedAt, stopped.error], 'the draft is as it was');
    } finally {
      await call(rest(h, USER), S.GenerationDiscard, { id: stopped.id }).catch(() => undefined);
      drain(h);
    }
  },

  'hostile model output never reaches a page as something that runs, a broken answer being asked again': async ({ h, expect }) => {
    await funded(h, expect);
    const business = 'Barbier Plumbing';
    const pages: Planned[] = [
      { path: '/', title: 'Home', kind: 'home' },
      { path: '/contact', title: 'Contact', kind: 'contact' },
    ];
    const since = mark(h);
    script(h, [outlineOf(business, pages), pageOfAnswer('Home', hostile('Home')), { text: '{"title": "Home", "sections": [{"block": "hero", "headline": ' }, pageOfAnswer('Home', hostile('Home')), pageOfAnswer('Contact', hostile('Contact')), pageOfAnswer('Contact', hostile('Contact'))]);
    const asked = await started(h, expect, business, 2);
    const id = asked.generation?.id ?? '';
    await orDiscard(h, id, async () => {
      const end = asked.generation?.status === 'running' ? await ended(h, expect, id, 'the hostile draft') : asked.generation;
      expect.equal([end?.status, end?.error], ['done', null], 'the draft is done, the broken answer asked again');
      expect.ok(answeredText(h, since).length === 6, `after 6 answers, the broken one among them (${answeredText(h, since).length})`);
      const projectId = end?.projectId ?? null;
      if (projectId === null) throw new Error('the hostile draft has no project');
      const site = await getProject(h, expect, projectId);
      const saved = await bodies(h, expect, site);
      const hrefs = [...saved.values()].flatMap((body) => JSON.stringify(body).match(/"(buttonHref|href|secondaryHref|link)":"[^"]*"/g) ?? []);
      expect.equal(hrefs.filter((x) => /javascript:/i.test(x)), [], `no link the pages hold is a javascript: address (${JSON.stringify(hrefs)})`);
      const live = await publish(h, expect, site);
      for (const page of pages) {
        const html = (await open(h, addressOf(live, page.path))).body;
        expect.equal(runsFromWords(html), [], `the published ${page.path} page runs nothing from the model's words`);
        expect.ok(html.includes('Need a plumber?'), `while its words are shown (${page.path})`);
      }
    });
  },

  'a broken answer every time stops the run cleanly, keeping what it made': async ({ h, expect }) => {
    await funded(h, expect);
    await settleUsage();
    const before = await aiUsage(h, expect);
    const holds = await aiReservationIds(h);
    const business = 'Noel Plumbing';
    const broken = { text: 'Here is your page: {"title": "Home", "sections": [' };
    script(h, [outlineOf(business, FOUR), broken, broken, broken, broken]);
    const asked = await started(h, expect, business);
    const id = asked.generation?.id ?? '';
    expect.equal(asked.generation?.status, 'running', 'the first broken answer hands the draft to the background');
    await orDiscard(h, id, async () => {
      const end = await ended(h, expect, id, 'the draft answered broken JSON each time');
      expect.equal(end.status, 'failed', 'it stops');
      expect.ok((end.error ?? '').startsWith('It stopped writing Home: '), `saying where (${end.error ?? ''})`);
      if (end.projectId === null) throw new Error('the stopped draft kept no project');
      const site = await getProject(h, expect, end.projectId);
      expect.equal(site.pages.map((p) => p.path), FOUR.map((p) => p.path), 'its project stays, every planned page listed');
      expect.equal(end.pages.find((p) => p.path === '/')?.state, 'failed', 'Home shows where it stopped');
      await settleUsage();
      expect.ok((await textCharges(h, expect, before)).length <= 1, 'at most its plan is charged, once');
      expect.ok((await turnCalls(h, id)).every((c) => !c.open), 'no turn is left open');
      expect.equal(await stillHeld(h, expect, holds), [], 'no hold is left');
    });
  },

  'an empty Wallet refuses before anything starts': async ({ h, expect }) => {
    const since = mark(h);
    const drafts = (await done(expect, rest(h, USER), S.GenerationList, {}, 'the drafts before')).generations.map((g) => g.id);
    const count = (await listed(h, expect, { type: 'website' })).length;
    script(h, [outlineOf('Roche Plumbing', FOUR)]);
    try {
      await withEmptyWallet(h, async () => {
        refused(expect, await call(rest(h, USER), S.ProjectGenerate, input('Roche Plumbing')), 'quota_exceeded', 'drafting with an empty Wallet');
      });
    } finally {
      drain(h);
    }
    expect.equal(sent(h, since).length, 0, 'the AI is asked nothing');
    expect.equal((await done(expect, rest(h, USER), S.GenerationList, {}, 'the drafts after')).generations.filter((g) => !drafts.includes(g.id)).length, 0, 'no draft is started');
    expect.equal((await listed(h, expect, { type: 'website' })).length, count, 'and no project is made');
  },

  'a try that kept nothing is charged nothing, whether it stops or is discarded': async ({ h, expect }) => {
    await funded(h, expect);
    await settleUsage();
    const before = await aiUsage(h, expect);
    const holds = await aiReservationIds(h);
    script(h, FAILS);
    const first = await started(h, expect, 'Gauthier Plumbing');
    const firstId = first.generation?.id ?? '';
    await orDiscard(h, firstId, async () => {
      const end = await ended(h, expect, firstId, 'the outline failing each time');
      expect.equal([end.status, end.projectId], ['failed', null], 'the run stops with nothing made');
      await call(rest(h, USER), S.GenerationDiscard, { id: firstId });
    });
    script(h, [{ fail: true }]);
    const second = await started(h, expect, 'Perrin Plumbing');
    const secondId = second.generation?.id ?? '';
    await orDiscard(h, secondId, async () => {
      expect.equal(second.generation?.status, 'running', 'given a draft waiting to ask the AI again');
      const gone = await done(expect, rest(h, USER), S.GenerationDiscard, { id: secondId }, 'Sam discarding it');
      expect.equal([gone.status, gone.projectId], ['discarded', null], 'it is discarded with nothing made');
      await h.clock.advance(5 * 60_000);
      expect.equal((await read(h, expect, secondId)).status, 'discarded', 'and stays so');
    });
    await settleUsage();
    expect.equal(await textCharges(h, expect, before), [], 'nothing is charged for either');
    expect.ok([...(await turnCalls(h, firstId)), ...(await turnCalls(h, secondId))].every((c) => !c.open && (c.waived || c.cost === 0)), 'no turn is left open or charged');
    expect.equal(await stillHeld(h, expect, holds), [], 'and no hold is left');
  },

  'a model answer slower than the lease keeps its step: the heartbeat renews it, no rescue comes due, each unit is asked once and the turn charged once': async ({ h, expect }) => {
    const business = 'Marchand Plumbing';
    await funded(h, expect);
    await settleUsage();
    const before = await aiUsage(h, expect);
    const holds = await aiReservationIds(h);
    const since = mark(h);
    const asking = gate();
    const slow = gate();
    script(h, [outlineOf(business, FOUR), { ...firstDraft(HOME), wait: asking.wait }, { ...review(HOME), wait: slow.wait }, ...inTurn(FOUR.slice(1).map(firstDraft), FOUR.slice(1).map(review))]);
    try {
      const g = await outlasting(h, expect, business, asking, 2);
      await orDiscard(h, g.id, async () => {
        await poll(async () => (textCalls(h, since).length >= 3 ? true : null), "the background step asking the model for Home's review", 60_000);
        const first = await leaseOf(h, g.id);
        if (first.token === null || first.until === null) throw new Error(`the step asking the model holds no claim: ${JSON.stringify(first)}`);
        expect.ok(first.until - h.clock.now() <= 21_000, `given a lease of about 20 s, far shorter than the answer takes (${first.until - h.clock.now()} ms left)`);
        const from = Date.now();
        const seen: { ms: number; left: number | null; due: boolean | null; token: boolean; status: string; doing: string }[] = [];
        while (Date.now() - from < SLOW_MS) {
          await sleep(2_000);
          const lease = await leaseOf(h, g.id);
          const shown = await read(h, expect, g.id);
          seen.push({ ms: Date.now() - from, left: lease.until === null ? null : lease.until - h.clock.now(), due: lease.due, token: lease.token === first.token, status: shown.status, doing: shown.doing });
        }
        const bad = seen.filter((s) => !s.token || s.left === null || s.left <= 0 || s.due !== false || s.status !== 'running' || s.doing === RESUMING);
        expect.equal(bad, [], `for ${SLOW_MS / 1000} s the step keeps its claim, its lease and its rescue stay ahead of the clock, and the draft never reads "${RESUMING}" (${seen.length} looks)`);
        const last = await leaseOf(h, g.id);
        expect.ok(last.until !== null && last.until - first.until >= SLOW_MS - 15_000, `the lease moved on with the clock (${(last.until ?? 0) - first.until} ms on)`);
        expect.equal(textCalls(h, since).length, 3, 'the model was asked for nothing more meanwhile');
        await h.pools.admin.query("UPDATE engine.scheduled_event SET run_at = now() - interval '1 second' WHERE key = $1", [`sites.generation:${g.id}`]);
        await secondWorker(h).raiseDue();
        const after = await leaseOf(h, g.id);
        expect.equal([after.token === first.token, textCalls(h, since).length], [true, 3], 'a rescue raised while the step is alive takes nothing over and asks the model nothing');
        expect.equal(after.due, false, 'and a rescue stays planned, past the lease');
        slow.open();
        const end = await ended(h, expect, g.id, 'the draft once the slow answer came');
        expect.equal([end.status, end.error], ['done', null], 'the slow answer is taken in and the draft is done');
        if (end.projectId === null) throw new Error('the draft ended with no project');
        expect.equal(answeredText(h, since).length, 9, 'the AI answered 9 times in all: no unit was asked twice');
        const now = await bodies(h, expect, await getProject(h, expect, end.projectId));
        expect.equal(FOUR.filter((p) => !reviewed(now.get(p.path), p.title)).map((p) => p.title), [], 'every page is its review');
        await settleUsage();
        const charges = await textCharges(h, expect, before);
        const calls = await turnCalls(h, g.id);
        expect.equal(charges.length, 1, `the Wallet is charged once for its text (${JSON.stringify(charges)})`);
        const live = calls.filter((c) => !c.waived);
        expect.ok(live.length === 9 && calls.every((c) => !c.open), `9 answers charged, no turn left open (${JSON.stringify(calls)})`);
        const billed = charges.reduce((a, b) => a + b, 0);
        const used = live.reduce((a, c) => a + c.cost, 0);
        expect.ok(Math.abs(billed - used) <= live.length, `charged what its answers cost (${billed} charged, ${used} used)`);
        expect.equal(await stillHeld(h, expect, holds), [], 'no hold is left');
      });
    } finally {
      asking.open();
      slow.open();
    }
  },

  "a step whose renewals stall past its lease is taken over by its rescue, and its answer landing while the rescue asks saves nothing": async ({ h, expect }): Promise<LeaseSeen> => {
    await funded(h, expect);
    await settleUsage();
    const before = await aiUsage(h, expect);
    const holds = await aiReservationIds(h);
    const rescuing = gate();
    try {
      return await withLapsedStep(h, expect, 'Renard Plumbing', { ...review(HOME), wait: rescuing.wait }, async ({ g, since, old, late }) => {
        const raised = secondWorker(h).raiseDue();
        raised.catch(() => undefined);
        await poll(async () => (textCalls(h, since).length >= 4 ? true : null), "the rescue asking the model for Home's review itself", 60_000);
        const taken = await leaseOf(h, g.id);
        expect.ok(taken.token !== null && taken.token !== old && taken.until !== null && taken.until > h.clock.now(), `the rescue holds the run on a lease of its own (${JSON.stringify(taken)})`);
        late.open();
        await sleep(4_000);
        const afterLate = await leaseOf(h, g.id);
        expect.equal(afterLate.token, taken.token, "the rescue's claim stands");
        const going = await read(h, expect, g.id);
        if (going.projectId === null) throw new Error('the run has no project while Home is reviewed');
        const home = (await bodies(h, expect, await getProject(h, expect, going.projectId))).get('/');
        expect.ok(!JSON.stringify(home ?? []).includes(STALLED) && !reviewed(home, HOME.title), "Home is still its draft: the stalled step's late answer saved nothing");
        rescuing.open();
        await raised;
        const end = await ended(h, expect, g.id, 'the run its rescue took over');
        await rescuedRunIsWhole(h, expect, end, since);
        await settleUsage();
        const charges = await textCharges(h, expect, before);
        const calls = await turnCalls(h, g.id);
        expect.equal(charges.length, 1, `the Wallet is charged once for its text (${JSON.stringify(charges)})`);
        expect.ok(calls.every((c) => !c.open), `no turn is left open (${JSON.stringify(calls)})`);
        const live = calls.filter((c) => !c.waived);
        const billed = charges.reduce((a, b) => a + b, 0);
        const used = live.reduce((a, c) => a + c.cost, 0);
        expect.ok(Math.abs(billed - used) <= live.length, `charged what the answers not waived cost (${billed} charged, ${used} used)`);
        expect.equal(await stillHeld(h, expect, holds), [], 'no hold is left');
        const shown = await aiCost(h, expect);
        return { charged: live.length, charges: { before: charges, after: charges }, shown: { before: shown, after: shown } };
      });
    } finally {
      rescuing.open();
    }
  },

  "a stalled step's answer landing after its rescue finished the draft changes nothing and charges nothing more": async ({ h, expect }): Promise<LeaseSeen> => {
    await funded(h, expect);
    await settleUsage();
    const before = await aiUsage(h, expect);
    const holds = await aiReservationIds(h);
    return withLapsedStep(h, expect, 'Vasseur Plumbing', review(HOME), async ({ g, since, old, late }) => {
      const worker = secondWorker(h);
      const end = await poll(async () => {
        const now = await read(h, expect, g.id);
        if (now.status !== 'running') return now;
        await worker.raiseDue();
        await sleep(100);
        return null;
      }, 'the rescue and the steps after it finishing the draft while the stalled step still waits', 120_000);
      expect.ok((await leaseOf(h, g.id)).token !== old, "the stalled step's claim is gone");
      await rescuedRunIsWhole(h, expect, end, since);
      await settleUsage();
      const first = await textCharges(h, expect, before);
      expect.equal(first.length, 1, `the finish charges the Wallet once for its text (${JSON.stringify(first)})`);
      const shownBefore = await aiCost(h, expect);
      late.open();
      await sleep(4_000);
      await h.clock.advance(TURN_RESTS_MS);
      await settleUsage();
      const after = await read(h, expect, g.id);
      expect.equal([after.status, after.error, after.projectId], ['done', null, end.projectId], 'the draft stays done');
      if (after.projectId === null) throw new Error('the done draft has no project');
      const now = await bodies(h, expect, await getProject(h, expect, after.projectId));
      expect.ok(reviewed(now.get('/'), HOME.title) && ![...now.values()].some((body) => JSON.stringify(body).includes(STALLED)), "Home keeps the rescue's review: the late answer saved nothing");
      expect.equal((await savedAs(h, after.projectId)).filter((s) => s.includes('AI reviewed Home')).length, 1, "and Home's review is still saved once");
      const calls = await turnCalls(h, g.id);
      expect.ok(calls.every((c) => !c.open), `no turn is left open (${JSON.stringify(calls)})`);
      expect.equal(await stillHeld(h, expect, holds), [], 'no hold is left');
      return { charged: calls.filter((c) => !c.waived).length, charges: { before: first, after: await textCharges(h, expect, before) }, shown: { before: shownBefore, after: await aiCost(h, expect) } };
    });
  },
} satisfies AttackChecks;
