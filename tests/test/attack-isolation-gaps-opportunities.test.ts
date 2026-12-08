// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, contact, fresh, ok, opportunity, pipeline, rest, storedOpportunity, type OpportunityOut, type PipelineOut } from './attack-opportunities.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
const theirs = {} as Record<'Birch' | 'Kestrel', { pipeline: PipelineOut; contactId: string }>;
let otherBrand = '';

beforeAll(async () => {
  h = await bootRecords();
  const birch = await pipeline(h, [fresh('Birch first'), fresh('Birch second')], 'Birch', fresh('Birch sales'));
  theirs.Birch = { pipeline: birch, contactId: (await contact(h, {}, rest(h, OWNER, 'Birch'))).id };
  const kestrel = ok<PipelineOut>(
    await rest(h, 'Owner of Kestrel', 'Kestrel').call('pipelines.create', { name: fresh('Kestrel sales'), stages: [{ name: fresh('Kestrel first') }, { name: fresh('Kestrel second') }] }),
    "Kestrel's Owner making a pipeline",
  );
  theirs.Kestrel = { pipeline: kestrel, contactId: (await contact(h, {}, rest(h, 'Owner of Kestrel', 'Kestrel'))).id };
  otherBrand = ok<{ id: string }>(await rest(h, OWNER, null).call('brands.create', { name: fresh('Bay') }), 'a second Brand of Harbor').id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sub = (name: string): string => h.world.subAccount(name).id;

interface Acme {
  main: PipelineOut;
  second: PipelineOut;
  live: OpportunityOut;
  trashed: OpportunityOut;
}

async function acme(): Promise<Acme> {
  const main = await pipeline(h, [fresh('Acme new'), fresh('Acme proposal'), fresh('Acme won')]);
  const second = await pipeline(h, [fresh('Acme other')]);
  const live = await opportunity(h, main, { value: { amountMicros: 5_000_000 } });
  const trashed = await opportunity(h, main);
  ok(await rest(h).call('opportunities.delete', { id: trashed.id }), 'the Owner trashing the second Opportunity');
  return { main, second, live, trashed };
}

async function snapshot(a: Acme): Promise<unknown> {
  const entries = (await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [sub('Acme')])).rows[0]?.n;
  return { live: await storedOpportunity(h, a.live.id), trashed: await storedOpportunity(h, a.trashed.id), entries };
}

async function ownerReadsBack(a: Acme): Promise<void> {
  const live = ok<OpportunityOut>(await rest(h).call('opportunities.get', { id: a.live.id }), 'the Owner reading the live Opportunity');
  expect({ name: live.name, pipelineId: live.pipelineId, stageId: live.stageId, status: live.status, version: live.version }, 'the live Opportunity, read back by its owner').toEqual({
    name: a.live.name,
    pipelineId: a.live.pipelineId,
    stageId: a.live.stageId,
    status: a.live.status,
    version: a.live.version,
  });
  const trashed = await rest(h).call('opportunities.get', { id: a.trashed.id });
  expect(trashed.ok ? 'ok' : trashed.error.code, 'the trashed Opportunity, read back by its owner').toBe('not_found');
}

interface Caller {
  label: string;
  place: 'Birch' | 'Kestrel';
  driver: Driver;
}

function from(place: 'Birch' | 'Kestrel', users: readonly string[], mcp: boolean, where: string): Caller[] {
  const out: Caller[] = [];
  for (const who of users) for (const d of h.as(who, { subAccount: place }).drivers) out.push({ label: `${who} in ${place}${where} over ${d.surface}`, place, driver: d });
  if (mcp) for (const d of h.assistant(users[0] ?? OWNER, { subAccount: place }).drivers) out.push({ label: `${users[0] ?? OWNER}'s assistant in ${place}${where} over ${d.surface}`, place, driver: d });
  return out;
}

async function birchInAnotherBrand(fn: () => Promise<void>): Promise<void> {
  const home = h.world.subAccount('Birch').brandId;
  await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [sub('Birch'), otherBrand]);
  try {
    const { rows } = await h.pools.admin.query<{ brand_id: string }>('SELECT brand_id FROM sub_accounts WHERE id = $1', [sub('Birch')]);
    expect(rows[0]?.brand_id, 'guard: Birch is in the other Brand').toBe(otherBrand);
    for (const c of from('Birch', [OWNER, 'Lee'], false, ' (another Brand)')) ok(await c.driver.call('pipelines.get', { id: theirs.Birch.pipeline.id }), `guard: ${c.label} reading Birch's own pipeline`);
    await fn();
  } finally {
    await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [sub('Birch'), home]);
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function reads(outcome: Outcome, given: readonly string[]): string {
  if (outcome.ok) return `ok ${JSON.stringify(outcome.data).slice(0, 300)}`;
  let text = JSON.stringify({ status: outcome.status, code: outcome.error.code, message: outcome.error.message, fields: outcome.error.fields ?? null });
  for (const value of [...given].sort((x, y) => y.length - x.length)) text = text.split(value).join('<given>');
  return text.replace(UUID, '<id>');
}

function differing(a: Record<string, unknown>, b: Record<string, unknown>): [string[], string[]] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  const strings = (x: Record<string, unknown>) => keys.map((k) => x[k]).filter((v): v is string => typeof v === 'string');
  return [strings(a), strings(b)];
}

type Attempt = [label: string, target: Record<string, unknown>, unknown: Record<string, unknown>];

async function compare(driver: Driver, label: string, tool: string, attempts: readonly Attempt[]): Promise<string[]> {
  const problems: string[] = [];
  for (const [what, target, unknown] of attempts) {
    const [givenTarget, givenUnknown] = differing(target, unknown);
    const nobody = await driver.call(tool, unknown);
    const ours = await driver.call(tool, target);
    const baseline = reads(nobody, givenUnknown);
    if (nobody.ok) problems.push(`${label}: ${tool} ${what}: the unknown twin succeeded (${baseline}), so it is no baseline`);
    const answer = reads(ours, givenTarget);
    if (ours.ok || answer !== baseline) problems.push(`${label}: ${tool} ${what}: ${answer}  where an unknown one reads  ${baseline}`);
  }
  return problems;
}

async function fromEveryOtherPlace(tool: string, attempts: (place: 'Birch' | 'Kestrel') => Attempt[]): Promise<string[]> {
  const problems: string[] = [];
  for (const c of [...from('Birch', [OWNER, 'Lee'], true, ''), ...from('Kestrel', ['Owner of Kestrel'], true, '')]) {
    problems.push(...(await compare(c.driver, c.label, tool, attempts(c.place))));
  }
  await birchInAnotherBrand(async () => {
    for (const c of from('Birch', [OWNER, 'Lee'], false, ' (another Brand)')) problems.push(...(await compare(c.driver, c.label, tool, attempts(c.place))));
  });
  return problems;
}

const nameless = (): string => fresh('Named nothing');

function byIdAndName(o: OpportunityOut, extra: Record<string, unknown> = {}): Attempt[] {
  return [
    ['by id', { id: o.id, ...extra }, { id: newId(), ...extra }],
    ['by name', { id: o.name, ...extra }, { id: nameless(), ...extra }],
  ];
}

describe("Acme's Opportunity, called from another Sub-account, another Account and another Brand", () => {
  it('opportunities.get: refused from Birch, Kestrel and another Brand, by id and by name', async () => {
    const a = await acme();
    const before = await snapshot(a);
    const problems = await fromEveryOtherPlace('opportunities.get', () => [...byIdAndName(a.live), ...byIdAndName(a.trashed)]);
    expect(problems, problems.join('\n')).toEqual([]);
    expect(await snapshot(a), 'nothing changed').toEqual(before);
    await ownerReadsBack(a);
  }, 600_000);

  it('opportunities.update: refused from Birch, Kestrel and another Brand, by id and by name, pointing it at their own Contact too', async () => {
    const a = await acme();
    const before = await snapshot(a);
    const problems = await fromEveryOtherPlace('opportunities.update', (place) => [
      ...byIdAndName(a.live, { name: 'Taken' }),
      ...byIdAndName(a.live, { value: { amountMicros: 1 } }),
      ...byIdAndName(a.live, { contactId: theirs[place].contactId }),
      ...byIdAndName(a.trashed, { name: 'Taken' }),
    ]);
    expect(problems, problems.join('\n')).toEqual([]);
    expect(await snapshot(a), 'nothing changed').toEqual(before);
    await ownerReadsBack(a);
  }, 600_000);

  it("opportunities.move: refused from Birch, Kestrel and another Brand, by id and by name, into Acme's stages and pipelines and into the caller's own", async () => {
    const a = await acme();
    const before = await snapshot(a);
    const problems = await fromEveryOtherPlace('opportunities.move', (place) => {
      const own = theirs[place].pipeline;
      return [
        ...byIdAndName(a.live, { stageId: a.main.stages[1]?.id }),
        ...byIdAndName(a.live, { pipelineId: a.second.id }),
        ...byIdAndName(a.live, { pipelineId: own.id, stageId: own.stages[1]?.id }),
        ...byIdAndName(a.live, { stageId: own.stages[1]?.id }),
        ...byIdAndName(a.trashed, { stageId: a.main.stages[1]?.id }),
        ['by id, the stage and pipeline by name', { id: a.live.id, pipelineId: a.second.name, stageId: a.second.stages[0]?.name }, { id: newId(), pipelineId: a.second.name, stageId: a.second.stages[0]?.name }],
      ];
    });
    expect(problems, problems.join('\n')).toEqual([]);
    expect(await snapshot(a), 'nothing changed').toEqual(before);
    await ownerReadsBack(a);
  }, 600_000);

  it('opportunities.status.set: refused from Birch, Kestrel and another Brand, by id and by name', async () => {
    const a = await acme();
    const before = await snapshot(a);
    const problems = await fromEveryOtherPlace('opportunities.status.set', () => [
      ...byIdAndName(a.live, { status: 'won' }),
      ...byIdAndName(a.live, { status: 'abandoned' }),
      ...byIdAndName(a.trashed, { status: 'won' }),
    ]);
    expect(problems, problems.join('\n')).toEqual([]);
    expect(await snapshot(a), 'nothing changed').toEqual(before);
    await ownerReadsBack(a);
  }, 600_000);

  it('opportunities.delete: refused from Birch, Kestrel and another Brand, by id and by name', async () => {
    const a = await acme();
    const before = await snapshot(a);
    const problems = await fromEveryOtherPlace('opportunities.delete', () => [...byIdAndName(a.live), ...byIdAndName(a.trashed)]);
    expect(problems, problems.join('\n')).toEqual([]);
    expect(await snapshot(a), 'nothing changed').toEqual(before);
    await ownerReadsBack(a);
  }, 600_000);

  it('opportunities.restore: refused from Birch, Kestrel and another Brand, by id and by name', async () => {
    const a = await acme();
    const before = await snapshot(a);
    const problems = await fromEveryOtherPlace('opportunities.restore', () => [...byIdAndName(a.trashed), ...byIdAndName(a.live)]);
    expect(problems, problems.join('\n')).toEqual([]);
    expect(await snapshot(a), 'nothing changed').toEqual(before);
    await ownerReadsBack(a);
  }, 600_000);
});

describe("the wrong pairings: Acme's Opportunity and Birch's pipeline or stage", () => {
  it("opportunities.move from Acme into Birch's pipeline or stage, by id and by name, is refused as one that names nothing, and nothing changes", async () => {
    const a = await acme();
    const birch = theirs.Birch.pipeline;
    const before = await snapshot(a);
    const live = a.live.id;
    const attempts: Attempt[] = [
      ["Birch's pipeline", { id: live, pipelineId: birch.id }, { id: live, pipelineId: newId() }],
      ["Birch's pipeline and its stage", { id: live, pipelineId: birch.id, stageId: birch.stages[1]?.id }, { id: live, pipelineId: newId(), stageId: newId() }],
      ["Birch's stage, in Acme's own pipeline", { id: live, stageId: birch.stages[1]?.id }, { id: live, stageId: newId() }],
      ["Birch's stage, in Acme's second pipeline", { id: live, pipelineId: a.second.id, stageId: birch.stages[1]?.id }, { id: live, pipelineId: a.second.id, stageId: newId() }],
      ["Birch's pipeline by name", { id: live, pipelineId: birch.name }, { id: live, pipelineId: nameless() }],
      ["Birch's stage by name", { id: live, stageId: birch.stages[1]?.name }, { id: live, stageId: nameless() }],
      ["Birch's pipeline and stage by name", { id: live, pipelineId: birch.name, stageId: birch.stages[1]?.name }, { id: live, pipelineId: nameless(), stageId: nameless() }],
    ];
    const problems: string[] = [];
    const callers = [...h.as(OWNER, { subAccount: 'Acme' }).drivers, ...h.assistant(OWNER, { subAccount: 'Acme' }).drivers];
    for (const d of callers) problems.push(...(await compare(d, `${OWNER} in Acme over ${d.surface}`, 'opportunities.move', attempts)));
    for (const d of callers) {
      problems.push(...(await compare(d, `${OWNER} in Acme over ${d.surface}`, 'opportunities.update', [["Birch's Contact", { id: live, contactId: theirs.Birch.contactId }, { id: live, contactId: newId() }]])));
    }
    expect(problems, problems.join('\n')).toEqual([]);
    expect(await snapshot(a), 'nothing changed').toEqual(before);
    await ownerReadsBack(a);
  }, 600_000);

  it("opportunities.move of Acme's Opportunity into Birch's pipeline or stage, called from Birch, is refused as an Opportunity that does not exist, and nothing changes", async () => {
    const a = await acme();
    const birch = theirs.Birch.pipeline;
    const before = await snapshot(a);
    const into = [
      { pipelineId: birch.id },
      { pipelineId: birch.id, stageId: birch.stages[1]?.id },
      { stageId: birch.stages[1]?.id },
      { pipelineId: birch.name, stageId: birch.stages[1]?.name },
    ];
    const problems: string[] = [];
    for (const c of from('Birch', [OWNER, 'Lee'], true, '')) {
      for (const extra of into) problems.push(...(await compare(c.driver, c.label, 'opportunities.move', byIdAndName(a.live, extra))));
    }
    expect(problems, problems.join('\n')).toEqual([]);
    expect(await snapshot(a), 'nothing changed').toEqual(before);
    const birchHolds = (await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunities WHERE sub_account_id = $1 AND id = $2', [sub('Birch'), a.live.id])).rows[0]?.n;
    expect(birchHolds, "Birch holds no row of Acme's Opportunity").toBe('0');
    await ownerReadsBack(a);
  }, 600_000);
});
