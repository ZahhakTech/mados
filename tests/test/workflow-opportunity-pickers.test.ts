// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { asRole, draft, key, manual, ok, OWNER, read, rest, role, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 180_000);
afterAll(async () => { await h?.close(); });

type Pipeline = { id: string; name: string; stages: { id: string; name: string }[] };

async function pipeline(name: string): Promise<Pipeline> {
  return ok(await rest(h).call('pipelines.create', { name, stages: [{ name: 'New' }, { name: 'Proposal' }] }), 'create ' + name);
}

async function opened(wf: string, step: Step, as = OWNER) {
  const browser = await h.browser();
  const page = await browser.page({ as, subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(browser.path('Acme', 'automation/workflows/' + wf + '?step=' + step.id));
  return page;
}

async function choosePipeline(page: BrowserPage, name: string) {
  await page.getByRole('combobox', { name: /^Pipeline(?:$|:)/ }).press('ArrowDown');
  const search = page.getByRole('combobox', { name: 'Find a pipeline' });
  await search.fill(name, { timeout: 7_000 });
  await page.getByRole('option', { name, exact: true }).waitFor();
  await search.press('Enter');
}

it.each(['native', 'tool'] as const)('keyboard-selects a pipeline for the %s Opportunity step, keeps its stage on reselection and clears the old stage on change', async kind => {
  const first = await pipeline('First ' + kind);
  const second = await pipeline('Second ' + kind);
  const fields = { pipelineId: first.id, stageId: first.stages[1]!.id };
  const step = kind === 'native' ? { id: key(), kind: 'opportunity', ...fields } :
    { id: key(), kind: 'tool', tool: 'opportunities.move', input: { id: '{{record.id}}', ...fields } };
  const wf = await draft(h, manual([step]));
  const readFields = async () => {
    const data = (await read(h, wf.id)).draft.steps.find(s => s.id === step.id)!;
    return kind === 'tool' ? data['input'] as Record<string, unknown> : data;
  };
  const page = await opened(wf.id, step);
  try {
    const stage = page.getByRole('combobox', { name: 'Stage', exact: true });
    await stage.waitFor();
    expect(await stage.innerText()).toBe('Proposal');
    await choosePipeline(page, first.name);
    await page.waitForLoadState('networkidle');
    expect(await readFields()).toMatchObject(fields);
    await choosePipeline(page, second.name);
    await expect.poll(async () => (await readFields())['pipelineId']).toBe(second.id);
    expect(await readFields()).not.toHaveProperty('stageId');
    expect(await stage.innerText()).toBe('The first stage');
    await stage.press('ArrowDown');
    await page.getByRole('option', { name: 'Proposal' }).press('Enter');
    await expect.poll(async () => (await readFields())['stageId']).toBe(second.stages[1]!.id);
    if (kind === 'tool') expect((await readFields())['id']).toBe('{{record.id}}');
  } finally { await page.context().close(); }
}, 180_000);

it('keeps retired Pipeline and Stage references in a saved draft and offers no Stage in a remove action', async () => {
  const current = await pipeline('Current opportunities');
  const retired = await pipeline('Retired opportunities');
  const [kept, chosen] = current.stages;
  if (!kept || !chosen) throw new Error('Expected two stages in the current pipeline');
  const missingStage = { id: key(), kind: 'opportunity', pipelineId: current.id, stageId: chosen.id };
  const missingPipeline = { id: key(), kind: 'opportunity', pipelineId: retired.id, stageId: retired.stages[1]!.id };
  const remove = { id: key(), kind: 'opportunity', action: 'remove', pipelineId: current.id };
  const wf = await draft(h, manual([missingStage, missingPipeline, remove]));
  ok(await rest(h).call('pipelines.update', { id: current.id, stages: [{ id: kept.id, name: kept.name }], moveTo: { [chosen.id]: kept.id } }), 'retire the Proposal stage');
  ok(await rest(h).call('pipelines.delete', { id: retired.id }), 'retire the second pipeline');
  await asRole(h, 'Kim', role({ workflows: ['view'], opportunities: ['view'] }), async () => {
    const page = await opened(wf.id, missingStage, 'Kim');
    try {
      const field = page.getByRole('combobox', { name: 'Stage', exact: true });
      await field.waitFor();
      expect(await field.innerText()).toBe('A stage that no longer exists');
      expect(await field.isDisabled()).toBe(true);
      expect(await page.getByRole('combobox', { name: 'Pipeline: ' + current.name }).isDisabled()).toBe(true);
    } finally { await page.context().close(); }
  });
  const page = await opened(wf.id, missingPipeline);
  try {
    await page.getByRole('combobox', { name: 'Pipeline: ' + retired.name + ' (deleted)' }).waitFor();
    expect(await page.getByRole('combobox', { name: 'Stage', exact: true }).count()).toBe(0);
  } finally { await page.context().close(); }
  const removing = await opened(wf.id, remove);
  try {
    await removing.getByRole('combobox', { name: 'Pipeline: ' + current.name }).waitFor();
    expect(await removing.getByRole('combobox', { name: 'Stage', exact: true }).count()).toBe(0);
  } finally { await removing.context().close(); }
  const saved = (await read(h, wf.id)).draft.steps;
  for (const original of [missingStage, missingPipeline, remove]) expect(saved.find(s => s.id === original.id)).toMatchObject(original);
}, 180_000);
