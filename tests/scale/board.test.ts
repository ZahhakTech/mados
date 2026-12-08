// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords } from '../test/attack-records.ts';
import { ADMIN, bootedAt, contactSql, copyRows, measure, note, ok, report, requireTestMachine, rest, seedAcme, seededIds, settled, timedCall } from './seed.ts';

const OPPORTUNITIES = 10_000;
const PAGE_MS = 300;
const MIN = 60_000;
const USER = 'Sam';
const TOKEN = 'TPLX';
const opportunity = seededIds('opportunity');
const units = (k: number) => ((k % 100) + 1) * 10;
const TOTAL = Array.from({ length: OPPORTUNITIES }, (_, k) => units(k) * 1_000_000).reduce((a, b) => a + b, 0);

interface Pipeline {
  id: string;
  stages: { id: string; name: string }[];
}
interface Board {
  opportunities: { id: string; stageId: string }[];
  count: number;
  stages?: { stageId: string; count: number; total: { amountMicros: number } }[];
}

let h: Harness;
let since = '';
let sales: Pipeline;
let stageNew = '';

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  since = await bootedAt(h);
  const seeded = await seedAcme(h, { contacts: OPPORTUNITIES, companies: 0, linked: 0, valued: 0 });
  note(`SCALE seed: ${OPPORTUNITIES} Contacts in ${seeded.seconds} s`);
  sales = ok<Pipeline>(await rest(h, ADMIN).call('pipelines.create', { name: 'Scale Sales', stages: [{ name: 'New' }, { name: 'Proposal' }, { name: 'Negotiation' }] }), 'adding the Sales pipeline');
  stageNew = sales.stages.find((s) => s.name === 'New')?.id ?? '';
  const proposal = sales.stages.find((s) => s.name === 'Proposal')?.id ?? '';
  const contact = ok<{ id: string }>(await rest(h, ADMIN).call('contacts.create', { firstName: 'Board', lastName: 'Template' }), 'adding the template Contact');
  const template = ok<{ id: string }>(
    await rest(h, ADMIN).call('opportunities.create', { name: `Scale deal ${TOKEN}`, pipelineId: sales.id, stageId: proposal, contactId: contact.id, value: { amountMicros: 1_000_000 } }),
    'adding the template Opportunity',
  );
  const started = performance.now();
  const ids = { [template.id]: opportunity.sql('i'), [contact.id]: contactSql('i'), [proposal]: `'${stageNew}'::uuid` };
  const where = { where: 't.sub_account_id = $1 AND t.id = $2', params: [seeded.subAccountId, template.id] };
  const recordWhere = { where: 't.sub_account_id = $1 AND t.record_id = $2', params: [seeded.subAccountId, template.id] };
  await copyRows(h, 'records', OPPORTUNITIES, { ...where, ids });
  await copyRows(h, 'record_state', OPPORTUNITIES, { ...recordWhere, ids });
  await copyRows(h, 'opportunities', OPPORTUNITIES, {
    ...where,
    ids,
    token: TOKEN,
    set: { amount_micros: `(((i - 1) % 100) + 1) * 10000000`, stage_history: `replace(t.stage_history::text, '${proposal}', '${stageNew}')::jsonb` },
  });
  note(`SCALE seed: ${OPPORTUNITIES} Opportunities copied in ${Math.round((performance.now() - started) / 1000)} s`);
}, 60 * MIN);

beforeEach(async (context) => {
  note(`START ${context.task.name}`);
  await settled(h, since, context.task.name);
});

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

const sam = () => rest(h, USER);

describe("A 'Sales' board with 10,000 Opportunities in 'New'", { timeout: 20 * MIN }, () => {
  it("opportunities.board.ac6: 'New' counts exactly 10,000 and its total is exact", async () => {
    const board = ok<Board>(await sam().call('opportunities.list', { pipelineId: sales.id, limit: 50 }), `${USER} opens the board`);
    const column = board.stages?.find((s) => s.stageId === stageNew);
    expect([column?.count, column?.total.amountMicros], "'New' shows 10,000 and the exact sum").toEqual([OPPORTUNITIES, TOTAL]);
    expect(board.opportunities.length, 'the first cards show').toBeGreaterThan(0);
  });

  it('regression: opportunities.board.ac6: opening the board shows its first cards within 300 ms at p95 with 10,000 in one column', async () => {
    const t = await measure(30, async () => (await timedCall(h, sam(), 'opportunities.list', { pipelineId: sales.id, limit: 50 }, 'opening the board')).ms, 3);
    expect(t.p95, report('opportunities.list board', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });
});
