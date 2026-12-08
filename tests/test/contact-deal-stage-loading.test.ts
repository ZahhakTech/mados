// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-account.ts';

let h: Harness;
let contactId: string;
let conversationId: string;

beforeAll(async () => {
  h = await boot();
  const staff = rest(h, OWNER, 'Acme');
  const contact = ok<{ id: string }>(await staff.call('contacts.create', { firstName: 'Mira', email: 'mira@baysidedental.example' }), 'save the customer');
  contactId = contact.id;
  const sent = ok<{ conversationId: string }>(
    await staff.call('conversations.send', { contactId, channel: 'email', subject: 'Site visit', body: 'Tuesday morning works.' }), 'start the conversation',
  );
  conversationId = sent.conversationId;
  const pipeline = ok<{ id: string; stages: { id: string }[] }>(
    await staff.call('pipelines.create', { name: 'Site visits', stages: [{ name: 'Survey booked' }] }), 'create the pipeline',
  );
  ok(await staff.call('opportunities.create', {
    name: 'Hilltop survey', pipelineId: pipeline.id, stageId: pipeline.stages[0]?.id, contactId, value: { amountMicros: 725_000_000 },
  }), 'record the survey');
}, 120_000);

afterAll(async () => { await h?.close(); });

for (const surface of ['contact', 'inbox']) {
  it('first shows the complete Opportunity when the pipeline read is delayed on the ' + surface, async () => {
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    const release = Promise.withResolvers<void>();
    try {
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.route(url => url.pathname === '/api/pipelines/list', async route => {
        await release.promise;
        await route.continue();
      });
      const lookup = page.waitForRequest(request => new URL(request.url()).pathname === '/api/pipelines/list');
      const path = surface === 'contact' ? 'contacts/' + contactId : 'conversations/' + conversationId;
      await page.goto(browser.path('Acme', path), { waitUntil: 'domcontentloaded' });
      await lookup;
      const panel = page.getByTestId(surface === 'contact' ? 'record-page' : 'contact-panel').first();
      await panel.getByTestId('record-name').first().waitFor();
      const row = panel.getByTestId('glance-deal');
      expect(await row.isVisible()).toBe(false);
      release.resolve();
      await row.getByRole('link', { name: 'Hilltop survey' }).waitFor();
      const shown = await row.innerText();
      expect(shown).toContain('Survey booked');
      expect(shown).toContain('725');
    } finally {
      release.resolve();
      await page.context().close();
    }
  }, 120_000);
}
