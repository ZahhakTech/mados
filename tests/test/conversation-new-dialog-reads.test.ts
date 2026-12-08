// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootBulk, readyToText } from './attack-bulk-send.ts';
import { ok, OWNER, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => { h = await bootBulk(); await readyToText(h); }, 180_000);
afterAll(async () => { await h?.close(); });

const senderList = (url: URL) => url.pathname.endsWith('/api/channel-accounts/list') && !url.searchParams.has('includeDisconnected');

it('reads new-message sender accounts on demand when the Inbox opens its composer', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const reads: string[] = [];
  page.on('request', req => { if (senderList(new URL(req.url()))) reads.push(req.url()); });
  try {
    await page.goto(browser.path('Acme', 'conversations'));
    const open = page.getByTestId('new-message-open');
    await open.waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads).toEqual([]);
    await open.click();
    await page.getByTestId('new-message').waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads.length).toBeGreaterThan(0);
  } finally { await page.context().close(); }
}, 180_000);

it('holds the Send button and keyboard shortcut until the Contact’s sender is known, then keeps the draft and sends one SMS', async () => {
  const phone = '+12025550184';
  const person = ok<{ id: string }>(await rest(h).call('contacts.create', {
    firstName: 'Amira', lastName: 'Bennett', phone, email: 'amira@example.com',
  }), 'make a Contact with both addresses');
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const writes: string[] = [];
  page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/api/conversations/send')) writes.push(req.postData() ?? ''); });
  let resume: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let requested = false;
  await page.route(senderList, async route => { requested = true; await gate; await route.continue(); });
  const body = 'Your appointment is confirmed for Thursday.';
  try {
    await page.goto(browser.path('Acme', 'contacts/' + person.id));
    const open = page.getByTestId('contact-conversation-new');
    await open.click();
    const dialog = page.getByTestId('new-message');
    await expect.poll(() => requested).toBe(true);
    const input = dialog.getByTestId('new-message-body');
    await input.fill(body);
    const send = dialog.getByTestId('new-message-send');
    expect(await send.isDisabled()).toBe(true);
    await input.press('Control+Enter');
    expect(writes).toEqual([]);
    resume();
    await dialog.getByTestId('new-message-from').waitFor();
    expect(await input.inputValue()).toBe(body);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await open.click();
    expect(await input.inputValue()).toBe(body);
    await send.click();
    await dialog.waitFor({ state: 'hidden' });
    await h.dispatch?.settle();
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]!)).toMatchObject({ contactId: person.id, channel: 'sms', body });
    const rows = await h.pools.admin.query<{ channel: string; status: string; body: string }>(
      "SELECT channel, status, body FROM messages WHERE contact_id=$1 AND direction='outbound'", [person.id]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ channel: 'sms', status: 'sent' });
    expect(rows.rows[0]?.body.split('\n')[0]).toBe(body);
    expect(h.fakes.sms.sent.filter(message => message.to === phone && message.body.includes(body))).toHaveLength(1);
  } finally { resume(); await page.context().close(); }
}, 180_000);
