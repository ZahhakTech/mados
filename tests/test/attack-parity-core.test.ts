// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import type { Driver } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, 'Acme Admin', 'Acme');
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function pipeline(): Promise<{ id: string; stages: { id: string; name: string }[] }> {
  return ok(await admin().call('pipelines.create', { name: `Leads ${tag()}`, stages: [{ name: 'New lead' }, { name: 'Won' }] }), 'a pipeline');
}

async function liveWorkflow(steps: unknown[]): Promise<{ id: string }> {
  const definition = { format: 1, triggers: [], steps, settings: {} };
  const wf = ok<{ id: string }>(await admin().call('workflows.create', { name: `Deal step ${tag()}`, type: 'informational:follow-up', from: definition }), 'drafting the workflow');
  ok(await admin().call('workflows.publish', { id: wf.id }), 'publishing it');
  return wf;
}

it("regression: a workflow's opportunity step sets the deal's value and owner", async () => {
  const p = await pipeline();
  const kim = h.world.user('Kim').id;
  const wf = await liveWorkflow([{ id: 'deal', kind: 'opportunity', pipelineId: p.id, stageId: p.stages[0]?.id, value: { amountMicros: 1_500_000_000, currency: 'USD' }, ownerId: kim, next: null }]);
  const lead = ok<{ id: string }>(await admin().call('contacts.create', { firstName: 'Lena', email: `lena.${tag()}@example.com` }), 'a lead');
  ok(await admin().call('workflows.enrol', { workflowId: wf.id, recordIds: [lead.id] }), 'enrolling the lead');
  await h.engine?.settle();
  const deals = ok<{ opportunities: { value: { amountMicros: number | string }; ownerId: string | null }[] }>(
    await admin().call('opportunities.list', { pipelineId: p.id, filter: { field: 'contactId', op: 'is', value: lead.id }, limit: 5 }),
    "the lead's deals",
  ).opportunities;
  expect(deals.map((d) => ({ value: Number(d.value.amountMicros), ownerId: d.ownerId }))).toEqual([{ value: 1_500_000_000, ownerId: kim }]);
}, 5 * 60_000);

it("regression: the builder's opportunity step offers the deal's value and owner", async () => {
  const p = await pipeline();
  const definition = { format: 1, triggers: [], steps: [{ id: 'deal', kind: 'opportunity', pipelineId: p.id, next: null }], settings: {} };
  const wf = ok<{ id: string }>(await admin().call('workflows.create', { name: `Deal panel ${tag()}`, type: 'informational:follow-up', from: definition }), 'drafting the workflow');
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  await page.goto(browser.path('Acme', `automation/workflows/${wf.id}`));
  await page.waitForLoadState('networkidle');
  await page.getByTestId('step-deal').click();
  await page.waitForTimeout(800);
  const shows = async (label: RegExp) => (await page.getByLabel(label).count()) > 0;
  expect({ pipeline: await shows(/pipeline/i), value: await shows(/value/i), owner: await shows(/owner/i) }, "the step's panel (open: it shows Pipeline) has a Value and an Owner field").toEqual({ pipeline: true, value: true, owner: true });
}, 5 * 60_000);

it("regression: a form's hidden field fills from the page address, and the visit's UTM reaches the Contact", async () => {
  const t = tag();
  const form = ok<{ id: string }>(
    await admin().call('sites.forms.create', {
      name: `Lead form ${t}`,
      fields: [
        { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
        { key: 'campaign', label: 'Campaign', type: 'hidden', mapTo: null, prefillFrom: 'utm_campaign' },
      ],
    }),
    'the form',
  );
  ok(await admin().call('sites.forms.update', { id: form.id, publish: true }), 'publishing the form');
  const site = ok<{ id: string; pages: { id: string }[] }>(await admin().call('sites.projects.create', { type: 'website', name: `Site ${t}` }), 'the site');
  const home = site.pages[0];
  if (!home) throw new Error('the site has no page');
  ok(await admin().call('sites.pages.update', { projectId: site.id, pageId: home.id, document: { format: 1, kind: 'web', body: [{ type: 'section', props: {}, children: [{ type: 'form', props: { formId: form.id } }] }] } }), 'the page with the form');
  const live = ok<{ projects: { live: { url: string } | null }[] }>(await admin().call('sites.projects.publish', { id: site.id }), 'publishing the site').projects[0]?.live;
  if (!live) throw new Error('the site has no live address');
  const campaign = `spring-${t}`;
  const visited = `${live.url}?utm_source=newsletter&utm_medium=email&utm_campaign=${campaign}`;
  const pageHtml = await (await h.fetch(visited, { method: 'GET', headers: { accept: 'text/html' } })).text();
  const src = (/<iframe\b[^>]*src="([^"]+)"[^>]*class="[^"]*ps-form/.exec(pageHtml)?.[1] ?? /<iframe\b[^>]*class="[^"]*ps-form[^"]*"[^>]*src="([^"]+)"/.exec(pageHtml)?.[1] ?? '').replace(/&amp;/g, '&');
  expect(src, 'the page frames the form').toBeTruthy();
  const hosted = await (await h.fetch(src, { method: 'GET', headers: { accept: 'text/html', referer: visited } })).text();
  const hidden = /<input type="hidden" name="campaign"([^>]*)>/.exec(hosted)?.[1] ?? '';
  const posted = /value="([^"]*)"/.exec(hidden)?.[1] ?? '';
  const api = (/data-api="([^"]+)"/.exec(hosted)?.[1] ?? '').replace(/&amp;/g, '&');
  const email = `lead.${t}@example.com`;
  const response = await h.fetch(`${api}/sites/forms/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(src).origin, referer: src },
    body: JSON.stringify({ formId: form.id, answers: { email, campaign: posted }, pageUrl: visited, idempotencyKey: randomUUID() }),
  });
  expect(response.status, 'the form is sent').toBe(200);
  await h.engine?.settle();
  const subs = ok<{ submissions: { answers: Record<string, unknown> }[] }>(await admin().call('sites.submissions.list', { formId: form.id }), 'the submissions').submissions;
  const lead = ok<{ contacts: { id: string }[] }>(await admin().call('contacts.list', { filter: { field: 'email', op: 'is', value: email } }), 'the lead').contacts[0];
  const contact = lead ? JSON.stringify(ok(await admin().call('contacts.get', { id: lead.id }), 'reading the lead')) : '';
  expect({ hiddenAnswer: subs[0]?.answers['campaign'] ?? null, utmOnContact: contact.includes(campaign) }).toEqual({ hiddenAnswer: campaign, utmOnContact: true });
}, 5 * 60_000);
