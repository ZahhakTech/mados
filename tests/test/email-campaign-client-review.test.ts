// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-account.ts';

let h: Harness;
let link: URL;
const name = 'April clinic workshop';
const subject = 'Reserve your seat for Thursday';
const heading = 'Welcome to River Clinic';
const instructions = 'Please arrive at the side entrance at four.';

beforeAll(async () => {
  h = await boot();
  const staff = rest(h, OWNER, 'Acme');
  const template = ok<{ id: string }>(await staff.call('email-templates.create', {
    name: 'Workshop invitation layout', subject: 'Default subject replaced by the campaign',
    document: [{ type: 'heading', props: { text: heading } }, { type: 'text', props: { text: instructions } }],
  }), 'save the email layout');
  const campaign = ok<{ id: string }>(await staff.call('email-campaigns.create', {
    name, subject, templateId: template.id, audience: { tags: ['workshop-interest'] },
  }), 'save the agency draft');
  const review = ok<{ url: string }>(await staff.call('campaigns.review-links.create', {
    id: campaign.id, email: 'client-owner@riverclinic.example',
  }), 'copy a link for the business owner');
  link = new URL(review.url);
}, 120_000);
afterAll(async () => { await h?.close(); });

for (const width of [390, 1366]) {
  it('lets the client read the campaign and its actual email before deciding at ' + width + 'px', async () => {
    const browser = await h.browser();
    const size = { width, height: 860 };
    const page = await browser.page({ host: link.host, ...(width === 390 ? { phone: size } : {}) });
    try {
      await page.setViewportSize(size);
      expect((await page.goto(link.href))?.status()).toBe(200);
      await page.getByTestId('campaign-review-approve').waitFor();
      expect(await page.getByTestId('campaign-review-reject').isVisible()).toBe(true);
      await expect.poll(async () => {
        const rendered = await Promise.all(page.frames().map(frame => frame.locator('body').innerText()));
        const text = rendered.join('\n');
        return [name, subject, heading, instructions].filter(value => !text.includes(value));
      }).toEqual([]);
    } finally { await page.context().close(); }
  }, 120_000);
}
