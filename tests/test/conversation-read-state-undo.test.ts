// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { bootConversations, connectNumber, contact, ok, rest, stored, textIn } from './attack-conversations.ts';

let h: Harness;
let number: string;
beforeAll(async () => {
  h = await bootConversations();
  number = (await connectNumber(h, 'Acme')).number;
}, 90_000);
afterAll(async () => { await h?.close(); });

async function incoming(name: string) {
  const person = await contact(h, { firstName: name });
  const body = 'Can we arrange a visit, please? From ' + name;
  expect(await textIn(h, person.phone!, number, body)).toBe(200);
  const [message] = await stored(h, body);
  if (!message) throw Error('no incoming SMS was recorded');
  return { id: message.conversation_id, contactId: person.id };
}

function entry(out: Outcome) {
  if (!out.ok || !out.operation?.entryId) throw Error('expected a logged Inbox change');
  return out.operation.entryId;
}

async function undo(entryId: string) {
  const done = ok<{ conflicts: unknown[]; entryId: string }>(await rest(h).call('activity-log.undo', { entryId }), 'undo the selected Activity entry');
  expect(done.conflicts).toEqual([]);
  return done.entryId;
}

it('undoing and redoing a star keeps an incoming conversation read after a teammate opens it', async () => {
  const { id, contactId } = await incoming('Holly');
  const owner = rest(h);
  const listed = async () => ok<{ unreadTotal: number; conversations: { id: string }[] }>(
    await owner.call('conversations.list', { filter: { contactId, unread: true } }), 'list unread conversations',
  );
  const before = await listed();
  expect(before.conversations.map(c => c.id)).toEqual([id]);
  const star = entry(await owner.call('conversations.update', { id, starred: true }));
  const line = await h.pools.admin.query('SELECT before, after FROM activity_log_lines WHERE entry_id=$1 AND record_id=$2', [star, id]);
  expect(line.rows).toMatchObject([{ before: { starred: false, unreadCount: 1 }, after: { starred: true, unreadCount: 1 } }]);

  const storedRead = async () => (await h.pools.admin.query<{ at: string | null; version: string }>(
    'SELECT read_at::text AS at, version::text FROM conversations WHERE sub_account_id=$1 AND id=$2', [h.world.subAccount('Acme').id, id],
  )).rows[0]!;
  const original = await storedRead();
  const browser = await h.browser();
  const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
  const row = page.locator('[data-testid="conversation-row"][href$="/' + id + '"]');
  const inbox = browser.path('Acme', 'conversations');
  try {
    await page.goto(inbox);
    await row.getByTestId('unread-count').waitFor();
    await row.click();
    await page.waitForURL(url => url.pathname.endsWith('/' + id));
    await expect.poll(async () => (await storedRead()).at).not.toBeNull();
    const opened = await storedRead();
    expect(opened.version).toBe(original.version);
    const assertRead = async (starred: boolean) => {
      const thread = ok(await owner.call('conversations.get', { id, markRead: false }), 'inspect the thread without marking it read');
      expect(thread).toMatchObject({ id, unreadCount: 0, starred });
      expect(await listed()).toMatchObject({ unreadTotal: before.unreadTotal - 1, conversations: [] });
      expect((await storedRead()).at).toBe(opened.at);
      await page.goto(inbox);
      await row.waitFor();
      expect(await row.getAttribute('data-unread')).toBe('false');
      expect(await row.getByTestId('unread-count').count()).toBe(0);
    };
    await assertRead(true);
    const inverse = await undo(star);
    await assertRead(false);
    await undo(inverse);
    await assertRead(true);
  } finally { await page.context().close(); }
}, 90_000);

it('undoing an explicit mark unread still restores the read count and redoing restores the badge count', async () => {
  const { id } = await incoming('Marta');
  const owner = rest(h);
  ok(await owner.call('conversations.get', { id }), 'open Marta’s thread');
  const marked = entry(await owner.call('conversations.mark-unread', { ids: [id] }));
  const peek = async () => ok(await owner.call('conversations.get', { id, markRead: false }), 'read the count');
  expect(await peek()).toMatchObject({ unreadCount: 1 });
  const inverse = await undo(marked);
  expect(await peek()).toMatchObject({ unreadCount: 0 });
  await undo(inverse);
  expect(await peek()).toMatchObject({ unreadCount: 1 });
}, 30_000);
