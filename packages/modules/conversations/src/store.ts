// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DUE_SOON_MINUTES_SQL, OVERDUE_MINUTES_SQL, WAITING_SINCE_SQL } from './waiting.ts';
import { MOVED_SINCE, actingUser, dbOf, findRecords, holdRecords, iso, isoOf, lockRecords, notFound, one, rows, seenIds, sightOf, takeAgain, type Place, type RecordMerge } from '@mados/record-core';
import { maskAppLinks, uuidv7, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { HIDDEN_ADDRESS, hiddenAddresses, normaliseEmail, withoutAddresses, withoutCopyAddresses, type HiddenAddresses, type SenderAuthentication } from '@mados/shared';
import { CONVERSATION, MESSAGE, changeObject, logObject, type Row, str } from './objects.ts';
import { MessageStatus as MessageStatusSchema, SHARED_KINDS, type ConversationOut, type MessageOut, type MessageStatus, type NotSentTo } from './schemas.ts';
import { databaseNow } from '@mados/db';
import { awaitingProvider } from '@mados/engine';
import { rulesOf } from './catalogue.ts';

export const MODULE = 'conversations';
export const TICKETS = 'tickets';

export function visibleSql(contactColumn: string, visibility: RecordVisibility, params: unknown[]): string {
  const live = `EXISTS (SELECT 1 FROM records vr WHERE vr.sub_account_id = $1 AND vr.account_id = $2 AND vr.id = ${contactColumn} AND vr.deleted_at IS NULL)`;
  if (!visibility.onlyAssigned) return live;
  let named = '';
  if (visibility.recordIds !== undefined && visibility.recordIds.length > 0) {
    params.push([...visibility.recordIds]);
    named = `${contactColumn} = ANY ($${params.length}::uuid[])`;
  }
  if (visibility.viewerId === null) return named === '' ? 'FALSE' : `(${live} AND ${named})`;
  params.push(visibility.viewerId);
  const viewer = `$${params.length}`;
  return `${live} AND (${named === '' ? '' : `${named} OR `}EXISTS (SELECT 1 FROM record_state vs WHERE vs.sub_account_id = $1 AND vs.account_id = $2 AND vs.record_id = ${contactColumn} AND vs.owner_id = ${viewer})
    OR EXISTS (SELECT 1 FROM record_followers vf WHERE vf.sub_account_id = $1 AND vf.account_id = $2 AND vf.record_id = ${contactColumn} AND vf.user_id = ${viewer}))`;
}

export async function seenContacts(context: ToolContext, db: ClientBase, place: Place, contactIds: readonly string[]): Promise<Set<string>> {
  if (contactIds.length === 0) return new Set();
  const live = [...(await findRecords(db, place, [...new Set(contactIds)])).values()].filter((r) => r.deletedAt === null);
  return seenIds(context, place, live);
}

export async function messageSightSql(context: ToolContext, place: Place, params: unknown[]): Promise<string> {
  const { where } = await sightOf(context, place, MESSAGE.kind);
  if (!where) return 'TRUE';
  return `(${where((value) => {
    params.push(value);
    return `$${params.length}`;
  })})`;
}

const EVERYONE = { kind: 'system', id: 'conversations.everyone' } as const;

export async function everyoneSightSql(context: ToolContext, place: Place, params: unknown[]): Promise<string> {
  return messageSightSql({ ...context, tenant: { ...context.tenant, principal: EVERYONE } }, place, params);
}

export async function conversationSightSql(context: ToolContext, place: Place, params: unknown[]): Promise<string> {
  return conversationSightFrom(await messageSightSql(context, place, params));
}

const OF_CONVERSATION = 'm.sub_account_id = c.sub_account_id AND m.account_id = c.account_id AND m.conversation_id = c.id';

export function conversationSightFrom(sight: string): string {
  if (sight === 'TRUE') return 'TRUE';
  return `(c.last_message_id IS NOT NULL
    OR c.id IN (SELECT m.conversation_id FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND ${MAILBOX_MAIL} AND ${sight})
    OR NOT EXISTS (SELECT 1 FROM messages m WHERE ${OF_CONVERSATION} AND ${MAILBOX_MAIL})
    OR EXISTS (SELECT 1 FROM messages m WHERE ${OF_CONVERSATION} AND NOT (${MAILBOX_MAIL})))`;
}

const MAILBOX_MAIL = 'm.mailbox_id IS NOT NULL AND m.author_kind IS NULL';
const SYNCED = `${MAILBOX_MAIL} AND m.deleted_at IS NULL`;

export function unreadSqlFrom(sight: string): string {
  return `(c.unread_count > 0 OR c.id IN (${syncedUnreadFrom(sight)}))`;
}

export function syncedUnreadFrom(sight: string): string {
  return `SELECT m.conversation_id FROM messages m JOIN conversations u ON u.sub_account_id = m.sub_account_id AND u.account_id = m.account_id AND u.id = m.conversation_id
    WHERE m.sub_account_id = $1 AND m.account_id = $2 AND ${SYNCED} AND m.direction = 'inbound'
      AND coalesce(m.taken_at, m.at) > coalesce(u.read_at, '-infinity'::timestamptz) AND ${sight}`;
}

export async function syncedSeen(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  ids: readonly string[],
): Promise<Map<string, { unread: number; at: Date; newest: Row }>> {
  const out = new Map<string, { unread: number; at: Date; newest: Row }>();
  if (ids.length === 0) return out;
  const params: unknown[] = [place.subAccountId, place.accountId, ids];
  const sight = await messageSightSql(context, place, params);
  for (const r of await rows<Row & { synced_unread: string }>(
    db,
    `SELECT DISTINCT ON (m.conversation_id) m.*,
       count(*) FILTER (WHERE m.direction = 'inbound' AND coalesce(m.taken_at, m.at) > coalesce(c.read_at, '-infinity'::timestamptz)) OVER (PARTITION BY m.conversation_id) AS synced_unread
     FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.conversation_id
     WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = ANY ($3::uuid[]) AND ${SYNCED} AND ${sight}
     ORDER BY m.conversation_id, m.at DESC, m.id DESC`,
    params,
  )) {
    const { synced_unread: unread, ...newest } = r;
    out.set(str(r['conversation_id']), { unread: Number(unread), at: r['at'] as Date, newest: newest });
  }
  return out;
}

async function seenMessageIds(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const params: unknown[] = [place.subAccountId, place.accountId, ids];
  const sight = await messageSightSql(context, place, params);
  if (sight === 'TRUE') return new Set(ids);
  const found = await rows<{ id: string }>(db, `SELECT m.id FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.id = ANY ($3::uuid[]) AND ${sight}`, params);
  return new Set(found.map((m) => m.id));
}

export async function seesContact(context: ToolContext, db: ClientBase, place: Place, contactId: string): Promise<boolean> {
  return (await seenContacts(context, db, place, [contactId])).has(contactId);
}

export async function visibleConversation(context: ToolContext, db: ClientBase, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<Row> {
  const row = await one<Row>(db, `SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${options.lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  if (!row || (row['deleted_at'] !== null && !options.trash)) throw notFound();
  if (!(await seesContact(context, db, place, str(row['contact_id'])))) throw notFound();
  const params: unknown[] = [place.subAccountId, place.accountId, id];
  const sight = await conversationSightSql(context, place, params);
  if (sight !== 'TRUE' && !(await one(db, `SELECT 1 FROM conversations c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.id = $3 AND ${sight}`, params))) throw notFound();
  return row;
}

export async function holdContactToSend(context: ToolContext, db: ClientBase, place: Place, contactId: string): Promise<void> {
  if ((context.via ?? []).length === 0) return holdRecords(db, place, [contactId]);
  await db.query('SAVEPOINT hold_to_send');
  try {
    await db.query('SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR SHARE NOWAIT', [place.subAccountId, place.accountId, contactId]);
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT hold_to_send');
    await db.query('RELEASE SAVEPOINT hold_to_send');
    if ((error as { code?: unknown }).code === '55P03') return;
    throw error;
  }
  await db.query('RELEASE SAVEPOINT hold_to_send');
}

export async function conversationUnderContact(context: ToolContext, db: ClientBase, place: Place, id: string, busy: string): Promise<Row> {
  return takeAgain(db, busy, async () => {
    const contactId = str((await visibleConversation(context, db, place, id))['contact_id']);
    await holdContactToSend(context, db, place, contactId);
    if ((await visibleConversation(context, db, place, id))['contact_id'] !== contactId) return MOVED_SINCE;
    const locked = await visibleConversation(context, db, place, id, { lock: true });
    return locked['contact_id'] === contactId ? locked : MOVED_SINCE;
  });
}

export async function newestHolder(db: ClientBase, place: Place, ids: readonly string[]): Promise<string | null> {
  const ranked = await rows<{ contact_id: string }>(
    db,
    `SELECT contact_id FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = ANY ($3::uuid[]) AND deleted_at IS NULL ORDER BY last_activity_at DESC LIMIT 1`,
    [place.subAccountId, place.accountId, [...ids]],
  );
  return ranked[0]?.contact_id ?? ids[0] ?? null;
}

export async function liveConversationOf(db: ClientBase, place: Place, contactId: string, lock = false): Promise<Row | null> {
  return (
    (await one<Row>(
      db,
      `SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND post_id IS NULL AND deleted_at IS NULL
       ORDER BY contact_verified DESC, last_activity_at DESC, id DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
      [place.subAccountId, place.accountId, contactId],
    )) ?? null
  );
}

export async function lockConversations(db: ClientBase, place: Place, ids: readonly string[]): Promise<Row[]> {
  if (ids.length === 0) return [];
  return rows<Row>(db, 'SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR UPDATE', [
    place.subAccountId,
    place.accountId,
    [...new Set(ids)],
  ]);
}

const newestFirst = (a: Row, b: Row): number => {
  const at = (r: Row) => (r['last_activity_at'] instanceof Date ? r['last_activity_at'].getTime() : new Date(String(r['last_activity_at'])).getTime());
  return at(b) - at(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
};

export async function chatConversations(db: ClientBase, place: Place, channelAccountId: string, handle: string, contactId: string | null = null): Promise<Row[]> {
  const own = (among: string[] | null) =>
    rows<{ id: string }>(
      db,
      `SELECT c.id FROM conversations c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND ($5::uuid IS NULL OR c.contact_id = $5) AND c.post_id IS NULL AND c.deleted_at IS NULL
         AND ($6::uuid[] IS NULL OR c.id = ANY ($6::uuid[]))
         AND EXISTS (SELECT 1 FROM messages m WHERE m.sub_account_id = c.sub_account_id AND m.account_id = c.account_id AND m.conversation_id = c.id
                       AND m.channel_account_id = $3 AND m.direction = 'inbound' AND m.from_address = $4)
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.sub_account_id = c.sub_account_id AND m.account_id = c.account_id AND m.conversation_id = c.id
                           AND m.direction = 'inbound' AND (m.channel_account_id IS DISTINCT FROM $3 OR m.from_address IS DISTINCT FROM $4))`,
      [place.subAccountId, place.accountId, channelAccountId, handle, contactId, among],
    );
  const locked = await lockConversations(db, place, (await own(null)).map((r) => r.id));
  if (locked.length === 0) return [];
  const still = new Set((await own(locked.map((r) => r.id))).map((r) => r.id));
  return locked.filter((r) => still.has(r.id)).sort(newestFirst);
}

async function postConversationOf(db: ClientBase, place: Place, contactId: string, channelAccountId: string | null, postId: string): Promise<Row | null> {
  return (
    (await one<Row>(
      db,
      `SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND channel_account_id IS NOT DISTINCT FROM $4 AND post_id = $5 AND deleted_at IS NULL
       ORDER BY last_activity_at DESC, id DESC LIMIT 1 FOR UPDATE`,
      [place.subAccountId, place.accountId, contactId, channelAccountId, postId],
    )) ?? null
  );
}

export async function conversationFor(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  contactId: string,
  channel: string,
  channelAccountId: string | null,
  extra: { contactVerified?: boolean; alsoMatched?: string[]; postId?: string; chatHandle?: string } = {},
): Promise<{ row: Row; made: boolean }> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('conversations.contact:' || $1, 0))`, [contactId]);
  const postId = extra.postId ?? null;
  const unproven = extra.contactVerified === false && extra.chatHandle !== undefined && channelAccountId !== null ? { account: channelAccountId, handle: extra.chatHandle } : null;
  const found =
    postId !== null
      ? await postConversationOf(db, place, contactId, channelAccountId, postId)
      : unproven !== null
        ? ((await chatConversations(db, place, unproven.account, unproven.handle, contactId))[0] ?? null)
        : await liveConversationOf(db, place, contactId, true);
  if (found && (postId !== null || extra.contactVerified !== true || found['contact_verified'] === true)) return { row: found, made: false };
  const row = await one<Row>(
    db,
    `INSERT INTO conversations (sub_account_id, account_id, id, contact_id, channel, channel_account_id, contact_verified, also_matched_contact_ids, post_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9) RETURNING *`,
    [place.subAccountId, place.accountId, uuidv7(), contactId, channel, channelAccountId, extra.contactVerified ?? true, extra.alsoMatched ?? [], postId],
  );
  if (!row) throw new Error('a new conversation came back empty');
  logObject(context, CONVERSATION, null, row);
  return { row, made: true };
}

export async function followContact(db: ClientBase, place: Place, conversation: Row): Promise<void> {
  const args = [place.subAccountId, place.accountId, conversation.id, str(conversation['contact_id'])];
  await db.query('UPDATE messages SET contact_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND contact_id <> $4', args);
  await db.query('UPDATE tickets SET contact_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND contact_id <> $4', args);
  await db.query(
    `UPDATE channel_handles h SET contact_id = $4
     FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.direction = 'inbound'
       AND h.sub_account_id = m.sub_account_id AND h.account_id = m.account_id AND h.channel_account_id = m.channel_account_id AND h.handle = m.from_address AND h.contact_id <> $4`,
    args,
  );
}

export async function followContactMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = dbOf(context);
  const seen = await rows<{ id: string }>(db, 'SELECT id FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [
    place.subAccountId,
    place.accountId,
    merge.mergedId,
  ]);
  const moved = (await lockConversations(db, place, seen.map((r) => r.id))).filter((r) => r['contact_id'] === merge.mergedId);
  for (const row of moved) await followContact(db, place, await changeObject(context, db, place, CONVERSATION, row, { contact_id: merge.keptId }));
  await db.query('UPDATE channel_handles SET contact_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [place.subAccountId, place.accountId, merge.mergedId, merge.keptId]);
}

export interface NewMessage {
  id?: string;
  conversationId: string;
  contactId: string;
  kind: 'message' | 'comment' | 'call' | 'voicemail' | 'feedback';
  direction: 'inbound' | 'outbound' | 'internal';
  channel: string;
  channelAccountId: string | null;
  from: string | null;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string | null;
  body: string;
  html?: string | null;
  status: MessageStatus;
  statusDetail?: string | null;
  statusReason?: string | null;
  replyTo?: string | null;
  purpose?: string | null;
  at?: string;
  scheduledFor?: string | null;
  author: { kind: string; id: string } | null;
  writtenByAi?: boolean;
  socialComment?: { postId: string; hidden: boolean; privateReplyId: string | null } | null;
  inReplyTo?: { kind: string; externalId: string } | null;
  shared?: { kind: string; title: string | null; url: string | null } | null;
  providerTag?: string | null;
  ticketId?: string | null;
  templateId?: string | null;
  variables?: Record<string, string> | null;
  attachmentIds?: string[];
  mentionIds?: string[];
  unreachedMentionIds?: string[];
  externalId?: string | null;
  replyKind?: 'public' | 'private' | null;
  call?: Record<string, unknown> | null;
  mailboxId?: string | null;
  bulkJobId?: string | null;
  takenAt?: string | null;
  authentication?: SenderAuthentication | null;
  stillDue?: { tool: string; input: Record<string, unknown> } | null;
  rating?: number | null;
  notSentTo?: NotSentTo[];
  sentFromHere?: boolean;
  senderPicked?: boolean;
}

export async function insertMessage(db: ClientBase, place: Place, m: NewMessage, now: number): Promise<Row | null> {
  const at = m.at ?? new Date(now).toISOString();
  const history = [{ status: m.status, at: new Date(now).toISOString() }];
  const masks = m.kind === 'message';
  const body = masks ? maskAppLinks(m.body) : m.body;
  const html = m.html === undefined || m.html === null ? null : masks ? maskAppLinks(m.html) : m.html;
  const subject = m.subject === undefined || m.subject === null ? null : masks ? maskAppLinks(m.subject) : m.subject;
  const keeps = masks && m.direction === 'outbound' && m.sentFromHere === true;
  const row = await one<Row>(
    db,
    `INSERT INTO messages (sub_account_id, account_id, id, conversation_id, contact_id, kind, direction, channel, channel_account_id, from_address,
       to_addresses, cc, bcc, subject, body, html, status, status_detail, status_history, reply_to, purpose, at, scheduled_for, author_kind, author_id,
       written_by_ai, social_comment, in_reply_to, provider_tag, ticket_id, template_id, variables, attachment_ids, mention_ids, unreached_mention_ids,
       external_id, reply_kind, call, mailbox_id, bulk_job_id, taken_at, authentication, still_due, rating, send_body, send_html, status_reason, copies_not_sent, sender_picked, shared)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text[], $12::text[], $13::text[], $14, $15, $16, $17, $18, $19::jsonb, $20, $21, $22, $23, $24, $25,
       $26, $27::jsonb, $28::jsonb, $29, $30, $31, $32::jsonb, $33::uuid[], $34::uuid[], $35::uuid[], $36, $37, $38::jsonb, $39, $40, $41, $42::jsonb, $43::jsonb, $44, $45, $46, $47, $48::jsonb, $49, $50::jsonb)
     ON CONFLICT (sub_account_id, account_id, channel_account_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
     RETURNING *`,
    [
      place.subAccountId,
      place.accountId,
      m.id ?? uuidv7(),
      m.conversationId,
      m.contactId,
      m.kind,
      m.direction,
      m.channel,
      m.channelAccountId,
      m.from,
      m.to,
      m.cc ?? [],
      m.bcc ?? [],
      subject,
      body,
      html,
      m.status,
      m.statusDetail ?? null,
      JSON.stringify(history),
      m.replyTo ?? null,
      m.purpose ?? null,
      at,
      m.scheduledFor ?? null,
      m.author?.kind ?? null,
      m.author?.id ?? null,
      m.writtenByAi ?? false,
      m.socialComment ? JSON.stringify(m.socialComment) : null,
      m.inReplyTo ? JSON.stringify(m.inReplyTo) : null,
      m.providerTag ?? null,
      m.ticketId ?? null,
      m.templateId ?? null,
      m.variables ? JSON.stringify(m.variables) : null,
      m.attachmentIds ?? [],
      m.mentionIds ?? [],
      m.unreachedMentionIds ?? [],
      m.externalId ?? null,
      m.replyKind ?? null,
      m.call ? JSON.stringify(m.call) : null,
      m.mailboxId ?? null,
      m.bulkJobId ?? null,
      m.takenAt ?? null,
      m.authentication ? JSON.stringify(m.authentication) : null,
      m.stillDue ? JSON.stringify(m.stillDue) : null,
      m.rating ?? null,
      keeps && body !== m.body ? m.body : null,
      keeps && html !== (m.html ?? null) ? (m.html ?? null) : null,
      m.statusReason ?? null,
      JSON.stringify(m.notSentTo ?? []),
      m.senderPicked ?? false,
      m.shared ? JSON.stringify(m.shared) : null,
    ],
  );
  return row ?? null;
}

export function sendTextOf(message: Row): { body: string; html: string | null } {
  const body = message['send_body'] ?? message['body'];
  const html = message['send_html'] ?? message['html'];
  return { body: typeof body === 'string' ? body : '', html: typeof html === 'string' ? html : null };
}

export async function forgetSendText(db: ClientBase, place: Place, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('UPDATE messages SET send_body = NULL, send_html = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND (send_body IS NOT NULL OR send_html IS NOT NULL)', [
    place.subAccountId,
    place.accountId,
    [...ids],
  ]);
}

export async function messageRow(db: ClientBase, place: Place, id: string, lock = false): Promise<Row | null> {
  return (await one<Row>(db, `SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id])) ?? null;
}

export async function takeMessages(
  db: ClientBase,
  place: Place,
  ids: readonly string[],
  how: { busy: string; lockContacts?: boolean; conversations?: 'key-share' | 'update' },
): Promise<Map<string, Row>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const named = () =>
    rows<{ id: string; contact_id: string; conversation_id: string }>(db, 'SELECT id, contact_id, conversation_id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
      place.subAccountId,
      place.accountId,
      unique,
    ]);
  return takeAgain(db, how.busy, async () => {
    const seen = await named();
    if (seen.length === 0) return new Map<string, Row>();
    const contactOf = new Map(seen.map((m) => [m.id, m.contact_id]));
    const moved = (now: readonly { id: string; contact_id?: unknown }[]) => now.some((m) => contactOf.has(m.id) && contactOf.get(m.id) !== m.contact_id);
    const contacts = [...new Set(seen.map((m) => m.contact_id))];
    if (how.lockContacts === true) await lockRecords(db, place, contacts);
    else await holdRecords(db, place, contacts);
    if (moved(await named())) return MOVED_SINCE;
    await db.query(`SELECT id FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id ${how.conversations === 'update' ? 'FOR UPDATE' : 'FOR KEY SHARE'}`, [
      place.subAccountId,
      place.accountId,
      [...new Set(seen.map((m) => m.conversation_id))],
    ]);
    const locked = await rows<Row>(db, 'SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      seen.map((m) => m.id),
    ]);
    return moved(locked) ? MOVED_SINCE : new Map(locked.map((m) => [m.id, m]));
  });
}

export async function takeMessage(db: ClientBase, place: Place, id: string, how: { busy: string; lockContacts?: boolean; conversations?: 'key-share' | 'update' }): Promise<Row | null> {
  return (await takeMessages(db, place, [id], how)).get(id) ?? null;
}

export async function visibleMessage(context: ToolContext, db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
  const row = await messageRow(db, place, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  if (!(await seesContact(context, db, place, str(row['contact_id'])))) throw notFound();
  if (!(await seenMessageIds(context, db, place, [row.id])).has(row.id)) throw notFound();
  const conversation = await one<{ deleted_at: Date | null }>(db, 'SELECT deleted_at FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    row['conversation_id'],
  ]);
  if (!conversation || conversation.deleted_at !== null) throw notFound();
  return row;
}

export async function setStatus(context: ToolContext | null, db: ClientBase, place: Place, before: Row, status: MessageStatus, detail: string | null, at?: string, reason: string | null = null): Promise<Row> {
  const history = [...((before['status_history'] as { status: string; at: string }[] | null) ?? []), { status, at: at ?? (context ? new Date(context.now()) : await databaseNow(db)).toISOString() }];
  const after = await one<Row>(
    db,
    `UPDATE messages SET status = $4, status_detail = $5, status_history = $6::jsonb, status_reason = $7, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
    [place.subAccountId, place.accountId, before.id, status, detail, JSON.stringify(history), reason],
  );
  if (!after) throw new Error(`the message ${before.id} is gone`);
  if (context) logObject(context, MESSAGE, before, after);
  return after;
}

function attachmentOut(row: Row) {
  return {
    id: row.id,
    fileId: (row['file_id'] as string | null) ?? null,
    fileName: str(row['file_name']),
    contentType: str(row['content_type']),
    sizeBytes: Number(row['size_bytes']),
    blocked: Boolean(row['blocked']),
  };
}

const PHONE_ENTRIES = new Set(['sms', 'mms', 'whatsapp', 'call']);

function maskAddresses(out: MessageOut, hidden: HiddenAddresses): MessageOut {
  const email = out.channel === 'email';
  const phone = PHONE_ENTRIES.has(out.channel) || out.kind === 'call' || out.kind === 'voicemail';
  if (!((email && hidden.email) || (phone && hidden.phone)) || out.direction === 'internal') return out;
  const notSent = out.notSentTo.map((copy) => copy.address);
  const theirs = out.direction === 'inbound' ? [out.from, out.replyTo, ...(email ? out.cc : [])] : [...out.to, ...out.cc, ...out.bcc, ...notSent];
  const mask = (value: string) => (theirs.includes(value) ? HIDDEN_ADDRESS : value);
  const kept = (list: readonly (string | null)[]) => list.flatMap((a) => (a === null ? [] : email ? [a, normaliseEmail(a) ?? a] : [a]));
  const copies = out.direction === 'outbound' && email ? kept([...out.cc, ...out.bcc, ...notSent]) : [];
  return {
    ...out,
    from: out.from === null ? null : mask(out.from),
    to: out.to.map(mask),
    cc: out.cc.map(mask),
    bcc: out.bcc.map(mask),
    notSentTo: out.notSentTo.map((copy) => ({ ...copy, address: mask(copy.address) })),
    replyTo: out.replyTo === null ? null : mask(out.replyTo),
    statusDetail: out.statusDetail === null ? null : withoutAddresses(withoutCopyAddresses(out.statusDetail, copies), kept(theirs)),
  };
}

export async function messagesOut(db: ClientBase, place: Place, list: readonly Row[], context: Pick<ToolContext, 'visibility'>): Promise<MessageOut[]> {
  const hidden = hiddenAddresses(context.visibility.hiddenFields);
  return (await messagesRead(db, place, list)).map((m) => maskAddresses(m, hidden));
}

const WRITTEN_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const WRITTEN_PHONE = /\+[1-9]\d{6,14}/g;

export function messageLoggedAs(_context: ToolContext, _place: Place, snapshot: unknown, hidden: ReadonlySet<string>): Promise<unknown> {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return Promise.resolve(snapshot);
  const state = snapshot as Record<string, unknown>;
  const detail = state['statusDetail'];
  if (typeof detail !== 'string' || state['direction'] === 'internal') return Promise.resolve(snapshot);
  const channel = typeof state['channel'] === 'string' ? state['channel'] : '';
  const phone = PHONE_ENTRIES.has(channel) || (state['call'] !== null && state['call'] !== undefined);
  const written = channel === 'email' && hidden.has('email') ? WRITTEN_EMAIL : phone && hidden.has('phone') ? WRITTEN_PHONE : null;
  if (written === null) return Promise.resolve(snapshot);
  const addresses = [...new Set(detail.match(written) ?? [])].sort((a, b) => b.length - a.length);
  return Promise.resolve({ ...state, statusDetail: withoutCopyAddresses(detail, addresses) });
}

export const AWAITING_PROVIDER = 'awaiting-provider';

export function awaitingWords(channel: string): string {
  return `Handed to ${rulesOf(channel)?.name ?? 'the provider'}, which has not yet confirmed it took it. It is checked again, never sent twice.`;
}

function sharedOut(raw: unknown): MessageOut['shared'] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const shared = raw as { kind?: unknown; title?: unknown; url?: unknown };
  if (typeof shared.kind !== 'string' || !(SHARED_KINDS as readonly string[]).includes(shared.kind)) return null;
  return { kind: shared.kind as (typeof SHARED_KINDS)[number], title: typeof shared.title === 'string' ? shared.title : null, url: typeof shared.url === 'string' && shared.url.startsWith('https://') ? shared.url : null };
}

function reactionsOut(raw: unknown): MessageOut['reactions'] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r: unknown) => {
    const reaction = r as { by?: unknown; emoji?: unknown } | null;
    return reaction !== null && (reaction.by === 'contact' || reaction.by === 'business') && typeof reaction.emoji === 'string' ? [{ by: reaction.by, emoji: reaction.emoji }] : [];
  });
}

async function messagesRead(db: ClientBase, place: Place, list: readonly Row[]): Promise<MessageOut[]> {
  const ids = [...new Set(list.flatMap((m) => (m['attachment_ids'] as string[] | null) ?? []))];
  const files = new Map<string, ReturnType<typeof attachmentOut>>();
  if (ids.length) {
    for (const row of await rows<Row>(db, 'SELECT * FROM message_attachments WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, ids])) {
      files.set(row.id, attachmentOut(row));
    }
  }
  const queued = list.filter((m) => m['status'] === 'queued' && m['direction'] === 'outbound' && m['kind'] === 'message').map((m) => m.id);
  const handed = await awaitingProvider(db, queued);
  return list.map((m) => {
    const social = m['social_comment'] as { postId: string; hidden: boolean; privateReplyId: string | null } | null;
    const author = m['author_kind'] ? { kind: str(m['author_kind']), id: str(m['author_id']) } : null;
    return {
      id: m.id,
      conversationId: str(m['conversation_id']),
      contactId: str(m['contact_id']),
      kind: m['kind'] as MessageOut['kind'],
      direction: m['direction'] as MessageOut['direction'],
      channel: str(m['channel']),
      channelAccountId: (m['channel_account_id'] as string | null) ?? null,
      from: (m['from_address'] as string | null) ?? null,
      to: (m['to_addresses'] as string[]) ?? [],
      cc: (m['cc'] as string[]) ?? [],
      bcc: (m['bcc'] as string[]) ?? [],
      notSentTo: (m['copies_not_sent'] as NotSentTo[] | null) ?? [],
      subject: (m['subject'] as string | null) ?? null,
      body: str(m['body'] ?? ''),
      attachments: ((m['attachment_ids'] as string[] | null) ?? []).flatMap((id) => {
        const file = files.get(id);
        return file ? [file] : [];
      }),
      status: m['status'] as MessageStatus,
      statusDetail: handed.has(m.id) ? awaitingWords(str(m['channel'])) : ((m['status_detail'] as string | null) ?? null),
      statusReason: handed.has(m.id) ? AWAITING_PROVIDER : ((m['status_reason'] as string | null) ?? null),
      statusHistory: ((m['status_history'] as { status: MessageStatus; at: string }[] | null) ?? []).map((h) => ({ status: h.status, at: new Date(h.at).toISOString() })),
      replyTo: (m['reply_to'] as string | null) ?? null,
      mailboxId: (m['mailbox_id'] as string | null) ?? null,
      purpose: (m['purpose'] as string | null) ?? null,
      at: isoOf(m['at'] as Date, 'at'),
      scheduledFor: iso((m['scheduled_for'] as Date | null) ?? null),
      author,
      writtenByAi: Boolean(m['written_by_ai']),
      comment: social ? { postId: social.postId, hidden: social.hidden, privateReplyId: social.privateReplyId ?? null } : null,
      inReplyTo: (m['in_reply_to'] as MessageOut['inReplyTo']) ?? null,
      shared: sharedOut(m['shared']),
      reactions: reactionsOut(m['reactions']),
      edits: (Array.isArray(m['edits']) ? (m['edits'] as unknown[]) : []).flatMap((e: unknown) => {
        const one = e as { body?: unknown; at?: unknown } | null;
        return one !== null && typeof one.body === 'string' && typeof one.at === 'string' && !Number.isNaN(Date.parse(one.at)) ? [{ body: one.body, at: new Date(one.at).toISOString() }] : [];
      }),
      unsentAt: iso((m['unsent_at'] as Date | null) ?? null),
      commentReply: (m['reply_kind'] as 'public' | 'private' | null) ?? null,
      providerTag: (m['provider_tag'] as string | null) ?? null,
      authentication: (m['authentication'] as SenderAuthentication | null) ?? null,
      call: (m['call'] as MessageOut['call']) ?? null,
      rating: (m['rating'] as number | null) ?? null,
      ticketId: (m['ticket_id'] as string | null) ?? null,
      editedAt: iso((m['edited_at'] as Date | null) ?? null),
      deletedAt: iso((m['deleted_at'] as Date | null) ?? null),
    };
  });
}

export async function messageOut(db: ClientBase, place: Place, row: Row, context: Pick<ToolContext, 'visibility'>): Promise<MessageOut> {
  const [out] = await messagesOut(db, place, [row], context);
  if (!out) throw new Error('a message read back empty');
  return out;
}

function statusOf(raw: unknown): { status?: MessageStatus } {
  const parsed = MessageStatusSchema.safeParse(raw);
  return parsed.success ? { status: parsed.data } : {};
}

function callSummary(raw: unknown): { direction: 'inbound' | 'outbound'; result: string; durationSeconds: number | null } | null {
  if (raw === null || typeof raw !== 'object') return null;
  const call = raw as { direction?: unknown; result?: unknown; durationSeconds?: unknown };
  if (call.direction !== 'inbound' && call.direction !== 'outbound') return null;
  return { direction: call.direction, result: typeof call.result === 'string' ? call.result : '', durationSeconds: typeof call.durationSeconds === 'number' ? call.durationSeconds : null };
}

export async function conversationsOut(context: ToolContext, db: ClientBase, place: Place, list: readonly Row[]): Promise<ConversationOut[]> {
  if (list.length === 0) return [];
  const ids = list.map((c) => c.id);
  const lastIds = list.flatMap((c) => (c['last_message_id'] ? [str(c['last_message_id'])] : []));
  const last = new Map<string, Row>();
  if (lastIds.length) {
    for (const m of await rows<Row>(db, 'SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, lastIds])) last.set(m.id, m);
    const seen = await seenMessageIds(context, db, place, [...last.keys()]);
    const hidden = list.filter((c) => c['last_message_id'] && last.has(str(c['last_message_id'])) && !seen.has(str(c['last_message_id'])));
    if (hidden.length) {
      const params: unknown[] = [place.subAccountId, place.accountId, hidden.map((c) => c.id)];
      const sight = await messageSightSql(context, place, params);
      const newest = new Map<string, Row>();
      for (const m of await rows<Row>(
        db,
        `SELECT DISTINCT ON (m.conversation_id) m.* FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = ANY ($3::uuid[]) AND m.deleted_at IS NULL AND ${sight}
         ORDER BY m.conversation_id, m.at DESC, m.id DESC`,
        params,
      )) {
        newest.set(str(m['conversation_id']), m);
      }
      for (const c of hidden) {
        const lastId = str(c['last_message_id']);
        const instead = newest.get(c.id);
        if (instead) last.set(lastId, instead);
        else last.delete(lastId);
      }
    }
  }
  const synced = await syncedSeen(context, db, place, ids);
  const tickets = new Map<string, string>();
  for (const t of await rows<{ id: string; conversation_id: string }>(
    db,
    `SELECT t.id, t.conversation_id FROM tickets t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
     WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.conversation_id = ANY ($3::uuid[]) AND t.status IN ('open', 'waiting') AND r.deleted_at IS NULL`,
    [place.subAccountId, place.accountId, ids],
  )) {
    tickets.set(t.conversation_id, t.id);
  }
  const drafts = new Map<string, { body: string; savedAt: string; suggested: boolean }>();
  const me = actingUser(context.tenant);
  if (me !== null) {
    for (const d of await rows<{ conversation_id: string; body: string; saved_at: Date }>(
      db,
      `SELECT conversation_id, body, saved_at FROM conversation_drafts WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = ANY ($3::uuid[])
         AND user_id = $4 AND deleted_at IS NULL AND body <> ''`,
      [place.subAccountId, place.accountId, ids, me],
    )) {
      drafts.set(d.conversation_id, { body: d.body, savedAt: d.saved_at.toISOString(), suggested: false });
    }
  }
  const waits = new Map<string, { since: Date | null; overdue: number | null; dueSoon: number | null }>();
  for (const w of await rows<{ id: string; since: Date | null; overdue: number | null; due_soon: number | null }>(
    db,
    `SELECT c.id, ${WAITING_SINCE_SQL} AS since, ${OVERDUE_MINUTES_SQL} AS overdue, ${DUE_SOON_MINUTES_SQL} AS due_soon
       FROM conversations c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.id = ANY ($3::uuid[])`,
    [place.subAccountId, place.accountId, ids],
  )) {
    waits.set(w.id, { since: w.since, overdue: w.overdue, dueSoon: w.due_soon });
  }
  const slaOf = (w: { since: Date | null; overdue: number | null; dueSoon: number | null } | undefined) => {
    if (!w?.since || (w.overdue === null && w.dueSoon === null)) return 'none' as const;
    const waited = (context.now() - w.since.getTime()) / 60_000;
    if (w.overdue !== null && waited >= w.overdue) return 'overdue' as const;
    return w.dueSoon !== null && waited >= w.dueSoon ? ('due-soon' as const) : ('within' as const);
  };
  const seen = await seenContacts(context, db, place, list.flatMap((c) => (c['also_matched_contact_ids'] as string[] | null) ?? []));
  return list.map((c) => {
    const stored = c['last_message_id'] ? last.get(str(c['last_message_id'])) : undefined;
    const mine = synced.get(c.id);
    const newer = (a: Row | undefined, b: Row | undefined) => (!a ? b : !b ? a : (b['at'] as Date).getTime() > (a['at'] as Date).getTime() ? b : a);
    const m = newer(stored, mine?.newest);
    const activity = c['last_activity_at'] as Date;
    return {
      id: c.id,
      contactId: str(c['contact_id']),
      channel: str(c['channel']),
      channelAccountId: (c['channel_account_id'] as string | null) ?? null,
      status: c['status'] as ConversationOut['status'],
      snoozedUntil: iso((c['snoozed_until'] as Date | null) ?? null),
      starred: Boolean(c['starred']),
      unreadCount: Number(c['unread_count']) + (mine?.unread ?? 0),
      assigneeId: (c['assignee_id'] as string | null) ?? null,
      lastMessage: m
        ? {
            id: m.id,
            kind: str(m['kind']),
            direction: str(m['direction']),
            body: str(m['body'] ?? ''),
            at: iso(m['at'] as Date) ?? new Date(context.now()).toISOString(),
            ...statusOf(m['status']),
            call: callSummary(m['call']),
            files: ((m['attachment_ids'] as string[] | null) ?? []).length,
            shared: sharedOut(m['shared'])?.kind ?? null,
          }
        : null,
      lastActivityAt: iso(mine && mine.at.getTime() > activity.getTime() ? mine.at : activity) ?? new Date(context.now()).toISOString(),
      openTicketId: tickets.get(c.id) ?? null,
      waitingSince: iso(waits.get(c.id)?.since ?? null),
      sla: slaOf(waits.get(c.id)),
      contactVerified: Boolean(c['contact_verified']),
      alsoMatchedContactIds: ((c['also_matched_contact_ids'] as string[] | null) ?? []).filter((id) => seen.has(id)),
      draft: drafts.get(c.id) ?? (typeof c['suggested_reply'] === 'string' && c['suggested_reply'] !== '' && me !== null ? { body: c['suggested_reply'], savedAt: iso(c['suggested_at'] as Date) ?? new Date(context.now()).toISOString(), suggested: true } : null),
      createdAt: iso(c['created_at'] as Date) ?? new Date(context.now()).toISOString(),
      deletedAt: iso((c['deleted_at'] as Date | null) ?? null),
    };
  });
}

export async function conversationOut(context: ToolContext, db: ClientBase, place: Place, row: Row): Promise<ConversationOut> {
  const [out] = await conversationsOut(context, db, place, [row]);
  if (!out) throw new Error('a conversation read back empty');
  return out;
}

export function authorOf(context: ToolContext): { kind: string; id: string } {
  return { kind: context.tenant.principal.kind, id: context.tenant.principal.id };
}
