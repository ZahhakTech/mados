// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { address, bootEmail, ok, readySender, readyToSend, rest, send, type DomainOut } from './attack-email.ts';

const ADMIN = 'Acme Admin';
const DAY = 86_400_000;
const FIRST_DAY = 50;

interface Sent {
  id: string;
  status: string;
  blockReason: string | null;
  dueAt: string | null;
}

interface WarmUp {
  day: number;
  dailyLimit: number;
  usedToday: number;
  remainingToday: number;
  schedule: { day: number; limit: number }[];
}

let h: Harness;
beforeAll(async () => {
  h = await bootEmail();
  await readyToSend(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const warmUpOf = async (domain: DomainOut): Promise<WarmUp> => {
  const read = ok<{ warmUp: WarmUp | null }>(await rest(h, ADMIN).call('email-domains.get', { id: domain.id }), `reading ${domain.domain}`);
  if (read.warmUp === null) throw new Error(`${domain.domain} is not warming up`);
  return read.warmUp;
};

async function atOnce(from: string, n: number, purpose: string): Promise<Sent[]> {
  const outcomes = await Promise.all(Array.from({ length: n }, (_, i) => send(h, { to: address(`w${i}`), from, subject: `News ${i}`, text: 'News', purpose })));
  return outcomes.map((o, i) => ok<Sent>(o, `email ${i + 1} of ${n} sent at once`));
}

const held = (emails: readonly Sent[]) => emails.filter((e) => e.status === 'held');

function plan(emails: readonly Sent[]): [number, number][] {
  const today = Math.floor(Date.now() / DAY);
  const days = new Map<number, number>();
  for (const e of held(emails)) {
    const day = Math.floor(Date.parse(e.dueAt ?? '') / DAY) - today;
    days.set(day, (days.get(day) ?? 0) + 1);
  }
  return [...days].sort(([a], [b]) => a - b);
}

describe("a warming domain's day limit outside a Campaign", () => {
  it("regression: many email.send calls at once on the domain's first day send exactly the day's limit, and the rest wait for the following days, each within its limit", async () => {
    const sender = await readySender(h);
    const before = await warmUpOf(sender.domain);
    expect([before.day, before.dailyLimit, before.usedToday], 'a domain verified today, its first day unused').toEqual([1, FIRST_DAY, 0]);
    const next = before.schedule.find((s) => s.day === 2)?.limit ?? 0;
    const extra = 10;
    const emails = await atOnce(sender.address, FIRST_DAY + next + extra, 'marketing');
    const waits = held(emails);
    expect(emails.length - waits.length, `exactly the day's ${FIRST_DAY} go today: ${JSON.stringify(emails.map((e) => e.status).reduce<Record<string, number>>((n, s) => ({ ...n, [s]: (n[s] ?? 0) + 1 }), {}))}`).toBe(FIRST_DAY);
    expect(waits.filter((e) => e.blockReason !== 'warm-up' || e.dueAt === null), 'each held email waits for warm-up, with its day').toEqual([]);
    expect(plan(emails), 'the rest are spread over the following days, each within its limit').toEqual([
      [1, next],
      [2, extra],
    ]);
    const after = await warmUpOf(sender.domain);
    expect([after.usedToday, after.remainingToday], "the day's limit is used, and not passed").toEqual([FIRST_DAY, 0]);
    const [late] = await atOnce(sender.address, 1, 'marketing');
    expect([late?.status, late?.blockReason], 'a marketing email after them waits').toEqual(['held', 'warm-up']);
  }, 5 * 60_000);

  it("regression: a transactional email is never held: sent among marketing emails past the day's limit, and once the day is used up", async () => {
    const sender = await readySender(h);
    const [marketing, receipts] = await Promise.all([atOnce(sender.address, FIRST_DAY + 20, 'marketing'), atOnce(sender.address, 20, 'informational:receipts')]);
    expect(marketing.length - held(marketing).length, `the marketing emails keep to the day's ${FIRST_DAY}`).toBe(FIRST_DAY);
    expect(receipts.filter((e) => e.status === 'held' || e.status === 'blocked' || e.dueAt !== null).map((e) => [e.status, e.blockReason, e.dueAt]), 'no receipt sent among them is held').toEqual([]);
    expect((await warmUpOf(sender.domain)).remainingToday, "the day's limit is used up").toBe(0);
    const [receipt] = await atOnce(sender.address, 1, 'informational:receipts');
    expect([receipt?.status === 'held' || receipt?.status === 'blocked', receipt?.dueAt], `a receipt after that goes at once (${receipt?.status ?? ''})`).toEqual([false, null]);
    expect((await warmUpOf(sender.domain)).usedToday, 'and receipts do not count towards the day').toBe(FIRST_DAY);
  }, 5 * 60_000);

  it("regression: a domain whose own limit is below the schedule sends that many today and plans each following day within it", async () => {
    const sender = await readySender(h);
    const cap = 5;
    ok(await rest(h, ADMIN).call('email-domains.warm-up.set', { id: sender.domain.id, dailyLimit: cap }), `a daily limit of ${cap}`);
    expect((await warmUpOf(sender.domain)).dailyLimit, 'today holds to the lower limit').toBe(cap);
    const emails = await atOnce(sender.address, 3 * cap + 2, 'marketing');
    expect(emails.length - held(emails).length, `${cap} go today`).toBe(cap);
    expect(plan(emails), `each following day takes ${cap}, though the schedule allows more`).toEqual([
      [1, cap],
      [2, cap],
      [3, 2],
    ]);
  }, 5 * 60_000);
});
