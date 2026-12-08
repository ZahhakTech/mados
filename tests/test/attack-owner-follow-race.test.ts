// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import type { PipelineOut } from './attack-opportunities.ts';
import { bootRecords, OWNER, rest } from './attack-records.ts';
import { ALL_SYNC, DEFAULTS, IN_STEP, cast, customer, deal, held, linesOf, opening, pipeline, setOwners, type Family, type Owners } from './attack-owner-follow.ts';

let h: Harness;
let p: PipelineOut;
beforeAll(async () => {
  h = await bootRecords();
  p = await pipeline(h, ['New', 'Quoted', 'Signed']);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
afterEach(async () => {
  await setOwners(h, DEFAULTS);
});

const ROUNDS = 12;
const RACE_MS = 6 * 60_000;
const AT_ONCE = 8;

async function families(n: number, ownerId: string): Promise<Family[]> {
  await setOwners(h, DEFAULTS);
  const out: Family[] = [];
  for (let i = 0; i < n; i += AT_ONCE) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(AT_ONCE, n - i) }, async () => {
        const c = await customer(h, ownerId);
        const o = (await opening(h, p, c, ownerId)).id;
        const w = (await opening(h, p, c, ownerId, { status: 'won' })).id;
        return { c, o, w };
      }),
    );
    out.push(...batch);
  }
  return out;
}

interface Sent {
  outcome: Outcome;
  gaveWay: number;
}

async function land(d: Driver, tool: string, input: unknown): Promise<Sent> {
  const operationId = `race-${newId()}`;
  let gaveWay = 0;
  for (;;) {
    const outcome = await d.call(tool, input, { operationId });
    if (outcome.ok || outcome.error.code !== 'operation_in_progress' || gaveWay >= 30) return { outcome, gaveWay };
    gaveWay++;
    await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 40));
  }
}

interface Round {
  round: number;
  codes: string[];
  gaveWay: number;
  inStep: boolean;
  versions: string;
  lastWins: string;
  wonFollowers?: string;
}

async function round(i: number, f: Family, s: Owners, toOpp: string, toContact: string, contactFirst: boolean): Promise<Round> {
  const before = { c: (await held(h, f.c)).version, o: (await held(h, f.o)).version, w: (await held(h, f.w)).version };
  const opp = () => land(i % 3 === 0 ? h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp') : rest(h), 'opportunities.owner.set', { recordId: f.o, ownerId: toOpp });
  const con = () => land(i % 3 === 1 ? h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp') : rest(h, 'Acme Admin'), 'records.owner.set', { recordId: f.c, ownerId: toContact });
  const [a, b] = contactFirst ? (await Promise.all([con(), opp()])).reverse() : await Promise.all([opp(), con()]);
  if (!a || !b) throw new Error('a call went missing');
  const codes = [a, b].map((x) => (x.outcome.ok ? 'ok' : x.outcome.error.code));
  const c = await held(h, f.c);
  const o = await held(h, f.o);
  const w = await held(h, f.w);
  let lastWins = 'not checked';
  if (a.outcome.ok && b.outcome.ok && a.outcome.operation?.entryId && b.outcome.operation?.entryId) {
    const la = (await linesOf(h, a.outcome.operation.entryId)).find((l) => l.recordId === f.o);
    const lb = (await linesOf(h, b.outcome.operation.entryId)).find((l) => l.recordId === f.o);
    const last = (la?.versionAfter ?? 0) > (lb?.versionAfter ?? 0) ? la : lb;
    const wanted = (last?.after as { ownerId?: string | null } | null)?.ownerId;
    lastWins = wanted === o.ownerId && wanted === c.ownerId ? 'yes' : `no: the last change gave ${String(wanted)}, the Opportunity has ${String(o.ownerId)}, the Contact ${String(c.ownerId)}`;
  }
  const want = { c: before.c + 2, o: before.o + 2, w: before.w + (s.contactOwnerFollows ? 1 : 0) };
  const got = { c: c.version, o: o.version, w: w.version };
  return {
    round: i,
    codes,
    gaveWay: a.gaveWay + b.gaveWay,
    inStep: c.ownerId === o.ownerId,
    versions: JSON.stringify(got) === JSON.stringify(want) ? 'each bumped once per change' : `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`,
    lastWins,
    ...(s.contactOwnerFollows ? { wonFollowers: JSON.stringify(w.followerIds) === JSON.stringify([toContact]) ? 'the Contact-side owner' : JSON.stringify(w.followerIds) } : {}),
  };
}

async function race(s: Owners, count = ROUNDS): Promise<Round[]> {
  const { sam, kim, user } = cast(h);
  const fams = await families(count, user);
  await setOwners(h, s);
  const rounds: Round[] = [];
  for (const [i, f] of fams.entries()) {
    const flip = i % 2 === 0;
    rounds.push(await round(i, f, s, flip ? kim : sam, flip ? sam : kim, Math.floor(i / 2) % 2 === 0));
  }
  return rounds;
}

function withoutGiveWays(r: Round): Omit<Round, 'gaveWay'> {
  const out: Partial<Round> = { ...r };
  delete out.gaveWay;
  return out as Omit<Round, 'gaveWay'>;
}

const healthy = (r: Round, followers: boolean) => ({
  round: r.round,
  codes: ['ok', 'ok'],
  inStep: true,
  versions: 'each bumped once per change',
  lastWins: 'yes',
  ...(followers ? { wonFollowers: 'the Contact-side owner' } : {}),
});

describe('owner changes on both sides at the same moment', () => {
  it(`different owners not allowed, ${ROUNDS} rounds: every call lands, no change is lost, the owners end in step`, { timeout: RACE_MS }, async () => {
    const rounds = await race(IN_STEP);
    const shown = rounds.map(withoutGiveWays);
    expect(shown).toEqual(rounds.map((r) => healthy(r, false)));
  });

  it(`every setting synced, ${ROUNDS} rounds: the same, and the Contact-side owner follows the won Opportunity`, { timeout: RACE_MS }, async () => {
    const rounds = await race(ALL_SYNC);
    const shown = rounds.map(withoutGiveWays);
    expect(shown).toEqual(rounds.map((r) => healthy(r, true)));
  });

  it(`regression: an Opportunity-side and a Contact-side owner change at the same moment never deadlock: in ${ROUNDS * 2} rounds neither gives way`, { timeout: RACE_MS }, async () => {
    const rounds = await race(IN_STEP, ROUNDS * 2);
    expect({ gaveWay: rounds.map((r) => r.gaveWay).reduce((x, y) => x + y, 0), healthy: rounds.map(withoutGiveWays) }).toEqual({ gaveWay: 0, healthy: rounds.map((r) => healthy(r, false)) });
  });

  it('an Opportunity added with no owner while its Contact changes owner, in step: both land and the owners end in step', { timeout: RACE_MS }, async () => {
    const { kim, sam } = cast(h);
    await setOwners(h, IN_STEP);
    const out: { codes: string[]; inStep: boolean }[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      const c = await customer(h, sam);
      const [made, moved] = await Promise.all([
        land(rest(h), 'opportunities.create', { name: deal(), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c }),
        land(rest(h, 'Acme Admin'), 'records.owner.set', { recordId: c, ownerId: kim }),
      ]);
      const codes = [made.outcome.ok ? 'ok' : made.outcome.error.code, moved.outcome.ok ? 'ok' : moved.outcome.error.code];
      const o = made.outcome.ok ? (made.outcome.data as { id: string }).id : null;
      out.push({ codes, inStep: o !== null && (await held(h, o)).ownerId === (await held(h, c)).ownerId });
    }
    expect(out).toEqual(out.map(() => ({ codes: ['ok', 'ok'], inStep: true })));
  });
});

