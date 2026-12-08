// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-account.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 120_000);
afterAll(async () => { await h?.close(); });

it('a Contact with no deals shows the empty tile without downloading every stage', async () => {
  const contact = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('contacts.create', { firstName: 'June', lastName: 'Rowlett' }), 'create a Contact');
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const lookups: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/pipelines/list') lookups.push(url.pathname);
  });
  try {
    await page.goto(browser.path('Acme', 'contacts/' + contact.id));
    await page.getByTestId('glance-deal').waitFor();
    await page.waitForLoadState('networkidle');
    expect(await page.getByTestId('glance-deal-link').count()).toBe(0);
    expect(lookups).toEqual([]);
  } finally { await page.close(); }
});

it('the Inbox can check for an existing conversation with one unfiltered read', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const broad: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname !== '/api/conversations/list' || url.searchParams.get('limit') !== '1') return;
    const filter = url.searchParams.get('filter');
    if (filter === null || filter === '{}') broad.push(url.pathname);
  });
  try {
    await page.goto(browser.path('Acme', 'conversations'));
    await page.getByTestId('inbox-list').waitFor();
    await page.waitForLoadState('networkidle');
    expect(broad).toHaveLength(1);
  } finally { await page.close(); }
});

it('opening the Pipeline board never loads the unfiltered Settings tag catalog', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const tags: (string | null)[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/opportunities/smart-tags/list') tags.push(url.searchParams.get('pipelineId'));
  });
  try {
    await page.goto(browser.path('Acme', 'opportunities'));
    await page.getByTestId('module-opportunities').waitFor();
    await page.waitForLoadState('networkidle');
    expect(tags).not.toContain(null);
  } finally { await page.close(); }
});

it('opens a populated board with one read per stage and shows the matching tag on each card', async () => {
  const staff = rest(h, OWNER, 'Acme');
  const { id, stages } = ok<{ id: string; stages: { id: string; name: string }[] }>(
    await staff.call('pipelines.create', { name: 'Site surveys', stages: [{ name: 'Enquiry' }, { name: 'Visit' }, { name: 'Quote' }] }),
    'set up a three-stage pipeline',
  );
  for (const stage of stages) {
    const contact = ok<{ id: string }>(await staff.call('contacts.create', { firstName: 'Holly', lastName: stage.name }), 'save the customer');
    ok(await staff.call('opportunities.create', { name: stage.name + ' for Holly', contactId: contact.id, pipelineId: id, stageId: stage.id }), 'put a card in the stage');
  }
  const tag = 'New survey enquiry';
  ok(await staff.call('opportunities.smart-tags.create', { name: tag, pipelineId: id, template: 'just-added' }), 'show new cards with a tag');
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const fetchedStages: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    const stage = url.searchParams.get('stageId');
    if (url.pathname === '/api/opportunities/list' && stage && url.searchParams.get('pipelineId') === id) fetchedStages.push(stage);
  });
  try {
    await page.goto(browser.path('Acme', 'opportunities') + '?pipeline=' + id);
    for (const stage of stages) await page.getByText(stage.name + ' for Holly', { exact: true }).first().waitFor();
    await page.getByText(tag, { exact: true }).first().waitFor();
    await page.waitForLoadState('networkidle');
    expect(fetchedStages.sort()).toEqual(stages.map(stage => stage.id).sort());
    expect(await page.getByText(tag, { exact: true }).count()).toBeGreaterThanOrEqual(stages.length);
  } finally { await page.close(); }
});
