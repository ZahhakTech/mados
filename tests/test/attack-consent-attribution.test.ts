// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, 'Acme Admin', 'Acme');
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const uk = () => h.visitor({ address: `81.2.69.${10 + Math.floor(Math.random() * 200)}`, country: 'GB', subAccount: 'Acme' });

async function pageWithForm(): Promise<{ formId: string; url: string }> {
  const t = tag();
  const form = ok<{ id: string }>(await admin().call('sites.forms.create', { name: `Lead form ${t}`, fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }] }), 'the form');
  ok(await admin().call('sites.forms.update', { id: form.id, publish: true }), 'publishing the form');
  const site = ok<{ id: string; pages: { id: string }[] }>(await admin().call('sites.projects.create', { type: 'website', name: `Site ${t}` }), 'the site');
  const home = site.pages[0];
  if (!home) throw new Error('the site has no page');
  ok(await admin().call('sites.pages.update', { projectId: site.id, pageId: home.id, document: { format: 1, kind: 'web', body: [{ type: 'section', props: {}, children: [{ type: 'form', props: { formId: form.id } }] }] } }), 'the page with the form');
  const live = ok<{ projects: { live: { url: string } | null }[] }>(await admin().call('sites.projects.publish', { id: site.id }), 'publishing the site').projects[0]?.live;
  if (!live) throw new Error('the site has no live address');
  return { formId: form.id, url: live.url };
}

it("regression: a UK visitor's form makes a Contact that keeps the page's UTM values as its attribution, with no cookie choice made", async () => {
  const { formId, url } = await pageWithForm();
  const visitor = uk();
  const campaign = `spring-${tag()}`;
  const visited = `${url}?utm_source=newsletter&utm_medium=email&utm_campaign=${campaign}`;
  const page = await (await visitor.fetch(visited, { method: 'GET', headers: { accept: 'text/html' } })).text();
  const src = (/<iframe\b[^>]*src="([^"]+)"[^>]*class="[^"]*ps-form/.exec(page)?.[1] ?? /<iframe\b[^>]*class="[^"]*ps-form[^"]*"[^>]*src="([^"]+)"/.exec(page)?.[1] ?? '').replace(/&amp;/g, '&');
  expect(src, 'the page frames the form').toBeTruthy();
  const hosted = await (await visitor.fetch(src, { method: 'GET', headers: { accept: 'text/html', referer: visited } })).text();
  const api = (/data-api="([^"]+)"/.exec(hosted)?.[1] ?? '').replace(/&amp;/g, '&');
  const email = `lead.${tag()}@example.com`;
  const sent = await visitor.fetch(`${api}/sites/forms/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(src).origin, referer: src },
    body: JSON.stringify({ formId, answers: { email }, pageUrl: visited, idempotencyKey: randomUUID() }),
  });
  expect(sent.status, 'the form is sent').toBe(200);
  await h.engine?.settle();
  const lead = ok<{ contacts: { id: string }[] }>(await admin().call('contacts.list', { filter: { field: 'email', op: 'is', value: email } }), 'the lead').contacts[0];
  const attribution = lead ? ok<{ attribution: unknown }>(await admin().call('contacts.get', { id: lead.id }), 'reading the lead').attribution : 'no lead';
  expect({ made: lead !== undefined, campaignKept: JSON.stringify(attribution ?? null).includes(campaign) }, `attribution: ${JSON.stringify(attribution)}`).toEqual({ made: true, campaignKept: true });
}, 5 * 60_000);

it("regression: a UK visitor's site page lets them answer the cookie banner: something defines psConsent.open for the Cookie settings link", async () => {
  const { url } = await pageWithForm();
  const page = await (await uk().fetch(url, { method: 'GET', headers: { accept: 'text/html' } })).text();
  expect({ loader: page.includes('psConsent'), opens: /psConsent\.open\s*=|psConsent,\s*\{[^}]*open|open\s*:\s*function/.test(page) }, 'the page has the consent loader and a banner it can open').toEqual({ loader: true, opens: true });
}, 5 * 60_000);
