// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DispatchPrepared, DispatchRef, DispatchSettlement, enqueueSend, type DispatchMessage } from '@mados/engine';
import { textCharge, textItem, walletNotSent } from '@mados/shared';
import { isE164 } from '@mados/shared/phone';
import { recordUsage, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { create, find, save } from '../store.ts';
import { EXAMPLE_ID, dbOf, platformTool } from '../util.ts';
import { phonesOf } from './people.ts';

export const TEXT_KIND = 'notification-text';
const MODULE = 'notifications';
const PURPOSE = 'informational:notification';

export interface TextData {
  notificationId: string;
  userId: string;
  to: string;
  from: string;
  account: string;
  body: string;
  status: 'queued' | 'sent' | 'failed' | 'blocked' | 'unknown';
  detail: string | null;
  providerId: string | null;
  reservationId: string | null;
  units?: number;
  ownAccount?: boolean;
}

export const TextOutcome = z.object({
  status: z.enum(['queued', 'off', 'no-phone', 'no-number', 'blocked']),
  detail: z.string().nullable(),
});
export type TextOutcome = z.infer<typeof TextOutcome>;

interface Sender {
  from: string;
  account: string;
  stop: string | null;
  ownAccount: boolean;
}

const SMS_ESTIMATE = 'phone.sms.estimate';

export const SENDING_NUMBER_READS = [SMS_ESTIMATE, 'channel-accounts.list'] as const;

const NO_NUMBER = "No number or sender name of this Sub-account texts this User's phone; buy or connect one that does.";

async function senderFor(context: ToolContext, to: string): Promise<Sender | null> {
  const picked = await context.tools.call(SMS_ESTIMATE, { body: '', to });
  if (picked.ok) {
    const from = (picked.data as { from?: { channelAccountId?: unknown; number?: unknown; ownAccount?: unknown } | null }).from;
    if (typeof from?.number !== 'string' || typeof from.channelAccountId !== 'string') return null;
    const sender = { from: from.number, account: isE164(from.number) ? from.number : `sender-name:${from.channelAccountId}`, ownAccount: from.ownAccount === true };
    const checked = await context.tools.call(SMS_ESTIMATE, { body: '', to, channelAccountId: from.channelAccountId });
    if (!checked.ok) return { ...sender, stop: checked.error.message };
    const verdict = checked.data as { stop?: { reason?: unknown } | null; refuse?: unknown };
    return { ...sender, stop: typeof verdict.stop?.reason === 'string' ? verdict.stop.reason : typeof verdict.refuse === 'string' ? verdict.refuse : null };
  }
  if (picked.error.code !== 'unknown_tool') return null;
  const accounts = await context.tools.call('channel-accounts.list', { channel: 'sms' });
  if (!accounts.ok) return null;
  type A = { id: string; address: string | null; status: string; abilities?: string[] };
  const healthy = ((accounts.data as { channelAccounts?: A[] }).channelAccounts ?? []).find((a) => a.status === 'healthy' && a.address !== null && isE164(a.address) && (a.abilities ?? ['sms']).includes('sms'));
  return healthy?.address ? { from: healthy.address, account: healthy.address, stop: null, ownAccount: false } : null;
}

const textOf = (title: string, body: string): string => [title.trim(), body.trim()].filter((part) => part !== '').join('\n');

export async function textUsers(
  context: ToolContext,
  sends: readonly { userId: string; notificationId: string; wants: boolean }[],
  title: string,
  body: string,
): Promise<Map<string, TextOutcome>> {
  const out = new Map<string, TextOutcome>();
  const wanted = sends.filter((s) => s.wants);
  for (const s of sends) if (!s.wants) out.set(s.userId, { status: 'off', detail: 'This User turned texts off for this kind of Notification.' });
  if (wanted.length === 0) return out;
  const phones = await phonesOf(dbOf(context), wanted.map((s) => s.userId));
  const withPhone = wanted.filter((s) => phones.has(s.userId));
  for (const s of wanted) if (!phones.has(s.userId)) out.set(s.userId, { status: 'no-phone', detail: 'This User has no phone in their profile to text.' });
  if (withPhone.length === 0) return out;
  const text = textOf(title, body);
  for (const s of withPhone) {
    const to = phones.get(s.userId) ?? '';
    const sender = await senderFor(context, to);
    if (sender === null) {
      out.set(s.userId, { status: 'no-number', detail: NO_NUMBER });
      continue;
    }
    const charge = textCharge(text, to, sender.from);
    const held = sender.stop === null && !sender.ownAccount ? await context.reserve(charge) : null;
    const refused = held?.status === 'refused';
    const data: TextData = {
      notificationId: s.notificationId,
      userId: s.userId,
      to,
      from: sender.from,
      account: sender.account,
      body: text,
      status: sender.stop !== null || refused ? 'blocked' : 'queued',
      detail: sender.stop ?? (refused ? walletNotSent(held.reason, null) : null),
      providerId: null,
      reservationId: held?.status === 'reserved' ? held.id : null,
      units: charge.units,
      ...(sender.ownAccount ? { ownAccount: true } : {}),
    };
    const made = await create(context, { kind: TEXT_KIND, data, userId: s.userId });
    if (data.status === 'queued') {
      await enqueueSend(dbOf(context), { id: made.id, module: MODULE, channel: 'sms', purpose: PURPOSE, reservationId: data.reservationId });
    }
    out.set(s.userId, { status: data.status === 'queued' ? 'queued' : 'blocked', detail: data.detail });
  }
  return out;
}

export function textDispatchTools(): AnyTool[] {
  const prepare = platformTool({
    name: `${MODULE}.dispatch.prepare`,
    title: "Prepare a Notification's text to go",
    description: "For the dispatcher only: a Notification's queued text to a User, as it leaves for the carrier. One no longer queued says so instead.",
    input: DispatchRef,
    output: DispatchPrepared,
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    principals: ['system'],
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const text = await find<TextData>(dbOf(context), TEXT_KIND, input.id);
      if (!text || text.deletedAt !== null) return { dispatch: { gone: { reason: 'The text is gone.' } } };
      if (text.data.status !== 'queued') return { dispatch: { gone: { reason: `The text is ${text.data.status}.` } } };
      const send: DispatchMessage = { channel: 'sms', to: text.data.to, body: text.data.body, from: text.data.from, account: text.data.account };
      const charge = text.data.ownAccount === true ? { none: "sent over the Sub-account's own carrier account" } : { item: textItem(text.data.to), units: text.data.units ?? textCharge(text.data.body, text.data.to, text.data.from).units };
      return { dispatch: { send, consent: { none: "a Notification's text to the Sub-account's own User, about their work" }, charge } };
    },
  });

  const settle = platformTool({
    name: `${MODULE}.dispatch.settle`,
    title: "Record what became of a Notification's text",
    description: "For the dispatcher only: what the carrier answered when a Notification's text was handed over (sent with its id, refused, failed, unknown or stopped), recorded on the text and charged to the Wallet once sent.",
    input: DispatchSettlement,
    output: z.object({ id: z.uuid(), status: z.string() }),
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'What a carrier answered stays what it answered.' },
    scope: 'sub-account',
    principals: ['system'],
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID, outcome: 'sent', providerId: 'SM0001' }],
    handler: async (input, context) => {
      const text = await find<TextData>(dbOf(context), TEXT_KIND, input.id, { lock: true });
      if (!text) return { id: input.id, status: 'gone' };
      const status: TextData['status'] =
        input.outcome === 'sent' ? 'sent' : input.outcome === 'unknown' ? 'unknown' : input.outcome === 'stopped' && input.status === 'blocked' ? 'blocked' : 'failed';
      const detail =
        input.outcome === 'sent'
          ? null
          : (input.reason ?? (input.outcome === 'unknown' ? 'We cannot tell whether it reached the carrier, so it is not sent again.' : 'Not sent: it could not be handed to the carrier.'));
      const saved = await save(context, text, { ...text.data, status, detail, providerId: input.providerId ?? text.data.providerId });
      const sent = input.outcome === 'sent';
      const reservationId = input.reservationId ?? text.data.reservationId ?? undefined;
      if (sent || (reservationId !== undefined && input.outcome !== 'unknown')) {
        recordUsage(context.activity, {
          key: `notifications:text:${text.id}`,
          item: textItem(text.data.to),
          quantity: sent ? (text.data.units ?? textCharge(text.data.body, text.data.to, text.data.from).units) : 0,
          ...(reservationId === undefined ? {} : { reservationId }),
          ...(input.providerId === undefined ? {} : { providerRef: input.providerId }),
          ...(text.data.ownAccount === true ? { ownAccount: true as const } : {}),
        });
      }
      if (saved === text) context.activity.keep();
      context.activity.event({ type: 'notifications.text.status', schemaVersion: 1, data: { textId: text.id, notificationId: text.data.notificationId, userId: text.data.userId, status } });
      return { id: text.id, status };
    },
  });

  return [prepare, settle];
}
