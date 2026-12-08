// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import {
  KIM,
  TEXTED_TOOLS,
  USER,
  V,
  channelAccount,
  fresh,
  freshPhone,
  numberOf,
  textIn,
  texted,
  without,
  type Conversation,
} from '../_support/messaging.ts';
import { BIRCH_ADMIN, loadIn, call, cast, done, entries, forbidden, lastEntry, mentions, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { STRANGER_TOOLS, person, talker, unreadMany } from './people.ts';
import { approvedOperator, unapprovedOperator } from '../_support/platform.ts';

async function inbox(h: Harness, expect: Expect, who = USER, input: In<typeof V.ConversationList> = {}) {
  return done(expect, rest(h, who), V.ConversationList, input, `${who} opens the inbox`);
}

function ids(list: { conversations: Conversation[] }): string[] {
  return list.conversations.map((c) => c.id);
}

async function unread(h: Harness, expect: Expect, who: string, id: string): Promise<number> {
  return (await done(expect, rest(h, who), V.ConversationGet, { id, markRead: false }, `${who} reads the conversation without opening it`)).unreadCount;
}

export const uses: BindingFile['uses'] = {
  'conversations.inbox.list.ac1': [...TEXTED_TOOLS, 'conversations.mark-read'],
  'conversations.inbox.list.ac2': [...TEXTED_TOOLS],
  'conversations.inbox.list.ac3': [...TEXTED_TOOLS],
  'conversations.inbox.list.ac4': [...TEXTED_TOOLS],
  'conversations.inbox.list.ac6': [...TEXTED_TOOLS],
  'conversations.inbox.list.ac7': [...TEXTED_TOOLS, 'operator-access.request', 'operator-access.decide'],
  'conversations.inbox.list.ac8': [...TEXTED_TOOLS],
  'conversations.inbox.filter.ac1': [...TEXTED_TOOLS, 'conversations.assign', 'conversations.mark-read'],
  'conversations.inbox.filter.ac2': [...TEXTED_TOOLS],
  'conversations.inbox.filter.ac3': [...TEXTED_TOOLS],
  'conversations.inbox.filter.ac4': [...TEXTED_TOOLS],
  'conversations.inbox.filter.ac5': [...TEXTED_TOOLS],
  'conversations.read-state.ac1': [...TEXTED_TOOLS, 'conversations.get', 'conversations.list'],
  'conversations.read-state.ac2': [...STRANGER_TOOLS, 'conversations.get'],
  'conversations.read-state.ac3': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.read-state.ac4': [...TEXTED_TOOLS, 'conversations.delete'],
  'conversations.read-state.ac5': [...STRANGER_TOOLS, 'conversations.get', 'activity-log.undo'],
  'conversations.inbox.list.ac5': [...TEXTED_TOOLS, 'conversations.mark-read'],
};

export const pending: BindingFile['pending'] = {
  'conversations.inbox.list.ac9': loadIn('inbox.test.ts'),
};

export default {
  'conversations.inbox.list.ac7': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const operator = unapprovedOperator(h, 'Harbor', 'Acme');
    forbidden(expect, await call(operator.driver('internal'), V.ConversationGet, { id: conversation.id, markRead: false }), "the Operator opening Ada's conversation with no approval from Acme");
    const { access } = await approvedOperator(h, expect, { operator });
    expect.ok(Date.parse(access.expiresAt) > Date.now(), 'the approved access has an expiry');
    const read = await done(expect, operator.driver('internal'), V.ConversationGet, { id: conversation.id, markRead: false }, "the Operator opening Ada's conversation once Acme approved");
    expect.equal(read.id, conversation.id, 'the read works');
    const logged = (await entries(h, conversation.id)).filter((e) => e.principalKind === 'operator' && e.principalId === operator.principal.id);
    expect.ok(logged.length > 0, "Acme's Activity log names the Operator who read it");
  },

  'conversations.inbox.list.ac1': async ({ h, expect }) => {
    const left = await done(expect, rest(h, USER), V.ConversationList, { filter: { unread: true }, limit: 100 }, 'listing what earlier steps left unread');
    if (left.conversations.length) await done(expect, rest(h, USER), V.MarkRead, { ids: left.conversations.map((c) => c.id) }, 'reading it');
    const a = await talker(h, expect, 'Ada Lovelace', fresh('Where is my order'));
    const b = await talker(h, expect, 'Bob', fresh('Can I come at 4'));
    for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) {
      const list = await done(expect, d, V.ConversationList, {}, `opening the inbox over ${d.surface}`);
      expect.equal(ids(list).slice(0, 2), [b.conversation.id, a.conversation.id], "Bob's conversation is first and Ada's second");
      for (const [conversation, text] of [[list.conversations[0], b.message.body], [list.conversations[1], a.message.body]] as const) {
        expect.equal([conversation?.channel, conversation?.lastMessage?.body, conversation?.unreadCount], ['sms', text, 1], 'each shows SMS, the last message and one unread');
      }
      expect.equal(list.unreadTotal, 2, 'the menu shows 2 unread');
    }
  },

  'conversations.inbox.list.ac2': async ({ h, expect }) => {
    await talker(h, expect);
    await withRole(h, USER, without('conversations', ['view']), async () => {
      forbidden(expect, await rest(h, USER).call(V.ConversationList.name, {}), 'opening the inbox without view in Conversations');
    });
  },

  'conversations.inbox.list.ac3': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    const a = await cast(h, expect, 'Ada Lovelace', { phone: freshPhone(), ownerId: userId(h, KIM) });
    const b = await person(h, expect, 'Bob');
    const adas = await texted(h, expect, a, fresh('Hello from Ada'));
    const bobs = await texted(h, expect, b, fresh('Hello from Bob'));
    await withRole(h, KIM, 'assigned', async () => {
      const list = await inbox(h, expect, KIM);
      expect.ok(ids(list).includes(adas.conversation.id), "Ada's conversation shows");
      expect.ok(!ids(list).includes(bobs.conversation.id), "Bob's does not");
      const unreadOnly = await inbox(h, expect, KIM, { filter: { unread: true } });
      expect.equal(list.unreadTotal, unreadOnly.count, 'the unread count covers only what she sees');
      expect.ok(unreadOnly.conversations.every((c) => c.contactId !== b.id), "and not Bob's");
    });
  },

  'conversations.inbox.list.ac4': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    expect.refused(await rest(h, BIRCH_ADMIN, 'Birch').call(V.ConversationGet.name, { id: conversation.id }), 'not_found', "the Admin of Birch fetches Ada's conversation");
  },

  'conversations.inbox.list.ac6': async ({ h, expect }) => {
    await talker(h, expect);
    const outcome = await rest(h, USER).call(V.ConversationList.name, { limit: 1000 });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a page of 1,000 through REST', 'limit'), ['100'], 'the error says the limit is 100');
  },

  'conversations.inbox.list.ac8': async ({ h, expect }) => {
    const a = await talker(h, expect);
    const b = await talker(h, expect, 'Bob');
    await channelAccount(h, expect, 'Birch main number');
    const z = await cast(h, expect, 'Zygmunt', { phone: freshPhone() });
    await textIn(h, expect, { from: z.phone ?? '', to: numberOf('Birch main number'), body: fresh('Hello Birch') }, 'Zygmunt texts Birch');
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const list = await done(expect, assistant, V.ConversationList, { filter: { unread: true } }, 'the assistant lists unread conversations');
    expect.ok(ids(list).includes(a.conversation.id) && ids(list).includes(b.conversation.id), 'it gets both, with the fields the inbox shows (the contract)');
    expect.ok(list.conversations.every((c) => c.contactId !== z.id), 'and nothing from Birch');
  },

  'conversations.inbox.filter.ac1': async ({ h, expect }) => {
    const a = await talker(h, expect);
    const b = await talker(h, expect, 'Bob');
    await done(expect, rest(h, USER), V.Assign, { id: a.conversation.id, assigneeId: userId(h, USER) }, 'assigning Ada to Sam');
    await done(expect, rest(h, USER), V.MarkRead, { ids: [b.conversation.id] }, "reading Bob's");
    const list = await inbox(h, expect, USER, { filter: { unread: true, assignee: userId(h, USER) } });
    expect.equal(ids(list), [a.conversation.id], "only Ada's conversation shows");
    expect.equal(list.count, 1, 'and the count says 1');
  },

  'conversations.inbox.filter.ac2': async ({ h, expect }) => {
    const sales = await channelAccount(h, expect, 'Acme sales number');
    const a = await talker(h, expect);
    const b = await person(h, expect, 'Bob');
    const bobs = await texted(h, expect, b, fresh('Hi sales'), 'Acme sales number');
    const list = await inbox(h, expect, USER, { filter: { channelAccountId: sales.id } });
    expect.ok(ids(list).includes(bobs.conversation.id) && !ids(list).includes(a.conversation.id), "only Bob's conversation shows");
    expect.ok(list.conversations.every((c) => c.channelAccountId === sales.id), 'every result is on Acme sales number');
  },

  'conversations.inbox.filter.ac3': async ({ h, expect }) => {
    const b = await talker(h, expect, 'Bob');
    await withRole(h, KIM, 'assigned', async () => {
      const list = await inbox(h, expect, KIM, { filter: { unread: true } });
      expect.ok(list.conversations.every((c) => c.contactId !== b.contact.id), "Bob's conversations are absent");
      expect.equal(list.count, list.conversations.length, 'and the count does not include them');
    });
  },

  'conversations.inbox.filter.ac4': async ({ h, expect }) => {
    const birch = await channelAccount(h, expect, 'Birch main number');
    const outcome = await rest(h, USER).call(V.ConversationList.name, { filter: { channelAccountId: birch.id } });
    mentions(expect, refused(expect, outcome, 'invalid_input', "filtering by Birch main number's id", 'filter.channelAccountId'), ['not found'], 'the error says the Channel account is not found');
  },

  'conversations.inbox.filter.ac5': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    const a = await cast(h, expect, 'Ada Lovelace', { phone: freshPhone(), tags: ['vip'] });
    const b = await person(h, expect, 'Bob');
    const adas = await texted(h, expect, a, fresh('vip question'));
    const bobs = await texted(h, expect, b, fresh('plain question'));
    const list = await inbox(h, expect, USER, { filter: { tags: ['vip'], channel: 'sms' } });
    expect.ok(ids(list).includes(adas.conversation.id) && !ids(list).includes(bobs.conversation.id), "only Ada's conversation shows");
  },

  'conversations.read-state.ac1': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const before = { sam: (await inbox(h, expect, USER)).unreadTotal, kim: (await inbox(h, expect, KIM)).unreadTotal };
    await done(expect, rest(h, USER), V.ConversationGet, { id: conversation.id }, 'Sam opens it');
    expect.equal([await unread(h, expect, USER, conversation.id), await unread(h, expect, KIM, conversation.id)], [0, 0], 'it is read for Sam and Kim');
    expect.equal({ sam: (await inbox(h, expect, USER)).unreadTotal, kim: (await inbox(h, expect, KIM)).unreadTotal }, { sam: before.sam - 1, kim: before.kim - 1 }, 'the menu count drops by one for both');
  },

  'conversations.read-state.ac2': async ({ h, expect }) => {
    const all = await unreadMany(h, expect, 40);
    const read = await done(expect, rest(h, USER), V.MarkRead, { ids: all }, 'marking all 40 read');
    expect.ok(read.conversations.every((c) => c.unreadCount === 0), 'all 40 are read');
    for (const id of [all[0], all[39]]) expect.equal(await unread(h, expect, USER, id ?? ''), 0, 'read when read back');
    const first = await lastEntry(h, all[0] ?? '');
    const last = await lastEntry(h, all[39] ?? '');
    expect.equal(first.id, last.id, 'one grouped Activity log entry');
    expect.equal(new Set(first.lines.map((l) => l.recordId)).size, 40, 'covering all 40');
    expect.equal({ kind: first.principalKind, id: first.principalId }, { kind: 'user', id: userId(h, USER) }, 'naming the User');
  },

  'conversations.read-state.ac3': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await withRole(h, USER, without('conversations', ['view']), async () => {
      forbidden(expect, await rest(h, USER).call(V.MarkRead.name, { ids: [conversation.id] }), 'marking it read without view in Conversations');
    });
    expect.ok((await unread(h, expect, KIM, conversation.id)) > 0, 'it stays unread');
  },

  'conversations.read-state.ac4': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await done(expect, rest(h, USER), V.ConversationDelete, { ids: [conversation.id] }, "deleting Ada's conversation");
    await done(expect, rest(h, USER), V.MarkUnread, { ids: [conversation.id] }, 'marking a conversation in the trash unread');
  },

  'conversations.read-state.ac5': async ({ h, expect }) => {
    const all = await unreadMany(h, expect, 40);
    const d = rest(h, USER);
    await done(expect, d, V.MarkRead, { ids: all }, 'marking 40 read');
    await undoLast(h, expect, d, all[0] ?? '', 'undoing');
    for (const id of all) expect.ok((await unread(h, expect, USER, id)) > 0, 'unread again');
  },

  'conversations.inbox.list.ac5': async ({ h, expect }) => {
    const bob = await cast(h, expect, 'Bob');
    const ada = await cast(h, expect, 'Ada Lovelace');
    const earlier = await texted(h, expect, bob, fresh('Hi, it is Bob'));
    await done(expect, rest(h, USER), V.MarkRead, { ids: [earlier.conversation.id] }, "reading Bob's conversation");
    await texted(h, expect, ada, fresh('Hi, it is Ada'));
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'conversations'));
    const top = page.getByTestId('conversation-row').first();
    expect.ok(await top.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false), 'the inbox is open with conversations');
    const menu = page.locator('a[data-module="conversations"]');
    const count = async () => Number((/(\d[\d,]*)\s*$/.exec((await menu.innerText()).trim())?.[1] ?? '0').replace(/,/g, ''));
    const settled = Date.now() + 5_000;
    while (Date.now() < settled && (await count()) === 0) await new Promise((resolve) => setTimeout(resolve, 200));
    const before = await count();
    const body = fresh('Bob again');
    await textIn(h, expect, { from: bob.phone ?? '', body }, 'Bob sends a new SMS');
    const sent = Date.now();
    let moved = false;
    let risen = false;
    while (Date.now() - sent < 2_000 && !(moved && risen)) {
      moved = (await top.innerText().catch(() => '')).includes(body);
      risen = (await count()) === before + 1;
      if (!(moved && risen)) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect.ok(moved, `Bob's conversation moves to the top within 2 seconds, without a reload: the top row reads '${(await top.innerText().catch(() => '')).replace(/\s+/g, ' ')}'`);
    expect.ok(risen, `the menu count rises by one within 2 seconds: ${before} before, ${await count()} now`);
  },
} satisfies Bindings;
