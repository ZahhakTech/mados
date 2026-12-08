// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, contactDisplayName, dbOf, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { EventJobInput, ToolError, maskAppLinks, sameValue, type AnyTool, type ToolContext, type VerifiedEvent } from '@mados/tools';
import { UNREAD_FILE, UNREAD_SENT_FILE } from '@mados/shared';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { optOutReported, whatsAppNumbers } from '../catalogue.ts';
import type { Deps } from '../deps.ts';
import { MESSAGE, changeObject, str, type Row } from '../objects.ts';
import { CHANNELS_OF, channelProviderFor, type ChannelProfile, type ChannelProvider } from '../providers.ts';
import { MODULE, takeMessages } from '../store.ts';
import { channelEvents, eventIdOf, eventVerifies, namedEvent, providerOfBody, refOf, type ChannelEvent, type ChannelMedia, type EventInput } from '../webhooks.ts';
import { accountKey, givenUpRef } from './channels.ts';
import { addInbound, editedFiles, reportStatus } from './messages.ts';
import { UsersOwnAddress, usersOwn, callTool, contactLooksOf, contactOf, contactsWith, forwardText, forwardedReply, nameContact, pictureContact, textScreen } from '../calls.ts';

const PATH = '/conversations/events/receive';

const Input = z.looseObject({
  provider: z.string().min(1).optional(),
  connection: z.string().min(1).optional(),
  payload: z.string().min(2).optional(),
  signature: z.string().min(1).optional(),
});

const Output = z.object({
  eventId: z.string(),
  type: z.string(),
  applied: z.boolean(),
  messageId: z.uuid().nullable(),
  channelAccountId: z.uuid().nullable(),
});
type Out = z.output<typeof Output>;

function bodyOf(input: EventInput): { provider: string; body: Record<string, unknown> } | null {
  if (typeof input.provider === 'string' && typeof input.payload === 'string') {
    try {
      const body = JSON.parse(input.payload) as unknown;
      return body !== null && typeof body === 'object' && !Array.isArray(body) ? { provider: input.provider, body: body as Record<string, unknown> } : null;
    } catch {
      return null;
    }
  }
  const provider = providerOfBody(input);
  return provider === null ? null : { provider, body: input };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function namedByType(m: ChannelMedia, served: string, servedType: string): { fileName: string; contentType: string } {
  const said = servedType.split(';')[0]?.trim().toLowerCase() ?? '';
  const type = said === '' || said.endsWith('/octet-stream') ? m.contentType : said;
  const contentType = m.contentType.startsWith('audio/') && type === 'video/mp4' ? 'audio/mp4' : type;
  if (m.source?.fileName !== undefined) return { fileName: served, contentType };
  const extension = /\/([a-z0-9.+-]{1,10})/i.exec(contentType)?.[1]?.replace(/^x-/, '') ?? 'bin';
  return { fileName: `${m.fileName.replace(/\.[^.]*$/, '')}.${extension}`, contentType };
}

function unreadReason(error: unknown, key: string | null): string {
  const said = error instanceof Error ? error.message : String(error);
  const unkeyed = key === null || key === '' ? said : said.split(key).join('…');
  const cut = unkeyed
    .replace(/\bhttps?%3A%2F%2F[^\s"'<>]*/gi, 'an address')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (address) => {
      try {
        return new URL(address).hostname;
      } catch {
        return 'an address';
      }
    })
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer …')
    .replace(/\baccess_token=[^\s&"']*/gi, 'access_token=…')
    .replace(/\?[^\s"']*/g, '');
  return cut.length > 400 ? `${cut.slice(0, 400)}…` : cut;
}

async function fetchedMedia(deps: Deps, context: ToolContext, account: Row, media: readonly ChannelMedia[]): Promise<{ media: ChannelMedia[]; missed: boolean }> {
  if (!media.some((m) => m.source !== undefined && m.contentBase64 === '')) return { media: [...media], missed: false };
  const provider = channelProviderFor(deps.providers, str(account['channel']), str(account['sub_account_id']));
  const key = await accountKey(dbOf(context), account);
  const out: ChannelMedia[] = [];
  let missed = false;
  for (const m of media) {
    if (m.source === undefined || m.contentBase64 !== '') {
      out.push(m);
      continue;
    }
    const read = provider?.media
      ? await provider.media({ account: str(account['external_id'] ?? ''), source: m.source, ...(key === null ? {} : { key }) }).then(
          (got) =>
            got === null || got.contentBase64 === ''
              ? { got: null, why: 'the provider gave no file.' }
              :
                /^\s*text\/html\b/i.test(got.contentType) && /^(image|video|audio)\//i.test(m.contentType)
                ? { got: null, why: `the network answered a web page for a file the message named ${m.contentType}.` }
                : { got, why: null },
          (error: unknown) => ({ got: null, why: unreadReason(error, key) }),
        )
      : { got: null, why: 'the Channel reads no files.' };
    if (read.got === null) {
      missed = true;
      console.warn(JSON.stringify({ message: 'conversations.events: a file on a message was not read', channel: str(account['channel']), channelAccountId: account.id, subAccountId: str(account['sub_account_id']), contentType: m.contentType, reason: read.why }));
    } else out.push({ ...namedByType(m, read.got.fileName, read.got.contentType), contentBase64: read.got.contentBase64, flagged: m.flagged });
  }
  return { media: out, missed };
}

async function keepHandle(context: ToolContext, account: Row, handle: string, contactId: string): Promise<void> {
  await dbOf(context).query(
    `INSERT INTO channel_handles (sub_account_id, account_id, channel_account_id, handle, contact_id, verified) VALUES ($1, $2, $3, $4, $5, true) ON CONFLICT DO NOTHING`,
    [context.tenant.subAccountId, context.tenant.accountId, account.id, handle, contactId],
  );
}

async function joinUserId(context: ToolContext, account: Row, userId: string, phone: string): Promise<void> {
  const known = await one<{ contact_id: string }>(
    dbOf(context),
    'SELECT contact_id FROM channel_handles WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4',
    [context.tenant.subAccountId, context.tenant.accountId, account.id, userId],
  );
  if (known) await keepHandle(context, account, phone, known.contact_id);
}

export const NUMBER_CHANGED = 'conversations.contact-number.changed';

const NAMED_BY_ID: ReadonlySet<string> = new Set(['facebook', 'instagram']);
export const NAME_WANTED = 'conversations.contact-name.wanted';

function fromOwnUser(error: unknown): null {
  if (error instanceof UsersOwnAddress) return null;
  throw error;
}

const kindOf = (event: ChannelEvent | undefined): string => (event === undefined ? 'unknown' : event.type === 'message' && event.comment ? 'comment' : event.type);

async function reportedOn(db: ClientBase, place: Place, account: Row, event: ChannelEvent): Promise<string[]> {
  if (event.type === 'status') {
    const sent =
      (await one<{ id: string }>(
        db,
        "SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND external_id = $4 AND ($5::text IS NULL OR $5 = ANY(to_addresses)) AND direction = 'outbound' AND deleted_at IS NULL",
        [place.subAccountId, place.accountId, account.id, event.providerId, event.to ?? null],
      )) ??
      (event.ref !== undefined && event.ref !== null && UUID.test(event.ref)
        ? await one<{ id: string }>(
            db,
            "SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND id = $4 AND external_id IS NULL AND ($5::text IS NULL OR $5 = ANY(to_addresses)) AND direction = 'outbound' AND deleted_at IS NULL",
            [place.subAccountId, place.accountId, account.id, event.ref, event.to ?? null],
          )
        : null);
    return sent ? [sent.id] : [];
  }
  if (event.type === 'reaction') {
    const on = await one<{ id: string }>(
      db,
      'SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND (external_id = $4 OR provider_id = $4) AND deleted_at IS NULL ORDER BY at LIMIT 1',
      [place.subAccountId, place.accountId, account.id, event.on],
    );
    return on ? [on.id] : [];
  }
  if (event.type === 'edit' || event.type === 'unsent') {
    const named = await one<{ id: string }>(
      db,
      'SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND external_id = $4 AND deleted_at IS NULL',
      [place.subAccountId, place.accountId, account.id, event.externalId],
    );
    return named ? [named.id] : [];
  }
  if (event.type === 'echo' && account['channel'] !== 'whatsapp') {
    const ours = await one<{ id: string }>(
      db,
      `SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND direction = 'outbound' AND kind = 'message'
          AND external_id IS NULL AND author_kind IS DISTINCT FROM 'business-app' AND deleted_at IS NULL AND status IN ('queued', 'sent')
          AND $4 = ANY (to_addresses) AND coalesce(send_body, body) = $5 AND created_at > now() - interval '15 minutes'
          AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.sub_account_id = $1 AND x.account_id = $2 AND x.channel_account_id = $3 AND x.external_id = $6)
        ORDER BY created_at, id LIMIT 1`,
      [place.subAccountId, place.accountId, account.id, event.to, event.body, event.externalId],
    );
    return ours ? [ours.id] : [];
  }
  if (event.type === 'read') {
    const sent = await rows<{ id: string }>(
      db,
      `SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND direction = 'outbound' AND deleted_at IS NULL
          AND status IN ('sent', 'delivered') AND $4 = ANY (to_addresses) AND at <= $5::timestamptz
          AND kind = 'message' AND social_comment IS NULL AND reply_kind IS DISTINCT FROM 'public' ORDER BY at DESC LIMIT 50`,
      [place.subAccountId, place.accountId, account.id, event.by, event.until],
    );
    return sent.map((m) => m.id);
  }
  return [];
}


async function whatsAppSender(context: ToolContext, account: Row, id: string): Promise<string> {
  if (!/^\+[1-9]\d{6,14}$/.test(id)) return id;
  const place = placeOf(context.tenant);
  const handle = await one<{ contact_id: string }>(
    dbOf(context),
    `SELECT h.contact_id FROM channel_handles h JOIN records r ON r.sub_account_id = h.sub_account_id AND r.account_id = h.account_id AND r.id = h.contact_id AND r.deleted_at IS NULL
      WHERE h.sub_account_id = $1 AND h.account_id = $2 AND h.channel_account_id = $3 AND h.handle = $4`,
    [place.subAccountId, place.accountId, account.id, id],
  );
  if (handle) return id;
  const forms = whatsAppNumbers(id);
  for (const form of forms) if ((await contactsWith(context, 'phone', form)).length > 0) return form;
  return forms[0] ?? id;
}

const EDITS_KEPT = 20;

async function edit(deps: Deps, context: ToolContext, account: Row, messageId: string, event: Extract<ChannelEvent, { type: 'edit' }>): Promise<boolean> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const row = await one<Row>(db, 'SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, messageId]);
  if (!row || (event.at && row['edited_at'] && new Date(row['edited_at'] as Date).getTime() > Date.parse(event.at))) return false;
  const changes: Record<string, unknown> = {};
  let body = event.body;
  if (event.media) {
    const { media, missed } = await fetchedMedia(deps, context, account, event.media);
    const ids = await editedFiles(deps, context, row, media);
    if (!sameValue(ids, row['attachment_ids'])) changes['attachment_ids'] = ids;
    if (missed) body = [body, UNREAD_FILE].filter(Boolean).join('\n');
  }
  if (event.share !== undefined && !sameValue(event.share, row['shared'])) changes['shared'] = event.share;
  const next = maskAppLinks(body);
  if (str(row['body'] ?? '') === next && Object.keys(changes).length === 0) return false;
  const when = event.at ?? new Date(context.now()).toISOString();
  const earlier = Array.isArray(row['edits']) ? (row['edits'] as unknown[]) : [];
  const edits = [...earlier, { body: str(row['body'] ?? ''), at: when }].slice(-EDITS_KEPT);
  await changeObject(context, db, place, MESSAGE, row, { ...changes, body: next, edits, edited_at: when });
  context.activity.event({
    type: 'conversations.message.edited',
    schemaVersion: 1,
    ...(row['contact_id'] ? { recordKind: 'contact', recordId: str(row['contact_id']) } : {}),
    data: { messageId, contactId: (row['contact_id'] as string | null) ?? null, channel: str(row['channel']) },
  });
  return true;
}

async function unsend(context: ToolContext, messageId: string, at: string | null): Promise<boolean> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const row = await one<Row>(db, 'SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, messageId]);
  if (!row || row['unsent_at'] !== null) return false;
  await changeObject(context, db, place, MESSAGE, row, { unsent_at: at ?? new Date(context.now()).toISOString() });
  context.activity.event({
    type: 'conversations.message.unsent',
    schemaVersion: 1,
    ...(row['contact_id'] ? { recordKind: 'contact', recordId: str(row['contact_id']) } : {}),
    data: { messageId, contactId: (row['contact_id'] as string | null) ?? null, channel: str(row['channel']) },
  });
  return true;
}

function wantName(context: ToolContext, account: Row, contactId: string): void {
  context.activity.event({ type: NAME_WANTED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, channelAccountId: account.id } });
}

async function react(context: ToolContext, messageId: string, by: 'contact' | 'business', emoji: string | null): Promise<boolean> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const row = await one<Row>(db, 'SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, messageId]);
  if (!row) return false;
  const now = Array.isArray(row['reactions']) ? (row['reactions'] as { by: string; emoji: string }[]) : [];
  const others = now.filter((r) => r.by !== by);
  const next = emoji === null ? others : [...others, { by, emoji: emoji.slice(0, 32) }];
  if (sameValue(next, now)) return false;
  await changeObject(context, db, place, MESSAGE, row, { reactions: next });
  context.activity.event({
    type: 'conversations.message.reacted',
    schemaVersion: 1,
    ...(row['contact_id'] ? { recordKind: 'contact', recordId: str(row['contact_id']) } : {}),
    data: { messageId, contactId: (row['contact_id'] as string | null) ?? null, by, emoji, channel: str(row['channel']) },
  });
  return true;
}

async function apply(deps: Deps, context: ToolContext, account: Row, event: ChannelEvent, reported: readonly string[]): Promise<{ applied: boolean; messageId: string | null }> {
  switch (event.type) {
    case 'message': {
      const text = account['channel'] === 'sms' && !event.comment;
      const screen = text ? await textScreen(context, { channelAccountId: account.id, from: event.from }) : { blocked: false, fromUser: null };
      if (screen.blocked) return { applied: false, messageId: null };
      if (screen.fromUser !== null) {
        await forwardedReply(context, { channelAccountId: account.id, from: event.from, body: event.body });
        return { applied: true, messageId: null };
      }
      const { media, missed } = await fetchedMedia(deps, context, account, event.media);
      const body = missed ? [event.body, UNREAD_FILE].filter((part) => part.trim() !== '').join('\n') : event.body;
      const userId = event.userId ?? null;
      if (userId !== null && event.from !== userId) await joinUserId(context, account, userId, event.from);
      const whatsapp = account['channel'] === 'whatsapp';
      const from = whatsapp && !event.comment ? await whatsAppSender(context, account, event.from) : event.from;
      const message = await addInbound(
        deps,
        context,
        {
          channelAccountId: account.id,
          from,
          body,
          externalId: event.externalId,
          ...(event.name === null ? {} : { name: event.name }),
          ...(event.at === null ? {} : { at: event.at }),
          ...(media.length ? { attachments: media.map((m) => ({ fileName: m.fileName, contentType: m.contentType, contentBase64: m.contentBase64 })) } : {}),
        },
        {
          ...(event.comment ? { comment: { postId: event.postId ?? event.externalId } } : event.postId !== null ? { inReplyTo: { kind: 'story', externalId: event.postId } } : {}),
          ...(event.lastName ? { lastName: event.lastName } : {}),
          ...(event.replyToMessage ? { inReplyTo: { kind: 'message', externalId: event.replyToMessage.externalId, quote: maskAppLinks(event.replyToMessage.quote ?? '') } } : {}),
          flagged: media.map((m) => m.flagged),
          ...(event.optOut === undefined ? {} : { optOut: event.optOut }),
          ...(event.share ? { shared: event.share } : {}),
        },
      ).catch(fromOwnUser);
      if (message === null) return { applied: false, messageId: null };
      if (userId !== null && message['contact_id']) await keepHandle(context, account, userId, str(message['contact_id']));
      if (whatsapp && from !== event.from && message['contact_id'] && message['direction'] === 'inbound') await keepHandle(context, account, event.from, str(message['contact_id']));
      if (whatsapp && event.changedTo && message['contact_id']) {
        const contactId = str(message['contact_id']);
        const place = placeOf(context.tenant);
        await dbOf(context).query(
          `INSERT INTO channel_handles AS h (sub_account_id, account_id, channel_account_id, handle, contact_id, verified, replaces) VALUES ($1, $2, $3, $4, $5, true, $6)
           ON CONFLICT (sub_account_id, account_id, channel_account_id, handle) DO UPDATE SET replaces = EXCLUDED.replaces, replaced_at = now() WHERE h.contact_id = EXCLUDED.contact_id`,
          [place.subAccountId, place.accountId, account.id, event.changedTo, contactId, from],
        );
        context.activity.event({ type: NUMBER_CHANGED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, channelAccountId: account.id } });
      }
      if (NAMED_BY_ID.has(str(account['channel'])) && !event.comment && event.name === null && message['direction'] === 'inbound') wantName(context, account, str(message['contact_id']));
      if (text && message['direction'] === 'inbound') {
        const contactId = str(message['contact_id']);
        const contact = await contactOf(context, contactId).catch(() => null);
        await forwardText(context, { channelAccountId: account.id, messageId: message.id, contactId, contactName: (contact ? contactDisplayName(contact) : '') || event.from, body: event.body });
      }
      return { applied: true, messageId: message.id };
    }
    case 'echo': {
      if (account['channel'] === 'whatsapp' && account['business_app'] !== true) return { applied: false, messageId: null };
      const ours = reported[0];
      if (ours !== undefined) {
        const place = placeOf(context.tenant);
        const claimed = await dbOf(context).query('UPDATE messages SET external_id = $4, provider_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND external_id IS NULL', [place.subAccountId, place.accountId, ours, event.externalId]);
        if ((claimed.rowCount ?? 0) > 0) return { applied: true, messageId: ours };
      }
      const { media, missed } = await fetchedMedia(deps, context, account, event.media);
      const message = await addInbound(
        deps,
        context,
        {
          channelAccountId: account.id,
          from: (account['address'] as string | null) ?? str(account['external_id'] ?? event.to),
          to: [account['channel'] === 'whatsapp' ? await whatsAppSender(context, account, event.to) : event.to],
          body: missed ? [event.body, UNREAD_SENT_FILE].filter((part) => part.trim() !== '').join('\n') : event.body,
          externalId: event.externalId,
          direction: 'outbound',
          ...(event.at === null ? {} : { at: event.at }),
          ...(media.length ? { attachments: media.map((m) => ({ fileName: m.fileName, contentType: m.contentType, contentBase64: m.contentBase64 })) } : {}),
        },
        { businessApp: true, flagged: media.map((m) => m.flagged), ...(event.share ? { shared: event.share } : {}) },
      );
      if (NAMED_BY_ID.has(str(account['channel'])) && message['contact_id']) wantName(context, account, str(message['contact_id']));
      return { applied: true, messageId: message.id };
    }
    case 'edit': {
      const on = reported[0];
      if (on === undefined) return { applied: false, messageId: null };
      return { applied: await edit(deps, context, account, on, event), messageId: on };
    }
    case 'unsent': {
      const on = reported[0];
      if (on === undefined) return { applied: false, messageId: null };
      return { applied: await unsend(context, on, event.at), messageId: on };
    }
    case 'reaction': {
      const on = reported[0];
      if (on === undefined) return { applied: false, messageId: null };
      return { applied: await react(context, on, event.own ? 'business' : 'contact', event.emoji), messageId: on };
    }
    case 'history': {
      if (account['channel'] !== 'whatsapp' || account['business_app'] !== true) return { applied: false, messageId: null };
      const own = (account['address'] as string | null) ?? str(account['external_id']);
      const party = await whatsAppSender(context, account, event.party);
      const message = await alone(context, 'past message the WhatsApp Business app handed over', () =>
        addInbound(
          deps,
          context,
          event.outbound
            ? { channelAccountId: account.id, from: own, to: [party], body: event.body, externalId: event.externalId, direction: 'outbound', ...(event.at === null ? {} : { at: event.at }) }
            : { channelAccountId: account.id, from: party, body: event.body, externalId: event.externalId, ...(event.name === null ? {} : { name: event.name }), ...(event.at === null ? {} : { at: event.at }) },
          { history: true, ...(event.outbound ? { businessApp: true } : {}) },
        ),
      );
      return { applied: message !== null, messageId: message?.id ?? null };
    }
    case 'contact': {
      if (account['channel'] !== 'whatsapp' || account['business_app'] !== true) return { applied: false, messageId: null };
      const [first, ...rest] = (event.name ?? '').trim().split(/\s+/).filter((part) => part !== '');
      const made = await alone(context, "contact from the WhatsApp Business app's contact book", async () => {
        const forms = whatsAppNumbers(event.phone);
        for (const form of forms) if ((await contactsWith(context, 'phone', form)).length > 0) return null;
        for (const form of forms) if (await usersOwn(context, form)) return null;
        const got = await callTool(context, 'contacts.upsert', { phone: forms[0] ?? event.phone, ...(first ? { firstName: first } : {}), ...(rest.length > 0 ? { lastName: rest.join(' ') } : {}), source: 'WhatsApp' });
        if (!got.ok) throw new ToolError(got.error);
        return got;
      });
      return { applied: made?.ok === true, messageId: null };
    }
    case 'status': {
      const sent = reported[0];
      if (sent === undefined) return { applied: false, messageId: null };
      if (event.ref === sent && event.to) {
        await dbOf(context).query(
          'UPDATE messages SET external_id = $3, provider_id = $3 WHERE sub_account_id = $1 AND id = $2 AND external_id IS NULL',
          [context.tenant.subAccountId, sent, event.providerId],
        );
      }
      const after = await reportStatus(context, {
        messageId: sent,
        status: event.status,
        ...(event.reason === null ? {} : { reason: event.reason }),
        ...(event.errorCode === null ? {} : { errorCode: event.errorCode }),
      });
      return { applied: true, messageId: after.id };
    }
    case 'read': {
      for (const id of reported) await reportStatus(context, { messageId: id, status: 'read' });
      return { applied: reported.length > 0, messageId: reported[0] ?? null };
    }
    case 'account': {
      const current = str(account['status']);
      const status = event.status ?? (current === 'healthy' || current === 'failing' || current === 'revoked' ? current : null);
      if (status === null) return { applied: false, messageId: null };
      const reason = event.status === null ? ((account['status_reason'] as string | null) ?? null) : event.reason;
      const result = await context.tools.call('channel-accounts.status.report', {
        channelAccountId: account.id,
        status,
        ...(status === 'healthy' || reason === null ? {} : { reason }),
        ...(event.quality === null ? {} : { quality: event.quality }),
        ...(event.standing === undefined ? {} : { standing: event.standing }),
      });
      return { applied: result.ok, messageId: null };
    }
    case 'template': {
      const result = await context.tools.call('whatsapp-templates.review.report', {
        channelAccountId: account.id,
        name: event.name,
        language: event.language,
        outcome: event.outcome,
        ...(event.reason === null ? {} : { reason: event.reason }),
        ...(event.category === null ? {} : { category: event.category }),
      });
      return { applied: result.ok, messageId: null };
    }
  }
}

export function eventsTool(deps: Deps): AnyTool {
  return recordTool({
    name: 'conversations.events.receive',
    title: "Receive a Channel provider's event",
    description:
      "Takes a Channel provider's signed webhook: Twilio for our numbers' texts and delivery reports, Meta for WhatsApp, Messenger and Instagram, Telegram and TikTok. Trusted only through its signature, checked with the provider's own method and the secret of the Channel account it names; each event applies once. Messages and comments join their conversations, delivery states and account changes are recorded, template reviews update their templates.",
    input: Input,
    output: Output,
    tables: ['messages', 'conversations', 'message_attachments', 'channel_handles', 'record_files', 'tickets', 'channel_accounts', 'whatsapp_templates'],
    actionClass: 'irreversible',
    principals: ['provider'],
    permission: { module: MODULE, action: 'edit' },
    ingress: {
      async verify(input, request): Promise<VerifiedEvent | null> {
        const event = namedEvent(input, request);
        if (event === null) return null;
        const channelProvider = event.provider === 'telnyx' ? 'twilio' : event.provider;
        const connection = (await deps.findConnection(channelProvider, event.ref)) ?? (await deps.findConnection(channelProvider, givenUpRef(event.ref)));
        if (connection === null) return null;
        const urls = event.provider === 'twilio' ? ((await deps.numbers?.urls(PATH)) ?? []) : [];
        if (!eventVerifies(event, connection.secrets, { urls, nowSeconds: Math.floor(deps.now() / 1000) })) return null;
        return { connectionId: connection.id, accountId: connection.accountId, subAccountId: connection.subAccountId, eventId: eventIdOf(event.provider, event.ref, event.body) };
      },
      replayed: (saved: Out): Out => ({ ...saved, applied: false }),
      afterRegionLoss: (input) => (bodyOf(input)?.provider === 'twilio' ? 'refetch' : 'keep'),
    },
    examples: [{ provider: 'telegram', connection: 'tg_acct_example', payload: '{"bot":"tg_acct_example","update_id":1}', signature: 'secret' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = bodyOf(input);
      const ref = found ? refOf(found.provider, found.body, input.connection) : null;
      if (!found || ref === null) return kept(context, { eventId: '', type: 'unknown', applied: false, messageId: null, channelAccountId: null });
      const eventId = eventIdOf(found.provider, ref, found.body);
      const events = channelEvents(found.provider, found.body);
      const account = await one<Row>(
        db,
        `SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND channel = ANY ($3::text[]) AND external_id = $4 AND deleted_at IS NULL
         ORDER BY (status <> 'disconnected') DESC, created_at DESC LIMIT 1`,
        [place.subAccountId, place.accountId, [...(CHANNELS_OF[found.provider] ?? [])], ref],
      );
      const out: Out = { eventId, type: kindOf(events[0]), applied: false, messageId: null, channelAccountId: account?.id ?? null };
      if (!account || account['status'] === 'disconnected') return kept(context, out);
      const reported: string[][] = [];
      for (const event of events) reported.push(await reportedOn(db, place, account, event));
      await takeMessages(db, place, reported.flat(), {
        busy: "This report's Contact is being merged; send it again.",
        lockContacts: events.some((e) => e.type === 'status' && optOutReported(String(account['channel']), e.errorCode)),
      });
      for (const [i, event] of events.entries()) {
        const result = found.provider === 'meta' && (event.type === 'message' || event.type === 'echo')
          ? ((await alone(context, `${event.type === 'echo' ? 'message the account sent' : 'message'} from ${str(account['channel'])}`, () => apply(deps, context, account, event, reported[i] ?? []), 'conversations_one_event')) ?? { applied: false, messageId: null })
          : await apply(deps, context, account, event, reported[i] ?? []);
        out.applied = out.applied || result.applied;
        out.messageId = out.messageId ?? result.messageId;
      }
      if (!context.activity.recorded) context.activity.keep();
      return out;
    },
  });
}

async function alone<T>(context: ToolContext, what: string, run: () => Promise<T>, savepoint = 'conversations_one_item'): Promise<T | null> {
  const db = dbOf(context);
  await db.query(`SAVEPOINT ${savepoint}`);
  try {
    const out = await run();
    await db.query(`RELEASE SAVEPOINT ${savepoint}`);
    return out;
  } catch (error) {
    await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    if (!(error instanceof ToolError && error.body.code === 'invalid_input') && !(error instanceof UsersOwnAddress)) throw error;
    context.report?.(new Error(`A ${what} was skipped: ${error.body.message}`));
    return null;
  }
}

const nameText = (value: string | null): string | null => {
  const t = (value ?? '').trim().slice(0, 200);
  return t === '' ? null : t;
};

function nameless(contact: { firstName: string | null; lastName: string | null }, ids: readonly string[]): boolean {
  const first = nameText(contact.firstName);
  return nameText(contact.lastName) === null && (first === null || ids.includes(first) || first.startsWith('@'));
}

function nameFrom(contact: { firstName: string | null; lastName: string | null }, ids: readonly string[], got: ChannelProfile | null): { firstName: string | null; lastName: string | null; purpose: string } | null {
  const first = nameText(contact.firstName);
  const username = got?.username !== undefined && USERNAME.test(got.username) ? `@${got.username}` : null;
  const replaceable = nameText(contact.lastName) === null && (first === null || ids.includes(first) || (username !== null && first === username));
  if (!replaceable) return null;
  if (got !== null && (nameText(got.firstName) !== null || nameText(got.lastName) !== null)) return { firstName: nameText(got.firstName), lastName: nameText(got.lastName), purpose: 'network-name' };
  if (username !== null) return first === username ? null : { firstName: username, lastName: null, purpose: 'network-username' };
  return first !== null && ids.includes(first) ? { firstName: null, lastName: null, purpose: 'network-id-unnamed' } : null;
}

const USERNAME = /^[A-Za-z0-9._]{1,30}$/;

const PICTURE_MAX_BYTES = 5 * 1024 * 1024;

const PICTURE_TYPES: readonly { contentType: string; extension: string; is: (bytes: Buffer) => boolean }[] = [
  { contentType: 'image/jpeg', extension: 'jpg', is: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { contentType: 'image/png', extension: 'png', is: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { contentType: 'image/gif', extension: 'gif', is: (b) => ['GIF87a', 'GIF89a'].includes(b.toString('latin1', 0, 6)) },
  { contentType: 'image/webp', extension: 'webp', is: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
];

interface Picture {
  fileName: string;
  contentType: string;
  contentBase64: string;
}

interface ProfileAsk {
  provider: ChannelProvider;
  account: string;
  person: string;
  key: string | null;
}

async function readPicture(deps: Deps, ask: ProfileAsk, url: string): Promise<Picture | null> {
  const asked = ask.provider.media?.({ account: ask.account, source: { url, fileName: 'picture' }, maxBytes: PICTURE_MAX_BYTES, ...(ask.key === null ? {} : { key: ask.key }) });
  const got = asked === undefined ? null : await asked.catch(() => null);
  if (got === null || !got.contentType.trim().toLowerCase().startsWith('image/')) return null;
  const bytes = Buffer.from(got.contentBase64, 'base64');
  if (bytes.length === 0 || bytes.length > PICTURE_MAX_BYTES) return null;
  const type = PICTURE_TYPES.find((t) => t.is(bytes));
  if (type === undefined) return null;
  const fileName = `profile-picture.${type.extension}`;
  if ((await deps.scan(bytes, fileName).catch(() => 'infected' as const)) === 'infected') return null;
  return { fileName, contentType: type.contentType, contentBase64: bytes.toString('base64') };
}

const NAME_RETRY_KEY = (contactId: string) => `contact-name:${contactId}`;
const NAME_RETRY_EVENT = 'conversations.contact-name.retry';
const NAME_RETRY_TOOL = 'conversations.contact-names.retry';
const NAME_RETRY_AFTER_MS = [10 * 60_000, 60 * 60_000, 6 * 3_600_000] as const;

const NamesOut = z.object({ named: z.boolean(), pictured: z.boolean(), skipped: z.string().nullable() });

async function fillName(deps: Deps, context: ToolContext, contactId: string, tries: number): Promise<z.input<typeof NamesOut>> {
  const nothing = (skipped: string) => kept(context, { named: false, pictured: false, skipped });
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const wrote = await rows<Row>(
    db,
    `SELECT a.*, h.handle AS person FROM channel_handles h
       JOIN channel_accounts a ON a.sub_account_id = h.sub_account_id AND a.account_id = h.account_id AND a.id = h.channel_account_id
      WHERE h.sub_account_id = $1 AND h.account_id = $2 AND h.contact_id = $3 AND a.channel = ANY ($4::text[]) AND a.status <> 'disconnected' AND a.deleted_at IS NULL
      ORDER BY a.created_at LIMIT 5`,
    [place.subAccountId, place.accountId, contactId, [...NAMED_BY_ID]],
  );
  if (wrote.length === 0) return nothing('The Contact wrote to no connected Messenger or Instagram account.');
  const contact = await contactLooksOf(context, contactId);
  if (contact === null) return nothing('The Contact is gone.');
  const ids = wrote.map((w) => str(w['person']));
  const wantName = nameless(contact, ids);
  const wantPicture = contact.photoFileId === null;
  if (!wantName && !wantPicture) return nothing('The Contact has a name and a photo.');
  const asks: ProfileAsk[] = [];
  for (const w of wrote) {
    const provider = channelProviderFor(deps.providers, str(w['channel']), str(w['sub_account_id']));
    if (provider?.profile) asks.push({ provider, account: str(w['external_id'] ?? ''), person: str(w['person']), key: await accountKey(db, w) });
  }
  if (asks.length === 0) return nothing('No provider here gives names.');
  const found = await context.outside(
    async (): Promise<{ name: ChannelProfile | null; picture: Picture | null; unanswered: boolean }> => {
      let name: ChannelProfile | null = null;
      let picture: Picture | null = null;
      let unanswered = false;
      for (const ask of asks) {
        if ((name !== null || !wantName) && (picture !== null || !wantPicture)) break;
        const got = await (ask.provider.profile?.({ account: ask.account, person: ask.person, ...(ask.key === null ? {} : { key: ask.key }) }) ?? Promise.resolve(null)).catch(() => {
          unanswered = true;
          return null;
        });
        if (got === null) continue;
        if (wantName && name === null) name = got;
        if (wantPicture && picture === null && got.pictureUrl !== null) picture = await readPicture(deps, ask, got.pictureUrl);
      }
      return { name, picture, unanswered };
    },
    { again: 'reads', limitSeconds: 120 },
  );
  const retry = tries < NAME_RETRY_AFTER_MS.length && found.unanswered && found.name === null;
  if (retry) {
    const now = deps.now();
    await scheduleEvent(dbOf(context), {
      key: NAME_RETRY_KEY(contactId),
      type: NAME_RETRY_EVENT,
      recordKind: 'contact',
      recordId: contactId,
      data: { contactId, tries: tries + 1 },
      at: new Date(now + (NAME_RETRY_AFTER_MS[tries] ?? 0)),
      now,
      tool: NAME_RETRY_TOOL,
    });
  }
  const name = wantName ? nameFrom(contact, ids, found.name) : null;
  if (name === null && found.picture === null) {
    return nothing(retry ? 'The network did not answer; it is asked again later.' : wantName ? 'The network gave no name or picture.' : 'The network gave no picture.');
  }
  let version = contact.version;
  let named = false;
  if (name !== null) {
    const after = await nameContact(context, { id: contactId, version, firstName: name.firstName, lastName: name.lastName }, name.purpose);
    if (after === null) return nothing('The Contact changed while the network was asked.');
    version = after;
    named = true;
  } else {
    const now = await contactLooksOf(context, contactId);
    if (now === null || now.version !== contact.version) return nothing('The Contact changed while the network was asked.');
  }
  const pictured = found.picture !== null && (await pictureContact(context, { id: contactId, version, ...found.picture }));
  return named || pictured ? { named, pictured, skipped: null } : nothing('The picture was filed on the Contact before.');
}

export function contactNamesTool(deps: Deps): AnyTool {
  return recordTool({
    name: 'conversations.contact-names.fill',
    title: 'Name a Contact and file their photo from the network',
    description:
      "The platform's own job: once a message is kept from or to someone Messenger or Instagram names by an id alone, asks the network for their name and picture with the Page's or Instagram account's own token. The Contact takes the network's name while it has none or is named by that id, else the person's @username, and never keeps the id as a name; the picture, read at once, is filed on the Contact as their photo while they have none. A Contact someone named is never renamed, and a photo someone set is never replaced. A network that refuses changes nothing more, and their next message asks again; one that does not answer is asked again later.",
    input: EventJobInput,
    output: NamesOut,
    tables: ['records', 'contacts', 'contact_values', 'record_state', 'custom_field_index', 'record_files', 'record_file_blobs'],
    actionClass: 'compensatable',
    undo: { none: "A name or photo the network gave is changed by editing the Contact; the picture's file is deleted from the Contact's files." },
    permission: { module: MODULE, action: 'edit' },
    principals: ['system'],
    onEvents: [NAME_WANTED],
    platformCalls: ['contacts.get', 'contacts.update', 'records.files.upload'],
    examples: [{ eventId: EXAMPLE_ID, type: NAME_WANTED, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordKind !== 'contact' || input.recordId === null) return kept(context, { named: false, pictured: false, skipped: 'The event names no Contact.' });
      return fillName(deps, context, input.recordId, 0);
    },
  });
}

export function contactNamesRetryTool(deps: Deps): AnyTool {
  return recordTool({
    name: NAME_RETRY_TOOL,
    title: "Ask the network again for a Contact's name",
    description:
      "For the platform's timers only: asks Messenger or Instagram again for the name and picture of a Contact it names by an id alone, after it did not answer, as conversations.contact-names.fill does.",
    input: DueEvent,
    output: NamesOut,
    tables: ['records', 'contacts', 'contact_values', 'record_state', 'custom_field_index', 'record_files', 'record_file_blobs'],
    actionClass: 'compensatable',
    undo: { none: "A name or photo the network gave is changed by editing the Contact; the picture's file is deleted from the Contact's files." },
    permission: { module: MODULE, action: 'edit' },
    principals: ['system'],
    platformCalls: ['contacts.get', 'contacts.update', 'records.files.upload'],
    examples: [{ eventId: EXAMPLE_ID, type: NAME_RETRY_EVENT, recordKind: 'contact', recordId: EXAMPLE_ID, data: { contactId: EXAMPLE_ID, tries: 1 }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const none = (skipped: string) => kept(context, { named: false, pictured: false, skipped });
      if (!(await takeDue(dbOf(context), input.eventId))) return none('No such ask is due.');
      const contactId = typeof input.data['contactId'] === 'string' && UUID.test(input.data['contactId']) ? input.data['contactId'] : null;
      const tries = typeof input.data['tries'] === 'number' && Number.isInteger(input.data['tries']) ? input.data['tries'] : NAME_RETRY_AFTER_MS.length;
      if (contactId === null) return none('The ask names no Contact.');
      return fillName(deps, context, contactId, Math.max(1, tries));
    },
  });
}

export function contactNumbersTool(): AnyTool {
  return recordTool({
    name: 'conversations.contact-numbers.change',
    title: "Move a Contact's phone to the WhatsApp number they changed to",
    description:
      "The platform's own job: when WhatsApp says the person changed their number, the Contact's phone, while it is still the number they changed from, becomes the new one, so replies go there. A phone someone changed since is left as it is.",
    input: EventJobInput,
    output: z.object({ changed: z.boolean(), skipped: z.string().nullable() }),
    tables: ['records', 'contacts', 'contact_values', 'record_state', 'custom_field_index'],
    actionClass: 'compensatable',
    undo: { none: "A phone WhatsApp's number change moved is changed back by editing the Contact." },
    permission: { module: MODULE, action: 'edit' },
    principals: ['system'],
    onEvents: [NUMBER_CHANGED],
    platformCalls: ['contacts.get', 'contacts.update'],
    examples: [{ eventId: EXAMPLE_ID, type: NUMBER_CHANGED, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const nothing = (skipped: string) => kept(context, { changed: false, skipped });
      if (input.recordKind !== 'contact' || input.recordId === null) return nothing('The event names no Contact.');
      const contactId = input.recordId;
      const place = placeOf(context.tenant);
      const changed = await one<{ handle: string; replaces: string }>(
        dbOf(context),
        `SELECT h.handle, h.replaces FROM channel_handles h
           JOIN channel_accounts a ON a.sub_account_id = h.sub_account_id AND a.account_id = h.account_id AND a.id = h.channel_account_id
          WHERE h.sub_account_id = $1 AND h.account_id = $2 AND h.contact_id = $3 AND a.channel = 'whatsapp' AND h.replaces IS NOT NULL
          ORDER BY coalesce(h.replaced_at, h.created_at) DESC LIMIT 1`,
        [place.subAccountId, place.accountId, contactId],
      );
      if (!changed) return nothing('WhatsApp named no number this Contact changed to.');
      const read = await callTool(context, 'contacts.get', { id: contactId });
      if (!read.ok) return nothing('The Contact is gone.');
      const contact = read.data as { version: number; phone?: string | null };
      const next = whatsAppNumbers(changed.handle)[0];
      if (next === undefined || contact.phone !== changed.replaces) return nothing("The Contact's phone is not the number they changed from.");
      if (contact.phone === next) return nothing('The Contact has the new number already.');
      const moved = await callTool(context, 'contacts.update', { id: contactId, version: contact.version, phone: next }, `whatsapp-number:${next}`);
      return moved.ok ? { changed: true, skipped: null } : nothing(`The Contact kept their phone: ${moved.error.message}`);
    },
  });
}
