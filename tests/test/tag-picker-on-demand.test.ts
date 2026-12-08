// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { BrowserPage } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { asRole, draft, key, manual, note, ok, OWNER, read, rest, role, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 180_000);
afterAll(async () => { await h?.close(); });

function pickerReads(page: BrowserPage) {
  const reads: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/tags/list')) reads.push('catalog');
    const tools = url.searchParams.getAll('tools');
    if (url.pathname.endsWith('/api/session/get') && tools.length === 1 && ['tags.create', '["tags.create"]'].includes(tools[0] ?? '')) reads.push('create permission');
  });
  return reads;
}

async function makeDraft(tags: string[], tag?: string) {
  const step: Step = { id: key('step'), kind: 'tags', action: 'add', tags, next: null };
  const trigger = { id: key('trigger'), kind: 'tag.added', options: tag ? { tag } : {}, filter: null, start: step.id };
  const workflow = await draft(h, { format: 1, triggers: [trigger], steps: [step], settings: {} });
  return { step: step.id, trigger: trigger.id, id: workflow.id };
}

it.each(['add-tag', 'goal'] as const)('loads the empty %s tag picker on opening and waits for the catalog before offering to add a tag', async (panel) => {
  const name = 'Follow-up ' + key('tag');
  ok(await rest(h).call('tags.create', { name }), 'create a local tag');
  const wf = await draft(h, manual([note('Follow up')]));
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const reads = pickerReads(page);
  let allow = () => {};
  const gate = new Promise<void>(resolve => { allow = resolve; });
  try {
    await page.goto(browser.path('Acme', 'automation/workflows/' + wf.id));
    await page.getByTestId('add-step-end').first().click();
    await page.getByTestId('add-step-search').fill(panel === 'add-tag' ? 'tag' : 'goal');
    await page.getByTestId('add-step-' + panel).click();
    const box = panel === 'add-tag' ? page.getByTestId('tags-picker').getByRole('combobox') : page.getByRole('combobox', { name: 'Goal: tag added', exact: true });
    await box.waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads).toEqual([]);
    await page.route(url => url.pathname.endsWith('/api/tags/list'), async route => { await gate; await route.continue(); });
    if (panel === 'add-tag') await box.press('ArrowDown');
    else await box.click();
    const search = page.getByRole('combobox', { name: 'Find or type a tag' });
    await search.fill(name);
    await expect.poll(() => [...new Set(reads)].sort()).toEqual(['catalog', 'create permission']);
    expect(await page.getByRole('option', { name: 'Add "' + name + '"', exact: true }).count()).toBe(0);
    allow();
    const found = page.getByRole('option', { name, exact: true });
    await found.waitFor();
    await found.click();
    await expect.poll(async () => {
      const current = (await read(h, wf.id)).draft;
      return panel === 'add-tag' ? current.steps.find(step => step.kind === 'tags')?.['tags'] : current.steps.find(step => step.kind === 'goal')?.['condition'];
    }).toEqual(panel === 'add-tag' ? [name] : { tag: name });
  } finally { allow(); await page.context().close(); }
}, 120_000);

it('resolves saved chips and retired names for a read-only staff member without probing tag creation', async () => {
  const current = 'Current ' + key('tag');
  const retired = 'Retired ' + key('tag');
  ok(await rest(h).call('tags.create', { name: current }), 'create a current tag');
  const wf = await makeDraft([current, retired], retired);
  const browser = await h.browser();
  await asRole(h, 'Kim', role({ workflows: ['view'], contacts: ['view'] }), async () => {
    for (const panel of ['step', 'trigger'] as const) {
      const page = await browser.page({ as: 'Kim', subAccount: 'Acme' });
      const reads = pickerReads(page);
      try {
        const target = wf;
        await page.goto(browser.path('Acme', 'automation/workflows/' + target.id + (panel === 'trigger' ? '' : '?step=' + target.step)));
        if (panel === 'trigger') await page.getByTestId('trigger-' + target.trigger).click();
        const box = panel === 'trigger' ? page.getByRole('combobox', { name: /Tag:.*Retired/ }) : page.getByTestId('tags-picker').getByRole('combobox');
        await box.waitFor();
        await page.waitForLoadState('networkidle');
        expect(await box.isDisabled()).toBe(true);
        expect(reads).toEqual(['catalog']);
        if (panel === 'step') expect(await page.getByTestId('tags-picker').innerText()).toContain(current);
        expect(await (panel === 'step' ? page.getByTestId('tags-picker') : box).innerText()).toContain(retired + ' (not in your tags)');
      } finally { await page.context().close(); }
    }
  });
}, 180_000);
