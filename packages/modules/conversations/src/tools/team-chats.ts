// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, addOwnedFile, dbOf, lockKey, EXAMPLE_ID, forbidden, holdsOwnerRole, Id, invalid, isAdmin, kept, notFound, one, placeOf, recordTool, rows, userInSubAccount, type Place } from '@mados/record-core';
import { queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Deps } from '../deps.ts';
import { TEAM_CHAT, TEAM_CHAT_MESSAGE, changeObject, logObject, type Row, str } from '../objects.ts';
import { Instant } from '../schemas.ts';
import { MODULE } from '../store.ts';

const TeamChat = z.object({
  id: Id,
  memberIds: z.array(Id),
  name: z.string().nullable(),
  lastMessage: z.object({ authorId: Id, body: z.string(), at: Instant }).nullable(),
  unreadCount: z.number().int().nonnegative(),
  createdAt: Instant,
});
const ChatFile = z.object({ id: Id, name: z.string(), contentType: z.string(), sizeBytes: z.number().int().nonnegative() });
const ChatMessage = z.object({ id: Id, chatId: Id, authorId: Id, body: z.string(), files: z.array(ChatFile), at: Instant });

export const TEAM_CHAT_FILE_OWNER = 'team-chat';
const MAX_FILE_BYTES = 25 * 1024 * 1024;

export async function inTeamChat(context: ToolContext, place: Place, chatId: string): Promise<boolean> {
  const user = actingUser(context.tenant);
  if (user === null) return false;
  return (await one(dbOf(context), 'SELECT 1 FROM team_chats WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL AND $4 = ANY (member_ids)', [place.subAccountId, place.accountId, chatId, user])) !== undefined;
}

async function adminOrOwner(context: ToolContext, place: Place): Promise<boolean> {
  const db = dbOf(context);
  return (await isAdmin(context, place, MODULE)) || (await holdsOwnerRole(db, context.tenant)) || (await holdsOwnerRole(db, context.tenant, place.subAccountId));
}

export async function mayUndoTeamChatMessage(context: ToolContext, place: Place, id: string): Promise<void> {
  const row = await one<{ author_id: string; chat_id: string }>(dbOf(context), 'SELECT author_id, chat_id FROM team_chat_messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
  if (!row) throw notFound();
  if (row.author_id === actingUser(context.tenant)) return;
  if (await adminOrOwner(context, place)) return;
  if (!(await inTeamChat(context, place, row.chat_id))) throw notFound();
  throw forbidden('Only who wrote a chat message, an Admin or an Owner may undo it.');
}

export async function afterUndoTeamChat(context: ToolContext, place: Place, items: readonly { recordId: string; was: unknown }[]): Promise<void> {
  const user = actingUser(context.tenant);
  for (const { recordId, was } of items) {
    type Held = { memberIds?: unknown; createdBy?: unknown; deletedAt?: unknown };
    const held = was as (Held & { value?: Held }) | null;
    const state = held?.value ?? held;
    const before = state?.memberIds;
    if (!Array.isArray(before) || (state?.deletedAt ?? null) !== null) continue;
    const now = await one<{ member_ids: string[]; created_by: string; deleted_at: Date | null }>(
      dbOf(context),
      'SELECT member_ids, created_by, deleted_at FROM team_chats WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
      [place.subAccountId, place.accountId, recordId],
    );
    const left = !now || now.deleted_at !== null ? [] : now.member_ids;
    const starter = now?.created_by ?? (typeof state?.createdBy === 'string' ? state.createdBy : null);
    const out = (before as string[]).filter((id) => id !== user && !left.includes(id));
    if (out.length === 0 || starter === user || (await adminOrOwner(context, place))) continue;
    throw forbidden("Only who started the chat, an Admin or an Owner takes others out of it, so this undo is theirs to make.");
  }
}

export async function mayUndoTeamChat(context: ToolContext, place: Place, id: string): Promise<void> {
  if (await inTeamChat(context, place, id)) return;
  if (!(await adminOrOwner(context, place))) throw notFound();
}

async function filesOf(db: ClientBase, place: Place, ids: readonly string[]): Promise<z.input<typeof ChatFile>[]> {
  if (ids.length === 0) return [];
  const found = await rows<{ id: string; name: string; content_type: string; size: string | number }>(
    db,
    'SELECT id, name, content_type, size FROM owned_files WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL',
    [place.subAccountId, place.accountId, [...ids]],
  );
  return ids.flatMap((id) => {
    const f = found.find((x) => x.id === id);
    return f ? [{ id: f.id, name: f.name, contentType: f.content_type, sizeBytes: Number(f.size) }] : [];
  });
}

async function messagesOut(db: ClientBase, place: Place, list: readonly Row[]): Promise<z.input<typeof ChatMessage>[]> {
  const files = await filesOf(db, place, list.flatMap((m) => (m['file_ids'] as string[] | null) ?? []));
  return list.map((m) => ({
    id: m.id,
    chatId: str(m['chat_id']),
    authorId: str(m['author_id']),
    body: str(m['body']),
    files: ((m['file_ids'] as string[] | null) ?? []).flatMap((id) => files.filter((f) => f.id === id)),
    at: iso(m['at']),
  }));
}

async function requireTeammates(db: ClientBase, place: Place, ids: readonly string[], field: string): Promise<void> {
  for (const [i, id] of ids.entries()) {
    if (!(await userInSubAccount(db, place, id)).ok) throw invalid(`${field}.${i}`, 'that User cannot work in this Sub-account.');
  }
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : new Date(0).toISOString());

function me(context: ToolContext): string {
  const user = actingUser(context.tenant);
  if (user === null) throw forbidden('Internal chat is between Users: sign in as one, or act for one.');
  return user;
}

async function memberChat(db: ClientBase, place: Place, chatId: string, user: string, lock = false): Promise<Row> {
  const row = await one<Row>(
    db,
    `SELECT * FROM team_chats WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL AND $4 = ANY (member_ids)${lock ? ' FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, chatId, user],
  );
  if (!row) throw notFound();
  return row;
}

async function chatsOut(db: ClientBase, place: Place, user: string, list: readonly Row[]): Promise<z.input<typeof TeamChat>[]> {
  if (list.length === 0) return [];
  const ids = list.map((c) => c.id);
  const last = new Map<string, Row>();
  for (const m of await rows<Row>(
    db,
    `SELECT DISTINCT ON (chat_id) * FROM team_chat_messages WHERE sub_account_id = $1 AND account_id = $2 AND chat_id = ANY ($3::uuid[]) AND deleted_at IS NULL ORDER BY chat_id, at DESC, id DESC`,
    [place.subAccountId, place.accountId, ids],
  )) {
    last.set(str(m['chat_id']), m);
  }
  const unread = new Map<string, number>();
  for (const u of await rows<{ chat_id: string; n: string }>(
    db,
    `SELECT m.chat_id, count(*)::text AS n FROM team_chat_messages m
       LEFT JOIN team_chat_reads r ON r.sub_account_id = m.sub_account_id AND r.account_id = m.account_id AND r.chat_id = m.chat_id AND r.user_id = $4
      WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.chat_id = ANY ($3::uuid[]) AND m.deleted_at IS NULL AND m.author_id <> $4 AND (r.read_at IS NULL OR m.at > r.read_at)
      GROUP BY m.chat_id`,
    [place.subAccountId, place.accountId, ids, user],
  )) {
    unread.set(u.chat_id, Number(u.n));
  }
  return list.map((c) => {
    const m = last.get(c.id);
    return {
      id: c.id,
      memberIds: c['member_ids'] as string[],
      name: (c['name'] as string | null) ?? null,
      lastMessage: m ? { authorId: str(m['author_id']), body: str(m['body']), at: iso(m['at']) } : null,
      unreadCount: unread.get(c.id) ?? 0,
      createdAt: iso(c['created_at']),
    };
  });
}

export async function teamChatsSeen(context: ToolContext, place: Place, ids: readonly string[], messages: boolean): Promise<Set<string>> {
  const user = actingUser(context.tenant);
  if (user === null || ids.length === 0) return new Set();
  const found = await rows<{ id: string }>(
    dbOf(context),
    messages
      ? `SELECT m.id FROM team_chat_messages m JOIN team_chats c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.chat_id
          WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.id = ANY ($3::uuid[]) AND $4 = ANY (c.member_ids)`
      : `SELECT id FROM team_chats WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND $4 = ANY (member_ids)`,
    [place.subAccountId, place.accountId, [...ids], user],
  );
  return new Set(found.map((r) => r.id));
}

export function teamChatTools(deps: Deps): AnyTool[] {
  const start = recordTool({
    name: 'conversations.team-chats.start',
    title: 'Start an internal chat',
    description:
      "Use this to chat with teammates (userIds: the Users besides you, from users_list): it opens the chat you already have with exactly those people, or starts one, optionally named. Only its members read it.",
    input: z.object({ userIds: z.array(Id).min(1).max(49), name: z.string().trim().min(1).max(200).optional() }),
    output: TeamChat,
    tables: ['team_chats'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ userIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const user = me(context);
      const members = [...new Set([user, ...input.userIds])].sort();
      if (members.length < 2) throw invalid('userIds', 'Name at least one teammate besides yourself.');
      await requireTeammates(db, place, input.userIds, 'userIds');
      await lockKey(db, 'conversations.team-chats.start', place.subAccountId, members.join(','), input.name ?? '');
      const existing = await one<Row>(
        db,
        `SELECT * FROM team_chats WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND member_ids @> $3::uuid[] AND member_ids <@ $3::uuid[] AND name IS NOT DISTINCT FROM $4::text ORDER BY created_at LIMIT 1`,
        [place.subAccountId, place.accountId, members, input.name ?? null],
      );
      if (existing) return kept(context, (await chatsOut(db, place, user, [existing]))[0] as z.input<typeof TeamChat>);
      const row = await one<Row>(
        db,
        'INSERT INTO team_chats (sub_account_id, account_id, id, member_ids, name, created_by, created_at) VALUES ($1, $2, $3, $4::uuid[], $5, $6, $7) RETURNING *',
        [place.subAccountId, place.accountId, uuidv7(), members, input.name ?? null, user, new Date(deps.now())],
      );
      if (!row) throw new Error('a new chat came back empty');
      logObject(context, TEAM_CHAT, null, row);
      return (await chatsOut(db, place, user, [row]))[0] as z.input<typeof TeamChat>;
    },
  });

  const list = recordTool({
    name: 'conversations.team-chats.list',
    title: 'List internal chats',
    description: 'Use this to see your internal chats with teammates, the latest first, each with its last message and how many you have not read (unread: only those).',
    input: z.object({ unread: queryBoolean().optional() }),
    output: z.object({ chats: z.array(TeamChat), unreadTotal: z.number().int().nonnegative() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const user = me(context);
      const found = await rows<Row>(
        db,
        `SELECT * FROM team_chats WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND $3 = ANY (member_ids) ORDER BY coalesce(last_message_at, created_at) DESC, id DESC LIMIT 200`,
        [place.subAccountId, place.accountId, user],
      );
      const chats = await chatsOut(db, place, user, found);
      return { chats: input.unread ? chats.filter((c) => c.unreadCount > 0) : chats, unreadTotal: chats.reduce((n, c) => n + c.unreadCount, 0) };
    },
  });

  const get = recordTool({
    name: 'conversations.team-chats.get',
    title: 'Get an internal chat',
    description: 'Use this to see one of your internal chats (id from team_chats_list): its members, name, last message and unread count, without marking it read.',
    input: z.object({ id: Id }),
    output: TeamChat,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const user = me(context);
      return (await chatsOut(db, place, user, [await memberChat(db, place, input.id, user)]))[0] as z.input<typeof TeamChat>;
    },
  });

  const messages = recordTool({
    name: 'conversations.team-chats.messages.list',
    title: 'Read an internal chat',
    description: "Use this to read one of your internal chats (id from team_chats_list), oldest first, the latest 200 messages; it marks the chat read for you.",
    input: z.object({ chatId: Id }),
    output: z.object({ chat: TeamChat, messages: z.array(ChatMessage) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ chatId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const user = me(context);
      const chat = await memberChat(db, place, input.chatId, user);
      const found = await rows<Row>(
        db,
        `SELECT * FROM (SELECT * FROM team_chat_messages WHERE sub_account_id = $1 AND account_id = $2 AND chat_id = $3 AND deleted_at IS NULL ORDER BY at DESC, id DESC LIMIT 200) x ORDER BY at, id`,
        [place.subAccountId, place.accountId, chat.id],
      );
      const read = new Date(deps.now());
      context.keep(async (client) => {
        await client.query(
          `INSERT INTO team_chat_reads (sub_account_id, account_id, chat_id, user_id, read_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (sub_account_id, account_id, chat_id, user_id) DO UPDATE SET read_at = greatest(team_chat_reads.read_at, EXCLUDED.read_at)`,
          [place.subAccountId, place.accountId, chat.id, user, read],
        );
      });
      const [out] = await chatsOut(db, place, user, [chat]);
      return {
        chat: { ...(out as z.input<typeof TeamChat>), unreadCount: 0 },
        messages: await messagesOut(db, place, found),
      };
    },
  });

  const send = recordTool({
    name: 'conversations.team-chats.send',
    title: 'Write in an internal chat',
    description:
      'Use this to write to teammates in one of your internal chats, with up to 5 files (fileIds from team_chats_files_upload); each other member is told in a Notification. Undo takes the message back.',
    input: z.object({ chatId: Id, body: z.string().trim().max(10_000).default(''), fileIds: z.array(Id).max(5).optional() }),
    output: ChatMessage,
    tables: ['team_chats', 'team_chat_messages'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ chatId: EXAMPLE_ID, body: 'Can you take the 3pm call?' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const user = me(context);
      const chat = await memberChat(db, place, input.chatId, user, true);
      const asked = input.fileIds ?? [];
      const fileIds = [...new Set(asked)];
      if (input.body === '' && fileIds.length === 0) throw invalid('body', 'Write something, or add a file.');
      if (fileIds.length > 0) {
        const mine = await rows<{ id: string }>(
          db,
          `SELECT f.id FROM owned_files f WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.id = ANY ($3::uuid[]) AND f.deleted_at IS NULL
              AND f.owner_kind = '${TEAM_CHAT_FILE_OWNER}' AND f.owner_id = $4 AND f.created_by_id = $5
              AND NOT EXISTS (SELECT 1 FROM team_chat_messages m WHERE m.sub_account_id = f.sub_account_id AND m.account_id = f.account_id AND f.id = ANY (m.file_ids))`,
          [place.subAccountId, place.accountId, fileIds, chat.id, user],
        );
        for (const [i, id] of asked.entries()) if (!mine.some((f) => f.id === id)) throw invalid(`fileIds.${i}`, 'Upload that file to this chat first (team_chats_files_upload); each file goes in one message.');
      }
      const at = new Date(deps.now());
      const row = await one<Row>(
        db,
        'INSERT INTO team_chat_messages (sub_account_id, account_id, id, chat_id, author_id, body, file_ids, at) VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[], $8) RETURNING *',
        [place.subAccountId, place.accountId, uuidv7(), chat.id, user, input.body, fileIds, at],
      );
      if (!row) throw new Error('a new chat message came back empty');
      logObject(context, TEAM_CHAT_MESSAGE, null, row);
      await changeObject(context, db, place, TEAM_CHAT, chat, { last_message_at: at.toISOString() });
      const others = (chat['member_ids'] as string[]).filter((id) => id !== user);
      context.activity.event({
        type: 'conversations.team-chat.message',
        schemaVersion: 1,
        recordKind: TEAM_CHAT.kind,
        recordId: chat.id,
        data: { chatId: chat.id, messageId: row.id, notify: { userIds: others, kind: 'message.new', title: 'New message from a teammate', body: (input.body || `Sent ${fileIds.length === 1 ? 'a file' : `${fileIds.length} files`}`).slice(0, 200), recordId: chat.id, recordKind: TEAM_CHAT.kind } },
      });
      return (await messagesOut(db, place, [row]))[0] as z.input<typeof ChatMessage>;
    },
  });

  const upload = recordTool({
    name: 'conversations.team-chats.files.upload',
    title: 'Upload a file to an internal chat',
    description:
      'Use this to add a file (up to 25 MB) to one of your internal chats, then send it in a message with team_chats_send (fileIds). It is scanned first; a flagged file is refused. Only the chat\'s members open it.',
    input: z.object({ chatId: Id, fileName: z.string().trim().min(1).max(255), contentType: z.string().min(1).max(200), contentBase64: z.string().min(1) }),
    output: ChatFile,
    tables: ['owned_files', 'record_file_blobs'],
    actionClass: 'irreversible',
    undo: { none: 'A file waits in the chat until you send it; only its members open it.' },
    permission: { module: MODULE, action: 'view' },
    examples: [{ chatId: EXAMPLE_ID, fileName: 'schedule.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0=' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const user = me(context);
      const chat = await memberChat(db, place, input.chatId, user);
      const content = Buffer.from(input.contentBase64, 'base64');
      if (content.length === 0) throw invalid('contentBase64', 'The file is empty.');
      if (content.length > MAX_FILE_BYTES) throw invalid('contentBase64', 'The file is over 25 MB, the most a chat takes.');
      if ((await deps.scan(content, input.fileName)) === 'infected') throw invalid('contentBase64', `${input.fileName} was flagged by the scan, so it cannot be shared.`);
      const file = await addOwnedFile(db, place, deps.files, { ownerKind: TEAM_CHAT_FILE_OWNER, ownerId: chat.id, name: input.fileName, contentType: input.contentType, content, createdBy: { kind: 'user', id: user } });
      context.activity.event({ type: 'conversations.team-chat.file-uploaded', schemaVersion: 1, recordKind: TEAM_CHAT.kind, recordId: chat.id, data: { chatId: chat.id, fileId: file.id } });
      return { id: file.id, name: input.fileName.slice(0, 255), contentType: input.contentType, sizeBytes: content.length };
    },
  });

  const update = recordTool({
    name: 'conversations.team-chats.update',
    title: 'Change an internal chat',
    description:
      "Use this to rename one of your internal chats (chatId from team_chats_list; name; null takes the name off), add teammates (addUserIds, from users_list) or take members out (removeUserIds: only the chat's starter, an Admin or an Owner takes others out; to go yourself, use team_chats_leave). Undo puts it back.",
    input: z.object({ chatId: Id, name: z.string().trim().min(1).max(200).nullable().optional(), addUserIds: z.array(Id).max(49).optional(), removeUserIds: z.array(Id).max(49).optional() }),
    output: TeamChat,
    tables: ['team_chats'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ chatId: EXAMPLE_ID, name: 'Front desk' }, { chatId: EXAMPLE_ID, addUserIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const user = me(context);
      const chat = await memberChat(db, place, input.chatId, user, true);
      const was = chat['member_ids'] as string[];
      for (const [i, id] of (input.addUserIds ?? []).entries()) {
        if (!was.includes(id) && !(await userInSubAccount(db, place, id)).ok) throw invalid(`addUserIds.${i}`, 'that User cannot work in this Sub-account.');
      }
      const add = [...new Set((input.addUserIds ?? []).filter((id) => !was.includes(id)))];
      const remove = (input.removeUserIds ?? []).filter((id) => was.includes(id));
      if (remove.includes(user)) throw invalid('removeUserIds', 'To go yourself, leave the chat (team_chats_leave).');
      if (remove.length > 0 && chat['created_by'] !== user && !(await adminOrOwner(context, place))) throw forbidden("Only who started the chat, an Admin or an Owner takes others out of it.");
      const members = [...new Set([...was.filter((id) => !remove.includes(id)), ...add])].sort();
      if (members.length > 50) throw invalid('addUserIds', 'A chat holds at most 50 people.');
      const set: Record<string, unknown> = {};
      if (input.name !== undefined && input.name !== chat['name']) set['name'] = input.name;
      if (members.join() !== [...was].sort().join()) set['member_ids'] = members;
      const after = Object.keys(set).length === 0 ? chat : await changeObject(context, db, place, TEAM_CHAT, chat, set);
      const out = (await chatsOut(db, place, user, [after]))[0] as z.input<typeof TeamChat>;
      if (after === chat) return kept(context, out);
      if (add.length > 0) {
        context.activity.event({
          type: 'conversations.team-chat.members-added',
          schemaVersion: 1,
          recordKind: TEAM_CHAT.kind,
          recordId: chat.id,
          data: { chatId: chat.id, userIds: add, notify: { userIds: add, kind: 'message.new', title: 'You were added to a team chat', body: str(after['name']) || 'An internal chat', recordId: chat.id, recordKind: TEAM_CHAT.kind } },
        });
      }
      return out;
    },
  });

  const leave = recordTool({
    name: 'conversations.team-chats.leave',
    title: 'Leave an internal chat',
    description: 'Use this to leave one of your internal chats: you stop reading it and hear no more of it; the others keep it. To come back, a member adds you again (team_chats_update).',
    input: z.object({ chatId: Id }),
    output: z.object({ id: Id, left: z.literal(true) }),
    tables: ['team_chats'],
    actionClass: 'irreversible',
    undo: { none: 'Once you leave, the chat is no longer yours to change: a member adds you back.' },
    permission: { module: MODULE, action: 'view' },
    examples: [{ chatId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const user = me(context);
      const chat = await memberChat(db, place, input.chatId, user, true);
      const rest = (chat['member_ids'] as string[]).filter((id) => id !== user);
      await changeObject(context, db, place, TEAM_CHAT, chat, rest.length === 0 ? { deleted_at: new Date(deps.now()).toISOString() } : { member_ids: rest });
      return { id: chat.id, left: true as const };
    },
  });

  return [start, list, get, messages, send, upload, update, leave];
}
