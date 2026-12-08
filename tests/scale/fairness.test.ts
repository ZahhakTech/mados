// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { ACME_MAIN, readyToText } from '../test/attack-bulk-send.ts';
import { bootRecords } from '../test/attack-records.ts';
import { lanes, note, ok, report, requireTestMachine, rest, timing } from './seed.ts';

const MIN = 60_000;
const BIRCH_NUMBER = '+12025550177';
const BIRCH_TEXTS = 1_000;
const THROTTLED = 300;
const ACME_TEXTS = 20;
const LOOPERS = 500;
const WAVES = 10;
const WAVE_GAP_MS = 3_000;
const ROUNDS = 1_000;
const ACME_DUE = 50;
const run = randomUUID().slice(0, 6);
let made = 0;
const key = (prefix: string) => `${prefix}${run}${++made}`;

let h: Harness;

async function startHarness(ownLimit = false): Promise<void> {
  requireTestMachine();
  h = await bootRecords({ engine: true, ...(ownLimit ? { dispatch: { rates: { sms: 8 } } } : {}), wallet: { limits: { topUpDaily: 100_000_000_000n } } });
  await readyToText(h, 5_000_000_000);
  await readyToText(h, 0, { subAccount: 'Birch', admin: 'Birch Admin', number: BIRCH_NUMBER, legalName: 'Birch LLC', topUp: false });
}

const admin = (subAccount: string): Driver => rest(h, `${subAccount} Admin`, subAccount);

async function live(subAccount: string, steps: Record<string, unknown>[]): Promise<string> {
  const linked = steps.map((step, i) => ('next' in step ? step : { ...step, next: steps[i + 1]?.['id'] ?? null }));
  const d = admin(subAccount);
  const name = `Fairness ${key('w')}`;
  const wf = ok<{ id: string }>(await d.call('workflows.create', { name, type: 'marketing', from: { format: 1, triggers: [], steps: linked, settings: {} } }), `making ${name}`);
  ok(await d.call('workflows.publish', { id: wf.id }), `publishing ${name}`);
  return wf.id;
}

async function contacts(subAccount: string, n: number, area: string): Promise<{ id: string; phone: string }[]> {
  const out: { id: string; phone: string }[] = [];
  const base = 1_000_000 + Math.floor(Math.random() * 7_000_000);
  await lanes(n, 16, async (i) => {
    const phone = `+1${area}${String(base + i).padStart(7, '0')}`;
    const made = ok<{ id: string }>(await admin(subAccount).call('contacts.create', { firstName: `Fair ${i}`, phone }), `adding Contact ${i} in ${subAccount}`);
    out[i] = { id: made.id, phone };
  });
  return out;
}

async function enrol(subAccount: string, workflowId: string, ids: readonly string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 50) ok(await admin(subAccount).call('workflows.enrol', { workflowId, recordIds: ids.slice(i, i + 50) }), `enrolling in ${subAccount}`);
}

async function until(done: () => boolean | Promise<boolean>, capMs: number, what: string, advanceClock = true): Promise<void> {
  const started = performance.now();
  for (let k = 1; !(await done()); k++) {
    if (performance.now() - started > capMs) throw new Error(`${what}: not done after ${Math.round(capMs / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (advanceClock && k % 120 === 0) await h.clock.advance(1_000);
  }
}

function takenAt(mark: number, phones: readonly string[]): Map<string, number> {
  const wanted = new Set(phones);
  const out = new Map<string, number>();
  for (const m of h.fakes.sms.sent.slice(mark)) if (wanted.has(m.to) && !out.has(m.to)) out.set(m.to, Date.parse(m.at));
  return out;
}

describe.each(['platform', 'carrier'] as const)('Birch throttled by the %s (workflows.engine.fairness.ac3)', { timeout: 60 * MIN }, (limit) => {
  const ownLimit = limit === 'platform';
  let birchDeferrals = 0;
  let birch: { id: string; phone: string }[] = [];
  let order: string[] = [];
  let counts = new Map<string, number>();
  let quiet: number[] = [];
  let during: number[] = [];

  afterAll(async () => { await h?.close(); }, 10 * MIN);
  beforeAll(async () => {
    await startHarness(ownLimit);
    const sms = (body: string) => ({ id: key('sms'), kind: 'send', channel: 'sms', body });
    const acmeFlow = await live('Acme', [sms('Your table is ready')]);
    const birchFlow = await live('Birch', [sms('Our spring sale starts today')]);
    const acmeQuiet = await contacts('Acme', ACME_TEXTS, '470');
    const acmeDuring = await contacts('Acme', ACME_TEXTS, '678');
    birch = await contacts('Birch', BIRCH_TEXTS, '762');

    let mark = h.fakes.sms.sent.length;
    let t0 = Date.now();
    await enrol('Acme', acmeFlow, acmeQuiet.map((c) => c.id));
    await until(() => takenAt(mark, acmeQuiet.map((c) => c.phone)).size === ACME_TEXTS, 5 * MIN, "Acme's quiet texts", !ownLimit);
    quiet = [...takenAt(mark, acmeQuiet.map((c) => c.phone)).values()].map((at) => at - t0);

    if (!ownLimit) h.fakes.sms.throttle(BIRCH_NUMBER, THROTTLED);
    const afterQuiet = h.dispatch?.dispatcher.stats.throttled ?? 0;
    const birchMark = h.fakes.sms.sent.length;
    const wave = BIRCH_TEXTS / WAVES;
    for (let k = 0; k < WAVES; k++) {
      if (k > 0) await new Promise((resolve) => setTimeout(resolve, WAVE_GAP_MS));
      await enrol('Birch', birchFlow, birch.slice(k * wave, (k + 1) * wave).map((c) => c.id));
      if (k === WAVES / 2 - 1) {
        birchDeferrals = (h.dispatch?.dispatcher.stats.throttled ?? 0) - afterQuiet;
        mark = h.fakes.sms.sent.length;
        t0 = Date.now();
        await enrol('Acme', acmeFlow, acmeDuring.map((c) => c.id));
      }
    }
    await until(() => takenAt(mark, acmeDuring.map((c) => c.phone)).size === ACME_TEXTS, 10 * MIN, "Acme's texts during Birch's backlog", !ownLimit);
    during = [...takenAt(mark, acmeDuring.map((c) => c.phone)).values()].map((at) => at - t0);

    const phones = new Set(birch.map((c) => c.phone));
    const birchTaken = () => h.fakes.sms.sent.slice(birchMark).filter((m) => phones.has(m.to));
    for (let k = 0; !ownLimit && k < 20 && new Set(birchTaken().map((m) => m.to)).size < BIRCH_TEXTS; k++) {
      await h.clock.advance(2 * MIN);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    await until(() => new Set(birchTaken().map((m) => m.to)).size === BIRCH_TEXTS, 10 * MIN, "Birch's texts", !ownLimit);
    order = birchTaken().map((m) => m.to);
    counts = new Map();
    for (const to of order) counts.set(to, (counts.get(to) ?? 0) + 1);
    note(`SCALE fairness ac3 ${limit}: Birch-only dispatcher deferrals ${birchDeferrals}; Birch ${new Set(order).size} of ${BIRCH_TEXTS} phones texted, ${order.length} texts; carrier throttles: Birch ${h.fakes.sms.throttledCount(BIRCH_NUMBER)}, Acme ${h.fakes.sms.throttledCount(ACME_MAIN)}`);
  }, 60 * MIN);

  it('observes the configured limit on the Birch sending number', () => {
    if (ownLimit) expect(birchDeferrals, 'native deferrals before Acme joins the backlog').toBeGreaterThan(0);
    expect({
      birch: h.fakes.sms.throttledCount(BIRCH_NUMBER),
      acme: h.fakes.sms.throttledCount(ACME_MAIN),
    }).toEqual({ birch: ownLimit ? 0 : THROTTLED, acme: 0 });
  });

  it('none of Birch\'s texts is dropped: each of the 1,000 phones gets exactly one', () => {
    const missing = birch.filter((c) => (counts.get(c.phone) ?? 0) === 0).length;
    const twice = birch.filter((c) => (counts.get(c.phone) ?? 0) > 1).length;
    expect({ missing, twice }).toEqual({ missing: 0, twice: 0 });
  });

  if (ownLimit) it("Birch's texts wait and go in order: none of the first wave reaches the carrier after one of the last", () => {
    const wave = BIRCH_TEXTS / WAVES;
    const first = new Set(birch.slice(0, wave).map((c) => c.phone));
    const last = new Set(birch.slice(BIRCH_TEXTS - wave).map((c) => c.phone));
    const taken = [...new Set(order)];
    const lastStarts = taken.findIndex((to) => last.has(to));
    const late = taken.slice(Math.max(0, lastStarts)).filter((to) => first.has(to)).length;
    expect(late, `texts of the first wave taken after the last wave's first (at ${lastStarts} of ${taken.length})`).toBe(0);
  });

  it("Acme's texts are not slowed by Birch's backlog", () => {
    const q = timing(quiet);
    const d = timing(during);
    const limit = Math.max(2 * q.p95, q.p95 + 1_000);
    report("Acme's texts reaching the carrier, quiet", q, limit);
    expect(d.p95, report("Acme's texts reaching the carrier during Birch's backlog", d, limit)).toBeLessThanOrEqual(limit);
  });
});

describe("A Birch workflow looping as fast as it can (workflows.engine.fairness.ac4)", { timeout: 60 * MIN }, () => {
  let acmeDelays: number[] = [];
  let share = { birch: 0, acme: 0 };

  afterAll(async () => { await h?.close(); }, 10 * MIN);
  beforeAll(async () => {
    await startHarness();
    const loopId = key('loop');
    const body = key('fmt');
    const birchFlow = await live('Birch', [
      { id: loopId, kind: 'loop', times: ROUNDS, body, next: null },
      { id: body, kind: 'formatter', op: 'text.upper', inputs: ['{{record.firstName}}'], output: 'upper', next: null },
    ]);
    const acmeFlow = await live('Acme', [{ id: key('fmt'), kind: 'formatter', op: 'text.upper', inputs: ['{{record.firstName}}'], output: 'upper' }]);
    const loopers = await contacts('Birch', LOOPERS, '912');
    const due = await contacts('Acme', ACME_DUE, '404');
    const acme = h.world.subAccount('Acme').id;
    const birch = h.world.subAccount('Birch').id;

    const t0 = Date.now();
    await enrol('Birch', birchFlow, loopers.map((c) => c.id));
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    const acmeAt = new Date();
    await enrol('Acme', acmeFlow, due.map((c) => c.id));
    const finished = async (sub: string, since: Date, workflowSteps: number) =>
      ((await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM engine.history WHERE sub_account_id = $1 AND finished_at >= $2', [sub, since])).rows[0]?.n ?? 0) >= workflowSteps;
    await until(() => finished(acme, acmeAt, ACME_DUE), 10 * MIN, "Acme's steps");
    const { rows } = await h.pools.admin.query<{ d: number; claimed: Date; due: Date }>(
      'SELECT extract(epoch FROM claimed_at - due_at)::float8 * 1000 AS d, claimed_at AS claimed, due_at AS due FROM engine.history WHERE sub_account_id = $1 AND finished_at >= $2',
      [acme, acmeAt],
    );
    acmeDelays = rows.map((r) => r.d);
    const from = new Date(Math.min(...rows.map((r) => r.due.getTime())));
    const to = new Date(Math.max(...rows.map((r) => r.claimed.getTime())));
    const claims = await h.pools.admin.query<{ sub: string; n: number }>(
      'SELECT sub_account_id::text AS sub, count(*)::int AS n FROM engine.history WHERE claimed_at >= $1 AND claimed_at <= $2 AND sub_account_id = ANY($3::uuid[]) GROUP BY 1',
      [from, to, [acme, birch]],
    );
    share = { birch: claims.rows.find((r) => r.sub === birch)?.n ?? 0, acme: claims.rows.find((r) => r.sub === acme)?.n ?? 0 };
    const birchDone = (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM engine.history WHERE sub_account_id = $1 AND finished_at >= $2', [birch, new Date(t0)])).rows[0]?.n ?? 0;
    note(`SCALE fairness ac4: while Acme waited (${to.getTime() - from.getTime()} ms) Birch was given ${share.birch} steps and Acme ${share.acme}; Birch has done ${birchDone} of ${LOOPERS * ROUNDS * 2} steps`);
  }, 60 * MIN);

  it("Acme's Enrollments run on time: claimed within a second of coming due at p95, and within a minute at most", () => {
    const t = timing(acmeDelays);
    report("Acme's steps, claimed after coming due, during Birch's loop", t, 1_000);
    expect(acmeDelays.length).toBe(ACME_DUE);
    expect({ p95: t.p95 <= 1_000, max: t.max <= 60_000 }, `p95 ${t.p95} ms, max ${t.max} ms`).toEqual({ p95: true, max: true });
  });

  it("Birch's loop is held to its share: no more steps than Acme's while Acme's waited, give or take two claims", () => {
    expect(share.birch, `Birch ${share.birch}, Acme ${share.acme}`).toBeLessThanOrEqual(share.acme + 100);
  });
});

