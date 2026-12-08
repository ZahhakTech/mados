// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
const doc = (...body: unknown[]) => ({ format: 1, kind: 'web', body });

interface Page { id: string; path: string }
interface Project { id: string; pages: Page[]; live: { url: string } | null }

async function get(url: string): Promise<{ status: number; body: string }> {
  const response = await h.fetch(url, { method: 'GET', headers: { accept: 'text/html' } });
  return { status: response.status, body: await response.text() };
}

describe('a lead funnel whose opt-in step is a form', () => {
  it('regression: sending the opt-in form on a funnel step sends the visitor on to the next step', async () => {
    const t = tag();
    const form = ok<{ id: string }>(await admin().call('sites.forms.create', { name: `Opt-in ${t}`, fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }] }), 'the form');
    ok(await admin().call('sites.forms.update', { id: form.id, publish: true }), 'publishing the form');
    const funnel = ok<Project>(await admin().call('sites.projects.create', { type: 'funnel', name: `Lead funnel ${t}` }), 'the funnel');
    const optIn = funnel.pages[0];
    if (!optIn) throw new Error('the funnel has no step');
    ok(await admin().call('sites.pages.update', { projectId: funnel.id, pageId: optIn.id, document: doc({ type: 'section', props: {}, children: [{ type: 'heading', props: { text: `Get the guide ${t}` } }, { type: 'form', props: { formId: form.id } }] }) }), 'the opt-in step: a heading and the form');
    ok(await admin().call('sites.pages.create', { projectId: funnel.id, name: 'Thank you', path: '/thank-you', document: doc({ type: 'section', props: {}, children: [{ type: 'heading', props: { text: `Thanks ${t}` } }] }) }), 'the next step');
    const live = ok<{ projects: Project[] }>(await admin().call('sites.projects.publish', { id: funnel.id }), 'publishing the funnel').projects[0]?.live;
    if (!live) throw new Error('the funnel has no live address');
    const next = new URL('/thank-you', live.url).href;
    expect((await get(next)).status, 'the next step is live').toBe(200);

    const page = await get(live.url);
    const src = /<iframe\b[^>]*class="[^"]*ps-form[^"]*"[^>]*src="([^"]+)"/.exec(page.body)?.[1]?.replace(/&amp;/g, '&') ?? /<iframe\b[^>]*src="([^"]+)"[^>]*class="[^"]*ps-form/.exec(page.body)?.[1]?.replace(/&amp;/g, '&');
    expect(src, 'the opt-in step frames the form').toBeTruthy();
    const frameSrc = src ?? '';
    const hosted = await get(frameSrc);
    const formTag = /<form\b[^>]*data-form="([^"]+)"[^>]*>/.exec(hosted.body);
    const api = /data-api="([^"]+)"/.exec(formTag?.[0] ?? '')?.[1]?.replace(/&amp;/g, '&') ?? '';
    const response = await h.fetch(`${api}/sites/forms/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(frameSrc).origin, referer: frameSrc },
      body: JSON.stringify({ formId: formTag?.[1] ?? form.id, answers: { email: `lead.${t}@example.com` }, pageUrl: live.url, idempotencyKey: randomUUID() }),
    });
    const sent = (await response.json().catch(() => null)) as { data?: { status?: string; result?: { url?: string | null } | null } } | null;
    expect([response.status, sent?.data?.status], 'the submission is saved').toEqual([200, 'saved']);
    const goesOn = sent?.data?.result?.url === next || sent?.data?.result?.url === '/thank-you' || hosted.body.includes(next) || frameSrc.includes(encodeURIComponent(next)) || frameSrc.includes(encodeURIComponent('/thank-you'));
    expect(goesOn, `after the opt-in the visitor is sent to ${next} (answer: ${JSON.stringify(sent?.data?.result ?? null)}, frame ${frameSrc})`).toBe(true);
  });

  it("regression: a Calendar block on a funnel step tells its booking frame the next step's path", async () => {
    const t = tag();
    const cal = ok<{ link: string }>(await admin().call('calendars.create', { name: `Consult ${t}`, timeZone: 'Europe/London', durationMinutes: 30 }), 'the Calendar');
    const funnel = ok<Project>(await admin().call('sites.projects.create', { type: 'funnel', name: `Booking funnel ${t}` }), 'the funnel');
    const first = funnel.pages[0];
    if (!first) throw new Error('the funnel has no step');
    const host = h.world.brands.find((b) => b.name === 'Harbor Digital')?.host ?? 'localhost';
    ok(await admin().call('sites.pages.update', { projectId: funnel.id, pageId: first.id, document: doc({ type: 'section', props: {}, children: [{ type: 'calendar', props: { link: `https://${host}${cal.link}` } }] }) }), 'the booking step: a Calendar block');
    ok(await admin().call('sites.pages.create', { projectId: funnel.id, name: 'Thank you', path: '/thank-you', document: doc({ type: 'section', props: {}, children: [{ type: 'heading', props: { text: `Thanks ${t}` } }] }) }), 'the next step');
    const live = ok<{ projects: Project[] }>(await admin().call('sites.projects.publish', { id: funnel.id }), 'publishing the funnel').projects[0]?.live;
    if (!live) throw new Error('the funnel has no live address');
    const page = await get(live.url);
    const frames = [...page.body.matchAll(/<iframe\b[^>]*src="([^"]+)"/g)].map((m) => (m[1] ?? '').replace(/&amp;/g, '&'));
    const booking = frames.find((src) => src.includes(cal.link)) ?? '';
    expect({ framed: booking !== '', next: booking ? new URL(booking).searchParams.get('next') : null }, `the frames: ${JSON.stringify(frames)}`).toEqual({ framed: true, next: '/thank-you' });
  });
});
