// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { dbOf, forbidden, holdRecords, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { splitName } from '@mados/shared';
import { EventJobInput, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Deps } from '../deps.ts';
import { callTool } from '../calls.ts';
import { CONVERSATION, MESSAGE, changeObject, logObject, str, type Row } from '../objects.ts';
import { Instant, PreChatField, type WidgetSettings } from '../schemas.ts';
import { MODULE, chatConversations, followContact, insertMessage } from '../store.ts';
import { businessMinutesBetween } from '../sla.ts';
import { AFTER_HOURS, SPAM_DND, SPAM_TAG, VISITOR_FILES, agentAnswersAt, allowsHost, closedAt, hostOf, isVoiceNote, visitorFileType, widgetOf as settingsOf } from '../widget.ts';
import { addInbound } from './messages.ts';
import { memberContact } from './portal.ts';

export const WIDGET_TOKEN = 'conversations.chat-widget';

const MAX_BODY = 5_000;
const BURST = { messages: 10, seconds: 10 } as const;
const NEW_CHATS = { windowSeconds: 600, perWidget: 1_000, perAddress: 200 } as const;

const WidgetKey = z.string().min(1).max(200);
const VisitorFile = z.object({ fileName: z.string().trim().min(1).max(255), contentType: z.string().max(200).optional(), contentBase64: z.string().max(Math.ceil((VISITOR_FILES.bytes * 4) / 3) + 4) });
const VisitorToken = z.string().min(24).max(200);
const token = (input: { widgetKey: string }) => ({ kind: WIDGET_TOKEN, value: input.widgetKey });
const hashOf = (visitorToken: string) => createHash('sha256').update(visitorToken, 'utf8').digest('hex');
const unknownChat = () => new ToolError({ code: 'unauthenticated', message: 'This chat is not known here; open the widget again to start a new one.' });
const notHere = (host: string | null) =>
  forbidden(host === null ? 'This chat widget opens only on the websites it allows; name the page it runs on.' : `This chat widget does not open on ${host}.`);

function newToken(origin: string | null): string {
  const random = randomBytes(24).toString('base64url');
  return origin !== null && origin.length <= 120 ? `${random}.${Buffer.from(origin, 'utf8').toString('base64url')}` : random;
}

function originInToken(visitorToken: string): string | null {
  const [, encoded] = visitorToken.split('.');
  if (encoded === undefined || encoded === '') return null;
  const origin = Buffer.from(encoded, 'base64url').toString('utf8').toLowerCase();
  return /^[a-z0-9.-]+(:\d{1,5})?$/.test(origin) ? origin : null;
}

function hostInToken(visitorToken: string): string | null {
  const origin = originInToken(visitorToken);
  return origin === null ? null : hostOf(origin);
}

function pageOrigin(pageUrl: string | undefined): string | null {
  if (pageUrl === undefined) return null;
  try {
    const url = new URL(pageUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function chatOrigin(context: ToolContext, widgetKey: string, origin: string | null): Promise<string[]> {
  if (origin === null) return [];
  const widget = await anyWidgetOf(dbOf(context), placeOf(context.tenant), widgetKey);
  return widget && allowsHost(settingsOf(widget), hostOf(origin)) ? [origin] : [];
}

async function widgetOf(db: ClientBase, place: Place, widgetKey: string): Promise<Row> {
  const row = await one<Row>(
    db,
    `SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND channel = 'live-chat' AND address = $3 AND deleted_at IS NULL
     ORDER BY (status <> 'disconnected') DESC, created_at DESC LIMIT 1`,
    [place.subAccountId, place.accountId, widgetKey],
  );
  if (!row) throw new ToolError({ code: 'unauthenticated', message: 'This key names no chat widget.' });
  if (row['status'] !== 'healthy' || settingsOf(row).open === false) throw invalid('widgetKey', 'This chat is not available right now.');
  return row;
}

export const memberHandle = (contactId: string) => `member-${contactId}`;

async function visitorOf(db: ClientBase, place: Place, widget: Row, visitorToken: string, lock = false): Promise<Row | null> {
  return (
    (await one<Row>(
      db,
      `SELECT * FROM live_chat_visitors WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND token_hash = $4 ${lock ? 'FOR UPDATE' : ''}`,
      [place.subAccountId, place.accountId, widget.id, hashOf(visitorToken)],
    )) ?? null
  );
}

async function newChatAllowed(db: ClientBase, place: Place, widget: Row, openedFrom: string | null): Promise<void> {
  const counted = await one<{ widget: string; address: string; oldest: Date | null; now: Date }>(
    db,
    `SELECT count(*) FILTER (WHERE channel_account_id = $3) AS widget,
            count(*) FILTER (WHERE $5::text IS NOT NULL AND opened_from = $5) AS address,
            min(created_at) FILTER (WHERE $5::text IS NULL OR opened_from = $5) AS oldest, now() AS now
       FROM live_chat_visitors
      WHERE sub_account_id = $1 AND account_id = $2 AND created_at > now() - make_interval(secs => $4)
        AND (channel_account_id = $3 OR ($5::text IS NOT NULL AND opened_from = $5))`,
    [place.subAccountId, place.accountId, widget.id, NEW_CHATS.windowSeconds, openedFrom],
  );
  const overWidget = Number(counted?.widget ?? 0) >= NEW_CHATS.perWidget;
  const overAddress = openedFrom !== null && Number(counted?.address ?? 0) >= NEW_CHATS.perAddress;
  if (!overWidget && !overAddress) return;
  const now = counted ? new Date(counted.now).getTime() : 0;
  const oldest = counted?.oldest ? new Date(counted.oldest).getTime() : now;
  const retryAfterSeconds = Math.max(1, Math.ceil((oldest + NEW_CHATS.windowSeconds * 1000 - now) / 1000));
  throw new ToolError({ code: 'quota_exceeded', message: `Too many new chats at once; try again in ${retryAfterSeconds} seconds.`, retryAfterSeconds });
}

function burstOf(chat: Row | null, now: number): { startedAt: number; count: number } {
  if (chat === null) return { startedAt: now, count: 1 };
  const started = new Date(chat['burst_started_at'] as Date).getTime();
  const fresh = now - started >= BURST.seconds * 1000;
  const count = fresh ? 0 : Number(chat['burst_count']);
  if (count >= BURST.messages) {
    const retryAfterSeconds = Math.max(1, Math.ceil((started + BURST.seconds * 1000 - now) / 1000));
    throw new ToolError({ code: 'quota_exceeded', message: `Too many messages at once; wait ${retryAfterSeconds} seconds and send again.`, retryAfterSeconds });
  }
  return { startedAt: fresh ? now : started, count: count + 1 };
}

async function takeBurst(db: ClientBase, place: Place, visitor: Row, now: number): Promise<void> {
  const next = burstOf(visitor, now);
  await db.query('UPDATE live_chat_visitors SET burst_started_at = $4, burst_count = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    visitor.id,
    new Date(next.startedAt).toISOString(),
    next.count,
  ]);
}

async function chatTurn(db: ClientBase, widgetId: string, of: { tokenHash: string } | { memberHandle: string }): Promise<void> {
  const key = 'tokenHash' in of ? `live-chat.visitor:${widgetId}:${of.tokenHash}` : `live-chat.member:${widgetId}:${of.memberHandle}`;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}

interface Chat {
  row: Row | null;
  id: string;
  handle: string;
  lock: () => Promise<Row>;
}

async function visitorChat(context: ToolContext, db: ClientBase, place: Place, widget: Row, visitorToken: string): Promise<Chat> {
  const host = hostInToken(visitorToken);
  if (host !== null && !allowsHost(settingsOf(widget), host)) throw notHere(host);
  await chatTurn(db, widget.id, { tokenHash: hashOf(visitorToken) });
  const row = await visitorOf(db, place, widget, visitorToken);
  const address = context.clientAddress ?? null;
  const openedFrom = address === null ? null : createHash('sha256').update(`chat-address\n${address}`, 'utf8').digest('hex');
  if (row === null) await newChatAllowed(db, place, widget, openedFrom);
  const id = row === null ? uuidv7() : row.id;
  const handle = row === null ? `visitor-${id}` : str(row['handle']);
  return {
    row,
    id,
    handle,
    lock: async () => {
      if (row === null) {
        await db.query(
          `INSERT INTO live_chat_visitors (sub_account_id, account_id, id, channel_account_id, token_hash, handle, opened_from, host) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (sub_account_id, account_id, channel_account_id, token_hash) DO NOTHING`,
          [place.subAccountId, place.accountId, id, widget.id, hashOf(visitorToken), handle, openedFrom, host],
        );
      }
      const visitor = await visitorOf(db, place, widget, visitorToken, true);
      if (!visitor) throw unknownChat();
      if (visitor.id !== id) throw new ToolError({ code: 'operation_in_progress', message: 'This chat was opening at the same moment; send it again.', retryAfterSeconds: 1 });
      return visitor;
    },
  };
}

async function openVisitor(context: ToolContext, db: ClientBase, place: Place, widget: Row, visitorToken: string): Promise<Row> {
  return (await visitorChat(context, db, place, widget, visitorToken)).lock();
}

async function memberChat(db: ClientBase, place: Place, widget: Row, contactId: string): Promise<Chat> {
  const handle = memberHandle(contactId);
  await chatTurn(db, widget.id, { memberHandle: handle });
  await holdRecords(db, place, [contactId]);
  const find = (lock: boolean) =>
    one<Row>(db, `SELECT * FROM live_chat_visitors WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4 ORDER BY created_at LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`, [
      place.subAccountId,
      place.accountId,
      widget.id,
      handle,
    ]);
  const row = (await find(false)) ?? null;
  await db.query(
    `INSERT INTO channel_handles (sub_account_id, account_id, channel_account_id, handle, contact_id, verified) VALUES ($1, $2, $3, $4, $5, true)
     ON CONFLICT (sub_account_id, account_id, channel_account_id, handle) DO UPDATE SET contact_id = EXCLUDED.contact_id, verified = true`,
    [place.subAccountId, place.accountId, widget.id, handle, contactId],
  );
  const id = row === null ? uuidv7() : row.id;
  return {
    row,
    id,
    handle,
    lock: async () => {
      if (row === null) {
        await db.query('INSERT INTO live_chat_visitors (sub_account_id, account_id, id, channel_account_id, token_hash, handle) VALUES ($1, $2, $3, $4, $5, $6)', [
          place.subAccountId,
          place.accountId,
          id,
          widget.id,
          hashOf(randomBytes(32).toString('base64url')),
          handle,
        ]);
      }
      const chat = await find(true);
      if (!chat) throw new Error("a Member's new chat came back empty");
      return chat;
    },
  };
}

type TypedDetails = { name?: string | undefined; email?: string | undefined; phone?: string | undefined };

async function typedContact(context: ToolContext, handle: string, typed: TypedDetails, options: { flagged?: boolean; fillBlankName?: boolean } = {}): Promise<{ contactId: string; created: boolean }> {
  const found = await callTool(context, 'contacts.upsert', {
    ...splitName(typed.name ?? ''),
    ...(typed.email === undefined ? {} : { email: typed.email.toLowerCase() }),
    ...(typed.phone === undefined ? {} : { phone: typed.phone }),
    handle: { channel: 'live-chat', value: handle },
    source: 'live chat',
    ...(options.flagged === true ? { tags: [SPAM_TAG] } : {}),
    ...(options.fillBlankName === true ? { fillBlankName: true, holdsNoRows: true } : {}),
  });
  if (!found.ok) throw new ToolError(found.error);
  const upserted = found.data as { result: 'created' | 'updated'; contact: { id: string } };
  return { contactId: upserted.contact.id, created: upserted.result === 'created' };
}

async function linkChat(context: ToolContext, db: ClientBase, place: Place, widget: Row, handle: string, contactId: string): Promise<void> {
  const held = await one<{ contact_id: string }>(
    db,
    'SELECT contact_id FROM channel_handles WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4',
    [place.subAccountId, place.accountId, widget.id, handle],
  );
  if (!held) {
    await db.query(
      `INSERT INTO channel_handles (sub_account_id, account_id, channel_account_id, handle, contact_id, verified) VALUES ($1, $2, $3, $4, $5, false) ON CONFLICT DO NOTHING`,
      [place.subAccountId, place.accountId, widget.id, handle, contactId],
    );
    return;
  }
  if (contactId === held.contact_id) return;
  const chats = await chatConversations(db, place, widget.id, handle);
  await db.query('UPDATE channel_handles SET contact_id = $5, verified = false WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4', [
    place.subAccountId,
    place.accountId,
    widget.id,
    handle,
    contactId,
  ]);
  for (const chat of chats) {
    const moved = await changeObject(context, db, place, CONVERSATION, chat, { contact_id: contactId });
    await db.query('UPDATE conversations SET contact_verified = false WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, chat.id]);
    await followContact(db, place, moved);
  }
}

async function sayAway(context: ToolContext, db: ClientBase, place: Place, widget: Row, visitor: Row, message: Row, settings: WidgetSettings, now: number): Promise<void> {
  const told = (visitor['away_at'] as Date | null) ?? null;
  if (told !== null && settings.officeHours !== null && businessMinutesBetween(told, new Date(now), settings.officeHours) === 0) return;
  const reply = await insertMessage(db, place, {
    conversationId: str(message['conversation_id']),
    contactId: str(message['contact_id']),
    kind: 'message',
    direction: 'outbound',
    channel: 'live-chat',
    channelAccountId: widget.id,
    from: (widget['address'] as string | null) ?? null,
    to: [str(visitor['handle'])],
    body: settings.awayMessage,
    status: 'sent',
    at: new Date(now).toISOString(),
    author: { kind: 'live-chat', id: widget.id },
    sentFromHere: true,
  }, context.now());
  if (!reply) throw new Error('the away message came back empty');
  logObject(context, MESSAGE, null, reply);
  await db.query('UPDATE live_chat_visitors SET away_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, visitor.id, new Date(now).toISOString()]);
}

function checkedBody(body: string, files = 0): void {
  if (body.trim() === '' && files === 0) throw invalid('body', 'The message is empty.');
  if (body.length > MAX_BODY) throw invalid('body', `A chat message holds at most 5,000 characters; this one has ${body.length.toLocaleString('en')}.`);
}

type InboundFile = { fileName: string; contentType: string; contentBase64: string };

function visitorFiles(settings: WidgetSettings, files: readonly z.output<typeof VisitorFile>[]): InboundFile[] {
  if (files.length === 0) return [];
  if (!settings.attachments && !settings.voiceNotes) throw invalid('attachments', 'This chat takes no files.');
  if (files.length > VISITOR_FILES.perMessage) throw invalid('attachments', `Send at most ${VISITOR_FILES.perMessage} files in one message.`);
  const problems: { path: string; message: string }[] = [];
  const taken = files.map((file, i) => {
    const bytes = Buffer.from(file.contentBase64, 'base64');
    const type = bytes.length === 0 || bytes.length > VISITOR_FILES.bytes ? null : visitorFileType(bytes);
    const voice = type !== null && isVoiceNote(type);
    if (bytes.length === 0) problems.push({ path: `attachments.${i}`, message: `${file.fileName} is empty.` });
    else if (bytes.length > VISITOR_FILES.bytes) problems.push({ path: `attachments.${i}`, message: `${file.fileName} is over 10 MB, the most a chat takes.` });
    else if (type === null || (voice && !settings.voiceNotes)) problems.push({ path: `attachments.${i}`, message: settings.attachments ? `${file.fileName} is not a picture or a PDF.` : `${file.fileName} is not a voice note.` });
    else if (!voice && !settings.attachments) problems.push({ path: `attachments.${i}`, message: `This chat takes voice notes only; ${file.fileName} is not one.` });
    return { fileName: file.fileName, contentType: type ?? '', contentBase64: file.contentBase64 };
  });
  if (problems.length > 0) throw new ToolError({ code: 'invalid_input', message: problems.map((p) => p.message).join(' '), fields: problems });
  return taken;
}

const UPLOAD_KEPT_MS = 60 * 60 * 1000;

async function waitingUploads(db: ClientBase, place: Place, widget: Row, chat: Chat, ids: readonly string[], now: number): Promise<{ files: InboundFile[]; take: () => Promise<void> }> {
  if (ids.length === 0) return { files: [], take: () => Promise.resolve() };
  const found =
    chat.row === null
      ? []
      : await rows<{ id: string; file_name: string; content_type: string; content: Buffer }>(
          db,
          `SELECT id, file_name, content_type, content FROM live_chat_uploads
            WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND visitor_id = $4 AND id = ANY ($5::uuid[]) AND created_at > $6`,
          [place.subAccountId, place.accountId, widget.id, chat.id, [...ids], new Date(now - UPLOAD_KEPT_MS).toISOString()],
        );
  const byId = new Map(found.map((f) => [f.id, f]));
  const problems = ids.flatMap((id, i) => (byId.has(id) ? [] : [{ path: `uploads.${i}`, message: 'This file was not added in this chat, or it waited over an hour; add it again.' }]));
  if (problems.length > 0) throw new ToolError({ code: 'invalid_input', message: problems.map((p) => p.message).join(' '), fields: problems });
  return {
    files: ids.flatMap((id) => {
      const f = byId.get(id);
      return f ? [{ fileName: f.file_name, contentType: f.content_type, contentBase64: Buffer.from(f.content).toString('base64') }] : [];
    }),
    take: async () => {
      await db.query('DELETE FROM live_chat_uploads WHERE sub_account_id = $1 AND account_id = $2 AND visitor_id = $3 AND id = ANY ($4::uuid[])', [place.subAccountId, place.accountId, chat.id, [...ids]]);
    },
  };
}

async function writeChat(deps: Deps, context: ToolContext, db: ClientBase, place: Place, widget: Row, chat: Chat, body: string, files: InboundFile[] = [], byVisitor = false, taken: () => Promise<void> = () => Promise.resolve()): Promise<{ messageId: string; at: string }> {
  const now = deps.now();
  burstOf(chat.row, now);
  const settings = settingsOf(widget);
  if (byVisitor && settings.spam && (chat.row === null || chat.row['first_message_at'] === null) && linkCount(body) >= SPAM_LINKS) await tagNewChat(context, db, place, widget, chat.handle, chat.id);
  const closed = closedAt(settings, now);
  const name = chat.row === null ? null : ((chat.row['name'] as string | null) ?? null);
  const message = await addInbound(
    deps,
    context,
    {
      channelAccountId: widget.id,
      from: chat.handle,
      body,
      externalId: `chat_${uuidv7()}`,
      at: new Date(now).toISOString(),
      ...(files.length ? { attachments: files } : {}),
      ...(name ? { name } : {}),
    },
    { byVisitor: true, ...(closed ? { statusDetail: AFTER_HOURS } : {}) },
  );
  const row = await chat.lock();
  await takeBurst(db, place, row, now);
  await taken();
  await db.query('UPDATE live_chat_visitors SET first_message_at = coalesce(first_message_at, $4) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    row.id,
    new Date(now).toISOString(),
  ]);
  if (closed && !agentAnswersAt(settings, now)) await sayAway(context, db, place, widget, row, message, settings, now);
  return { messageId: message.id, at: new Date(message['at'] as Date).toISOString() };
}

const SPAM_LINKS = 3;
const linkCount = (body: string) => (body.match(/https?:\/\/|www\./gi) ?? []).length;

async function tagNewChat(context: ToolContext, db: ClientBase, place: Place, widget: Row, handle: string, visitorId: string): Promise<void> {
  const held = await one<{ contact_id: string }>(db, 'SELECT contact_id FROM channel_handles WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4', [
    place.subAccountId,
    place.accountId,
    widget.id,
    handle,
  ]);
  if (held) {
    raiseFlagged(context, widget, visitorId, null);
    return;
  }
  const tagged = await callTool(context, 'contacts.upsert', { handle: { channel: 'live-chat', value: handle }, tags: [SPAM_TAG], source: 'live chat' });
  if (!tagged.ok) throw new ToolError(tagged.error);
  const upserted = tagged.data as { result: 'created' | 'updated'; contact: { id: string } };
  raiseFlagged(context, widget, visitorId, upserted.result === 'created' ? upserted.contact.id : null);
}

export const CHAT_FLAGGED = 'live-chat.visitor.flagged';

function raiseFlagged(context: ToolContext, widget: Row, visitorId: string, madeContactId: string | null): void {
  context.activity.event({
    type: CHAT_FLAGGED,
    schemaVersion: 1,
    ...(madeContactId === null ? {} : { recordKind: 'contact', recordId: madeContactId }),
    data: { channelAccountId: widget.id, visitorId, contactId: madeContactId },
  });
}

const Face = z.object({
  color: z.string().nullable(),
  greeting: z.string().nullable(),
  preChat: z.array(PreChatField),
  aiNotice: z.string().nullable(),
  aiAnswering: z.boolean(),
  away: z.boolean(),
  attachments: z.boolean(),
  voiceNotes: z.boolean(),
  rating: z.boolean(),
  visitorName: z.string().nullable(),
  consent: z.object({ wording: z.string(), channel: z.enum(['sms', 'email']), required: z.boolean(), ticked: z.boolean() }).nullable(),
});

const ChatFile = z.object({ id: z.uuid(), name: z.string(), contentType: z.string(), sizeBytes: z.number().int() });
const ChatOut = z.object({
  messages: z.array(z.object({ body: z.string(), from: z.enum(['visitor', 'staff', 'ai', 'system']), at: Instant, buttons: z.array(z.object({ text: z.string(), value: z.string() })), files: z.array(ChatFile) })),
  typing: z.boolean(),
  aiNotice: z.boolean(),
  rated: z.enum(['up', 'down']).nullable(),
  ended: z.boolean(),
});
type ChatOut = z.infer<typeof ChatOut>;
const NO_CHAT: ChatOut = { messages: [], typing: false, aiNotice: false, rated: null, ended: false };

async function chatOf(db: ClientBase, place: Place, widget: Row, handle: string): Promise<ChatOut> {
  const shown = await rows<{ body: string; direction: string; written_by_ai: boolean; author_kind: string | null; at: Date; conversation_id: string; buttons: { text: string; value: string }[] | null; attachment_ids: string[] | null }>(
    db,
    `SELECT coalesce(send_body, body) AS body, direction, written_by_ai, author_kind, at, conversation_id, buttons, attachment_ids FROM messages
      WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND kind = 'message' AND deleted_at IS NULL
        AND ((direction = 'inbound' AND from_address = $4)
          OR (direction = 'outbound' AND $4 = ANY (to_addresses) AND status IN ('queued', 'sent', 'delivered', 'read')))
      ORDER BY at, id`,
    [place.subAccountId, place.accountId, widget.id, handle],
  );
  const conversations = [...new Set(shown.map((m) => m.conversation_id))];
  const typing = conversations.length
    ? await one<{ n: string }>(
        db,
        `SELECT count(*) AS n FROM conversation_typing WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = ANY ($3::uuid[]) AND until > now()`,
        [place.subAccountId, place.accountId, conversations],
      )
    : null;
  const ids = shown.flatMap((m) => m.attachment_ids ?? []);
  const files = new Map<string, z.infer<typeof ChatFile>>();
  if (ids.length) {
    for (const f of await rows<{ id: string; file_name: string; content_type: string; size_bytes: number }>(
      db,
      'SELECT id, file_name, content_type, size_bytes FROM message_attachments WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND NOT blocked AND content IS NOT NULL AND deleted_at IS NULL',
      [place.subAccountId, place.accountId, ids],
    )) {
      files.set(f.id, { id: f.id, name: f.file_name, contentType: f.content_type, sizeBytes: Number(f.size_bytes) });
    }
  }
  const messages = shown.map((m) => ({
    body: m.body,
    from: m.direction === 'inbound' ? ('visitor' as const) : m.author_kind === 'live-chat' ? ('system' as const) : m.written_by_ai ? ('ai' as const) : ('staff' as const),
    at: new Date(m.at).toISOString(),
    buttons: m.direction === 'inbound' ? [] : (m.buttons ?? []),
    files: (m.attachment_ids ?? []).flatMap((id) => files.get(id) ?? []),
  }));
  const rating = await one<{ rating: 'up' | 'down' | null }>(db, 'SELECT rating FROM live_chat_visitors WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4 ORDER BY created_at LIMIT 1', [
    place.subAccountId,
    place.accountId,
    widget.id,
    handle,
  ]);
  const newest = shown[shown.length - 1];
  const status = newest === undefined ? null : await one<{ status: string }>(db, 'SELECT status FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, newest.conversation_id]);
  return { messages, typing: Number(typing?.n ?? 0) > 0, aiNotice: messages.some((m) => m.from === 'ai'), rated: rating?.rating ?? null, ended: status?.status === 'closed' };
}

async function anyWidgetOf(db: ClientBase, place: Place, widgetKey: string): Promise<Row | null> {
  return (
    (await one<Row>(
      db,
      `SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND channel = 'live-chat' AND address = $3 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [place.subAccountId, place.accountId, widgetKey],
    )) ?? null
  );
}

export function visitorTools(deps: Deps): AnyTool[] {
  const open = recordTool({
    name: 'live-chat.visitor.open',
    title: 'Open the chat widget',
    description:
      "For the chat widget on a page: opens a chat with the widget's key and the page it runs on (pageUrl). A visitorToken the widget kept on the device resumes that chat; without one, a new token is given, which the widget keeps. A widget that allows only some websites refuses any other page (and one it is not told), and a disconnected widget says the chat is not available. Each open is counted for the widget's figures, with the website and never who opened it. It answers what the widget shows: its colour, greeting, pre-chat form and its consent box, the AI notice while an agent may answer, whether one answers now, whether the team is away, whether the visitor may send files and voice notes and rate the chat, and to a resumed chat the name its visitor gave. Called from a page on another website, it and the other visitor tools answer that website only: the page's for open, the one the visitor token names for the rest, while the widget allows it.",
    input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken.optional(), pageUrl: z.string().max(2_000).optional() }),
    output: z.object({ visitorToken: VisitorToken, resumed: z.boolean(), widget: Face }),
    notShownOnce: ['visitorToken'],
    tables: ['live_chat_opens'],
    actionClass: 'irreversible',
    undo: { none: 'An open stays counted.' },
    permission: { module: MODULE, action: 'view' },
    principals: ['visitor'],
    visitor: { token, allowedHosts: (input, context) => chatOrigin(context, input.widgetKey, pageOrigin(input.pageUrl)) },
    spends: false,
    examples: [{ widgetKey: 'wdg_000000000000000000000000', pageUrl: 'https://www.example.com/' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const widget = await widgetOf(db, place, input.widgetKey);
      const host = input.pageUrl === undefined ? null : hostOf(input.pageUrl);
      if (!allowsHost(settingsOf(widget), host)) throw notHere(host);
      const known = input.visitorToken === undefined ? null : await visitorOf(db, place, widget, input.visitorToken);
      const resumed = known !== null;
      await db.query('INSERT INTO live_chat_opens (sub_account_id, account_id, id, channel_account_id, at, host) VALUES ($1, $2, $3, $4, $5, $6)', [
        place.subAccountId,
        place.accountId,
        uuidv7(),
        widget.id,
        new Date(deps.now()).toISOString(),
        host,
      ]);
      context.activity.event({ type: 'live-chat.widget.opened', schemaVersion: 1, data: { channelAccountId: widget.id, host } });
      const settings = settingsOf(widget);
      const now = deps.now();
      const face = {
        color: settings.color,
        greeting: settings.greeting,
        preChat: settings.preChat,
        aiNotice: settings.agentMode === 'off' ? null : settings.aiNotice,
        aiAnswering: agentAnswersAt(settings, now),
        away: closedAt(settings, now),
        attachments: settings.attachments,
        voiceNotes: settings.voiceNotes,
        rating: settings.rating,
        visitorName: known === null ? null : ((known['name'] as string | null) ?? null),
        consent: settings.consent === null ? null : { wording: settings.consent.wording, channel: settings.consent.channel, required: settings.consent.required, ticked: settings.consent.ticked },
      };
      if (resumed && input.visitorToken !== undefined) return { visitorToken: input.visitorToken, resumed: true, widget: face };
      return { visitorToken: newToken(pageOrigin(input.pageUrl) ?? host), resumed: false, widget: face };
    },
  });

  const write = recordTool({
    name: 'live-chat.visitor.write',
    title: 'Write in the chat widget',
    description:
      "For the chat widget on a page: the visitor's message, which reaches the inbox as their chat on the widget's Channel account. At most 5,000 characters; with files it may have no words, on a widget that takes files: at most 5 pictures or PDFs, 10 MB each, told by their bytes, scanned, and filed on the chat's Contact, each added first with live-chat.visitor.upload and named here by its id (uploads), or small ones given here whole (attachments). A burst of messages from one visitor is slowed with a time to try again, and so is a flood of new chats on one widget or from one address.",
    input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken, body: z.string(), attachments: z.array(VisitorFile).max(VISITOR_FILES.perMessage).optional(), uploads: z.array(z.uuid()).max(VISITOR_FILES.perMessage).optional() }),
    output: z.object({ messageId: z.uuid(), at: Instant }),
    tables: ['live_chat_visitors', 'live_chat_uploads', 'messages', 'conversations', 'channel_handles', 'tickets', 'message_attachments', 'record_files'],
    actionClass: 'irreversible',
    undo: { none: 'What a visitor wrote stays written.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token, mayCall: ['contacts.upsert'], allowedHosts: (input, context) => chatOrigin(context, input.widgetKey, originInToken(input.visitorToken)) },
    spends: false,
    examples: [{ widgetKey: 'wdg_000000000000000000000000', visitorToken: 'v'.repeat(32), body: 'Do you open on Sunday?' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const widget = await widgetOf(db, place, input.widgetKey);
      const uploads = input.uploads ?? [];
      if (uploads.length + (input.attachments ?? []).length > VISITOR_FILES.perMessage) throw invalid('uploads', `Send at most ${VISITOR_FILES.perMessage} files in one message.`);
      const files = visitorFiles(settingsOf(widget), input.attachments ?? []);
      checkedBody(input.body, files.length + uploads.length);
      const chat = await visitorChat(context, db, place, widget, input.visitorToken);
      const waiting = await waitingUploads(db, place, widget, chat, uploads, deps.now());
      return writeChat(deps, context, db, place, widget, chat, input.body, [...files, ...waiting.files], true, waiting.take);
    },
  });

  const upload = recordTool({
    name: 'live-chat.visitor.upload',
    title: 'Add a file in the chat widget',
    description:
      "For the chat widget on a page: one file the visitor adds to the message they are writing, on a widget that takes files: a picture or a PDF told by its bytes (the type it claims counts for nothing), at most 10 MB. It waits, for an hour at most, until live-chat.visitor.write sends it by the id answered here (uploads); at most 5 wait at once.",
    input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken, attachment: VisitorFile }),
    output: z.object({ uploadId: z.uuid(), fileName: z.string(), contentType: z.string(), sizeBytes: z.number().int() }),
    tables: ['live_chat_visitors', 'live_chat_uploads'],
    actionClass: 'irreversible',
    undo: { none: 'A file the visitor added waits until they send it, or an hour.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token, allowedHosts: (input, context) => chatOrigin(context, input.widgetKey, originInToken(input.visitorToken)) },
    spends: false,
    examples: [{ widgetKey: 'wdg_000000000000000000000000', visitorToken: 'v'.repeat(32), attachment: { fileName: 'photo.png', contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const widget = await widgetOf(db, place, input.widgetKey);
      const [file] = visitorFiles(settingsOf(widget), [input.attachment]);
      if (!file) throw invalid('attachment', 'Add a file.');
      const visitor = await openVisitor(context, db, place, widget, input.visitorToken);
      const now = deps.now();
      await db.query('DELETE FROM live_chat_uploads WHERE sub_account_id = $1 AND account_id = $2 AND visitor_id = $3 AND created_at <= $4', [place.subAccountId, place.accountId, visitor.id, new Date(now - UPLOAD_KEPT_MS).toISOString()]);
      const waiting = await one<{ n: string }>(db, 'SELECT count(*) AS n FROM live_chat_uploads WHERE sub_account_id = $1 AND account_id = $2 AND visitor_id = $3', [place.subAccountId, place.accountId, visitor.id]);
      if (Number(waiting?.n ?? 0) >= VISITOR_FILES.perMessage) throw invalid('attachment', `Send the ${VISITOR_FILES.perMessage} files added first; a message takes at most ${VISITOR_FILES.perMessage}.`);
      const id = uuidv7();
      const content = Buffer.from(file.contentBase64, 'base64');
      await db.query(
        'INSERT INTO live_chat_uploads (sub_account_id, account_id, id, channel_account_id, visitor_id, file_name, content_type, content, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [place.subAccountId, place.accountId, id, widget.id, visitor.id, file.fileName, file.contentType, content, new Date(now).toISOString()],
      );
      context.activity.event({ type: 'live-chat.visitor.upload', schemaVersion: 1, data: { channelAccountId: widget.id, visitorId: visitor.id, uploadId: id } });
      return { uploadId: id, fileName: file.fileName, contentType: file.contentType, sizeBytes: content.length };
    },
  });

  const details = recordTool({
    name: 'live-chat.visitor.details',
    title: 'Give details in the chat widget',
    description:
      "For the chat widget on a page: the name, email or phone the visitor typed into the chat form, kept with their chat. A typed address routes replies but proves nothing. With the widget's consent box ticked (consent: true, and the page it was ticked on, pageUrl), their consent is recorded for the phone or email typed, with the box's exact words, as a web form; a box the widget requires must be ticked. With spam protection on, a filled hidden field (website, which people never see) flags the chat: the Contact it makes is tagged for review.",
    input: z.object({
      widgetKey: WidgetKey,
      visitorToken: VisitorToken,
      name: z.string().trim().min(1).max(200).optional(),
      email: z.string().trim().max(320).optional(),
      phone: z.string().trim().max(40).optional(),
      consent: z.boolean().optional(),
      pageUrl: z.string().max(2_000).optional(),
      website: z.string().max(500).optional(),
    }),
    output: z.object({ saved: z.literal(true) }),
    tables: ['live_chat_visitors', 'channel_handles', 'conversations'],
    actionClass: 'irreversible',
    undo: { none: 'What a visitor typed stays as they typed it.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token, mayCall: ['contacts.upsert', 'consent.record'], allowedHosts: (input, context) => chatOrigin(context, input.widgetKey, originInToken(input.visitorToken)) },
    spends: false,
    examples: [{ widgetKey: 'wdg_000000000000000000000000', visitorToken: 'v'.repeat(32), email: 'ada@example.com' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.email !== undefined && !z.email().safeParse(input.email).success) throw invalid('email', `${input.email} is not an email address.`);
      if (input.phone !== undefined && !/^\+?[0-9 ()-]{6,40}$/.test(input.phone)) throw invalid('phone', `${input.phone} is not a phone number.`);
      const widget = await widgetOf(db, place, input.widgetKey);
      const box = settingsOf(widget).consent;
      if (box !== null && box.required && input.consent !== true) throw invalid('consent', 'Tick the box to start the chat.');
      const chat = await visitorChat(context, db, place, widget, input.visitorToken);
      const flagged = settingsOf(widget).spam && (input.website ?? '').trim() !== '';
      const addressTyped = input.email !== undefined || input.phone !== undefined;
      const ownContact =
        !addressTyped && input.name !== undefined
          ? await one<{ contact_id: string }>(db, 'SELECT contact_id FROM channel_handles WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4', [
              place.subAccountId,
              place.accountId,
              widget.id,
              chat.handle,
            ])
          : undefined;
      const earlier = (key: 'email' | 'phone') => (chat.row?.[key] as string | null | undefined) ?? undefined;
      const asTyped = addressTyped ? input : ownContact ? { name: input.name, email: earlier('email'), phone: earlier('phone') } : null;
      if (asTyped !== null) {
        const found = await typedContact(context, chat.handle, asTyped, { flagged, fillBlankName: true });
        if (flagged) raiseFlagged(context, widget, chat.id, found.created ? found.contactId : null);
        await linkChat(context, db, place, widget, chat.handle, found.contactId);
      } else if (flagged) await tagNewChat(context, db, place, widget, chat.handle, chat.id);
      const visitor = await chat.lock();
      await db.query(
        'UPDATE live_chat_visitors SET name = coalesce($4, name), email = coalesce($5, email), phone = coalesce($6, phone) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, visitor.id, input.name ?? null, input.email ?? null, input.phone ?? null],
      );
      const typed = box === null || input.consent !== true ? undefined : box.channel === 'sms' ? input.phone : input.email;
      if (box !== null && typed !== undefined) {
        const host = str(visitor['host'] ?? '') || hostInToken(input.visitorToken) || '';
        const named = input.pageUrl === undefined || pageOrigin(input.pageUrl) === null ? null : hostOf(input.pageUrl);
        const listed = settingsOf(widget).allowedHosts;
        const page = named !== null && (named === host || listed.includes(named)) ? input.pageUrl : undefined;
        const recorded = await callTool(context, 'consent.record', {
          kind: 'consent',
          channel: box.channel,
          purpose: box.purpose,
          source: 'web-form',
          wording: box.wording,
          destination: box.channel === 'sms' ? { phone: typed.replace(/[^0-9+]/g, '') } : { email: typed.toLowerCase() },
          evidence: { pageUrl: page ?? `https://${host || 'chat'}/` },
        });
        if (!recorded.ok) throw new ToolError(recorded.error);
      }
      context.activity.event({ type: 'live-chat.visitor.details', schemaVersion: 1, data: { channelAccountId: widget.id, visitorId: visitor.id } });
      return { saved: true as const };
    },
  });

  const agentDetails = recordTool({
    name: 'live-chat.details.save',
    title: "Save a chat visitor's details",
    description:
      "For an AI agent on live chat: the name, email or phone the visitor gave in the conversation, kept with their chat as the chat form keeps them. A typed address links the chat to the Contact who holds it, or to a new Contact with the name given, unverified: it proves nothing. Answers the chat's Contact after.",
    input: z.object({ conversationId: z.uuid(), name: z.string().trim().min(1).max(200).optional(), email: z.string().trim().max(320).optional(), phone: z.string().trim().max(40).optional() }),
    output: z.object({ contactId: z.uuid() }),
    tables: ['live_chat_visitors', 'channel_handles', 'conversations'],
    actionClass: 'irreversible',
    undo: { none: 'What a visitor gave stays as they gave it.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['live-ai-agent'],
    includes: ['contacts.upsert'],
    spends: false,
    examples: [{ conversationId: '00000000-0000-7000-8000-000000000000', email: 'ada@example.com' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.email !== undefined && !z.email().safeParse(input.email).success) throw invalid('email', `${input.email} is not an email address.`);
      if (input.phone !== undefined && !/^\+?[0-9 ()-]{6,40}$/.test(input.phone)) throw invalid('phone', `${input.phone} is not a phone number.`);
      const from = await one<{ channel_account_id: string; from_address: string }>(
        db,
        `SELECT m.channel_account_id, m.from_address FROM messages m JOIN channel_accounts w ON w.sub_account_id = m.sub_account_id AND w.account_id = m.account_id AND w.id = m.channel_account_id AND w.channel = 'live-chat'
          WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.direction = 'inbound' ORDER BY m.created_at DESC LIMIT 1`,
        [place.subAccountId, place.accountId, input.conversationId],
      );
      if (!from) throw invalid('conversationId', 'Not a live chat with a visitor.');
      const widget = await one<Row>(db, 'SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, from.channel_account_id]);
      const chat = await one<Row>(db, 'SELECT * FROM live_chat_visitors WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4', [place.subAccountId, place.accountId, from.channel_account_id, from.from_address]);
      if (!widget || !chat) throw invalid('conversationId', 'Not a live chat with a visitor.');
      const handle = str(chat['handle']);
      await chatTurn(db, widget.id, handle.startsWith('member-') ? { memberHandle: handle } : { tokenHash: str(chat['token_hash']) });
      if (input.email !== undefined || input.phone !== undefined) await linkChat(context, db, place, widget, handle, (await typedContact(context, handle, input)).contactId);
      const visitor = await one<Row>(db, 'SELECT * FROM live_chat_visitors WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, chat.id]);
      if (!visitor) throw invalid('conversationId', 'Not a live chat with a visitor.');
      await db.query(
        'UPDATE live_chat_visitors SET name = coalesce($4, name), email = coalesce($5, email), phone = coalesce($6, phone) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, visitor.id, input.name ?? null, input.email ?? null, input.phone ?? null],
      );
      const now = await one<{ contact_id: string }>(db, 'SELECT contact_id FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, input.conversationId]);
      if (!now) throw invalid('conversationId', 'Not a live chat with a visitor.');
      context.activity.event({ type: 'live-chat.visitor.details', schemaVersion: 1, data: { channelAccountId: widget.id, visitorId: visitor.id } });
      return { contactId: now.contact_id };
    },
  });

  const read = recordTool({
    name: 'live-chat.visitor.read',
    title: 'Read the chat widget',
    description: "For the chat widget on a page: the visitor's own chat, oldest first, what they wrote and what was sent to them, never internal comments; whether someone on the team is typing; and whether an AI is answering.",
    input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken }),
    output: ChatOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['visitor'],
    visitor: { token, allowedHosts: (input, context) => chatOrigin(context, input.widgetKey, originInToken(input.visitorToken)) },
    examples: [{ widgetKey: 'wdg_000000000000000000000000', visitorToken: 'v'.repeat(32) }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const widget = await anyWidgetOf(db, place, input.widgetKey);
      const visitor = widget ? await visitorOf(db, place, widget, input.visitorToken) : null;
      if (!widget || !visitor) return NO_CHAT;
      return chatOf(db, place, widget, str(visitor['handle']));
    },
  });

  const file = recordTool({
    name: 'live-chat.visitor.file',
    title: 'Open a file in the chat widget',
    description:
      "For the chat widget on a page: a file of the visitor's own chat (one they sent, or one the team or an agent sent them), as its name, type and bytes (base64). The type is told by its bytes: a picture, a PDF or a voice note, else application/octet-stream. Nothing the scan blocked, and nothing of anyone else's chat.",
    input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken, fileId: z.uuid() }),
    output: z.object({ fileName: z.string(), contentType: z.string(), contentBase64: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['visitor'],
    visitor: { token, allowedHosts: (input, context) => chatOrigin(context, input.widgetKey, originInToken(input.visitorToken)) },
    examples: [{ widgetKey: 'wdg_000000000000000000000000', visitorToken: 'v'.repeat(32), fileId: '00000000-0000-7000-8000-000000000000' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const widget = await anyWidgetOf(db, place, input.widgetKey);
      const visitor = widget ? await visitorOf(db, place, widget, input.visitorToken) : null;
      if (!widget || !visitor) throw notFound();
      const found = await one<{ file_name: string; content_type: string; content: Buffer }>(
        db,
        `SELECT a.file_name, a.content_type, a.content FROM message_attachments a
           JOIN messages m ON m.sub_account_id = a.sub_account_id AND m.account_id = a.account_id AND m.id = a.message_id
          WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3 AND NOT a.blocked AND a.content IS NOT NULL AND a.deleted_at IS NULL
            AND m.channel_account_id = $4 AND m.kind = 'message' AND m.deleted_at IS NULL
            AND ((m.direction = 'inbound' AND m.from_address = $5)
              OR (m.direction = 'outbound' AND $5 = ANY (m.to_addresses) AND m.status IN ('queued', 'sent', 'delivered', 'read')))`,
        [place.subAccountId, place.accountId, input.fileId, widget.id, str(visitor['handle'])],
      );
      if (!found) throw notFound();
      const content = Buffer.from(found.content);
      return { fileName: found.file_name, contentType: visitorFileType(content) ?? 'application/octet-stream', contentBase64: content.toString('base64') };
    },
  });

  const rate = recordTool({
    name: 'live-chat.visitor.rate',
    title: 'Rate the chat in the chat widget',
    description:
      "For the chat widget on a page: the visitor rates their chat thumbs up or down, once someone has answered it, on a widget that asks for ratings. Rating again replaces their rating. The widget's figures count them (live-chat.widgets.stats).",
    input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken, rating: z.enum(['up', 'down']) }),
    output: z.object({ rated: z.enum(['up', 'down']) }),
    tables: ['live_chat_visitors'],
    actionClass: 'irreversible',
    undo: { none: 'A rating stays as the visitor gave it; they may rate again.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token, allowedHosts: (input, context) => chatOrigin(context, input.widgetKey, originInToken(input.visitorToken)) },
    spends: false,
    examples: [{ widgetKey: 'wdg_000000000000000000000000', visitorToken: 'v'.repeat(32), rating: 'up' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const widget = await widgetOf(db, place, input.widgetKey);
      if (!settingsOf(widget).rating) throw invalid('rating', 'This chat takes no ratings.');
      const visitor = await visitorOf(db, place, widget, input.visitorToken, true);
      if (!visitor) throw unknownChat();
      if (visitor['first_reply_at'] === null) throw invalid('rating', 'A chat can be rated once someone has answered it.');
      if (visitor['rating'] === input.rating) return kept(context, { rated: input.rating });
      await db.query('UPDATE live_chat_visitors SET rating = $4, rated_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        visitor.id,
        input.rating,
        new Date(deps.now()).toISOString(),
      ]);
      context.activity.event({ type: 'live-chat.visitor.rated', schemaVersion: 1, data: { channelAccountId: widget.id, visitorId: visitor.id, rating: input.rating } });
      return { rated: input.rating };
    },
  });

  const memberWrite = recordTool({
    name: 'live-chat.member.write',
    title: 'Write in a chat as a Member',
    description:
      "For a Member signed in to the Client Portal: their message in a chat widget (its key), which reaches the inbox as their own Contact's chat on the widget's Channel account, proven, since their sign-in names them. At most 5,000 characters; a burst of messages is slowed with a time to try again. A disconnected widget says the chat is not available.",
    input: z.object({ widgetKey: WidgetKey, body: z.string() }),
    output: z.object({ messageId: z.uuid(), at: Instant }),
    tables: ['live_chat_visitors', 'messages', 'conversations', 'channel_handles', 'tickets'],
    actionClass: 'irreversible',
    undo: { none: 'What a Member wrote stays written.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['member'],
    spends: false,
    examples: [{ widgetKey: 'wdg_000000000000000000000000', body: 'When is my next session?' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberContact(context, db, place);
      const widget = await widgetOf(db, place, input.widgetKey);
      checkedBody(input.body);
      const chat = await memberChat(db, place, widget, contactId);
      return writeChat(deps, context, db, place, widget, chat, input.body);
    },
  });

  const memberRead = recordTool({
    name: 'live-chat.member.read',
    title: 'Read a chat as a Member',
    description:
      "For a Member signed in to the Client Portal: their own chat on a chat widget (its key), oldest first, what they wrote and what was sent to them, never internal comments or anyone else's chat; whether someone on the team is typing; and whether an AI is answering.",
    input: z.object({ widgetKey: WidgetKey }),
    output: ChatOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['member'],
    examples: [{ widgetKey: 'wdg_000000000000000000000000' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberContact(context, db, place);
      const widget = await anyWidgetOf(db, place, input.widgetKey);
      if (!widget) return NO_CHAT;
      return chatOf(db, place, widget, memberHandle(contactId));
    },
  });

  const spamApply = recordTool({
    name: 'live-chat.spam.apply',
    title: "Turn on Do Not Disturb for a flagged chat's new Contact",
    description:
      "The platform's own job: once spam protection flags a chat that made a new Contact (live-chat.visitor.flagged), it turns on Do Not Disturb for that Contact on the Channels the widget's spam action names (texts, email or both), through contacts.dnd.set, as the Sub-account. Only a Contact the chat itself made: one who existed before is only tagged. A widget whose spam protection is off, or only tags, changes nothing.",
    input: EventJobInput,
    output: z.object({ contactId: z.uuid().nullable(), channels: z.array(z.enum(['sms', 'email'])) }),
    tables: ['contacts', 'records'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: MODULE, action: 'edit' },
    onEvents: [CHAT_FLAGGED],
    platformCalls: ['contacts.get', 'contacts.dnd.set'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: CHAT_FLAGGED, recordKind: 'contact', recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const none = (contactId: string | null) => kept(context, { contactId, channels: [] });
      if (input.recordKind !== 'contact' || input.recordId === null) return none(null);
      const contactId = input.recordId;
      const got = await context.tools.call('contacts.get', { id: contactId });
      if (!got.ok) {
        if (got.error.code === 'not_found') return none(contactId);
        throw new ToolError(got.error);
      }
      const handles = ((got.data as { handles?: { channel: string; value: string }[] }).handles ?? []).filter((h) => h.channel === 'live-chat').map((h) => h.value);
      if (handles.length === 0) return none(contactId);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const widget = await one<Row>(
        db,
        `SELECT w.* FROM live_chat_visitors v JOIN channel_accounts w ON w.sub_account_id = v.sub_account_id AND w.account_id = v.account_id AND w.id = v.channel_account_id
          WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.handle = ANY ($3::text[]) ORDER BY v.created_at LIMIT 1`,
        [place.subAccountId, place.accountId, handles],
      );
      if (!widget) return none(contactId);
      const settings = settingsOf(widget);
      const channels = settings.spam ? [...SPAM_DND[settings.spamAction]] : [];
      if (channels.length === 0) return none(contactId);
      const set = await context.tools.call('contacts.dnd.set', { id: contactId, channels, on: true });
      if (!set.ok) {
        if (set.error.code === 'not_found') return none(contactId);
        throw new ToolError(set.error);
      }
      return { contactId, channels };
    },
  });

  return [open, write, upload, details, agentDetails, read, file, rate, memberWrite, memberRead, spamApply];
}
