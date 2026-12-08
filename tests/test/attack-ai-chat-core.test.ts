// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { admin, draftAgent } from './attack-ai.ts';
import { ok } from './attack-prompt-injection.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
  browser = await h.browser();
}, 600_000);
afterAll(async () => {
  await h.close();
});

it("regression: picking a Live AI agent on the chat widget's page and saving puts that agent on the widget", async () => {
  const agent = await draftAgent(h, 'Web chat desk', { instructions: { prompt: 'Answer questions about Acme politely.' } });
  ok(await admin(h).call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
  const widget = ok<{ id: string }>(await admin(h).call('sites.chat-widgets.create', { name: 'Acme site chat', allowedHosts: [] }), 'making the widget');

  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  await page.goto(browser.path('Acme', 'sites?type=chat-widget'));
  await page.getByText('Acme site chat').first().click();
  const editor = page.getByTestId('widget-page');
  await editor.waitFor();
  await editor.getByTestId('widget-tab-agent').click();
  await editor.locator('#widget-agent').click();
  await page.getByRole('option', { name: 'Web chat desk' }).click();
  await expect.poll(() => editor.innerText()).toContain('Always');
  await editor.locator('#widget-ai-notice').fill('You are chatting with an AI assistant.');
  await editor.getByTestId('widget-save').click();
  await expect.poll(() => page.locator('body').innerText(), { timeout: 15_000 }).toMatch(/Chat widget saved|Not saved/);

  const saved = ok<{ agentId: string | null; agentMode: string }>(await admin(h).call('sites.chat-widgets.get', { id: widget.id }), 'reading the widget');
  expect({ agentId: saved.agentId, agentMode: saved.agentMode }).toEqual({ agentId: agent.id, agentMode: 'always' });
}, 5 * 60_000);
