// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Harness } from '../src/index.ts';
import { verifiedDomain, type DomainOut } from '../test/attack-email.ts';
import { bootRecords } from '../test/attack-records.ts';
import { keepStatistics, lanes, note, report, requireTestMachine, timing } from './seed.ts';

const FLOOD = 10_000;
const WIDTH = 100;
const FIRST_BATCH = 20;
const FIRST_INTERVAL_MS = 100;
const BIRCH_EVERY_MS = 200;
const QUIET = 50;
const MIN = 60_000;
const run = randomUUID().slice(0, 8);

let h: Harness;
let stopStatistics: (() => Promise<void>) | undefined;
let acme: DomainOut;
let birch: DomainOut;

interface Flood {
  seconds: number;
  firstArrivals: number;
  lastArrivalMs: number;
  birchArrivals: number[];
  held: number;
  other: Record<string, number>;
  birchQuiet: number[];
  birchDuring: number[];
}
let flood: Flood | undefined;

const retryable = (status: number) => status === 429 || status >= 500;
const accepted = (status: number) => status >= 200 && status < 300;

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  acme = await verifiedDomain(h, 'Acme', `acme-${run}.example`);
  birch = await verifiedDomain(h, 'Birch', `birch-${run}.example`);
  note(`SCALE reply domains: ${acme.replyDomain} (Acme), ${birch.replyDomain} (Birch)`);
  stopStatistics = keepStatistics(h);
}, 30 * MIN);

afterAll(async () => {
  await stopStatistics?.();
  await h?.close();
}, 10 * MIN);

async function attempt(to: string, ref: string, text: string): Promise<number> {
  return (await h.fakes.email.receive({ from: `sender-${text.replace(/\W+/g, '-')}@example.net`, to: [to], subject: `Order ${text}`, text, ref })).status;
}

async function retry(send: () => Promise<number>, status: number): Promise<number> {
  for (let tries = 0; retryable(status) && tries < 60; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    status = await send();
  }
  return status;
}

async function deliver(to: string, ref: string, text: string): Promise<number> {
  const send = () => attempt(to, ref, text);
  const t0 = performance.now();
  const first = await send();
  const ms = performance.now() - t0;
  await retry(send, first);
  return ms;
}

async function runFlood(): Promise<Flood> {
  if (flood) return flood;
  const acmeRef = `ses:${h.world.subAccount('Acme').id}`;
  const birchRef = `ses:${h.world.subAccount('Birch').id}`;
  const birchQuiet: number[] = [];
  for (let k = 0; k < QUIET; k++) birchQuiet.push(await deliver(`orders@${birch.replyDomain}`, birchRef, `Birch quiet ${run} #${k}`));

  let done = false;
  let sendingFirstAttempts = true;
  const birchArrivals: number[] = [];
  const birchDuring: number[] = [];
  const birchLoop = (async () => {
    for (let k = 0; !done; k++) {
      const started = performance.now();
      const duringArrivals = sendingFirstAttempts;
      const ms = await deliver(`orders@${birch.replyDomain}`, birchRef, `Birch during ${run} #${k}`);
      birchDuring.push(ms);
      if (duringArrivals) birchArrivals.push(ms);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, BIRCH_EVERY_MS - (performance.now() - started))));
    }
  })();
  const pending: { index: number; status: number }[] = [];
  const other: Record<string, number> = {};
  const acmeAttempt = (i: number) => attempt(`orders@${acme.replyDomain}`, acmeRef, `Flood ${run} #${i}`);
  const t0 = performance.now();
  const ingress = h.registry.get('email.events.receive')?.ingress;
  if (!ingress) throw new Error('No signed email receiver');
  const verify = ingress.verify.bind(ingress);
  const arrivals = new Set<string>();
  let lastArrivalMs = 0;
  let lastSubmissionMs = 0;
  const observed = vi.spyOn(ingress, 'verify').mockImplementation((input, request) => {
    if (input['connection'] === acmeRef && typeof input['payload'] === 'string') {
      const notice = JSON.parse(input['payload']) as { mail?: { text?: string } };
      const text = notice.mail?.text;
      if (text?.startsWith(`Flood ${run} #`) && !arrivals.has(text)) {
        arrivals.add(text);
        lastArrivalMs = performance.now() - t0;
        if (arrivals.size === FLOOD) sendingFirstAttempts = false;
      }
    }
    return verify(input, request);
  });
  try {
    const responses: Promise<void>[] = [];
    let firstError: Error | undefined;
    for (let start = 0; start < FLOOD; start += FIRST_BATCH) {
      const batchAt = performance.now();
      for (let i = start; i < Math.min(start + FIRST_BATCH, FLOOD); i++) {
        lastSubmissionMs = performance.now() - t0;
        responses.push(acmeAttempt(i).then((status) => {
          if (retryable(status)) pending.push({ index: i, status });
          else if (!accepted(status)) other[status] = (other[status] ?? 0) + 1;
        }).catch((error: unknown) => { firstError ??= error instanceof Error ? error : new Error(String(error)); }));
      }
      if (start + FIRST_BATCH < FLOOD) {
        const remaining = FIRST_INTERVAL_MS - (performance.now() - batchAt);
        if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      }
    }
    await Promise.all(responses);
    if (firstError !== undefined) throw firstError;
  } finally {
    observed.mockRestore();
    sendingFirstAttempts = false;
  }
  const firstResponsesMs = performance.now() - t0;
  await lanes(pending.length, WIDTH, async (i) => {
    const mail = pending[i];
    if (!mail) throw new Error(`Missing held email ${i}`);
    const status = await retry(() => acmeAttempt(mail.index), mail.status);
    if (!accepted(status)) other[status] = (other[status] ?? 0) + 1;
  });
  const seconds = Math.round((performance.now() - t0) / 100) / 10;
  done = true;
  await birchLoop;
  flood = { seconds, firstArrivals: arrivals.size, lastArrivalMs, held: pending.length, other, birchQuiet, birchDuring, birchArrivals };
  note(`SCALE inbound flood: all ${FLOOD} first attempts issued in ${(lastSubmissionMs / 1_000).toFixed(1)} s; signed receiver saw ${arrivals.size} in ${(lastArrivalMs / 1_000).toFixed(1)} s and answered them in ${(firstResponsesMs / 1_000).toFixed(1)} s; ${pending.length} held; ${seconds} s including redelivery, other refusals ${JSON.stringify(other)}`);
  return flood;
}

async function heard(subAccount: string, prefix: string): Promise<Map<string, number>> {
  const { rows } = await h.pools.admin.query<{ text: string; n: number }>(
    `SELECT data->>'text' AS text, count(*)::int AS n FROM outbox_events
      WHERE kind = 'business' AND event_type = 'email.received' AND sub_account_id = $1 AND data->>'text' LIKE $2 GROUP BY 1`,
    [h.world.subAccount(subAccount).id, `${prefix}%`],
  );
  return new Map(rows.map((r) => [r.text, r.n]));
}

describe('10,000 emails reach reply.acme within a minute', { timeout: 60 * MIN }, () => {
  it('email.reply-domain.ac5: 10,000 distinct first attempts reach the signed receiver within a minute', async () => {
    const f = await runFlood();
    expect(f.firstArrivals).toBe(FLOOD);
    expect(f.lastArrivalMs).toBeLessThanOrEqual(MIN);
  });

  it("regression: email.reply-domain.ac5: Acme's limit holds the excess", async () => {
    const f = await runFlood();
    expect(f.held, `retryable refusals among ${FLOOD} emails in ${f.seconds} s`).toBeGreaterThan(0);
  });

  it("regression: email.reply-domain.ac5: Birch's inbound email is not slowed during Acme's flood", async () => {
    const f = await runFlood();
    const quiet = timing(f.birchQuiet);
    const during = timing(f.birchDuring);
    const limit = Math.max(2 * quiet.p95, quiet.p95 + 100);
    report("Birch's inbound email, quiet", quiet, limit);
    const arrivals = timing(f.birchArrivals);
    expect(f.birchArrivals.length).toBeGreaterThan(0);
    expect(arrivals.p95, report("Birch's inbound email during the first 10,000 arrivals", arrivals, limit)).toBeLessThanOrEqual(limit);
    expect(during.p95, report("Birch's inbound email during Acme's flood", during, limit)).toBeLessThanOrEqual(limit);
  });

  it('email.reply-domain.ac5: nothing is lost: every email, sent again while held, is heard exactly once', async () => {
    const f = await runFlood();
    expect(f.other, 'no email is refused for good').toEqual({});
    const flooded = await heard('Acme', `Flood ${run} #`);
    let missing = 0;
    let twice = 0;
    for (let k = 0; k < FLOOD; k++) {
      const n = flooded.get(`Flood ${run} #${k}`) ?? 0;
      if (n === 0) missing++;
      if (n > 1) twice++;
    }
    const birchHeard = await heard('Birch', `Birch during ${run} #`);
    const birchMissing = f.birchDuring.filter((_, k) => (birchHeard.get(`Birch during ${run} #${k}`) ?? 0) !== 1).length;
    note(`SCALE inbound flood heard: ${flooded.size} of ${FLOOD} in Acme (${missing} missing, ${twice} twice); Birch ${birchHeard.size} of ${f.birchDuring.length}`);
    expect({ missing, twice, birchMissing }).toEqual({ missing: 0, twice: 0, birchMissing: 0 });
  });
});
