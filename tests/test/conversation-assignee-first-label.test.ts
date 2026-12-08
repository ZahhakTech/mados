// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { openChat, visitorWrite, widget } from './attack-channels.ts';
import { OWNER, bootConversations, fresh, ok, rest } from './attack-conversations.ts';

let h: Harness;
let conversationId: string;
beforeAll(async () => {
  h = await bootConversations();
  const chat = await widget(h);
  const body = fresh('Can Sam help me book a visit?');
  ok(await visitorWrite(h, chat.key, await openChat(h, chat.key), body), 'start the visitor conversation');
  const inbox = ok<{ conversations: { id: string; lastMessage: { body: string } | null }[] }>(
    await rest(h).call('conversations.list', { limit: 50 }), 'read the Inbox',
  );
  const thread = inbox.conversations.find(conversation => conversation.lastMessage?.body === body);
  if (!thread) throw new Error('Missing visitor conversation');
  conversationId = thread.id;
  ok(await rest(h).call('conversations.assign', { id: conversationId, assigneeId: h.world.user('Sam').id }), 'assign Sam');
}, 120_000);
afterAll(async () => { await h?.close(); });

it('shows the saved colleague name as the first assignment label after the staff directory arrives', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const release = Promise.withResolvers<void>();
  try {
    await page.setViewportSize({ width: 1366, height: 860 });
    await page.route(url => url.pathname === '/api/users/list', async route => {
      await release.promise;
      await route.continue();
    });
    const requested = page.waitForRequest(request => new URL(request.url()).pathname === '/api/users/list');
    await page.goto(browser.path('Acme', 'conversations/' + conversationId), { waitUntil: 'domcontentloaded' });
    await requested;
    const header = page.getByTestId('thread-header').filter({ has: page.getByTestId('assign') });
    await header.waitFor({ state: 'visible' });
    expect(await header.getByText('Assigned to another User', { exact: true }).isVisible()).toBe(false);
    release.resolve();
    await header.getByTestId('conversation-assignee').filter({ hasText: h.world.user('Sam').name }).waitFor();
  } finally {
    release.resolve();
    await page.context().close();
  }
}, 120_000);
