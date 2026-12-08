// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, mailbox, mailToSam, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { KIM, USER, V, fresh, sms } from '../_support/messaging.ts';
import { ringIn } from '../_support/phone.ts';
import { ADMIN, done, poll, rest, userId, withRole } from '../_support/steps.ts';
import { person, talker } from '../conversations/people.ts';

interface Call {
  direction: string;
  result: string;
  durationSeconds: number | null;
}
interface Row {
  id: string;
  contactId: string;
  lastActivityAt: string;
  lastMessage: { id: string; kind: string; direction: string; body: string; at: string; call?: Call | null } | null;
  draft: { body: string; savedAt: string; suggested?: boolean } | null;
}
interface Listed {
  conversations: Row[];
  count: number;
  cursor: string | null;
}

async function every(expect: Expect, d: Driver, input: Record<string, unknown>, what: string, limit = 7): Promise<{ rows: Row[]; count: number; pages: number }> {
  const rows: Row[] = [];
  let cursor: string | null = null;
  let count = -1;
  let pages = 0;
  for (;;) {
    const page: Listed = expect.done<Listed>(await d.call('conversations.list', { ...input, limit, ...(cursor ? { cursor } : {}) }), `${what}, page ${pages + 1}`);
    if (count < 0) count = page.count;
    rows.push(...page.conversations);
    pages++;
    cursor = page.cursor;
    if (!cursor || pages > 400) break;
  }
  return { rows, count, pages };
}

const idsOf = (rows: readonly Row[]) => rows.map((r) => r.id);

async function sameTurnedRound(expect: Expect, d: Driver, input: Record<string, unknown>, what: string): Promise<string[]> {
  const newest = await every(expect, d, input, `${what}, newest first`);
  const oldest = await every(expect, d, { ...input, sort: 'oldest' }, `${what}, oldest first`);
  expect.equal(newest.rows.length, newest.count, `${what}: newest first's count (${newest.count}) is the rows it pages through (${newest.rows.length})`);
  const ids = idsOf(oldest.rows);
  expect.equal(new Set(ids).size, ids.length, `${what}: oldest first lists no conversation twice over ${oldest.pages} pages`);
  expect.equal(oldest.rows.length, oldest.count, `${what}: oldest first's count (${oldest.count}) is the rows it pages through`);
  expect.equal(oldest.count, newest.count, `${what}: oldest first counts what newest first counts`);
  expect.equal(ids, [...idsOf(newest.rows)].reverse(), `${what}: oldest first is newest first turned round`);
  const times = oldest.rows.map((r) => Date.parse(r.lastActivityAt));
  const back = times.findIndex((t, i) => i > 0 && t < (times[i - 1] ?? 0));
  expect.ok(back === -1, `${what}: oldest first never goes back in time (row ${back} at ${oldest.rows[back]?.lastActivityAt ?? ''} after ${oldest.rows[back - 1]?.lastActivityAt ?? ''})`);
  return ids;
}

async function settle(h: Harness): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await h.engine?.settle();
}

async function within(ms: number, check: () => Promise<boolean>): Promise<boolean> {
  try {
    await poll(async () => ((await check()) ? true : null), 'the check', ms);
    return true;
  } catch {
    return false;
  }
}

async function opened(h: Harness, expect: Expect, id: string, who = USER, d: Driver = rest(h, who)): Promise<Row> {
  return expect.done<Row>(await d.call('conversations.get', { id, markRead: false }), `${who} reads the conversation`);
}

async function lastMessagesHold(h: Harness, expect: Expect, who: string, rows: readonly Row[], what: string): Promise<void> {
  for (const row of rows) {
    if (!row.lastMessage) continue;
    const out = await rest(h, who).call('conversations.messages.get', { id: row.lastMessage.id });
    expect.ok(out.ok, `${what}: ${who} may read the last message the list shows for ${row.id} (${out.ok ? 'ok' : out.error.code})`);
    if (!out.ok) continue;
    const m = out.data as { kind: string; call: (Call & Record<string, unknown>) | null };
    const want = m.call ? { direction: m.call.direction, result: m.call.result, durationSeconds: m.call.durationSeconds } : null;
    expect.equal(row.lastMessage.call === undefined ? 'missing' : row.lastMessage.call, want, `${what}: the last message's call for ${row.id} (${m.kind}) is the entry's`);
  }
}

async function inboxPage(h: Harness): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: USER, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', 'conversations'));
  await page.getByTestId('conversation-row').first().waitFor({ state: 'visible', timeout: 30_000 });
  return page;
}

async function rowIds(page: BrowserPage): Promise<string[]> {
  const hrefs = (await page.evaluate(`[...document.querySelectorAll('[data-testid="conversation-row"]')].map((r) => r.getAttribute('href') || '')`)) as string[];
  return hrefs.map((href) => href.split('/').pop() ?? '');
}

async function rowsBecome(page: BrowserPage, want: readonly string[], ms = 15_000): Promise<string[]> {
  let last: string[] = [];
  await within(ms, async () => {
    last = await rowIds(page);
    return last.join(',') === want.join(',');
  });
  return last;
}

async function toolOrder(h: Harness, expect: Expect, input: Record<string, unknown>, what: string): Promise<string[]> {
  return idsOf(expect.done<Listed>(await rest(h, USER).call('conversations.list', { limit: 50, ...input }), what).conversations);
}

const checks: AttackChecks = {
  async 'oldest first pages through every conversation once, with filters'({ h, expect }) {
    for (const name of ['Ada Lovelace', 'Bob', 'Cy'] as const) await talker(h, expect, name, fresh('Is my appointment still on'));
    const bob = await talker(h, expect, 'Bob', fresh('Please cancel my order'));
    expect.done(await rest(h, USER).call('conversations.delete', { ids: [bob.conversation.id] }), "Sam puts Bob's conversation in the trash");
    const sam = rest(h, USER);
    const all = await sameTurnedRound(expect, sam, {}, 'Sam, the whole inbox');
    expect.ok(!all.includes(bob.conversation.id), 'a conversation in the trash is not in the inbox');
    await sameTurnedRound(expect, sam, { filter: { channel: 'sms', status: 'open' } }, 'Sam, open texts');
    await sameTurnedRound(expect, sam, { filter: { unread: true } }, 'Sam, unread');
    await sameTurnedRound(expect, sam, { filter: { lastDirection: 'inbound' } }, 'Sam, waiting on a reply');
    const mcp = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    await sameTurnedRound(expect, mcp, { filter: { status: 'open' } }, "Sam's assistant over MCP, open");
  },

  async 'oldest first through the trash'({ h, expect }) {
    const cy = await talker(h, expect, 'Cy', fresh('Please remove my number'));
    await talker(h, expect, 'Ada Lovelace', fresh('Is the cafe open'));
    expect.done(await rest(h, USER).call('conversations.delete', { ids: [cy.conversation.id] }), "Sam puts Cy's conversation in the trash");
    const trash = await sameTurnedRound(expect, rest(h, USER), { trash: true }, 'Sam, the trash');
    expect.ok(trash.includes(cy.conversation.id), "the trash, oldest first, holds Cy's");
  },

  async 'oldest first through a saved view'({ h, expect }) {
    await talker(h, expect, 'Ada Lovelace', fresh('Do you have parking'));
    const name = `Open texts ${Date.now().toString(36)}`;
    const view = expect.done<{ id: string }>(await rest(h, USER).call('conversations.views.save', { name, filter: { channel: 'sms', status: 'open' } }), `Sam saves '${name}'`);
    const ids = await sameTurnedRound(expect, rest(h, USER), { viewId: view.id }, `Sam's view '${name}'`);
    const byFilter = await every(expect, rest(h, USER), { filter: { channel: 'sms', status: 'open' }, sort: 'oldest' }, "the view's filter, oldest first");
    expect.equal(ids, idsOf(byFilter.rows), 'the view, oldest first, lists what its filter lists oldest first');
  },

  async 'oldest first for an assigned-only Role'({ h, expect }) {
    await talker(h, expect, 'Ada Lovelace', fresh('Can I change my booking'));
    const bob = await talker(h, expect, 'Bob', fresh('When do you open'));
    expect.done(await rest(h, USER).call('records.followers.add', { recordId: bob.contact.id, userIds: [userId(h, KIM)] }), 'Kim follows Bob');
    await withRole(h, KIM, 'assigned', async () => {
      const ids = await sameTurnedRound(expect, rest(h, KIM), {}, 'Kim on an assigned-only Role');
      expect.ok(ids.includes(bob.conversation.id), "Bob's, whom she follows, is in it");
      await sameTurnedRound(expect, rest(h, KIM), { filter: { unread: true } }, 'Kim on an assigned-only Role, unread');
    });
  },

  async "another User's private mail moves nothing in my oldest-first order"({ h, expect }) {
    await sender(h, expect);
    await mailbox(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject: fresh('Your invoice'), body: 'Your invoice is attached.' }, 'the Admin emails Ada');
    const id = sent.conversationId;
    await talker(h, expect, 'Bob', fresh('Is the shop open today'));
    await settle(h);
    const kimBefore = idsOf((await every(expect, rest(h, KIM), { sort: 'oldest' }, 'Kim, oldest first, before')).rows);
    const samBefore = idsOf((await every(expect, rest(h, USER), { sort: 'oldest' }, 'Sam, oldest first, before')).rows);
    expect.ok(samBefore.includes(id) && samBefore[samBefore.length - 1] !== id, "Ada's conversation is in Sam's list, not last");
    await mailToSam(h, expect, ada.id, ada.email ?? '', fresh('About my invoice'));
    const kimAfter = idsOf((await every(expect, rest(h, KIM), { sort: 'oldest' }, 'Kim, oldest first, after')).rows);
    expect.equal(kimAfter, kimBefore, "Sam's private mail moves nothing in Kim's oldest-first order");
    const samAfter = await sameTurnedRound(expect, rest(h, USER), {}, 'Sam after his private mail');
    expect.equal(samAfter[samAfter.length - 1], id, "Sam's own private mail puts Ada's conversation last in his oldest-first order");
  },

  async "the last message's call is the call entry's, and null for a text"({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('I will call you'));
    const { carrierId, callId } = await ringIn(h, expect, ada.contact, 'Acme main number');
    await fake(h, 'voice').noAnswer(carrierId);
    await fake(h, 'voice').hangup(carrierId).catch(() => undefined);
    await settle(h);
    const entry = await poll(async () => {
      const got = await opened(h, expect, ada.conversation.id);
      return got.lastMessage && (got.lastMessage.kind === 'call' || got.lastMessage.kind === 'voicemail') ? got : null;
    }, "the call as Ada's conversation's last message", 30_000);
    const message = expect.done<{ id: string; call: (Call & { callId: string }) | null }>(await rest(h, USER).call('conversations.messages.get', { id: entry.lastMessage?.id }), 'Sam reads the call entry');
    expect.equal(message.call?.callId, callId, 'the last message is the call');
    const want = { direction: message.call?.direction, result: message.call?.result, durationSeconds: message.call?.durationSeconds ?? null };
    expect.equal(entry.lastMessage?.call, want, "conversations.get's last message carries the call's direction, result and length");
    for (const d of [rest(h, USER), h.as(USER, { subAccount: 'Acme' }).driver('cli'), h.assistant(USER, { subAccount: 'Acme' }).driver('mcp')]) {
      const listed = expect.done<Listed>(await d.call('conversations.list', { filter: { contactId: ada.contact.id }, limit: 20 }), `listing Ada's conversations over ${d.surface}`);
      const row = listed.conversations.find((c) => c.id === ada.conversation.id);
      expect.equal(row?.lastMessage?.call, want, `the list's last message carries the same call over ${d.surface}`);
    }
    await sms(h, expect, ada.contact.id, fresh('Sorry we missed you, call back any time'));
    const after = await opened(h, expect, ada.conversation.id);
    expect.equal([after.lastMessage?.kind, after.lastMessage?.call], ['message', null], 'a text after it is the last message, with no call');
  },

  async "every listed last message is one the caller may read, with the entry's call"({ h, expect }) {
    await sender(h, expect);
    await mailbox(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject: fresh('Your repair'), body: 'Your repair is booked.' }, 'the Admin emails Ada');
    await mailToSam(h, expect, ada.id, ada.email ?? '', fresh('Thanks, see you then'));
    const bob = await talker(h, expect, 'Bob', fresh('Call me please'));
    const { carrierId } = await ringIn(h, expect, bob.contact, 'Acme main number');
    await fake(h, 'voice').noAnswer(carrierId);
    await settle(h);
    for (const who of [USER, KIM]) {
      const rows = (await every(expect, rest(h, who), {}, `${who}'s inbox`, 100)).rows;
      await lastMessagesHold(h, expect, who, rows, `${who}'s inbox`);
      const kims = rows.find((r) => r.id === sent.conversationId);
      if (who === KIM) expect.ok(kims?.lastMessage?.body.includes('Thanks, see you then') !== true, "Kim's row for Ada never shows Sam's private mail");
    }
  },

  async "a suggested reply is marked suggested, and a User's own draft wins and stays theirs"({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Can you come on Tuesday'));
    const id = ada.conversation.id;
    const agent = h.liveAgent('Acme', { tools: ['conversations.drafts.save'], talkingTo: ada.contact.id }).driver('internal');
    const suggestion = fresh('Yes, we can come on Tuesday morning');
    expect.done(await agent.call('conversations.drafts.save', { conversationId: id, body: suggestion }), 'the Live AI agent suggests a reply');
    for (const who of [USER, KIM]) {
      const got = await opened(h, expect, id, who);
      expect.equal([got.draft?.body, got.draft?.suggested], [suggestion, true], `${who} sees the suggestion, marked suggested`);
    }
    const mine = fresh('Tuesday works, what time suits you');
    expect.done(await rest(h, USER).call('conversations.drafts.save', { conversationId: id, body: mine }), 'Sam drafts his own reply');
    const sams = await opened(h, expect, id, USER);
    expect.equal([sams.draft?.body, sams.draft?.suggested], [mine, false], "Sam's own draft wins over the suggestion, not marked suggested");
    const samsRow = expect.done<Listed>(await rest(h, USER).call('conversations.list', { filter: { contactId: ada.contact.id } }), "Sam lists Ada's conversations").conversations.find((c) => c.id === id);
    expect.equal([samsRow?.draft?.body, samsRow?.draft?.suggested], [mine, false], 'and so in his list');
    for (const d of [rest(h, KIM), h.assistant(KIM, { subAccount: 'Acme' }).driver('mcp')]) {
      const kims = await opened(h, expect, id, KIM, d);
      expect.equal([kims.draft?.body, kims.draft?.suggested], [suggestion, true], `Kim over ${d.surface} still sees the suggestion, never Sam's draft`);
      const listed = JSON.stringify(expect.done(await d.call('conversations.list', { filter: { contactId: ada.contact.id } }), `Kim lists Ada's conversations over ${d.surface}`));
      expect.ok(!listed.includes(mine), `Kim's list over ${d.surface} holds nothing of Sam's draft`);
    }
    const samsMcp = await opened(h, expect, id, USER, h.assistant(USER, { subAccount: 'Acme' }).driver('mcp'));
    expect.equal([samsMcp.draft?.body, samsMcp.draft?.suggested], [mine, false], "Sam's assistant over MCP sees Sam's own draft, not suggested");
  },

  async "a User's own draft is not suggested"({ h, expect }) {
    const bob = await talker(h, expect, 'Bob', fresh('How much is a new key'));
    const mine = fresh('A new key is 15 pounds');
    expect.done(await rest(h, USER).call('conversations.drafts.save', { conversationId: bob.conversation.id, body: mine }), 'Sam drafts a reply');
    const got = await opened(h, expect, bob.conversation.id);
    expect.equal([got.draft?.body, got.draft?.suggested], [mine, false], 'his draft shows, not suggested');
    expect.equal((await opened(h, expect, bob.conversation.id, KIM)).draft, null, 'Kim sees no draft');
  },

  async 'the web inbox Sort menu orders the rows as the tool does and keeps the order'({ h, expect }) {
    for (const name of ['Ada Lovelace', 'Bob', 'Cy'] as const) await talker(h, expect, name, fresh('Do you deliver on Saturdays'));
    const page = await inboxPage(h);
    const newest = await toolOrder(h, expect, { filter: { status: 'open' } }, 'Sam lists open conversations newest first');
    expect.equal(await rowsBecome(page, newest), newest, 'the inbox starts newest first, as the tool');
    await page.getByTestId('inbox-sort').click();
    await page.getByTestId('sort-oldest').click();
    const oldest = await toolOrder(h, expect, { filter: { status: 'open' }, sort: 'oldest' }, 'Sam lists open conversations oldest first');
    expect.equal(await rowsBecome(page, oldest), oldest, 'Oldest first orders the rows as the tool does');
    await page.getByTestId('inbox-tab-unread').click();
    const unread = await toolOrder(h, expect, { filter: { status: 'open', unread: true }, sort: 'oldest' }, 'Sam lists unread oldest first');
    expect.equal(await rowsBecome(page, unread), unread, 'the Unread tab keeps oldest first');
    await page.getByTestId('inbox-tab-all').click().catch(() => undefined);
    await page.getByTestId('inbox-views').click();
    await page.getByTestId('scope-unassigned').click();
    const unassigned = await toolOrder(h, expect, { filter: { status: 'open', assignee: 'nobody' }, sort: 'oldest' }, 'Sam lists unassigned oldest first');
    expect.equal(await rowsBecome(page, unassigned), unassigned, 'switching to Unassigned keeps oldest first');
    await page.getByTestId('inbox-sort').click();
    await page.getByTestId('sort-newest').click();
    const back = await toolOrder(h, expect, { filter: { status: 'open', assignee: 'nobody' } }, 'Sam lists unassigned newest first');
    expect.equal(await rowsBecome(page, back), back, 'Newest first orders them back');
  },
};

export default checks;
