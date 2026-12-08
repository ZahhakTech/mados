// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { ACME_MAIN, readyToText } from '../test/attack-bulk-send.ts';
import { bootRecords } from '../test/attack-records.ts';
import { ADMIN, bootedAt, contactSql, copyRows, measure, note, ok, report, requireTestMachine, rest, seedAcme, seededIds, settled, timedCall } from './seed.ts';

const CONTACTS = 5_000_000;
const CONVERSATIONS = 2_000_000;
const PAGE_MS = 300;
const MIN = 60_000;
const TOKEN = 'TPLX';
const TEMPLATE_PHONE = '+14045550123';

let h: Harness;
let since = '';
let templateConversation = '';

interface Listed {
  conversations: { id: string; lastActivityAt: string }[];
  count: number;
  unreadTotal: number;
  cursor: string | null;
}

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  since = await bootedAt(h);
  const seeded = await seedAcme(h, { contacts: CONTACTS, companies: 0, linked: 0, valued: 0 });
  note(`SCALE seed: ${CONTACTS} Contacts in ${seeded.seconds} s`);

  await readyToText(h);
  const contact = ok<{ id: string }>(await rest(h, ADMIN).call('contacts.create', { firstName: 'Inbox', lastName: 'Template', phone: TEMPLATE_PHONE }), 'adding the template Contact');
  const body = `Where is my order ${TOKEN}`;
  const posted = await h.fakes.sms.receive({ from: TEMPLATE_PHONE, to: ACME_MAIN, body });
  if (posted.status < 200 || posted.status >= 300) throw new Error(`the template text was refused: status ${posted.status}`);
  let message: { id: string; conversation_id: string } | undefined;
  for (let waited = 0; !message && waited < 60_000; waited += 250) {
    message = (await h.pools.admin.query<{ id: string; conversation_id: string }>('SELECT id, conversation_id FROM messages WHERE sub_account_id = $1 AND body = $2', [seeded.subAccountId, body])).rows[0];
    if (!message) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!message) throw new Error('the template text never reached a conversation');
  templateConversation = message.conversation_id;

  const started = performance.now();
  const conversation = seededIds('conversation');
  const entry = seededIds('message');
  const ids = { [contact.id]: contactSql('i'), [message.conversation_id]: conversation.sql('i'), [message.id]: entry.sql('i') };
  const when = `timestamptz '2026-01-01 00:00:00+00' + i * interval '10 seconds'`;
  const unread = 'i % 20 = 0';
  await copyRows(h, 'conversations', CONVERSATIONS, {
    where: 't.sub_account_id = $1 AND t.id = $2',
    params: [seeded.subAccountId, message.conversation_id],
    ids,
    set: {
      last_activity_at: when,
      created_at: when,
      unread_count: `CASE WHEN ${unread} THEN 1 ELSE 0 END`,
      awaiting_reply_since: `CASE WHEN ${unread} THEN ${when} ELSE NULL END`,
    },
  });
  await copyRows(h, 'messages', CONVERSATIONS, {
    where: 't.sub_account_id = $1 AND t.id = $2',
    params: [seeded.subAccountId, message.id],
    ids,
    token: TOKEN,
    set: { at: when, created_at: when, taken_at: when, external_id: `CASE WHEN t.external_id IS NULL THEN NULL ELSE t.external_id || '-' || i END` },
  });
  note(`SCALE seed: ${CONVERSATIONS} conversations copied in ${Math.round((performance.now() - started) / 1000)} s`);
}, 60 * MIN);

beforeEach(async (context) => {
  note(`START ${context.task.name}`);
  await settled(h, since, context.task.name);
});

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

const admin = () => rest(h, ADMIN);

describe('An inbox of 2 million conversations among 5 million Contacts', { timeout: 20 * MIN }, () => {
  it('lists every conversation, newest first, with the template on top', async () => {
    const page = (await timedCall<Listed>(h, admin(), 'conversations.list', { limit: 50 }, 'opening the inbox')).data;
    expect(page.count, 'the count holds every copied conversation').toBeGreaterThanOrEqual(CONVERSATIONS);
    expect(page.unreadTotal, "the menu's unread count holds every 20th").toBeGreaterThanOrEqual(CONVERSATIONS / 20);
    expect(page.conversations.length, 'a full first page').toBe(50);
    const times = page.conversations.map((c) => Date.parse(c.lastActivityAt));
    expect(times, 'newest activity first').toEqual([...times].sort((a, b) => b - a));
    expect(page.conversations.some((c) => c.id === templateConversation), "the template's conversation, the newest, is on the first page").toBe(true);
  });

  it('regression: conversations.inbox.list.ac9: opening the inbox answers its first page within 300 ms at p95 with 2 million conversations', async () => {
    const t = await measure(30, async () => (await timedCall(h, admin(), 'conversations.list', { limit: 50 }, 'opening the inbox')).ms, 3);
    expect(t.p95, report('conversations.list first page', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });
});
