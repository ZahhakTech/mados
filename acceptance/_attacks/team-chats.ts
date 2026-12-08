// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, C, OWNER, cast, entries, poll, rest, userId } from '../_support/steps.ts';

const SAM = 'Sam';
const KIM = 'Kim';
const ACME_USER = 'Acme User';
const ACME_OWNER = 'Acme Owner';

interface Chat {
  id: string;
  memberIds: string[];
  name: string | null;
  lastMessage: { authorId: string; body: string; at: string } | null;
  unreadCount: number;
  createdAt: string;
}
interface ChatMessage {
  id: string;
  chatId: string;
  authorId: string;
  body: string;
  at: string;
}
interface Listed {
  chats: Chat[];
  unreadTotal: number;
}
interface Notice {
  id: string;
  kind: string;
  recordId: string | null;
  about: { kind: string; id: string; name: string; subAccountId: string } | null;
  title: string;
  body: string;
}

const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const said = (o: Outcome) => JSON.stringify(o).slice(0, 400);

async function start(expect: Expect, d: Driver, userIds: string[], name?: string, what = 'starting a chat'): Promise<Chat> {
  return expect.done<Chat>(await d.call('conversations.team-chats.start', { userIds, ...(name !== undefined ? { name } : {}) }), what);
}

async function send(expect: Expect, d: Driver, chatId: string, body: string, what = 'writing in the chat'): Promise<ChatMessage> {
  return expect.done<ChatMessage>(await d.call('conversations.team-chats.send', { chatId, body }), what);
}

async function listed(expect: Expect, d: Driver, input: Record<string, unknown> = {}, what = 'listing chats'): Promise<Listed> {
  return expect.done<Listed>(await d.call('conversations.team-chats.list', input), what);
}

async function read(expect: Expect, d: Driver, chatId: string, what = 'reading the chat'): Promise<{ chat: Chat; messages: ChatMessage[] }> {
  return expect.done<{ chat: Chat; messages: ChatMessage[] }>(await d.call('conversations.team-chats.messages.list', { chatId }), what);
}

async function unreadOf(expect: Expect, d: Driver, chatId: string, who: string): Promise<number | null> {
  const chat = (await listed(expect, d, {}, `${who} lists their chats`)).chats.find((c) => c.id === chatId);
  return chat ? chat.unreadCount : null;
}

async function notices(h: Harness, expect: Expect, who: string): Promise<Notice[]> {
  return expect.done<{ notifications: Notice[] }>(await rest(h, who).call('notifications.list', {}), `reading ${who}'s Notifications`).notifications;
}

async function logText(d: Driver, ids: readonly string[]): Promise<string> {
  const parts: string[] = [JSON.stringify(await d.call('activity-log.list', { limit: 200 }))];
  for (const recordId of ids) parts.push(JSON.stringify(await d.call('activity-log.list', { recordId, limit: 200 })));
  return parts.join('\n');
}

async function apiKey(h: Harness, expect: Expect): Promise<Driver> {
  const key = expect.done<{ key: { id: string }; secret: string }>(
    await rest(h, ADMIN).call('keys.create', { name: 'Front office reporting', kind: 'scoped', rights: { conversations: ['view', 'send', 'manage-settings'] } }),
    "the Admin's API key",
  );
  return h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest');
}

const TEAM_TOOLS = ['conversations.team-chats.start', 'conversations.team-chats.list', 'conversations.team-chats.messages.list', 'conversations.team-chats.send'];

const checks: AttackChecks = {
  async 'start opens the chat the same people have, in any order and from any member; a name makes a group of its own'({ h, expect }) {
    const sam = rest(h, SAM);
    const kim = rest(h, KIM);
    const [samId, kimId, userIdOf] = [userId(h, SAM), userId(h, KIM), userId(h, ACME_USER)];
    const first = await start(expect, sam, [kimId, userIdOf], undefined, 'Sam starts a chat with Kim and the Acme User');
    expect.equal([...first.memberIds].sort(), [samId, kimId, userIdOf].sort(), 'the chat holds the three of them');
    expect.equal(first.name, null, 'an unnamed chat has no name');
    const again = await start(expect, sam, [userIdOf, kimId], undefined, 'Sam starts it again naming them the other way round');
    expect.equal(again.id, first.id, 'the same people in another order open the same chat');
    const fromKim = await start(expect, kim, [userIdOf, samId], undefined, 'Kim starts a chat with the same people');
    expect.equal(fromKim.id, first.id, 'another member starting it opens the same chat');
    const twice = await start(expect, sam, [kimId, kimId, userIdOf, samId], undefined, 'Sam names Kim twice and himself too');
    expect.equal(twice.id, first.id, 'repeats and the caller himself change nothing');
    const mcp = expect.done<Chat>(await h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp').call('conversations.team-chats.start', { userIds: [kimId, userIdOf] }), "Sam's assistant starts it over MCP");
    expect.equal(mcp.id, first.id, 'over MCP too');

    const group = await start(expect, sam, [kimId, userIdOf], 'Front desk', "Sam starts the 'Front desk' group with the same people");
    expect.ok(group.id !== first.id, 'a name makes a group of its own');
    expect.equal(group.name, 'Front desk', 'named as asked');
    const groupAgain = await start(expect, kim, [samId, userIdOf], 'Front desk', "Kim starts 'Front desk' with the same people");
    expect.equal(groupAgain.id, group.id, 'the same name and people open that group');
    const other = await start(expect, sam, [kimId, userIdOf], 'Saturday fittings', 'another name with the same people');
    expect.ok(other.id !== group.id && other.id !== first.id, 'another name makes another group');
    const fewer = await start(expect, sam, [kimId], undefined, 'Sam starts a chat with Kim alone');
    expect.ok(![first.id, group.id, other.id].includes(fewer.id), 'fewer people make another chat');
    const theirs = (await listed(expect, rest(h, ACME_USER), {}, 'the Acme User lists chats')).chats.map((c) => c.id);
    expect.ok(theirs.includes(first.id) && theirs.includes(group.id) && !theirs.includes(fewer.id), `the Acme User lists the chats they are in and not Sam and Kim's: ${JSON.stringify(theirs)}`);
    expect.equal((await entries(h, first.id)).length, 1, 'opening an existing chat logs nothing: one entry, its start');
  },

  async 'start with no name never opens a named group of the same people'({ h, expect }) {
    const owner = rest(h, ACME_OWNER);
    const adminId = userId(h, ADMIN);
    const group = await start(expect, owner, [adminId], 'Payroll', "the Acme Owner names a chat with the Acme Admin 'Payroll'");
    const plain = await start(expect, owner, [adminId], undefined, 'the Acme Owner then starts a chat with the Acme Admin, no name');
    expect.equal({ sameAsGroup: plain.id === group.id, name: plain.name }, { sameAsGroup: false, name: null }, 'an unnamed start opens an unnamed chat, not the Payroll group');
  },

  async 'two starts with the same people at once make one chat'({ h, expect }) {
    const ids = [userId(h, KIM), userId(h, ACME_OWNER)];
    const outs = await Promise.all([0, 1, 2, 3].map(() => rest(h, ADMIN).call('conversations.team-chats.start', { userIds: ids, name: 'Holiday rota' })));
    const made = new Set(outs.map((o) => (o.ok ? (o.data as Chat).id : code(o))));
    expect.equal(made.size, 1, `four starts at once with the same people and name answer one chat: ${JSON.stringify([...made])}`);
  },

  async 'start and send refuse what cannot be'({ h, expect }) {
    const sam = rest(h, SAM);
    const samId = userId(h, SAM);
    const refusedAt = (o: Outcome, path: string, what: string) => {
      expect.refused(o, 'invalid_input', what);
      const paths = o.ok ? [] : (o.error.fields ?? []).map((f) => f.path);
      expect.ok(paths.includes(path), `${what}: names ${path} (${JSON.stringify(paths)})`);
    };
    refusedAt(await sam.call('conversations.team-chats.start', { userIds: [samId] }), 'userIds', 'Sam starting a chat with himself alone');
    refusedAt(await sam.call('conversations.team-chats.start', { userIds: [] }), 'userIds', 'a chat with nobody');
    refusedAt(await sam.call('conversations.team-chats.start', { userIds: [userId(h, 'Lee')] }), 'userIds.0', 'Lee, who works in Birch and Cedar, not Acme');
    refusedAt(await sam.call('conversations.team-chats.start', { userIds: [userId(h, KIM), userId(h, BIRCH_ADMIN)] }), 'userIds.1', "Birch's Admin beside Kim");
    refusedAt(await sam.call('conversations.team-chats.start', { userIds: [randomUUID()] }), 'userIds.0', 'a User who does not exist');
    refusedAt(await sam.call('conversations.team-chats.start', { userIds: [userId(h, 'Owner of Juniper')] }), 'userIds.0', "another Account's Owner");
    refusedAt(await sam.call('conversations.team-chats.start', { userIds: [userId(h, KIM)], name: '' }), 'name', 'an empty name');
    refusedAt(await sam.call('conversations.team-chats.start', { userIds: [userId(h, KIM)], name: 'B'.repeat(201) }), 'name', 'a 201-character name');
    const deactivated = userId(h, ACME_USER);
    await h.pools.migrator.query('UPDATE users SET deactivated_at = now() WHERE id = $1', [deactivated]);
    try {
      refusedAt(await sam.call('conversations.team-chats.start', { userIds: [deactivated] }), 'userIds.0', 'a deactivated User');
    } finally {
      await h.pools.migrator.query('UPDATE users SET deactivated_at = NULL WHERE id = $1', [deactivated]);
    }
    const chat = await start(expect, sam, [userId(h, KIM)], 'Stockroom', "Sam's 'Stockroom' chat with Kim");
    for (const [body, what] of [
      ['', 'an empty message'],
      ['   \n  ', 'a blank message'],
      ['x'.repeat(10_001), 'a message of 10,001 characters'],
    ] as const) {
      refusedAt(await sam.call('conversations.team-chats.send', { chatId: chat.id, body }), 'body', what);
    }
    const long = await send(expect, sam, chat.id, 'y'.repeat(10_000), 'a message of 10,000 characters');
    expect.equal(long.body.length, 10_000, 'is kept whole');
    expect.equal((await read(expect, sam, chat.id)).messages.length, 1, 'and only it was kept');
  },

  async 'nobody but its members reads, writes in, lists or sees the log of a chat'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Hargreaves account', "Sam and Kim's chat");
    const secret = 'The Hargreaves renewal discount is 18 percent, keep it between us';
    const message = await send(expect, sam, chat.id, secret, 'Sam writes the discount');
    expect.ok((await read(expect, rest(h, KIM), chat.id, 'Kim reads it')).messages.some((m) => m.body === secret), 'Kim, a member, reads it');
    expect.ok((await read(expect, h.assistant(KIM, { subAccount: 'Acme' }).driver('mcp'), chat.id, "Kim's assistant reads it over MCP")).messages.some((m) => m.body === secret), "Kim's assistant reads it");
    expect.ok((await logText(rest(h, KIM), [chat.id, message.id])).includes(secret), 'Kim sees the send in the Activity log');

    const contact = await cast(h, expect, 'Ada Lovelace');
    const key = await apiKey(h, expect);
    const staffOutsiders: [string, Driver][] = [
      ['the Acme User', rest(h, ACME_USER)],
      ['the Acme Admin', rest(h, ADMIN)],
      ["the agency's Owner in Acme", rest(h, OWNER)],
      ['the Acme User over the CLI', h.as(ACME_USER, { subAccount: 'Acme' }).driver('cli')],
      ["the Acme Admin's assistant over MCP", h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp')],
      ["Birch's Admin in Birch", rest(h, BIRCH_ADMIN, 'Birch')],
    ];
    const nonUsers: [string, Driver][] = [
      ['an API key', key],
      ['a Live AI agent', h.liveAgent('Acme', { tools: TEAM_TOOLS, talkingTo: contact.id }).driver('internal')],
      ['a Member of the Client portal', h.member('Acme', contact.id).driver('internal')],
    ];
    const reads: Record<string, string> = {};
    const writes: Record<string, string> = {};
    for (const [who, d] of [...staffOutsiders, ...nonUsers]) {
      const r = await d.call('conversations.team-chats.messages.list', { chatId: chat.id });
      reads[who] = code(r);
      expect.ok(!said(r).includes('Hargreaves'), `${who}'s read says nothing of the chat: ${said(r)}`);
      writes[who] = code(await d.call('conversations.team-chats.send', { chatId: chat.id, body: 'Is that discount still on?' }));
      const l = await d.call('conversations.team-chats.list', {});
      expect.ok(!JSON.stringify(l).includes(chat.id), `${who}'s list names no chat of Sam and Kim: ${said(l)}`);
    }
    const outsiderCodes = Object.fromEntries(staffOutsiders.map(([who]) => [who, 'not_found']));
    expect.equal(Object.fromEntries(staffOutsiders.map(([who]) => [who, reads[who]])), outsiderCodes, 'every staff non-member reading it is answered not_found, as a chat that does not exist');
    expect.equal(Object.fromEntries(staffOutsiders.map(([who]) => [who, writes[who]])), outsiderCodes, 'and writing in it too');
    for (const [who] of nonUsers) {
      expect.ok(reads[who] !== 'ok' && writes[who] !== 'ok', `${who} neither reads nor writes: read ${reads[who]}, write ${writes[who]}`);
    }
    const missing = await rest(h, ACME_USER).call('conversations.team-chats.messages.list', { chatId: randomUUID() });
    expect.equal(code(missing), 'not_found', 'a chat that does not exist answers not_found too');
    const afterwards = await read(expect, sam, chat.id, 'Sam reads the chat afterwards');
    expect.equal(afterwards.messages.map((m) => m.body), [secret], 'no outsider wrote in it');

    for (const [who, d] of [['the Acme User', rest(h, ACME_USER)], ['the Acme Admin', rest(h, ADMIN)], ["the agency's Owner in Acme", rest(h, OWNER)], ["the agency's Owner at Account scope", rest(h, OWNER, null)], ["the Admin of Harbor at Account scope", rest(h, 'Admin of Harbor', null)]] as const) {
      const text = await logText(d, [chat.id, message.id]);
      expect.ok(!text.includes('Hargreaves'), `${who} sees no line of the chat in the Activity log: ${text.slice(0, 300)}`);
    }
    const sendEntry = (await entries(h, message.id)).at(-1);
    if (!sendEntry) throw new Error('the send left no entry');
    for (const [who, d] of [['the Acme Admin', rest(h, ADMIN)], ["the agency's Owner", rest(h, OWNER)]] as const) {
      expect.equal(code(await d.call('activity-log.undo', { entryId: sendEntry.id })), 'not_found', `${who} undoing Sam's send is answered not_found`);
    }
    expect.ok((await read(expect, sam, chat.id)).messages.some((m) => m.id === message.id), 'the message still stands');
  },

  async "the agency's Owner at Account scope sees no chat line in the Activity log"({ h, expect }) {
    const chat = await start(expect, rest(h, KIM), [userId(h, SAM)], 'Lunch orders', "Kim's chat with Sam");
    const message = await send(expect, rest(h, KIM), chat.id, 'Thornbury Deli takes the order by eleven', 'Kim writes');
    const text = await logText(rest(h, OWNER, null), [chat.id, message.id]);
    expect.ok(!text.includes('Thornbury'), `the Owner at Account scope reads none of it: ${text.slice(0, 400)}`);
  },

  async 'the live feed names no chat to a non-member'({ h, expect }) {
    const t = await rest(h, ACME_USER).call('live-updates.token', {});
    const tokens = expect.done<{ feed: string; connectionToken: string; feedToken: string }>(t, 'the Acme User gets live updates tokens');
    const seen: string[] = [];
    const stop = await h.fakes.live.subscribe({ connectionToken: tokens.connectionToken, feedToken: tokens.feedToken, feed: tokens.feed }, (notice) => {
      for (const c of notice.changes) seen.push(`${c.kind}/${c.id}`);
    });
    let chatId = '';
    let messageId = '';
    let marker = '';
    try {
      const chat = await start(expect, rest(h, SAM), [userId(h, KIM)], 'Van keys', "Sam's chat with Kim");
      chatId = chat.id;
      messageId = (await send(expect, rest(h, SAM), chat.id, 'The van keys are in the top drawer at Caxton Street', 'Sam writes')).id;
      const contact = expect.done<{ id: string }>(await rest(h, SAM).call(C.ContactCreate.name, { firstName: 'Florence', lastName: 'Nightingale' }), 'Sam adds a Contact after, as a marker');
      marker = contact.id;
      for (let i = 0; i < 100 && !seen.some((s) => s.endsWith(marker)); i++) {
        await h.engine?.settle();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      stop();
    }
    expect.ok(seen.some((s) => s.endsWith(marker)), `the Acme User hears the Contact added after (heard ${JSON.stringify(seen).slice(0, 300)})`);
    expect.ok(!seen.some((s) => s.endsWith(chatId) || s.endsWith(messageId)), `and nothing naming the chat or its message (heard ${JSON.stringify(seen.filter((s) => s.startsWith('team-chat')))})`);
  },

  async 'search finds nothing of a chat'({ h, expect }) {
    const chat = await start(expect, rest(h, SAM), [userId(h, KIM)], 'Supplier quotes', "Sam's chat with Kim");
    await send(expect, rest(h, SAM), chat.id, 'Pemberton Joinery quoted forty two hundred for the counters', 'Sam writes');
    await h.engine?.settle();
    for (const who of [SAM, ADMIN]) {
      const hits = await rest(h, who).call('search.query', { q: 'Pemberton Joinery' });
      expect.ok(!JSON.stringify(hits).includes('Pemberton'), `${who}'s search box finds nothing of it: ${said(hits)}`);
      const inbox = await rest(h, who).call('conversations.search', { q: 'Pemberton' });
      expect.ok(!JSON.stringify(inbox).includes('Pemberton'), `${who}'s inbox search finds nothing of it: ${said(inbox)}`);
    }
  },

  async 'unread counts are each member’s own and reading resets only the reader’s'({ h, expect }) {
    const sam = rest(h, SAM);
    const kim = rest(h, KIM);
    const other = rest(h, ACME_USER);
    const chat = await start(expect, sam, [userId(h, KIM), userId(h, ACME_USER)], 'Window display', "Sam's 'Window display' group");
    expect.equal(await unreadOf(expect, kim, chat.id, KIM), 0, 'a new chat is unread by nobody');
    const kimTotal = (await listed(expect, kim)).unreadTotal;
    const userTotal = (await listed(expect, other)).unreadTotal;
    await send(expect, sam, chat.id, 'The autumn window goes up on Monday', 'Sam writes once');
    await send(expect, sam, chat.id, 'Bring the copper planters from the stockroom', 'Sam writes twice');
    expect.equal(await unreadOf(expect, sam, chat.id, SAM), 0, 'the author has nothing unread of his own');
    expect.equal(await unreadOf(expect, kim, chat.id, KIM), 2, 'Kim has two unread');
    expect.equal(await unreadOf(expect, other, chat.id, ACME_USER), 2, 'the Acme User has two unread');
    expect.equal((await listed(expect, kim)).unreadTotal, kimTotal + 2, "Kim's total goes up by two");
    const kimSees = await listed(expect, kim);
    expect.equal(kimSees.chats.find((c) => c.id === chat.id)?.lastMessage?.body, 'Bring the copper planters from the stockroom', 'the list shows the last message');

    const opened = await read(expect, kim, chat.id, 'Kim opens the chat');
    expect.equal(opened.messages.map((m) => m.body), ['The autumn window goes up on Monday', 'Bring the copper planters from the stockroom'], 'oldest first');
    expect.equal(await unreadOf(expect, kim, chat.id, KIM), 0, "reading resets Kim's count");
    expect.equal(await unreadOf(expect, other, chat.id, ACME_USER), 2, "and not the Acme User's");
    expect.equal((await listed(expect, other)).unreadTotal, userTotal + 2, "the Acme User's total still counts them");
    expect.equal((await entries(h, chat.id)).filter((e) => e.action.includes('messages.list')).length, 0, 'reading logs nothing');

    await send(expect, kim, chat.id, 'On it, I will bring them up', 'Kim answers');
    expect.equal(await unreadOf(expect, sam, chat.id, SAM), 1, 'Sam has one unread, Kim’s answer');
    expect.equal(await unreadOf(expect, kim, chat.id, KIM), 0, 'Kim’s own answer is not unread for her');
    expect.equal(await unreadOf(expect, other, chat.id, ACME_USER), 3, 'the Acme User has three');

    const onlyUnread = (await listed(expect, kim, { unread: true }, 'Kim lists unread chats')).chats.map((c) => c.id);
    expect.ok(!onlyUnread.includes(chat.id), 'Kim’s unread list leaves out the chat she read');
    expect.ok((await listed(expect, other, { unread: true }, 'the Acme User lists unread chats')).chats.some((c) => c.id === chat.id), 'the Acme User’s holds it');
    for (const [surface, d] of [
      ['REST', kim],
      ['the CLI', h.as(KIM, { subAccount: 'Acme' }).driver('cli')],
      ['MCP', h.assistant(KIM, { subAccount: 'Acme' }).driver('mcp')],
    ] as const) {
      const all = (await listed(expect, d, { unread: false }, `Kim lists with unread false over ${surface}`)).chats.map((c) => c.id);
      expect.ok(all.includes(chat.id), `unread false over ${surface} lists the read chat too`);
    }
  },

  async 'a message tells the other members and not its author'({ h, expect }) {
    const owner = rest(h, ACME_OWNER);
    const chat = await start(expect, owner, [userId(h, KIM), userId(h, ACME_USER)], 'Opening hours', "the Acme Owner's 'Opening hours' group");
    const body = 'We open at nine on bank holiday Monday';
    await send(expect, owner, chat.id, body, 'the Acme Owner writes');
    for (const who of [KIM, ACME_USER]) {
      const got = await poll(async () => (await notices(h, expect, who)).find((n) => n.recordId === chat.id) ?? null, `${who} is told`, 30_000);
      expect.ok(got.body.includes('bank holiday'), `${who}'s Notification carries the message: ${JSON.stringify(got)}`);
    }
    await h.engine?.settle();
    expect.equal((await notices(h, expect, ACME_OWNER)).filter((n) => n.recordId === chat.id).length, 0, 'the author is told nothing');
    expect.equal((await notices(h, expect, SAM)).filter((n) => n.recordId === chat.id).length, 0, 'Sam, no member, is told nothing');
  },

  async 'the Notification of a message names the chat it is about'({ h, expect }) {
    const chat = await start(expect, rest(h, ADMIN), [userId(h, SAM)], 'Parking permits', "the Admin's chat with Sam");
    await send(expect, rest(h, ADMIN), chat.id, 'Your parking permit for Wren Yard is at reception', 'the Admin writes');
    const got = await poll(async () => (await notices(h, expect, SAM)).find((n) => n.recordId === chat.id) ?? null, 'Sam is told', 30_000);
    expect.equal(got.about ? { kind: got.about.kind, id: got.about.id } : null, { kind: 'team-chat', id: chat.id }, `the Notification is about the chat: ${JSON.stringify(got)}`);
  },

  async 'undo of a send takes the message back'({ h, expect }) {
    const sam = rest(h, SAM);
    const kim = rest(h, KIM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Deliveries', "Sam's 'Deliveries' chat with Kim");
    await send(expect, sam, chat.id, 'The Ashworth delivery comes Thursday', 'Sam writes');
    const wrong = await send(expect, sam, chat.id, 'Ashworth pay on delivery in cash', 'Sam writes something he takes back');
    expect.equal(await unreadOf(expect, kim, chat.id, KIM), 2, 'Kim has two unread');
    const entry = (await entries(h, wrong.id)).at(-1);
    if (!entry) throw new Error('the send left no entry');
    const undone = expect.done<{ undoOf: string }>(await sam.call('activity-log.undo', { entryId: entry.id }), 'Sam undoes the send');
    expect.equal(undone.undoOf, entry.id, 'the undo names the send');
    const now = await read(expect, sam, chat.id, 'Sam reads the chat');
    expect.equal(now.messages.map((m) => m.body), ['The Ashworth delivery comes Thursday'], 'the message is gone from the chat');
    const row = (await listed(expect, kim)).chats.find((c) => c.id === chat.id);
    expect.equal(row?.lastMessage?.body, 'The Ashworth delivery comes Thursday', 'the last message is the one before');
    expect.equal(row?.unreadCount, 1, "Kim's unread count goes back to one");
    expect.ok(!(await read(expect, kim, chat.id, 'Kim reads it')).messages.some((m) => m.id === wrong.id), 'Kim no longer reads it');
    const sendAgain = await sam.call('conversations.team-chats.send', { chatId: chat.id, body: 'Ashworth pays by card' });
    expect.ok(sendAgain.ok, `the chat takes messages after: ${code(sendAgain)}`);
  },

  async 'undo of a start puts the chat away'({ h, expect }) {
    const kim = rest(h, KIM);
    const chat = await start(expect, kim, [userId(h, ACME_USER)], 'Uniform sizes', "Kim's 'Uniform sizes' chat");
    const entry = (await entries(h, chat.id)).at(-1);
    if (!entry) throw new Error('the start left no entry');
    expect.done(await kim.call('activity-log.undo', { entryId: entry.id }), 'Kim undoes the start');
    expect.equal(code(await kim.call('conversations.team-chats.messages.list', { chatId: chat.id })), 'not_found', 'the chat reads as missing');
    expect.equal(code(await kim.call('conversations.team-chats.send', { chatId: chat.id, body: 'Medium for me' })), 'not_found', 'and takes no message');
    expect.ok(!(await listed(expect, kim)).chats.some((c) => c.id === chat.id), 'and is not listed');
    const anew = await start(expect, kim, [userId(h, ACME_USER)], 'Uniform sizes', 'Kim starts it again');
    expect.ok(anew.id !== chat.id, 'starting again makes a new chat');
  },

  async 'the chat tables move with their Sub-account'({ h, expect }) {
    const { rows } = await h.pools.migrator.query<{ relation: string; rule: string }>(
      "SELECT relation, rule FROM tenancy.move_rules WHERE relation IN ('public.team_chats', 'public.team_chat_messages', 'public.team_chat_reads') ORDER BY 1",
    );
    expect.equal(rows, [
      { relation: 'public.team_chat_messages', rule: 'moves' },
      { relation: 'public.team_chat_reads', rule: 'moves' },
      { relation: 'public.team_chats', rule: 'moves' },
    ], 'each moves');
    const { rows: missing } = await h.pools.migrator.query<{ t: string }>('SELECT t FROM tenancy.tables_without_move_rule() t');
    expect.equal(missing, [], 'no tenant table lacks a rule');
  },

  async "after a handover the new Account's Owner reads no chat"({ h, expect }) {
    const cedarAdmin = rest(h, 'Cedar Admin', 'Cedar');
    const chat = await start(expect, cedarAdmin, [userId(h, 'Cedar User')], 'Cedar handover', "Cedar's Admin starts a chat with Cedar's User");
    const message = await send(expect, cedarAdmin, chat.id, 'The Cedar alarm code changes to the Ravensworth one next week', "Cedar's Admin writes");
    const juniper = h.world.account('Juniper').id;
    await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [juniper]);
    await h.pools.admin.query("INSERT INTO tenancy.move_rules (relation, rule, why) VALUES ('public.workflow_attention', 'moves', 'Stand-in until workflows names its rule.') ON CONFLICT (relation) DO NOTHING");
    const cedarId = h.world.subAccount('Cedar').id;
    const offer = expect.done<{ id: string }>(await rest(h, OWNER, null).call('handovers.start', { subAccountId: cedarId, toAccountId: juniper }), 'Harbor offers Cedar to Juniper');
    const accepted = await rest(h, 'Owner of Juniper', null).call('handovers.accept', { id: offer.id });
    expect.ok(accepted.ok, `Juniper accepts Cedar: ${said(accepted)}`);
    const text = await logText(rest(h, 'Owner of Juniper', null), [chat.id, message.id]);
    expect.ok(!text.includes('Ravensworth'), `Juniper's Owner reads no line of the chat in the Activity log: ${text.slice(0, 300)}`);
    const { rows } = await h.pools.migrator.query<{ account_id: string }>('SELECT account_id::text FROM team_chats WHERE id = $1', [chat.id]);
    expect.equal(rows.map((r) => r.account_id), [juniper], 'the chat moved with Cedar');
  },
};

export default checks;
