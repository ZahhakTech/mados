// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { ok, rest } from './attack-account.ts';

let h: Harness;

beforeAll(async () => { h = await boot({ template: await acceptanceTemplate() }); }, 180_000);
afterAll(async () => { await h?.close(); });

it('Build with AI on Webinars schedules the requested draft and opens its registration page in the editor', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme', timezoneId: 'UTC' });
  try {
    await page.goto(browser.path('Acme', 'sites?type=webinar'));
    await page.getByTestId('build-with-ai').click();
    const dialog = page.getByTestId('create-project-dialog');
    await dialog.getByTestId('create-webinar-session').waitFor({ timeout: 10_000 });
    const submit = dialog.getByTestId('create-project-submit');
    expect(await submit.isDisabled()).toBe(true);
    const name = 'Keeping the workshop ledger';
    await dialog.getByTestId('create-project-name').fill(name);
    expect(await submit.isDisabled()).toBe(true);
    const starts = new Date(h.clock.now() + 14 * 24 * 60 * 60_000);
    starts.setUTCHours(14, 15, 0, 0);
    await dialog.getByTestId('create-webinar-starts').fill(starts.toISOString().slice(0, 16));
    await dialog.getByTestId('create-webinar-minutes').fill('45');
    const creation = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/sites/webinars/create');
    await submit.click();
    const result = await creation;
    expect(result.status()).toBe(200);
    const { data } = await result.json() as { data: { project: { id: string }; webinarId: string } };
    expect(data.webinarId).toBe(data.project.id);
    await page.waitForURL(url => url.pathname === browser.path('Acme', 'sites/' + data.webinarId + '/editor'));
    const currentPage = page.getByTestId('editor-page-picker');
    await currentPage.waitFor();
    expect(await currentPage.innerText()).toBe('Registration');
    const staff = rest(h, 'Acme Admin', 'Acme');
    const saved = ok<{ name: string; type: string; status: string; live: unknown; pages: { name: string; path: string }[] }>(
      await staff.call('sites.projects.get', { id: data.webinarId }), 'reopen the draft as the organizer',
    );
    expect(saved).toMatchObject({ name, type: 'webinar', status: 'draft', live: null });
    expect(saved.pages.map(({ name, path }) => [name, path])).toEqual([['Registration', '/'], ['Confirmation', '/confirmed'], ['Watch', '/watch']]);
    const webinar = ok<{ sessions: { startsAt: string; mode: string; durationMinutes: number }[]; registrants: number }>(
      await staff.call('sites.webinars.get', { webinarId: data.webinarId }), 'read the stored schedule',
    );
    expect(webinar.registrants).toBe(0);
    expect(webinar.sessions).toHaveLength(1);
    expect(webinar.sessions[0]).toMatchObject({ startsAt: starts.toISOString(), mode: 'live', durationMinutes: 45 });
  } finally { await page.context().close(); }
}, 120_000);

it('ordinary Webinar New keeps the choice of method and Website Build with AI opens Website Studio', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme', phone: { width: 390, height: 844 } });
  try {
    await page.goto(browser.path('Acme', 'sites?type=webinar'));
    await page.getByTestId('create-project').click();
    const dialog = page.getByTestId('create-project-dialog');
    await dialog.getByText('Create manually', { exact: true }).click();
    await dialog.getByTestId('create-project-next').click();
    await dialog.getByTestId('create-webinar-session').waitFor();
    expect(await dialog.getByTestId('create-type-chosen').innerText()).toContain('Webinar');
    await page.goto(browser.path('Acme', 'sites?type=website'));
    await page.getByTestId('build-with-ai').click();
    const studio = page.getByTestId('ai-studio');
    await studio.waitFor();
    expect(await studio.getAttribute('data-type')).toBe('website');
  } finally { await page.context().close(); }
}, 120_000);
