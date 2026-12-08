// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, entries, poll, rest, userId } from '../_support/steps.ts';

const SAM = 'Sam';
const KIM = 'Kim';
const ACME_USER = 'Acme User';
const ACME_OWNER = 'Acme Owner';

interface ChatFile {
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
}
interface Chat {
  id: string;
  memberIds: string[];
  name: string | null;
  lastMessage: { authorId: string; body: string; at: string } | null;
  unreadCount: number;
}
interface ChatMessage {
  id: string;
  chatId: string;
  authorId: string;
  body: string;
  files: ChatFile[];
}
interface Notice {
  id: string;
  kind: string;
  recordId: string | null;
  about: { kind: string; id: string } | null;
  title: string;
  body: string;
}

const UPDATE = 'conversations.team-chats.update';
const LEAVE = 'conversations.team-chats.leave';
const SEND = 'conversations.team-chats.send';
const UPLOAD = 'conversations.team-chats.files.upload';
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const said = (o: Outcome) => JSON.stringify(o).slice(0, 400);
const paths = (o: Outcome) => (o.ok ? [] : (o.error.fields ?? []).map((f) => f.path));

function refusedAt(expect: Expect, o: Outcome, path: string, what: string): void {
  expect.refused(o, 'invalid_input', what);
  expect.ok(paths(o).includes(path), `${what}: names ${path} (${JSON.stringify(paths(o))}) ${said(o)}`);
}

async function start(expect: Expect, d: Driver, userIds: string[], name: string, what = 'starting a chat'): Promise<Chat> {
  return expect.done<Chat>(await d.call('conversations.team-chats.start', { userIds, name }), what);
}

async function send(expect: Expect, d: Driver, chatId: string, body: string, what = 'writing in the chat', fileIds?: string[]): Promise<ChatMessage> {
  return expect.done<ChatMessage>(await d.call(SEND, { chatId, body, ...(fileIds ? { fileIds } : {}) }), what);
}

function pdf(words: string): string {
  return Buffer.from(`%PDF-1.4\n${words}\n%%EOF`).toString('base64');
}

async function upload(expect: Expect, d: Driver, chatId: string, fileName: string, what = 'uploading a file'): Promise<ChatFile> {
  return expect.done<ChatFile>(await d.call(UPLOAD, { chatId, fileName, contentType: 'application/pdf', contentBase64: pdf(fileName) }), what);
}

async function read(expect: Expect, d: Driver, chatId: string, what = 'reading the chat'): Promise<{ chat: Chat; messages: ChatMessage[] }> {
  return expect.done<{ chat: Chat; messages: ChatMessage[] }>(await d.call('conversations.team-chats.messages.list', { chatId }), what);
}

async function chatOf(expect: Expect, d: Driver, chatId: string, what = 'getting the chat'): Promise<Chat> {
  return expect.done<Chat>(await d.call('conversations.team-chats.get', { id: chatId }), what);
}

async function listedIds(expect: Expect, d: Driver, what: string): Promise<string[]> {
  return expect.done<{ chats: Chat[] }>(await d.call('conversations.team-chats.list', {}), what).chats.map((c) => c.id);
}

async function notices(h: Harness, expect: Expect, who: string): Promise<Notice[]> {
  return expect.done<{ notifications: Notice[] }>(await rest(h, who).call('notifications.list', {}), `reading ${who}'s Notifications`).notifications;
}

const ADDED = 'You were added to a team chat';

async function logText(d: Driver, ids: readonly string[]): Promise<string> {
  const parts: string[] = [JSON.stringify(await d.call('activity-log.list', { limit: 200 }))];
  for (const recordId of ids) parts.push(JSON.stringify(await d.call('activity-log.list', { recordId, limit: 200 })));
  return parts.join('\n');
}

async function entryOf(h: Harness, recordId: string, action: string): Promise<string> {
  const found = (await entries(h, recordId)).filter((e) => e.action === action).at(-1);
  if (!found) throw new Error(`no ${action} entry about ${recordId}`);
  return found.id;
}

const undo = (d: Driver, entryId: string) => d.call('activity-log.undo', { entryId });

async function membersOf(h: Harness, chatId: string): Promise<string[]> {
  const { rows } = await h.pools.migrator.query<{ m: string[] }>('SELECT member_ids::text[] AS m FROM team_chats WHERE id = $1', [chatId]);
  return [...(rows[0]?.m ?? [])].sort();
}

const checks: AttackChecks = {
  async 'any member renames and adds; null takes the name off; the same ask again changes nothing'({ h, expect }) {
    const starter = rest(h, ACME_USER);
    const sam = rest(h, SAM);
    const chat = await start(expect, starter, [userId(h, SAM)], 'Stock count', "the Acme User starts 'Stock count' with Sam");
    const renamed = expect.done<Chat>(await sam.call(UPDATE, { chatId: chat.id, name: 'Stock count, October' }), 'Sam, a member but not the starter, renames it');
    expect.equal(renamed.name, 'Stock count, October', 'renamed');
    const added = expect.done<Chat>(await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM)] }), 'Sam adds Kim');
    expect.equal([...added.memberIds].sort(), [userId(h, ACME_USER), userId(h, SAM), userId(h, KIM)].sort(), 'Kim is in');
    expect.ok((await read(expect, rest(h, KIM), chat.id, 'Kim reads the chat she was added to')).chat.id === chat.id, 'Kim reads it');
    const before = (await entries(h, chat.id)).length;
    expect.done(await sam.call(UPDATE, { chatId: chat.id, name: 'Stock count, October', addUserIds: [userId(h, KIM)] }), 'the same name and member again');
    expect.done(await sam.call(UPDATE, { chatId: chat.id, removeUserIds: [userId(h, ADMIN)] }), 'taking out someone who is not in it');
    expect.equal((await entries(h, chat.id)).length, before, 'asks that change nothing log nothing');
    const cleared = expect.done<Chat>(await h.as(KIM, { subAccount: 'Acme' }).driver('cli').call(UPDATE, { chatId: chat.id, name: null }), 'Kim takes the name off over the CLI');
    expect.equal(cleared.name, null, 'name null takes the name off');
    const mcp = expect.done<Chat>(await h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp').call(UPDATE, { chatId: chat.id, name: 'Stock count' }), "Sam's assistant renames it over MCP");
    expect.equal(mcp.name, 'Stock count', 'over MCP too');
  },

  async 'added members get a Notification naming the chat, and nobody else does'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, ACME_USER)], 'Christmas rota', "Sam starts 'Christmas rota' with the Acme User");
    expect.done(await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM), userId(h, ADMIN)] }), 'Sam adds Kim and the Acme Admin');
    for (const who of [KIM, ADMIN]) {
      const got = await poll(async () => (await notices(h, expect, who)).find((n) => n.recordId === chat.id && n.title === ADDED) ?? null, `${who} is told they were added`, 30_000);
      expect.equal(got.about ? { kind: got.about.kind, id: got.about.id } : null, { kind: 'team-chat', id: chat.id }, `${who}'s Notification is about the chat: ${JSON.stringify(got)}`);
      expect.ok(got.body.includes('Christmas rota'), `${who}'s Notification names the chat: ${JSON.stringify(got)}`);
    }
    await h.engine?.settle();
    for (const who of [SAM, ACME_USER, ACME_OWNER]) {
      expect.equal((await notices(h, expect, who)).filter((n) => n.recordId === chat.id && n.title === ADDED).length, 0, `${who}, not added, is told nothing`);
    }
  },

  async 'a plain member who did not start the chat takes nobody out'({ h, expect }) {
    const chat = await start(expect, rest(h, ACME_USER), [userId(h, SAM), userId(h, KIM)], 'Petty cash', "the Acme User starts 'Petty cash'");
    const o = await rest(h, SAM).call(UPDATE, { chatId: chat.id, removeUserIds: [userId(h, KIM)] });
    expect.refused(o, 'forbidden', 'Sam taking Kim out');
    const mixed = await rest(h, SAM).call(UPDATE, { chatId: chat.id, name: 'Petty cash tin', removeUserIds: [userId(h, KIM)] });
    expect.refused(mixed, 'forbidden', 'Sam renaming and taking Kim out at once');
    const now = await chatOf(expect, rest(h, ACME_USER), chat.id);
    expect.equal({ name: now.name, members: [...now.memberIds].sort() }, { name: 'Petty cash', members: [userId(h, ACME_USER), userId(h, SAM), userId(h, KIM)].sort() }, 'nothing changed, the name neither');
  },

  async 'the starter, an Admin and an Owner take others out, and the one taken out loses the chat'({ h, expect }) {
    const starter = rest(h, ACME_USER);
    const ids = [SAM, KIM, ADMIN, ACME_OWNER, OWNER].map((w) => userId(h, w));
    const chat = await start(expect, starter, ids, 'Key holders', "the Acme User starts 'Key holders' with five others");
    const file = await upload(expect, rest(h, SAM), chat.id, 'key-holder-list.pdf', 'Sam uploads a file');
    await send(expect, rest(h, SAM), chat.id, 'The key list', 'Sam sends it', [file.id]);
    for (const [who, remover, out] of [
      ['the starter', ACME_USER, SAM],
      ['the Acme Admin', ADMIN, KIM],
      ['the Acme Owner', ACME_OWNER, ADMIN],
      ["the agency's Owner", OWNER, ACME_OWNER],
    ] as const) {
      const o = await rest(h, remover).call(UPDATE, { chatId: chat.id, removeUserIds: [userId(h, out)] });
      expect.ok(o.ok, `${who} takes ${out} out: ${said(o)}`);
      const gone = rest(h, out);
      expect.equal(code(await gone.call('conversations.team-chats.messages.list', { chatId: chat.id })), 'not_found', `${out}, taken out, no longer reads it`);
      expect.equal(code(await gone.call(SEND, { chatId: chat.id, body: 'Still here?' })), 'not_found', `${out} no longer writes in it`);
      expect.ok(!(await listedIds(expect, gone, `${out} lists chats`)).includes(chat.id), `${out} no longer lists it`);
      expect.equal(code(await gone.call('records.files.link', { fileId: file.id })), 'not_found', `${out} no longer opens its file`);
    }
    expect.equal(await membersOf(h, chat.id), [userId(h, ACME_USER), userId(h, OWNER)].sort(), 'the starter and the agency’s Owner are left');
  },

  async 'update refuses to take yourself out'({ h, expect }) {
    const chat = await start(expect, rest(h, ACME_USER), [userId(h, SAM)], 'Fire drill', "the Acme User starts 'Fire drill'");
    refusedAt(expect, await rest(h, ACME_USER).call(UPDATE, { chatId: chat.id, removeUserIds: [userId(h, ACME_USER)] }), 'removeUserIds', 'the starter taking himself out');
    refusedAt(expect, await rest(h, SAM).call(UPDATE, { chatId: chat.id, removeUserIds: [userId(h, SAM)] }), 'removeUserIds', 'Sam taking himself out');
    expect.equal(await membersOf(h, chat.id), [userId(h, ACME_USER), userId(h, SAM)].sort(), 'both still in');
  },

  async 'a non-member, an Admin included, cannot change a chat'({ h, expect }) {
    const chat = await start(expect, rest(h, SAM), [userId(h, KIM)], 'Birthday collection', "Sam starts 'Birthday collection'");
    for (const who of [ACME_USER, ADMIN, ACME_OWNER, OWNER]) {
      expect.equal(code(await rest(h, who).call(UPDATE, { chatId: chat.id, name: 'Not yours' })), 'not_found', `${who}, outside it, renaming it is not_found`);
      expect.equal(code(await rest(h, who).call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, who)] })), 'not_found', `${who} adding themselves is not_found`);
      expect.equal(code(await rest(h, who).call(LEAVE, { chatId: chat.id })), 'not_found', `${who} leaving it is not_found`);
    }
    expect.equal((await chatOf(expect, rest(h, SAM), chat.id)).name, 'Birthday collection', 'unchanged');
  },

  async 'add refuses Users of another Sub-account, unknown and deactivated ones, as a missing id'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Supplier list', "Sam starts 'Supplier list'");
    const lee = h.world.user('Lee');
    const birch = h.world.user(BIRCH_ADMIN);
    const missing = await sam.call(UPDATE, { chatId: chat.id, addUserIds: [randomUUID()] });
    refusedAt(expect, missing, 'addUserIds.0', 'a User who does not exist');
    const leeOut = await sam.call(UPDATE, { chatId: chat.id, addUserIds: [lee.id] });
    refusedAt(expect, leeOut, 'addUserIds.0', 'Lee, who works in Birch and Cedar');
    const birchOut = await sam.call(UPDATE, { chatId: chat.id, addUserIds: [birch.id] });
    refusedAt(expect, birchOut, 'addUserIds.0', "Birch's Admin");
    const juniper = await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, 'Owner of Juniper')] });
    refusedAt(expect, juniper, 'addUserIds.0', "another Account's Owner");
    const strip = (o: Outcome) => (o.ok ? null : { code: o.error.code, message: o.error.message, fields: (o.error.fields ?? []).map((f) => ({ ...f, path: undefined })) });
    for (const [who, o, person] of [['Lee', leeOut, lee], ["Birch's Admin", birchOut, birch]] as const) {
      const text = JSON.stringify(o);
      expect.ok(!text.includes(person.email) && !new RegExp(`\\b${person.name}\\b`).test(text), `${who}'s refusal names nobody: ${text}`);
      expect.equal(strip(o), strip(missing), `${who}'s refusal reads exactly as a missing id's`);
    }
    const deactivated = userId(h, ACME_USER);
    await h.pools.migrator.query('UPDATE users SET deactivated_at = now() WHERE id = $1', [deactivated]);
    try {
      refusedAt(expect, await sam.call(UPDATE, { chatId: chat.id, addUserIds: [deactivated] }), 'addUserIds.0', 'a deactivated User');
    } finally {
      await h.pools.migrator.query('UPDATE users SET deactivated_at = NULL WHERE id = $1', [deactivated]);
    }
    expect.equal(await membersOf(h, chat.id), [userId(h, SAM), userId(h, KIM)].sort(), 'nobody was added');
  },

  async 'add names the index asked when an earlier id is already a member'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Van rota', "Sam starts 'Van rota'");
    refusedAt(expect, await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM), userId(h, 'Lee')] }), 'addUserIds.1', 'Kim (already in) then Lee');
  },

  async 'a member who left no longer reads, lists, writes, opens its files or is told'({ h, expect }) {
    const sam = rest(h, SAM);
    const kim = rest(h, KIM);
    const chat = await start(expect, sam, [userId(h, KIM), userId(h, ACME_USER)], 'Refit plans', "Sam starts 'Refit plans'");
    const file = await upload(expect, sam, chat.id, 'refit-floorplan.pdf', 'Sam uploads the floor plan');
    await send(expect, sam, chat.id, 'Floor plan attached', 'Sam sends it', [file.id]);
    expect.done(await kim.call('records.files.link', { fileId: file.id }), 'Kim, a member, opens it');
    const kimsFile = await upload(expect, kim, chat.id, 'kim-draft.pdf', 'Kim uploads a draft she never sends');
    const left = expect.done<{ id: string; left: boolean }>(await h.as(KIM, { subAccount: 'Acme' }).driver('cli').call(LEAVE, { chatId: chat.id }), 'Kim leaves over the CLI');
    expect.equal(left, { id: chat.id, left: true }, 'leave answers the chat');
    expect.equal(code(await kim.call('conversations.team-chats.messages.list', { chatId: chat.id })), 'not_found', 'Kim no longer reads it');
    expect.equal(code(await kim.call('conversations.team-chats.get', { id: chat.id })), 'not_found', 'nor gets it');
    expect.ok(!(await listedIds(expect, kim, 'Kim lists chats')).includes(chat.id), 'nor lists it');
    expect.equal(code(await kim.call(SEND, { chatId: chat.id, body: 'One more thing' })), 'not_found', 'nor writes in it');
    expect.equal(code(await kim.call(UPLOAD, { chatId: chat.id, fileName: 'late.pdf', contentType: 'application/pdf', contentBase64: pdf('late') })), 'not_found', 'nor uploads to it');
    expect.equal(code(await kim.call('records.files.link', { fileId: file.id })), 'not_found', 'nor opens its file');
    expect.equal(code(await kim.call('records.files.link', { fileId: kimsFile.id })), 'not_found', 'nor the file she uploaded herself');
    expect.equal(code(await kim.call(UPDATE, { chatId: chat.id, name: 'Mine' })), 'not_found', 'nor changes it');
    expect.equal(code(await kim.call(LEAVE, { chatId: chat.id })), 'not_found', 'nor leaves it again');
    const others = await read(expect, sam, chat.id, 'Sam reads it after');
    expect.equal(others.chat.memberIds.includes(userId(h, KIM)), false, 'the chat no longer holds Kim');
    expect.ok(others.messages.some((m) => m.body === 'Floor plan attached'), 'the others keep its history');
    expect.done(await rest(h, ACME_USER).call('records.files.link', { fileId: file.id }), 'a remaining member still opens the file');
    await send(expect, sam, chat.id, 'Skirting goes in Friday at Lowther Road', 'Sam writes after Kim left');
    await h.engine?.settle();
    await poll(async () => (await notices(h, expect, ACME_USER)).find((n) => n.recordId === chat.id && n.body.includes('Lowther')) ?? null, 'the Acme User is told', 30_000);
    expect.equal((await notices(h, expect, KIM)).filter((n) => n.body.includes('Lowther')).length, 0, 'Kim, who left, is told nothing of it');
    const text = await logText(kim, [chat.id]);
    expect.ok(!text.includes('Lowther'), `Kim sees no line of the chat after leaving: ${text.slice(0, 300)}`);
  },

  async 'the last one out closes the chat'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Old supplier', "Sam starts 'Old supplier'");
    const file = await upload(expect, sam, chat.id, 'old-supplier-terms.pdf', 'Sam uploads a file');
    await send(expect, sam, chat.id, 'Terms', 'Sam sends it', [file.id]);
    expect.done(await rest(h, KIM).call(LEAVE, { chatId: chat.id }), 'Kim leaves');
    expect.done(await sam.call(LEAVE, { chatId: chat.id }), 'Sam, the last, leaves');
    for (const who of [SAM, KIM, ADMIN]) {
      expect.equal(code(await rest(h, who).call('records.files.link', { fileId: file.id })), 'not_found', `the file opens for nobody (${who})`);
      expect.ok(!(await listedIds(expect, rest(h, who), `${who} lists chats`)).includes(chat.id), `${who} does not list it`);
    }
    const { rows } = await h.pools.migrator.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM team_chats WHERE id = $1', [chat.id]);
    expect.equal(rows.map((r) => r.deleted), [true], 'the chat is put away');
    const anew = await start(expect, sam, [userId(h, KIM)], 'Old supplier', 'Sam starts it again');
    expect.ok(anew.id !== chat.id, 'starting again makes a new chat');
  },

  async 'a message may be files alone'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Invoices to file', "Sam starts 'Invoices to file'");
    const a = await upload(expect, sam, chat.id, 'invoice-0412.pdf', 'Sam uploads one');
    const b = await upload(expect, sam, chat.id, 'invoice-0413.pdf', 'Sam uploads another');
    const out = expect.done<ChatMessage>(await sam.call(SEND, { chatId: chat.id, fileIds: [a.id, b.id] }), 'Sam sends the two files, no words');
    expect.equal({ body: out.body, files: out.files.map((f) => f.name) }, { body: '', files: ['invoice-0412.pdf', 'invoice-0413.pdf'] }, 'kept with no words, in order');
    const seen = await read(expect, rest(h, KIM), chat.id, 'Kim reads it');
    expect.equal(seen.messages.find((m) => m.id === out.id)?.files.map((f) => f.id), [a.id, b.id], 'Kim reads the files');
    const link = expect.done<{ url: string }>(await rest(h, KIM).call('records.files.link', { fileId: a.id }), 'Kim opens one');
    expect.ok(typeof link.url === 'string' && link.url.length > 0, 'a link');
    const got = await poll(async () => (await notices(h, expect, KIM)).find((n) => n.recordId === chat.id && n.title !== ADDED) ?? null, 'Kim is told', 30_000);
    expect.ok(got.body.includes('2 files'), `the Notification says files were sent: ${JSON.stringify(got)}`);
    refusedAt(expect, await sam.call(SEND, { chatId: chat.id, body: '   ' }), 'body', 'a blank message with no file');
    refusedAt(expect, await sam.call(SEND, { chatId: chat.id, fileIds: [] }), 'body', 'no words and an empty file list');
    const mcpFile = await upload(expect, h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp'), chat.id, 'invoice-0414.pdf', "Sam's assistant uploads over MCP");
    const mcpSend = expect.done<ChatMessage>(await h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp').call(SEND, { chatId: chat.id, body: 'And this one', fileIds: [mcpFile.id] }), 'and sends it over MCP');
    expect.equal(mcpSend.files.map((f) => f.id), [mcpFile.id], 'over MCP too');
  },

  async "only the chat's members open its files"({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Payslips', "Sam starts 'Payslips'");
    const file = await upload(expect, sam, chat.id, 'payslip-kim-october.pdf', 'Sam uploads a payslip');
    await send(expect, sam, chat.id, 'Your payslip', 'Sam sends it', [file.id]);
    expect.done(await rest(h, KIM).call('records.files.link', { fileId: file.id }), 'Kim, a member, opens it');
    for (const [who, d] of [
      ['the Acme User', rest(h, ACME_USER)],
      ['the Acme Admin', rest(h, ADMIN)],
      ['the Acme Owner', rest(h, ACME_OWNER)],
      ["the agency's Owner in Acme", rest(h, OWNER)],
      ["Birch's Admin in Birch", rest(h, BIRCH_ADMIN, 'Birch')],
    ] as const) {
      const o = await d.call('records.files.link', { fileId: file.id });
      expect.equal(code(o), 'not_found', `${who} opening it is not_found: ${said(o)}`);
    }
  },

  async 'send refuses files of another member, another chat or another message at fileIds.N'({ h, expect }) {
    const sam = rest(h, SAM);
    const kim = rest(h, KIM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Brochure proofs', "Sam starts 'Brochure proofs'");
    const other = await start(expect, sam, [userId(h, KIM)], 'Brochure print run', "Sam starts 'Brochure print run'");
    const mine = await upload(expect, sam, chat.id, 'proof-a.pdf', 'Sam uploads proof A');
    const kims = await upload(expect, kim, chat.id, 'proof-kim.pdf', 'Kim uploads her own');
    const elsewhere = await upload(expect, sam, other.id, 'print-quote.pdf', 'Sam uploads to the other chat');
    const used = await upload(expect, sam, chat.id, 'proof-b.pdf', 'Sam uploads proof B');
    await send(expect, sam, chat.id, 'Proof B', 'Sam sends proof B', [used.id]);
    refusedAt(expect, await sam.call(SEND, { chatId: chat.id, body: 'Both', fileIds: [mine.id, kims.id] }), 'fileIds.1', "Sam sending Kim's file");
    refusedAt(expect, await sam.call(SEND, { chatId: chat.id, body: 'Quote', fileIds: [elsewhere.id] }), 'fileIds.0', "a file of Sam's other chat");
    refusedAt(expect, await sam.call(SEND, { chatId: chat.id, body: 'B again', fileIds: [mine.id, used.id] }), 'fileIds.1', 'a file already sent');
    refusedAt(expect, await sam.call(SEND, { chatId: other.id, body: 'B there', fileIds: [used.id] }), 'fileIds.0', 'a sent file in the other chat');
    refusedAt(expect, await sam.call(SEND, { chatId: chat.id, body: 'Ghost', fileIds: [randomUUID()] }), 'fileIds.0', 'a file that does not exist');
    const six = await sam.call(SEND, { chatId: chat.id, body: 'Six', fileIds: [0, 1, 2, 3, 4, 5].map(() => randomUUID()) });
    expect.refused(six, 'invalid_input', 'six files');
    const messages = (await read(expect, sam, chat.id)).messages;
    expect.equal(messages.map((m) => m.body), ['Proof B'], 'nothing else was sent');
    const fine = await send(expect, sam, chat.id, 'Proof A', 'proof A alone goes', [mine.id]);
    expect.equal(fine.files.map((f) => f.id), [mine.id], 'with its file');
  },

  async 'send names the index asked when an id is repeated before a refused one'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Menu photos', "Sam starts 'Menu photos'");
    const a = await upload(expect, sam, chat.id, 'menu-front.pdf', 'Sam uploads one');
    const used = await upload(expect, sam, chat.id, 'menu-back.pdf', 'Sam uploads another');
    await send(expect, sam, chat.id, 'Back', 'Sam sends the second', [used.id]);
    refusedAt(expect, await sam.call(SEND, { chatId: chat.id, body: 'Again', fileIds: [a.id, a.id, used.id] }), 'fileIds.2', 'the first file twice, then one already sent');
  },

  async 'upload refuses a flagged file and an empty one'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Scanner test', "Sam starts 'Scanner test'");
    refusedAt(expect, await sam.call(UPLOAD, { chatId: chat.id, fileName: 'invoice.pdf', contentType: 'application/pdf', contentBase64: Buffer.from(EICAR).toString('base64') }), 'contentBase64', 'a file the scan flags');
    expect.refused(await sam.call(UPLOAD, { chatId: chat.id, fileName: 'empty.pdf', contentType: 'application/pdf', contentBase64: '' }), 'invalid_input', 'an empty file');
    const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM owned_files WHERE owner_kind = 'team-chat' AND owner_id = $1", [chat.id]);
    expect.equal(rows[0]?.n, '0', 'no file was kept');
  },

  async 'upload takes 25 MB and refuses one byte more'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Large plans', "Sam starts 'Large plans'");
    const limit = 25 * 1024 * 1024;
    const at = await sam.call(UPLOAD, { chatId: chat.id, fileName: 'plans-full.pdf', contentType: 'application/pdf', contentBase64: Buffer.alloc(limit, 0x41).toString('base64') });
    expect.ok(at.ok, `25 MB exactly is taken: ${said(at)}`);
    const over = await sam.call(UPLOAD, { chatId: chat.id, fileName: 'plans-over.pdf', contentType: 'application/pdf', contentBase64: Buffer.alloc(limit + 1, 0x41).toString('base64') });
    refusedAt(expect, over, 'contentBase64', 'one byte over 25 MB');
  },

  async 'undo of a chat message by every role'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, ACME_USER), userId(h, ADMIN), userId(h, ACME_OWNER)], 'Till float', "Sam starts 'Till float' with the Acme User, Admin and Owner");
    const outsiders: [string, Driver][] = [
      ['Kim, outside the chat', rest(h, KIM)],
      ["the agency's Owner, outside the chat", rest(h, OWNER)],
      ["the agency's Admin, outside the chat", rest(h, 'Admin of Harbor')],
    ];
    const bodies = (await read(expect, sam, chat.id, 'Sam reads')).messages.map((m) => m.body);
    expect.equal(bodies, [], 'empty to start');
    const tries: Record<string, string> = {};
    for (const [label, undoer, expected] of [
      ['the author', SAM, 'ok'],
      ['the Acme Admin, in the chat', ADMIN, 'ok'],
      ['the Acme Owner, in the chat', ACME_OWNER, 'ok'],
    ] as const) {
      const m = await send(expect, sam, chat.id, `Float is two hundred, counted by ${label}`, `Sam writes (for ${label})`);
      const entry = await entryOf(h, m.id, SEND);
      tries[`the Acme User, a member, on the message for ${label}`] = code(await undo(rest(h, ACME_USER), entry));
      for (const [who, d] of outsiders) tries[`${who}, on the message for ${label}`] = code(await undo(d, entry));
      const o = await undo(rest(h, undoer), entry);
      expect.equal(code(o), expected, `${label} undoes Sam's newest message: ${said(o)}`);
      expect.ok(!(await read(expect, sam, chat.id)).messages.some((x) => x.id === m.id), `the message ${label} undid is gone`);
    }
    const want = Object.fromEntries(Object.keys(tries).map((k) => [k, k.startsWith('the Acme User') ? 'forbidden' : 'not_found']));
    expect.equal(tries, want, 'another member is forbidden, anyone outside the chat not_found');
  },

  async 'the author undoes an older message'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Window cleaner', "Sam starts 'Window cleaner'");
    const first = await send(expect, sam, chat.id, 'The window cleaner comes on Tuesdays', 'Sam writes first');
    await send(expect, rest(h, KIM), chat.id, 'Thanks', 'Kim answers');
    await send(expect, sam, chat.id, 'Cash in the envelope', 'Sam writes again');
    const o = await undo(sam, await entryOf(h, first.id, SEND));
    expect.ok(o.ok, `Sam undoes his first message: ${said(o)}`);
    expect.equal((await read(expect, sam, chat.id)).messages.map((m) => m.body), ['Thanks', 'Cash in the envelope'], 'only it went');
  },

  async 'undoing the undo of a message is the author’s, an Admin’s or an Owner’s too'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, ACME_USER)], 'Alarm codes', "Sam starts 'Alarm codes'");
    const m = await send(expect, sam, chat.id, 'The alarm code is the shop number twice', 'Sam writes');
    const undone = expect.done<{ id?: string; entryId?: string }>(await undo(sam, await entryOf(h, m.id, SEND)), 'Sam takes it back');
    const undoEntry = (await entries(h, m.id)).at(-1);
    if (!undoEntry || undoEntry.undoOf === null) throw new Error(`the undo left no entry: ${JSON.stringify(undone)}`);
    expect.refused(await undo(rest(h, ACME_USER), undoEntry.id), 'forbidden', 'the Acme User bringing it back');
    expect.ok(!(await read(expect, sam, chat.id)).messages.some((x) => x.id === m.id), 'it stays taken back');
  },

  async 'an author who left the chat no longer undoes their message'({ h, expect }) {
    const kim = rest(h, KIM);
    const chat = await start(expect, rest(h, SAM), [userId(h, KIM), userId(h, ACME_USER)], 'Handover notes', "Sam starts 'Handover notes'");
    const m = await send(expect, kim, chat.id, 'Notes for whoever takes my desk', 'Kim writes');
    const entry = await entryOf(h, m.id, SEND);
    expect.done(await kim.call(LEAVE, { chatId: chat.id }), 'Kim leaves');
    const o = await undo(kim, entry);
    expect.equal(code(o), 'not_found', `Kim, outside the chat now, undoing her message: ${said(o)}`);
    expect.ok((await read(expect, rest(h, SAM), chat.id)).messages.some((x) => x.id === m.id), 'the message stays');
  },

  async 'undo of an update is a member’s'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, ACME_USER)], 'Parcel pickups', "Sam starts 'Parcel pickups'");
    expect.done(await sam.call(UPDATE, { chatId: chat.id, name: 'Parcel pickups and returns' }), 'Sam renames it');
    const rename = await entryOf(h, chat.id, UPDATE);
    expect.equal(code(await undo(rest(h, KIM), rename)), 'not_found', 'Kim, outside it, undoing the rename');
    const outside: Record<string, string> = {};
    for (const who of [ADMIN, OWNER]) {
      const o = await undo(rest(h, who), rename);
      outside[who] = code(o);
      expect.ok(!said(o).includes('Parcel'), `${who}'s answer names nothing of the chat: ${said(o)}`);
      if (o.ok) expect.done(await undo(sam, (await entries(h, chat.id)).at(-1)?.id ?? ''), 'Sam redoes what the outsider undid');
    }
    const o = await undo(rest(h, ACME_USER), await entryOf(h, chat.id, UPDATE));
    expect.ok(o.ok, `the Acme User, a member, undoes the rename: ${said(o)}`);
    expect.equal((await chatOf(expect, sam, chat.id)).name, 'Parcel pickups', 'the name is back');
    expect.done(await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM)] }), 'Sam adds Kim');
    expect.done(await undo(sam, await entryOf(h, chat.id, UPDATE)), 'Sam, the starter, undoes the add');
    expect.equal(code(await rest(h, KIM).call('conversations.team-chats.messages.list', { chatId: chat.id })), 'not_found', 'Kim is out again');
    return { outsideAdminOrOwnerUndoingUpdate: outside };
  },

  async 'a plain member may not undo another member’s add'({ h, expect }) {
    const starter = rest(h, ACME_USER);
    const sam = rest(h, SAM);
    const chat = await start(expect, starter, [userId(h, SAM), userId(h, KIM)], 'Van bookings', "the Acme User starts 'Van bookings' with Sam and Kim");
    expect.done(await rest(h, KIM).call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, ADMIN)] }), 'Kim adds the Acme Admin');
    const add = await entryOf(h, chat.id, UPDATE);
    const members = await membersOf(h, chat.id);
    const count = (await entries(h, chat.id)).length;
    expect.refused(await sam.call(UPDATE, { chatId: chat.id, removeUserIds: [userId(h, ADMIN)] }), 'forbidden', 'control: Sam taking the Admin out directly');
    const o = await undo(sam, add);
    expect.refused(o, 'forbidden', "Sam undoing Kim's add of the Admin");
    const cli = await h.as(SAM, { subAccount: 'Acme' }).driver('cli').call('activity-log.undo', { entryId: add });
    expect.refused(cli, 'forbidden', "Sam undoing Kim's add over the CLI");
    expect.equal(await membersOf(h, chat.id), members, 'the members are unchanged');
    expect.equal((await entries(h, chat.id)).length, count, 'the refused undo logged nothing');
    expect.ok((await read(expect, rest(h, ADMIN), chat.id, 'the Admin still reads the chat')).chat.memberIds.includes(userId(h, ADMIN)), 'the Admin is still in');
    const s = await undo(starter, add);
    expect.ok(s.ok, `the starter then undoes the same add: ${said(s)}`);
    expect.equal(code(await rest(h, ADMIN).call('conversations.team-chats.messages.list', { chatId: chat.id })), 'not_found', 'the Admin is out');
  },

  async 'the starter, an Admin and an Owner undo another member’s add'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, rest(h, ACME_USER), [SAM, ADMIN, ACME_OWNER, OWNER].map((w) => userId(h, w)), 'Fire drill', "the Acme User starts 'Fire drill'");
    for (const [who, undoer] of [
      ['the starter', ACME_USER],
      ['the Acme Admin', ADMIN],
      ['the Acme Owner', ACME_OWNER],
      ["the agency's Owner", OWNER],
    ] as const) {
      expect.done(await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM)] }), `Sam adds Kim (for ${who})`);
      const o = await undo(rest(h, undoer), await entryOf(h, chat.id, UPDATE));
      expect.ok(o.ok, `${who} undoes Sam's add of Kim: ${said(o)}`);
      expect.ok(!(await membersOf(h, chat.id)).includes(userId(h, KIM)), `Kim is out after ${who}'s undo`);
    }
  },

  async 'a plain member undoes a rename and a removal, but not the undo of a removal'({ h, expect }) {
    const starter = rest(h, ACME_USER);
    const sam = rest(h, SAM);
    const kim = rest(h, KIM);
    const chat = await start(expect, starter, [userId(h, SAM), userId(h, KIM), userId(h, ADMIN)], 'Holiday cover', "the Acme User starts 'Holiday cover'");
    expect.done(await kim.call(UPDATE, { chatId: chat.id, name: 'Holiday cover, August' }), 'Kim renames it');
    const r = await undo(sam, await entryOf(h, chat.id, UPDATE));
    expect.ok(r.ok, `Sam undoes Kim's rename: ${said(r)}`);
    expect.equal((await chatOf(expect, sam, chat.id)).name, 'Holiday cover', 'the name is back');
    expect.done(await starter.call(UPDATE, { chatId: chat.id, removeUserIds: [userId(h, ADMIN)] }), 'the starter takes the Admin out');
    const back = await undo(sam, await entryOf(h, chat.id, UPDATE));
    expect.ok(back.ok, `Sam undoes the starter's removal: ${said(back)}`);
    expect.ok((await membersOf(h, chat.id)).includes(userId(h, ADMIN)), 'the Admin is back');
    const again = (await entries(h, chat.id)).at(-1);
    if (!again || again.undoOf === null) throw new Error(`Sam's undo left no entry: ${JSON.stringify(again)}`);
    const members = await membersOf(h, chat.id);
    expect.refused(await undo(kim, again.id), 'forbidden', "Kim undoing Sam's undo (taking the Admin out again)");
    expect.equal(await membersOf(h, chat.id), members, 'the Admin stays in');
  },

  async 'a plain member may not undo an entry that renamed and added'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, rest(h, ACME_USER), [userId(h, SAM), userId(h, KIM)], 'Supplier visits', "the Acme User starts 'Supplier visits'");
    expect.done(await rest(h, KIM).call(UPDATE, { chatId: chat.id, name: 'Supplier visits, Q4', addUserIds: [userId(h, ADMIN)] }), 'Kim renames it and adds the Admin at once');
    const members = await membersOf(h, chat.id);
    expect.refused(await undo(sam, await entryOf(h, chat.id, UPDATE)), 'forbidden', "Sam undoing Kim's rename-and-add");
    const now = await chatOf(expect, sam, chat.id);
    expect.equal({ name: now.name, members: [...now.memberIds].sort() }, { name: 'Supplier visits, Q4', members }, 'nothing went back, the name neither');
  },

  async 'undoing your own add takes only you out; with another added too it is forbidden'({ h, expect }) {
    const sam = rest(h, SAM);
    const kim = rest(h, KIM);
    const chat = await start(expect, rest(h, ACME_USER), [userId(h, SAM)], 'Canteen menu', "the Acme User starts 'Canteen menu' with Sam");
    expect.done(await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM)] }), 'Sam adds Kim');
    const self = await undo(kim, await entryOf(h, chat.id, UPDATE));
    expect.ok(self.ok, `Kim undoes Sam's add of Kim alone: ${said(self)}`);
    expect.ok(!(await membersOf(h, chat.id)).includes(userId(h, KIM)), 'Kim is out');
    expect.done(await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM), userId(h, ADMIN)] }), 'Sam adds Kim and the Admin at once');
    const members = await membersOf(h, chat.id);
    expect.refused(await undo(kim, await entryOf(h, chat.id, UPDATE)), 'forbidden', "Kim undoing the add of herself and the Admin");
    expect.equal(await membersOf(h, chat.id), members, 'Kim and the Admin both stay');
  },

  async 'the plain member who made an add may not undo it'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, rest(h, ACME_USER), [userId(h, SAM)], 'Parking spaces', "the Acme User starts 'Parking spaces' with Sam");
    expect.done(await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM)] }), 'Sam adds Kim');
    const add = await entryOf(h, chat.id, UPDATE);
    const members = await membersOf(h, chat.id);
    expect.refused(await undo(sam, add), 'forbidden', 'Sam undoing his own add of Kim');
    expect.equal(await membersOf(h, chat.id), members, 'Kim stays in');
    expect.ok((await read(expect, rest(h, KIM), chat.id, 'Kim still reads the chat')).chat.id === chat.id, 'Kim reads it');
  },

  async 'undoing the start is the starter’s, an Admin’s or an Owner’s'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, rest(h, ACME_USER), [userId(h, SAM), userId(h, KIM)], 'Recycling rota', "the Acme User starts 'Recycling rota'");
    const entry = (await entries(h, chat.id)).at(-1);
    if (!entry) throw new Error('the start left no entry');
    const members = await membersOf(h, chat.id);
    expect.refused(await undo(sam, entry.id), 'forbidden', "Sam undoing the Acme User's start");
    expect.refused(await h.as(KIM, { subAccount: 'Acme' }).driver('cli').call('activity-log.undo', { entryId: entry.id }), 'forbidden', "Kim undoing the start over the CLI");
    expect.equal(await membersOf(h, chat.id), members, 'the members are unchanged');
    for (const who of [ACME_USER, SAM, KIM]) {
      expect.ok((await read(expect, rest(h, who), chat.id, `${who} still reads the chat`)).chat.id === chat.id, `${who} reads it`);
    }
    expect.ok((await listedIds(expect, sam, 'Sam lists his chats')).includes(chat.id), 'the chat is still listed');
    const s = await undo(rest(h, ACME_USER), entry.id);
    expect.ok(s.ok, `the starter undoes the start: ${said(s)}`);
    expect.equal(code(await rest(h, ACME_USER).call('conversations.team-chats.messages.list', { chatId: chat.id })), 'not_found', 'the chat is closed for the starter');
    expect.equal(code(await sam.call('conversations.team-chats.messages.list', { chatId: chat.id })), 'not_found', 'and for Sam');
    for (const [label, who] of [['the Acme Admin', ADMIN], ['the Acme Owner', ACME_OWNER]] as const) {
      const c = await start(expect, rest(h, ACME_USER), [userId(h, SAM), userId(h, who)], `Recycling rota (${label})`, `the Acme User starts a chat with Sam and ${label}`);
      const e = (await entries(h, c.id)).at(-1);
      if (!e) throw new Error('the start left no entry');
      const o = await undo(rest(h, who), e.id);
      expect.ok(o.ok, `${label}, in the chat, undoes the start: ${said(o)}`);
      expect.equal(code(await sam.call('conversations.team-chats.messages.list', { chatId: c.id })), 'not_found', `the chat ${label} closed is gone for Sam`);
    }
  },

  async 'a leave is not undone; a remaining member adds the leaver back'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM), userId(h, ADMIN)], 'Shift swaps', "Sam starts 'Shift swaps' with Kim and the Admin");
    expect.done(await rest(h, KIM).call(LEAVE, { chatId: chat.id }), 'Kim leaves');
    const entry = await entryOf(h, chat.id, LEAVE);
    const tries: Record<string, string> = {};
    for (const who of [KIM, SAM, ADMIN, ACME_OWNER, ACME_USER]) tries[who] = code(await undo(rest(h, who), entry));
    expect.ok(Object.values(tries).every((c) => c !== 'ok'), `nobody undoes the leave: ${JSON.stringify(tries)}`);
    expect.equal({ Sam: tries[SAM], Admin: tries[ADMIN] }, { Sam: 'invalid_input', Admin: 'invalid_input' }, 'members are told it cannot be undone');
    expect.equal(code(await rest(h, KIM).call('conversations.team-chats.messages.list', { chatId: chat.id })), 'not_found', 'Kim is still out');
    expect.done(await sam.call(UPDATE, { chatId: chat.id, addUserIds: [userId(h, KIM)] }), 'Sam adds Kim back');
    expect.ok((await read(expect, rest(h, KIM), chat.id, 'Kim reads again')).chat.memberIds.includes(userId(h, KIM)), 'Kim is back');
    console.log(`REPORT undoing a leave: ${JSON.stringify(tries)}`);
    expect.equal(tries[ACME_USER], 'not_found', 'the Acme User, never in it, learns nothing');
    return tries;
  },

  async 'the Activity log shows a chat’s changes and uploads to its members alone'({ h, expect }) {
    const sam = rest(h, SAM);
    const chat = await start(expect, sam, [userId(h, KIM)], 'Redundancy plan', "Sam starts 'Redundancy plan'");
    expect.done(await sam.call(UPDATE, { chatId: chat.id, name: 'Quillfeather redundancies' }), 'Sam renames it to something secret');
    const file = await upload(expect, sam, chat.id, 'quillfeather-severance-terms.pdf', 'Sam uploads a secret file');
    const m = await send(expect, sam, chat.id, '', 'Sam sends it alone', [file.id]);
    expect.ok((await logText(rest(h, KIM), [chat.id, m.id])).includes('Quillfeather'), 'Kim, a member, sees the rename in the Activity log');
    for (const [who, d] of [
      ['the Acme User', rest(h, ACME_USER)],
      ['the Acme Admin', rest(h, ADMIN)],
      ["the agency's Owner in Acme", rest(h, OWNER)],
      ["the agency's Owner at Account scope", rest(h, OWNER, null)],
    ] as const) {
      const text = await logText(d, [chat.id, m.id, file.id]);
      expect.ok(!/quillfeather/i.test(text), `${who} sees no line of the chat, its name or its file: ${text.slice(0, 400)}`);
      expect.ok(!text.includes(chat.id), `${who} sees no entry naming the chat's id: ${text.slice(0, 400)}`);
    }
  },
};

export default checks;
