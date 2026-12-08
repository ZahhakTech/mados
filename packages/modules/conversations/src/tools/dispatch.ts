// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { DispatchPrepared, DispatchRef, DispatchSettlement, DispatchWait, WEBHOOK_CHANNEL, signDelivery, type DispatchMessage, type DispatchSender } from '@mados/engine';
import { STILL_DUE_TOOLS, isPrincipalKind, isWalletRefusal, stillDueStop, walletNotSent, walletStop, type StillDue } from '@mados/shared';
import { EXAMPLE_ID, dbOf, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { recordUsage, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { SMS_ESTIMATE, callTool, consentChannel, destinationFor } from '../calls.ts';
import { CHANNEL_ACCOUNT, MESSAGE, changeObject, loadObject, str, type Row } from '../objects.ts';
import type { MessageStatus } from '../schemas.ts';
import { forgetSendText, messageRow, sendTextOf, setStatus, takeMessage } from '../store.ts';
import { carrierBlockCode, carrierBlocked, COMMENT_GONE, FAILED_FEE_EXEMPT, FAILED_TEXT, mmsAsLink, PRECHECK_BILLED, rulesOf } from '../catalogue.ts';
import { CHANNELS_OF } from '../providers.ts';

const FILE_LINK = 'records.files.link';
import { TEXTING_HELD, walletItem } from './messages.ts';
import { APP_CHANNEL_PREFIX, SIGNING_SECRET_PURPOSE, accountKey, applyAccountReport } from './channels.ts';
import { BoundedInstant } from '@mados/shared/local-time';

const MODULE = 'conversations';

type SendAnswer = Extract<z.infer<typeof DispatchPrepared>['dispatch'], { send: unknown }>;
type DispatchConsent = NonNullable<SendAnswer['consent']>;
type DispatchCharge = NonNullable<SendAnswer['charge']>;

function consentOf(message: Row, to: string): DispatchConsent {
  const channel = str(message['channel']);
  const contactId = message['contact_id'] as string | null;
  return {
    channel: consentChannel(channel),
    purpose: (message['purpose'] as string | null) ?? 'informational:conversation',
    checks: [{ destination: destinationFor(channel, to), ...(contactId ? { contactId } : {}) }],
  };
}

const attachmentCount = (message: Row): number => ((message['attachment_ids'] as string[] | null) ?? []).length;

function chargeOf(sent: string, body: string, ownCarrier: boolean, attachments: number, to: string, sentBody: string, from: string | null): DispatchCharge {
  if (sent.startsWith(APP_CHANNEL_PREFIX) || sent === WEBHOOK_CHANNEL) return { none: "the Wallet charges no message on an App's Channel" };
  if (ownCarrier) return { none: "sent over the Sub-account's own carrier account" };
  return walletItem(sent, body, attachments, to, sentBody, from) ?? { none: `the Wallet charges no ${sent} message` };
}

async function senderOf(db: ClientBase, place: Place, id: string): Promise<DispatchSender | null> {
  const row = await one<{ principal_kind: string; principal_id: string; on_behalf_of: string | null }>(
    db,
    'SELECT principal_kind, principal_id, on_behalf_of FROM message_dispatches WHERE sub_account_id = $1 AND account_id = $2 AND message_id = $3',
    [place.subAccountId, place.accountId, id],
  );
  if (!row || !isPrincipalKind(row.principal_kind)) return null;
  return { kind: row.principal_kind, id: row.principal_id, ...(row.on_behalf_of === null ? {} : { onBehalfOf: row.on_behalf_of }), tool: 'conversations.send' };
}

async function filesOf(db: ClientBase, place: Place, ids: readonly string[]): Promise<NonNullable<DispatchMessage['media']>> {
  if (ids.length === 0) return [];
  const found = await rows<{ file_name: string; content_type: string; content: Buffer | null }>(
    db,
    'SELECT file_name, content_type, content FROM message_attachments WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND NOT blocked AND content IS NOT NULL',
    [place.subAccountId, place.accountId, ids],
  );
  return found.map((f) => ({ fileName: f.file_name, contentType: f.content_type, contentBase64: f.content?.toString('base64') ?? '' }));
}

async function fileLinks(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const filed = await rows<{ file_id: string | null }>(
    db,
    'SELECT file_id FROM message_attachments WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND NOT blocked AND file_id IS NOT NULL',
    [place.subAccountId, place.accountId, ids],
  );
  const out: string[] = [];
  for (const f of filed) {
    if (f.file_id === null) continue;
    const link = await callTool(context, FILE_LINK, { fileId: f.file_id });
    if (link.ok) out.push((link.data as { url: string }).url);
  }
  return out;
}

async function toApp(db: ClientBase, place: Place, channel: string, message: Row, send: DispatchMessage, now: () => number): Promise<DispatchMessage | null> {
  const provider = await one<{ webhook_url: string; signing_secret_id: string | null }>(
    db,
    'SELECT webhook_url, signing_secret_id FROM channel_providers WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
    [place.subAccountId, place.accountId, channel.slice(APP_CHANNEL_PREFIX.length)],
  );
  if (!provider) return null;
  const secret = provider.signing_secret_id === null ? null : await secrets.get(db, provider.signing_secret_id, SIGNING_SECRET_PURPOSE);
  if (secret === null) return null;
  const body = JSON.stringify({
    type: 'message.outbound',
    messageId: message.id,
    conversationId: message['conversation_id'] ?? null,
    channel,
    channelAccountId: message['channel_account_id'] ?? null,
    to: send.to,
    body: send.body,
    ...(send.media === undefined ? {} : { media: send.media }),
  });
  return { channel: WEBHOOK_CHANNEL, to: provider.webhook_url, body, headers: { 'content-type': 'application/json', ...signDelivery(secret, String(message.id), Math.floor(now() / 1000), body) } };
}

async function ownAccount(db: ClientBase, place: Place, id: string): Promise<boolean> {
  const row = await one<{ own_account: boolean }>(db, 'SELECT own_account FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
  return row?.own_account === true;
}

async function signInTakenBack(context: ToolContext, db: ClientBase, place: Place, channelAccountId: string, now: number): Promise<void> {
  const account = await loadObject(db, place, CHANNEL_ACCOUNT, channelAccountId, true);
  if (!account || account['deleted_at'] !== null || account['status'] === 'disconnected') return;
  await applyAccountReport(context, now, account, { status: 'revoked', reason: 'its sign-in was taken back' });
}

async function wroteFrom(db: ClientBase, place: Place, contactId: string, channelAccountId: string, address: string | undefined): Promise<boolean> {
  if (address === undefined || address === '') return false;
  const found = await one<{ found: boolean }>(
    db,
    `SELECT EXISTS (SELECT 1 FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND channel_account_id = $4 AND direction = 'inbound' AND from_address = $5 AND deleted_at IS NULL)
         OR EXISTS (SELECT 1 FROM channel_handles WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND channel_account_id = $4 AND handle = $5) AS found`,
    [place.subAccountId, place.accountId, contactId, channelAccountId, address],
  );
  return found?.found === true;
}

async function mergeEcho(context: ToolContext, db: ClientBase, place: Place, message: Row, providerId: string): Promise<void> {
  if (!message['channel_account_id']) return;
  const holder = await one<Row>(
    db,
    `SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND external_id = $4 AND id <> $5 AND direction = 'outbound' AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, message['channel_account_id'], providerId, message.id],
  );
  if (!holder) return;
  if (holder['author_kind'] === 'business-app') await changeObject(context, db, place, MESSAGE, holder, { deleted_at: new Date(context.now()).toISOString(), external_id: null, provider_id: null });
  else await db.query('UPDATE messages SET external_id = NULL, provider_id = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, holder.id]);
}

export function dispatchTools(now: () => number = Date.now): AnyTool[] {
  const prepare = recordTool({
    name: `${MODULE}.dispatch.prepare`,
    title: 'Prepare a queued message to go',
    description:
      'For the dispatcher only: a queued message as it leaves for its provider. Consent is checked again now; a message no longer going (cancelled, already settled) or one the check stops says so instead.',
    input: DispatchRef,
    output: DispatchPrepared,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'send' },
    principals: ['system'],
    platformCalls: [FILE_LINK, SMS_ESTIMATE, ...STILL_DUE_TOOLS],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const message = await messageRow(db, place, input.id);
      if (!message || message['deleted_at'] !== null || message['direction'] !== 'outbound') return { dispatch: { gone: { reason: 'The message is gone.' } } };
      const status = str(message['status']);
      if (status !== 'queued' && status !== 'scheduled') return { dispatch: { gone: { reason: `The message is ${status}.` } } };
      const channel = str(message['channel']);
      const to = ((message['to_addresses'] as string[] | null) ?? [])[0];
      if (to === undefined) return { dispatch: { stop: { status: 'failed', reason: 'Not sent: the message names no one to send it to.' } } };
      let account: Row | null = null;
      if (message['channel_account_id']) {
        account = (await one<Row>(db, 'SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          message['channel_account_id'],
        ])) ?? null;
        if (!account || account['deleted_at'] !== null) return { dispatch: { stop: { status: 'failed', reason: 'Not sent: its Channel account was removed before it went.' } } };
        if (account['status'] === 'disconnected' || account['status'] === 'revoked') {
          return { dispatch: { stop: { status: 'failed', reason: `Not sent: ${str(account['name'])} is ${str(account['status'])}; reconnect it and send again.` } } };
        }
      }
      const notDue = await stillDueStop(message['still_due'] as StillDue | null, (tool, ask) => callTool(context, tool, ask));
      if (notDue !== null) return { dispatch: { stop: { status: 'cancelled', reason: notDue } } };
      if (account !== null && str(account['channel']) === 'sms' && (channel === 'sms' || channel === 'mms')) {
        const mms = walletItem(channel, '', ((message['attachment_ids'] as string[] | null) ?? []).length, to)?.item.startsWith('mms.out') === true;
        const judged = await callTool(context, SMS_ESTIMATE, { body: '', channelAccountId: account.id, to, ...(mms ? { mms } : {}) });
        const said = judged.ok ? (judged.data as { stop?: { reason?: unknown } | null; refuse?: unknown }) : null;
        if (typeof said?.stop?.reason === 'string') return { dispatch: { stop: { status: 'blocked', reason: said.stop.reason, code: TEXTING_HELD } } };
        if (typeof said?.refuse === 'string' && account['own_account'] !== true) return { dispatch: { stop: { status: 'failed', reason: said.refuse } } };
      }

      const template = message['template_id'] ? await one<{ name: string; language: string }>(db, 'SELECT name, language FROM whatsapp_templates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, message['template_id']]) : null;
      const media = await filesOf(db, place, (message['attachment_ids'] as string[] | null) ?? []);
      const optional = (key: string, value: unknown) => (value === null || value === undefined || (Array.isArray(value) && value.length === 0) ? {} : { [key]: value });
      const comment = message['reply_kind'] === 'public' || message['reply_kind'] === 'private' ? ((message['in_reply_to'] as { externalId?: string } | null)?.externalId ?? null) : null;
      const answered = message['reply_kind'] === 'public' ? comment : null;
      const key = account === null ? null : await accountKey(db, account);
      const asLink = (channel === 'mms' || channel === 'sms') && media.length > 0 && mmsAsLink(to);
      const links = asLink ? await fileLinks(context, db, place, (message['attachment_ids'] as string[] | null) ?? []) : [];
      if (asLink && links.length === 0) return { dispatch: { stop: { status: 'failed', reason: 'Not sent: the file could not be linked for a phone whose carrier takes no MMS.' } } };
      const text = sendTextOf(message);
      const send: DispatchMessage = {
        channel: asLink ? 'sms' : channel,
        to: answered ?? to,
        body: asLink ? [text.body.trim(), ...links].filter((part) => part !== '').join('\n') : text.body,
        ...optional('from', account?.['address'] ?? message['from_address']),
        ...optional('account', account?.['external_id'] ?? account?.id),
        ...optional('subject', message['subject']),
        ...optional('html', text.html),
        ...optional('cc', message['cc']),
        ...optional('bcc', message['bcc']),
        ...optional('replyTo', message['reply_to']),
        ...optional('media', asLink ? [] : media),
        ...(template ? { template: { name: template.name, language: template.language, variables: (message['variables'] as Record<string, string> | null) ?? {} } } : {}),
        ...optional('tag', message['provider_tag']),
        ...optional('reply', message['reply_kind']),
        ...(comment === null ? {} : { answers: { providerId: comment } }),
        ...(key === null ? {} : { headers: { authorization: `Bearer ${key}` } }),
      };
      const sender = status === 'scheduled' ? await senderOf(db, place, message.id) : null;
      const out = channel.startsWith(APP_CHANNEL_PREFIX) ? await toApp(db, place, channel, message, send, now) : send;
      if (out === null) return { dispatch: { stop: { status: 'failed', reason: "Not sent: the App's Channel was removed before it went." } } };
      const gate = { consent: consentOf(message, to), charge: chargeOf(channel, text.body, account !== null && (await ownAccount(db, place, account.id)), attachmentCount(message), to, send.body ?? '', typeof send.from === 'string' ? send.from : null) };
      return { dispatch: sender === null ? { send: out, ...gate } : { send: out, sender, ...gate } };
    },
  });

  const settle = recordTool({
    name: `${MODULE}.dispatch.settle`,
    title: 'Record what became of a queued message',
    description:
      "For the dispatcher only: what the provider answered when the message was handed over, recorded on the message: sent (with the provider's id, delivery not yet confirmed), refused, failed, unknown, or stopped as it left (blocked by consent, or failed). A Channel account whose sign-in the provider refused as taken back (revoked) stops sending and waits to be connected again, with a Needs attention item. Email's dispatcher settlement reports here for a conversation's email.",
    input: DispatchSettlement,
    output: z.object({ id: z.uuid(), status: z.string() }),
    tables: ['messages', 'message_dispatches', 'channel_accounts', 'channel_handles'],
    actionClass: 'irreversible',
    undo: { none: 'What a provider answered stays what it answered.' },
    permission: { module: MODULE, action: 'send' },
    principals: ['system'],
    examples: [{ id: EXAMPLE_ID, outcome: 'sent', providerId: 'SM0001' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const block = input.outcome === 'refused' ? carrierBlockCode(input.code) : null;
      const message = await takeMessage(db, place, input.id, { lockContacts: block !== null, busy: "This message's Contact is being merged; what its provider answered is recorded on its next try." });
      if (!message || message['direction'] !== 'outbound') return { id: input.id, status: 'gone' };
      const current = str(message['status']) as MessageStatus;
      const pending = current === 'queued' || current === 'scheduled';
      let status: MessageStatus = current;
      let detail: string | null = (message['status_detail'] as string | null) ?? null;
      let reason: string | null = null;
      const walletStopped = input.outcome === 'stopped' && input.status === 'blocked' && isWalletRefusal(input.code);
      switch (input.outcome) {
        case 'sent':
          if (pending || current === 'cancelled') {
            status = 'sent';
            detail = 'Sent; delivery is not yet confirmed by the provider.';
          }
          break;
        case 'refused':
          if (pending && message['channel_account_id'] && (input.code === '401' || input.code === '403' || input.code === '20003') && await ownAccount(db, place, str(message['channel_account_id']))) {
            context.activity.event({ type: 'provider.credentials-refused', schemaVersion: 1, recordKind: 'channel-account', recordId: str(message['channel_account_id']), data: {} });
          }
          status = 'failed';
          detail =
            block !== null
              ? carrierBlocked(block)
              : input.code === COMMENT_GONE && message['reply_kind'] !== null && message['reply_kind'] !== undefined
                ? `Comment deleted: the network no longer has the comment this replies to${input.reason ? ` (${input.reason})` : ''}.`
                : `The provider refused it${input.reason ? `: ${input.reason}` : ''}${input.code ? ` (error ${input.code})` : ''}.`;
          break;
        case 'failed':
          status = 'failed';
          detail = input.reason ?? 'Not sent: it could not be handed to the provider.';
          break;
        case 'unknown':
          if (pending && CHANNELS_OF['meta']?.includes(str(message['channel'])) === true) {
            status = 'sent';
            detail = `${rulesOf(str(message['channel']))?.name ?? 'The network'} did not confirm it in time; it most likely went. It is not sent again: send it again yourself if it did not arrive.`;
          } else detail = input.reason ?? 'We cannot tell whether it reached the provider, so it is not sent again.';
          break;
        case 'stopped':
          status = input.status === 'blocked' || input.status === 'cancelled' ? input.status : 'failed';
          detail = input.reason ?? null;
          if (walletStopped && input.code !== undefined) {
            detail = walletNotSent(input.code);
            reason = walletStop(input.code);
          } else if (status === 'blocked' && input.code !== undefined) {
            reason = input.code === TEXTING_HELD ? TEXTING_HELD : 'consent';
          }
          break;
      }
      if (input.providerId !== undefined && message['external_id'] !== input.providerId) {
        await mergeEcho(context, db, place, message, input.providerId);
        await db.query('UPDATE messages SET external_id = $4, provider_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, message.id, input.providerId]);
      }
      const ownWhatsApp = message['channel'] === 'whatsapp' && input.outcome === 'sent' && input.recipient !== undefined && message['contact_id'] && message['channel_account_id']
        ? await wroteFrom(db, place, str(message['contact_id']), str(message['channel_account_id']), ((message['to_addresses'] as string[] | null) ?? [])[0])
        : false;
      if (input.outcome === 'sent' && input.recipient !== undefined && (message['reply_kind'] === 'private' || ownWhatsApp) && message['channel_account_id'] && message['contact_id']) {
        await db.query(
          `INSERT INTO channel_handles (sub_account_id, account_id, channel_account_id, handle, contact_id, verified) VALUES ($1, $2, $3, $4, $5, true) ON CONFLICT DO NOTHING`,
          [place.subAccountId, place.accountId, message['channel_account_id'], input.recipient, message['contact_id']],
        );
      }
      if (input.outcome === 'sent' && message['channel_account_id']) {
        await db.query('UPDATE channel_accounts SET waiting_reason = NULL, waiting_until = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND waiting_until IS NOT NULL', [
          place.subAccountId,
          place.accountId,
          message['channel_account_id'],
        ]);
      }
      const to = ((message['to_addresses'] as string[] | null) ?? [])[0];
      if (block !== null && to !== undefined && walletItem(str(message['channel'])) !== null) {
        await callTool(context, 'consent.dispatch.block', {
          destination: { phone: to },
          ...(message['contact_id'] ? { contactId: str(message['contact_id']) } : {}),
          note: `The carrier refused a text with error ${block}: the person replied STOP and must text START to get texts again.`,
        });
      }
      if (input.outcome === 'refused' && input.code === 'revoked' && message['channel_account_id']) await signInTakenBack(context, db, place, str(message['channel_account_id']), now());
      const after = await setStatus(context, db, place, message, status, detail, undefined, reason);
      await db.query(
        `UPDATE message_dispatches SET state = $4, outcome = $5, settled_at = coalesce(settled_at, now())
          WHERE sub_account_id = $1 AND account_id = $2 AND message_id = $3`,
        [
          place.subAccountId,
          place.accountId,
          message.id,
          input.outcome === 'sent' ? 'sent' : input.outcome === 'refused' ? 'refused' : input.outcome === 'unknown' ? 'uncertain' : input.outcome === 'stopped' && status === 'blocked' ? 'blocked' : 'cancelled',
          input.outcome,
        ],
      );
      if (str(message['channel']) !== 'live-chat' && !walletStopped && reason !== TEXTING_HELD) await forgetSendText(db, place, [message.id]);
      const wallet = input.charge ?? walletItem(str(message['channel']), sendTextOf(message).body, attachmentCount(message), ((message['to_addresses'] as string[] | null) ?? [])[0], undefined, typeof message['from_address'] === 'string' ? message['from_address'] : null);
      const sent = input.outcome === 'sent';
      if (wallet && (sent || (input.reservationId !== undefined && input.outcome !== 'unknown'))) {
        const own = sent && message['channel_account_id'] ? await ownAccount(db, place, str(message['channel_account_id'])) : false;
        recordUsage(context.activity, {
          key: sent ? `conversations:send:${message.id}` : `conversations:unsent:${input.reservationId}`,
          item: wallet.item,
          quantity: sent ? wallet.units : 0,
          ...(input.reservationId === undefined ? {} : { reservationId: input.reservationId }),
          ...(input.providerId === undefined ? {} : { providerRef: input.providerId }),
          ...(own ? { ownAccount: true as const } : {}),
        });
      }
      const code = input.code ?? '';
      if (input.outcome === 'refused' && pending && (message['channel'] === 'sms' || message['channel'] === 'mms') && PRECHECK_BILLED.has(code) && !FAILED_FEE_EXEMPT.has(code)) {
        if (!(message['channel_account_id'] && (await ownAccount(db, place, str(message['channel_account_id']))))) recordUsage(context.activity, { key: `conversations:refused:${message.id}`, item: FAILED_TEXT, quantity: 1 });
      }
      context.activity.event({
        type: 'conversations.message.status',
        schemaVersion: 1,
        ...(message['contact_id'] ? { recordKind: 'contact', recordId: str(message['contact_id']) } : {}),
        data: { messageId: message.id, status: str(after['status']), errorCode: input.code ?? null, contactId: (message['contact_id'] as string | null) ?? null, channel: str(message['channel']), reason: detail },
      });
      return { id: message.id, status: str(after['status']) };
    },
  });

  const wait = recordTool({
    name: `${MODULE}.dispatch.wait`,
    title: "Note a network's rate limit on a queued message",
    description:
      "For the dispatcher only: the network turned the message away for now under its rate limit for the Channel account it goes from, and it goes again after retryAfterSeconds. The message and its Channel account's page say it is waiting for the network; the account's other messages and every other account keep going.",
    input: DispatchWait,
    output: z.object({ id: z.uuid(), waitingUntil: BoundedInstant }),
    tables: ['messages', 'channel_accounts'],
    actionClass: 'irreversible',
    undo: { none: "A network's rate limit is the network's; it lifts by itself." },
    permission: { module: MODULE, action: 'send' },
    principals: ['system'],
    examples: [{ id: EXAMPLE_ID, retryAfterSeconds: 60 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const message = await messageRow(db, place, input.id);
      const until = new Date(now() + input.retryAfterSeconds * 1000).toISOString();
      if (!message || message['direction'] !== 'outbound' || !message['channel_account_id']) return { id: input.id, waitingUntil: until };
      const network = rulesOf(str(message['channel']))?.name ?? str(message['channel']);
      const reason = `Waiting for ${network}'s rate limit on this account; queued messages go once the limit lifts.`;
      await db.query(
        'UPDATE channel_accounts SET waiting_reason = $4, waiting_until = greatest(coalesce(waiting_until, $5::timestamptz), $5::timestamptz) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, message['channel_account_id'], reason, until],
      );
      await db.query("UPDATE messages SET status_detail = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'queued'", [place.subAccountId, place.accountId, message.id, reason]);
      context.activity.event({ type: 'channel-accounts.waiting', schemaVersion: 1, data: { channelAccountId: str(message['channel_account_id']), messageId: message.id, until, reason } });
      return { id: message.id, waitingUntil: until };
    },
  });

  const take = recordTool({
    name: `${MODULE}.messages.take`,
    title: "Take an email's conversation message before the email",
    description:
      "For Email only, inside its provider's events: takes the conversation message an email reports to (its Contact, its conversation, then the message, in the order a merge of the Contact takes them) before Email locks the email, so the report that follows takes nothing more. Answers whether there is such a message; it changes nothing.",
    input: z.object({ id: z.uuid() }),
    output: z.object({ id: z.uuid(), found: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'edit' },
    principals: ['provider'],
    nestedIn: ['email.events.receive'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const message = await takeMessage(dbOf(context), placeOf(context.tenant), input.id, { busy: "This email's Contact is being merged; what its provider said is recorded on its next try." });
      return { id: input.id, found: message !== null };
    },
  });

  const dispatchTake: typeof take = {
    ...take,
    name: `${MODULE}.dispatch.take`,
    title: "Take an email's conversation message before its settle",
    description:
      "For the dispatcher only, inside Email's settle: takes the conversation message the email's settle reports to (its Contact, its conversation, then the message) before Email locks the email, as conversations.messages.take does for its provider's events. Answers whether there is such a message; it changes nothing.",
    principals: ['system'],
    nestedIn: ['email.dispatch.settle'],
  };

  return [prepare, settle, wait, take, dispatchTake];
}
