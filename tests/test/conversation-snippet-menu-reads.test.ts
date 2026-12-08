// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { bootBulk, readyToText } from './attack-bulk-send.ts';
import type { MessageOut } from './attack-conversations.ts';
import { ok, OWNER, rest } from './attack-records.ts';

it('opens snippets on demand, inserts a saved reply from the keyboard or library, and sends it once', async () => {
  const h = await bootBulk();
  try {
    await readyToText(h);
    const d = rest(h);
    const phone = '+12025550188';
    const person = ok<{ id: string }>(await d.call('contacts.create', { firstName: 'Rose', phone }), 'add the recipient');
    const thread = ok<{ conversationId: string }>(await d.call('conversations.send', {
      channel: 'sms', contactId: person.id, body: 'Thank you for your appointment enquiry.',
    }), 'open the text thread');
    const name = 'Friday opening hours';
    const folder = 'Front desk';
    const text = 'We open at nine on Friday.';
    ok(await d.call('conversations.snippets.create', { name, folder, body: text }), 'save the reply in its folder');
    await h.dispatch?.settle();
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    const reads: string[] = [];
    page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/api/conversations/snippets/list')) reads.push(req.url()); });
    try {
      await page.goto(browser.path('Acme', 'conversations/' + thread.conversationId));
      const menu = page.getByTestId('snippets-open');
      await menu.waitFor();
      await page.waitForLoadState('networkidle');
      expect(reads).toEqual([]);
      await menu.press('ArrowDown');
      const option = page.getByTestId('snippet-option').filter({ hasText: name });
      await option.waitFor();
      expect(await page.getByTestId('snippet-folder').filter({ hasText: folder }).isVisible()).toBe(true);
      expect(reads.length).toBeGreaterThan(0);
      await option.press('Enter');
      const body = page.getByTestId('composer-body');
      expect(await body.inputValue()).toBe(text);
      await body.fill('');
      await menu.click();
      await page.getByTestId('snippets-browse').click();
      await page.getByTestId('snippet-librarys-search').fill(name);
      await page.getByTestId('snippet-library-use-' + name).click();
      expect(await body.inputValue()).toBe(text);
      const [sent] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/api/conversations/send')),
        page.getByTestId('composer-send').click(),
      ]);
      expect(sent.ok()).toBe(true);
      const receipt = (await sent.json() as { data: MessageOut }).data;
      expect(receipt).toMatchObject({ conversationId: thread.conversationId, contactId: person.id, channel: 'sms', body: text });
      await expect.poll(() => body.inputValue(), { timeout: 10_000 }).toBe('');
      await h.dispatch?.settle();
      expect(h.fakes.sms.sent.filter(message => message.to === phone && message.body.includes(text))).toHaveLength(1);
      const history = ok<{ messages: MessageOut[] }>(await d.call('conversations.messages.list', { conversationId: thread.conversationId }), 'read back the sent reply');
      expect(history.messages.filter(message => message.body === text).map(message => message.id)).toEqual([receipt.id]);
      await menu.click();
      await page.getByTestId('snippets-manage').click();
      await page.waitForURL(url => url.pathname.endsWith('/conversations/snippets'));
      await page.getByText(name, { exact: true }).first().waitFor();
    } finally { await page.context().close(); }
  } finally { await h.close(); }
}, 180_000);
