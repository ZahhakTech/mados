// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, O, OWNER, R, ada, done, fieldOn, fresh, opportunity, rest, type Opportunity, type Pipeline } from '../_support/crm.ts';
import type { In } from '../contracts/shared.ts';

export async function adaWebsite(
  h: Harness,
  expect: Expect,
  p: Pipeline,
  stageName = 'Proposal',
  extra: Partial<In<typeof O.OpportunityCreate>> & { units?: number } = {},
  who = OWNER,
): Promise<Opportunity> {
  const a = await ada(h, expect);
  return opportunity(h, expect, p, stageName, { name: 'Ada website', units: 5000, contactId: a.id, ...extra }, who);
}

export async function get(expect: Expect, d: Driver, id: string, what = 'reading the Opportunity'): Promise<Opportunity> {
  return done(expect, d, O.OpportunityGet, { id }, what);
}

export async function ids(h: Harness, expect: Expect, filter: In<typeof O.OpportunityList>['filter'], who = OWNER, trash = false): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(expect, rest(h, who), O.OpportunityList, { filter, limit: 500, ...(trash ? { trash: true } : {}), ...(cursor ? { cursor } : {}) }, `${who} lists Opportunities`);
    out.push(...page.opportunities.map((o) => o.id));
    if (!page.cursor) return out;
    cursor = page.cursor;
  }
}

export function inPipeline(h: Harness, expect: Expect, p: Pipeline, stageId?: string, who = OWNER, trash = false): Promise<string[]> {
  const byPipeline = { field: 'pipelineId', op: 'is' as const, value: p.id };
  return ids(h, expect, stageId ? { all: [byPipeline, { field: 'stageId', op: 'is', value: stageId }] } : byPipeline, who, trash);
}

export async function won(h: Harness, expect: Expect, p: Pipeline, date: string, who = 'Sam'): Promise<number> {
  const forecast = await done(expect, rest(h, who), O.Forecast, { pipelineId: p.id }, `${who} opens the ${p.name} forecast`);
  expect.ok(forecast.months !== undefined, `${who}'s forecast has its months`);
  return (forecast.months ?? []).find((m) => m.month === date.slice(0, 7))?.won.amountMicros ?? 0;
}

export function isToday(date: string | null): boolean {
  if (date === null) return false;
  const now = Date.now();
  return [-1, 0, 1].some((offset) => new Date(now + offset * 86_400_000).toISOString().slice(0, 10) === date);
}

let reasons = 0;

export async function lostReasons(h: Harness, expect: Expect, list: readonly string[] = ['Price', 'Timing']): Promise<void> {
  const admin = rest(h, ADMIN);
  await done(expect, admin, O.LostReasonsUpdate, { reasons: [...list, `Unused ${++reasons}`] }, 'a list it never had');
  const set = await done(expect, admin, O.LostReasonsUpdate, { reasons: [...list] }, 'setting the lost reasons');
  expect.equal(set.reasons, [...list], 'the lost reasons are set');
}

export async function withSeveralOpen<T>(h: Harness, expect: Expect, fn: () => Promise<T>): Promise<T> {
  await done(expect, rest(h, ADMIN), O.SettingsUpdate, { severalOpen: true }, 'an Admin allows several open Opportunities');
  try {
    return await fn();
  } finally {
    await done(expect, rest(h, ADMIN), O.SettingsUpdate, { severalOpen: false }, 'one open Opportunity per Contact again, for later steps');
  }
}

export function stagesOf(p: Pipeline, rename: Record<string, string> = {}, drop: readonly string[] = []): In<typeof O.PipelineUpdate>['stages'] & object {
  return p.stages.filter((s) => !drop.includes(s.name)).map((s) => ({ id: s.id, name: rename[s.name] ?? s.name, ...(s.probability === null ? {} : { probability: s.probability }) }));
}

export const budget = (h: Harness, expect: Expect) => fieldOn(h, expect, 'opportunity', 'Budget');

export const preferredDay = (h: Harness, expect: Expect) =>
  fieldOn(h, expect, 'opportunity', 'Preferred day', { options: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] });

export function token(prefix: string): string {
  return fresh(prefix).replace(/\s+/g, '').toLowerCase();
}

export async function timeline(h: Harness, expect: Expect, who: string, recordId: string) {
  return (await done(expect, rest(h, who), R.TimelineList, { recordId }, `${who} reads the timeline`)).entries;
}
