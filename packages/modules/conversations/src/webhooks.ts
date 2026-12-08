// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { UNREAD_FILE } from '@mados/shared';
import { signatureMatches, twilioSignatureMatches } from '@mados/tools';
import * as z from 'zod';
import { TelnyxTextEvent } from './telnyx-event.ts';
import { WHATSAPP_ERRORS, templateRejection } from '@mados/shared/whatsapp';

export type SignatureMethod =
  | { kind: 'twilio'; authToken: string; url: string; params: Readonly<Record<string, string>>; signature: string }
  | { kind: 'hmac-sha256-body'; secret: string; body: string; signature: string }
  | { kind: 'shared-token'; secret: string; signature: string }
  | { kind: 'mados'; secret: string; body: string; signature: string; nowSeconds: number; toleranceSeconds?: number };

function same(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y) && a.length === b.length;
}

export function twilioSignature(authToken: string, url: string, params: Readonly<Record<string, string>>): string {
  const data = url + Object.keys(params).sort().map((key) => `${key}${params[key] ?? ''}`).join('');
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function bodySignature(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

export function signAppWebhook(secret: string, body: string, nowSeconds: number): string {
  return `t=${nowSeconds},v1=${createHmac('sha256', secret).update(`${nowSeconds}.${body}`, 'utf8').digest('hex')}`;
}

export function verifyWebhook(method: SignatureMethod): boolean {
  try {
    switch (method.kind) {
      case 'twilio':
        return same(twilioSignature(method.authToken, method.url, method.params), method.signature);
      case 'hmac-sha256-body':
        return same(bodySignature(method.secret, method.body), method.signature);
      case 'shared-token':
        return method.secret.length > 0 && same(method.secret, method.signature);
      case 'mados': {
        const parts = Object.fromEntries(method.signature.split(',').map((part) => part.split('=', 2) as [string, string]));
        const t = Number(parts['t']);
        if (!Number.isInteger(t) || Math.abs(method.nowSeconds - t) > (method.toleranceSeconds ?? 300)) return false;
        return same(signAppWebhook(method.secret, method.body, t), method.signature);
      }
    }
  } catch {
    return false;
  }
}

export interface NamedEvent {
  provider: string;
  ref: string;
  payload: string;
  body: Record<string, unknown>;
  signature: string;
  timestamp?: number;
}

export interface EventInput {
  provider?: string | undefined;
  connection?: string | undefined;
  payload?: string | undefined;
  signature?: string | undefined;
  [key: string]: unknown;
}

const SIGNATURE_HEADERS: readonly (readonly [string, string])[] = [
  ['x-twilio-signature', 'twilio'],
  ['x-hub-signature-256', 'meta'],
  ['x-telegram-bot-api-secret-token', 'telegram'],
  ['tiktok-signature', 'tiktok'],
];

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function providerOfBody(body: Record<string, unknown>): string | null {
  if (body['carrier'] === 'telnyx') return 'telnyx';
  if ('MessageSid' in body || 'AccountSid' in body) return 'twilio';
  if ('object' in body && Array.isArray(body['entry'])) return 'meta';
  if ('user_openid' in body) return 'tiktok';
  if ('bot' in body || 'update_id' in body) return 'telegram';
  return null;
}

export function refOf(provider: string, body: Record<string, unknown>, connection?: string | null): string | null {
  switch (provider) {
    case 'telnyx':
      return text(body['number']);
    case 'twilio':
      return text('MessageStatus' in body ? body['From'] : body['To']);
    case 'meta': {
      const ids = new Set((body['entry'] as unknown[]).map((entry) => text(record(entry)?.['id'])));
      const [only] = ids;
      return ids.size === 1 && only !== undefined ? only : null;
    }
    case 'telegram':
      return text(body['bot']) ?? connection ?? null;
    case 'tiktok':
      return text(body['user_openid']);
    default:
      return null;
  }
}

function parseBody(payload: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(payload) as unknown);
  } catch {
    return null;
  }
}

export function namedEvent(input: EventInput, request: { body: string | null; headers: Readonly<Record<string, string>> }): NamedEvent | null {
  let provider: string | null;
  let payload: string | null;
  let signature: string | null;
  let ref: string | null = null;
  if (typeof input.provider === 'string' && typeof input.payload === 'string') {
    provider = input.provider;
    payload = input.payload;
    signature = typeof input.signature === 'string' ? input.signature : provider === 'telegram' ? request.headers['x-telegram-bot-api-secret-token'] ?? null : null;
    ref = typeof input.connection === 'string' ? input.connection : null;
  } else {
    const found = SIGNATURE_HEADERS.find(([header]) => typeof request.headers[header] === 'string');
    provider = found?.[1] ?? null;
    signature = found ? (request.headers[found[0]] ?? null) : null;
    payload = request.body;
  }
  if (provider === null || payload === null || signature === null || signature === '') return null;
  const body = parseBody(payload);
  if (body === null || providerOfBody(body) !== provider) return null;
  const named = refOf(provider, body, ref);
  if (named === null || (ref !== null && ref !== named)) return null;
  const event: NamedEvent = { provider, ref: named, payload, body, signature };
  if (provider === 'tiktok') {
    const parts = Object.fromEntries(signature.split(',').map((part) => part.split('=', 2) as [string, string]));
    const t = Number(parts['t']);
    if (!Number.isInteger(t)) return null;
    event.timestamp = t;
    event.signature = parts['s'] ?? '';
  }
  return event;
}

const PROVIDER_ID = /^[A-Za-z0-9_-]{2,64}$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const PLACE = /^[\p{L}\p{N} .,'()-]{0,64}$/u;

const INBOUND_FIELDS: Readonly<Record<string, RegExp>> = {
  MessageSid: PROVIDER_ID,
  AccountSid: PROVIDER_ID,
  From: E164,
  To: E164,
  Body: /^[\s\S]*$/,
  NumMedia: /^(?:\d|10)$/,
};
const SENT_FROM = /^(?:\+[1-9]\d{6,14}|sender-name:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const STATUS_FIELDS: Readonly<Record<string, RegExp>> = {
  MessageSid: PROVIDER_ID,
  AccountSid: PROVIDER_ID,
  From: SENT_FROM,
  MessageStatus: /^(?:accepted|scheduled|canceled|queued|sending|sent|failed|delivered|undelivered|receiving|received|read|partially_delivered)$/,
};
const REQUIRED = { inbound: Object.keys(INBOUND_FIELDS), status: Object.keys(STATUS_FIELDS) };
const OPTIONAL_FIELDS: Readonly<Record<string, RegExp>> = {
  To: E164,
  ApiVersion: /^\d{4}-\d{2}-\d{2}$/,
  SmsSid: PROVIDER_ID,
  SmsMessageSid: PROVIDER_ID,
  MessagingServiceSid: PROVIDER_ID,
  SmsStatus: /^[a-z_]{1,24}$/,
  NumSegments: /^\d{1,3}$/,
  ErrorCode: /^\d{1,6}$/,
  FromCity: PLACE,
  FromState: PLACE,
  FromZip: PLACE,
  FromCountry: PLACE,
  ToCity: PLACE,
  ToState: PLACE,
  ToZip: PLACE,
  ToCountry: PLACE,
  OptOutType: /^(?:STOP|START|HELP)$/,
};
const MEDIA_FIELD = /^Media(ContentType|Url|Flagged)(\d+)$/;
const MEDIA_FORMS: Readonly<Record<string, RegExp>> = { ContentType: /^[\w.+-]{1,64}\/[\w.+-]{1,128}$/, Url: /^(?:https:\/\/|data:)\S+$/, Flagged: /^(?:true|false)$/ };

function twilioProblem(params: Readonly<Record<string, string>>): string | null {
  const kind = 'MessageStatus' in params ? 'status' : 'inbound';
  const fields = kind === 'status' ? STATUS_FIELDS : INBOUND_FIELDS;
  const missing = REQUIRED[kind].find((name) => !(name in params));
  if (missing !== undefined) return `a ${kind === 'status' ? 'delivery report' : 'text'} without ${missing}`;
  const media = kind === 'inbound' ? Number(params['NumMedia']) : 0;
  for (let i = 0; i < media; i++) {
    if (!(`MediaContentType${i}` in params) || !(`MediaUrl${i}` in params)) return `media ${i} without its type or URL`;
  }
  for (const [name, value] of Object.entries(params)) {
    const form = fields[name] ?? OPTIONAL_FIELDS[name];
    if (form) {
      if (!form.test(value)) return `${name} is not in its form`;
      continue;
    }
    const m = MEDIA_FIELD.exec(name);
    if (!m || Number(m[2]) >= media || !(MEDIA_FORMS[m[1] ?? '']?.test(value) ?? false)) return `${name} is not a parameter the carrier sends`;
  }
  return null;
}

export const TwilioMessage = z.record(z.string(), z.string()).superRefine((params, ctx) => {
  const problem = twilioProblem(params);
  if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
});

export function eventVerifies(event: NamedEvent, secrets: readonly string[], options: { urls: readonly string[]; nowSeconds: number }): boolean {
  try {
    switch (event.provider) {
      case 'twilio':
        return twilioSignatureMatches(event.body, event.signature, secrets, { urls: options.urls, schema: TwilioMessage }) !== null;
      case 'telnyx':
        if (!TelnyxTextEvent.safeParse(event.body).success) return false;
        return secrets.some((secret) => verifyWebhook({ kind: 'mados', secret, body: event.payload, signature: event.signature, nowSeconds: options.nowSeconds }));
      case 'meta':
        return event.signature.startsWith('sha256=') && signatureMatches(event.payload, event.signature.slice('sha256='.length), secrets);
      case 'tiktok':
        return event.timestamp !== undefined && Math.abs(options.nowSeconds - event.timestamp) <= 300 && signatureMatches(`${event.timestamp}.${event.payload}`, event.signature, secrets);
      case 'telegram':
        return secrets.some((secret) => secret !== '' && same(secret, event.signature));
      default:
        return false;
    }
  } catch {
    return false;
  }
}

export function eventIdOf(provider: string, ref: string, body: Record<string, unknown>): string {
  if (provider === 'telnyx') return `telnyx:${createHash('sha256').update(`${ref}\u0000${String(body['eventId'])}`).digest('hex')}`;
  return `${provider}:${createHash('sha256').update(`${ref}\u0000${stable(body)}`).digest('hex')}`;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const obj = record(value);
  if (obj) return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${stable(obj[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

export interface ChannelMedia {
  fileName: string;
  contentType: string;
  contentBase64: string;
  flagged: boolean;
  source?: { id?: string; url?: string; fileName?: string; contentType?: string };
}

export interface ChannelShare {
  kind: 'post' | 'reel' | 'story' | 'story-reply' | 'story-mention' | 'link' | 'location';
  title: string | null;
  url: string | null;
  mediaId?: string;
}

export type ChannelEvent =
  | {
      type: 'message';
      channel: string | null;
      from: string;
      name: string | null;
      body: string;
      externalId: string;
      at: string | null;
      media: ChannelMedia[];
      postId: string | null;
      comment: boolean;
      userId?: string | null;
      optOut?: 'STOP' | 'START';
      lastName?: string;
      replyToMessage?: { externalId: string; quote?: string };
      share?: ChannelShare | null;
      changedTo?: string | null;
    }
  | { type: 'edit'; channel: string | null; by: string | null; externalId: string; body: string; at: string | null; media?: ChannelMedia[]; share?: ChannelShare | null }
  | { type: 'unsent'; channel: string | null; by: string | null; externalId: string; at: string | null }
  | { type: 'echo'; channel: string | null; to: string; body: string; externalId: string; at: string | null; media: ChannelMedia[]; share?: ChannelShare | null }
  | { type: 'reaction'; channel: string | null; by: string; on: string; emoji: string | null; own: boolean }
  | { type: 'status'; to?: string; channel: string | null; providerId: string; status: 'sent' | 'delivered' | 'read' | 'failed' | 'undelivered'; reason: string | null; errorCode: string | null; ref?: string | null }
  | { type: 'read'; channel: string | null; by: string; until: string }
  | {
      type: 'account';
      channel: string | null;
      status: 'healthy' | 'failing' | 'revoked' | null;
      reason: string | null;
      quality: { rating: 'high' | 'medium' | 'low'; messagingLimit: number | null } | null;
      standing?: { nameStatus?: 'approved' | 'declined' | 'pending-review'; nameRejection?: string | null; businessVerification?: 'verified' | 'pending' | 'not-verified' | 'rejected' | 'expired' | 'revoked' | 'ineligible' | 'failed' };
    }
  | { type: 'template'; channel: string | null; name: string; language: string; outcome: 'approved' | 'rejected' | 'paused' | 'category-changed'; reason: string | null; category: 'utility' | 'marketing' | 'authentication' | null }
  | { type: 'history'; channel: string | null; party: string; name: string | null; outbound: boolean; body: string; externalId: string; at: string | null }
  | { type: 'contact'; channel: string | null; phone: string; name: string | null };

const META_CHANNEL: Readonly<Record<string, string>> = { whatsapp_business_account: 'whatsapp', page: 'facebook', instagram: 'instagram' };

const iso = (seconds: unknown): string | null => {
  const n = typeof seconds === 'string' ? Number(seconds) : typeof seconds === 'number' ? seconds : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n > 1e12 ? n : n * 1000).toISOString();
};

function deliveryState(status: string): 'sent' | 'delivered' | 'read' | 'failed' | 'undelivered' | null {
  if (status === 'sent' || status === 'delivered' || status === 'read' || status === 'failed' || status === 'undelivered') return status;
  return null;
}

function rating(value: unknown): 'high' | 'medium' | 'low' | null {
  const v = typeof value === 'string' ? value.toLowerCase() : '';
  if (v === 'high' || v === 'green') return 'high';
  if (v === 'medium' || v === 'yellow') return 'medium';
  if (v === 'low' || v === 'red') return 'low';
  return null;
}

function category(value: unknown): 'utility' | 'marketing' | 'authentication' | null {
  const v = typeof value === 'string' ? value.toLowerCase() : '';
  return v === 'utility' || v === 'marketing' || v === 'authentication' ? v : null;
}

export function verificationOf(value: unknown): 'verified' | 'pending' | 'not-verified' | 'rejected' | 'expired' | 'revoked' | 'ineligible' | 'failed' | null {
  const v = typeof value === 'string' ? value.toLowerCase() : '';
  if (v === 'verified') return 'verified';
  if (v === 'pending' || v === 'pending_need_more_info' || v === 'pending_submission') return 'pending';
  if (v === 'not_verified' || v === 'unverified') return 'not-verified';
  if (v === 'rejected' || v === 'expired' || v === 'revoked' || v === 'ineligible' || v === 'failed') return v;
  return null;
}

function messagingLimit(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const tier = typeof value === 'string' ? /^TIER_(\d+)(K)?$/i.exec(value) : null;
  return tier ? Number(tier[1]) * (tier[2] ? 1000 : 1) : null;
}

const MEDIA_TYPES: Readonly<Record<string, string>> = { image: 'image/jpeg', video: 'video/mp4', audio: 'audio/mpeg', file: 'application/octet-stream', sticker: 'image/webp', document: 'application/octet-stream' };

function extensionOf(contentType: string): string {
  return /\/([a-z0-9.+-]{1,10})/i.exec(contentType)?.[1]?.replace(/^x-/, '') ?? 'bin';
}

const cannotShow = (label: string, what?: string | null): string => `${label} sent something that can't be shown here yet${what ? ` (${what})` : ''}; open ${label} to see it.`;

function clip(value: string | null): string | null {
  const t = (value ?? '').trim();
  return t === '' ? null : t.slice(0, 1000);
}

function https(value: unknown): string | null {
  const t = text(value);
  if (t === null) return null;
  try {
    const url = new URL(t);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function mapLink(latitude: unknown, longitude: unknown): string | null {
  const lat = Number(typeof latitude === 'string' || typeof latitude === 'number' ? latitude : Number.NaN);
  const long = Number(typeof longitude === 'string' || typeof longitude === 'number' ? longitude : Number.NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(long) || Math.abs(lat) > 90 || Math.abs(long) > 180) return null;
  return `https://www.google.com/maps?q=${lat},${long}`;
}

function telegramEvents(update: Record<string, unknown>): ChannelEvent[] {
  const membership = record(update['my_chat_member']);
  if (text(update['bot']) && membership && !('chat' in membership)) {
    const status = record(membership['new_chat_member'])?.['status'];
    if (status === 'kicked' || status === 'left') return [{ type: 'account', channel: 'telegram', status: 'revoked', reason: text(update['reason']) ?? 'The bot was removed.', quality: null }];
  }
  const edited = record(update['edited_message']);
  const message = edited ?? record(update['message']);
  if (!message) return [];
  const chat = record(message['chat']);
  const sender = record(message['from']);
  const from = text(sender?.['id']);
  const id = text(message['message_id']);
  if (chat?.['type'] !== 'private' || !from || text(chat['id']) !== from || !id) return [];
  const externalId = `${from}:${id}`;
  const media: ChannelMedia[] = [];
  const photos = message['photo'];
  const photo: unknown = Array.isArray(photos) ? photos.at(-1) : null;
  for (const [kind, item, fallback] of [
    ['photo', photo, 'image/jpeg'], ['voice', message['voice'], 'audio/ogg'], ['video', message['video'], 'video/mp4'],
    ['video_note', message['video_note'], 'video/mp4'], ['document', message['document'], 'application/octet-stream'], ['audio', message['audio'], 'audio/mpeg'],
  ] as const) {
    const file = record(item);
    const fileId = text(file?.['file_id']);
    if (!fileId) continue;
    const contentType = text(file?.['mime_type']) ?? fallback;
    const fileName = text(file?.['file_name']) ?? `${kind}-${id}.${extensionOf(contentType)}`;
    media.push({ fileName, contentType, contentBase64: '', flagged: false, source: { id: fileId, fileName, contentType } });
    break;
  }
  const location = record(message['location']);
  const sticker = record(message['sticker']);
  const share = location ? { kind: 'location' as const, title: null, url: mapLink(location['latitude'], location['longitude']) } : null;
  const body = text(message['text']) ?? text(message['caption']) ?? (sticker ? ['Sticker', text(sticker['emoji'])].filter(Boolean).join(' ') : location ? 'Location' : media.length ? '' : cannotShow('Telegram'));
  if (edited) return [{ type: 'edit', channel: 'telegram', by: from, externalId, body, media, share, at: iso(message['edit_date']) }];
  const username = text(sender?.['username']);
  const name = text(sender?.['first_name']) ?? (username ? `@${username}` : null);
  const lastName = text(sender?.['last_name'])?.slice(0, 200);
  const replied = record(message['reply_to_message']);
  const replyId = text(replied?.['message_id']);
  const quote = clip(text(record(message['quote'])?.['text']) ?? text(replied?.['text']) ?? text(replied?.['caption']));
  return [{ type: 'message', channel: 'telegram', from, name: name?.slice(0, 200) ?? null, ...(lastName ? { lastName } : {}), externalId, body, media, share, postId: null, comment: false, at: iso(message['date']),
    ...(replyId ? { replyToMessage: { externalId: `${from}:${replyId}`, ...(quote ? { quote } : {}) } } : {}),
  }];
}

const WHATSAPP_UNSHOWN: Readonly<Record<string, string>> = { edit: 'an edited message', poll: 'a poll', event: 'an event', unknown: '' };

function whatsAppContent(m: Record<string, unknown>, id: string): { body: string; media: ChannelMedia[]; share: ChannelShare | null } {
  const type = text(m['type']) ?? 'text';
  const plain = text(record(m['text'])?.['body']);
  const none = { media: [], share: null };
  switch (type) {
    case 'text':
      return { body: plain ?? '', ...none };
    case 'image':
    case 'video':
    case 'audio':
    case 'document':
    case 'sticker': {
      const file = record(m[type]);
      const mediaId = text(file?.['id']);
      const contentType = text(file?.['mime_type'])?.split(';')[0]?.trim() ?? MEDIA_TYPES[type] ?? 'application/octet-stream';
      const base = type === 'audio' && file?.['voice'] === true ? 'voice-message' : type;
      const fileName = text(file?.['filename']) ?? `${base}-${mediaId ?? id}.${extensionOf(contentType)}`;
      const media: ChannelMedia[] = mediaId ? [{ fileName, contentType, contentBase64: '', flagged: false, source: { id: mediaId, fileName, contentType } }] : [];
      return { body: text(file?.['caption']) ?? (media.length === 0 ? cannotShow('WhatsApp') : ''), media, share: null };
    }
    case 'location': {
      const l = record(m['location']);
      const where = [text(l?.['name']), text(l?.['address'])].filter((part) => part !== null).join(', ');
      return { body: where === '' ? 'Location' : `Location: ${where}`, media: [], share: { kind: 'location', title: null, url: mapLink(l?.['latitude'], l?.['longitude']) ?? https(l?.['url']) } };
    }
    case 'contacts': {
      const cards = (Array.isArray(m['contacts']) ? m['contacts'] : []).map(record).map((c) => {
        const name = text(record(c?.['name'])?.['formatted_name']) ?? '';
        const phones = (Array.isArray(c?.['phones']) ? c['phones'] : []).map((p) => text(record(p)?.['phone'])).filter((p) => p !== null);
        return [name, ...phones].filter((part) => part !== '').join(' ');
      });
      return { body: `Shared contact: ${cards.join('; ')}`, ...none };
    }
    case 'interactive': {
      const i = record(m['interactive']);
      const reply = record(i?.['button_reply']) ?? record(i?.['list_reply']);
      return { body: text(reply?.['title']) ?? text(record(i?.['nfm_reply'])?.['body']) ?? cannotShow('WhatsApp'), ...none };
    }
    case 'button':
      return { body: text(record(m['button'])?.['text']) ?? text(record(m['button'])?.['payload']) ?? cannotShow('WhatsApp'), ...none };
    case 'order': {
      const order = record(m['order']);
      const items = (Array.isArray(order?.['product_items']) ? order['product_items'] : []).map(record).flatMap((item) => {
        const product = text(item?.['product_retailer_id']);
        if (product === null) return [];
        const price = text(item?.['item_price']);
        const currency = text(item?.['currency']);
        return [`${text(item?.['quantity']) ?? '1'} × ${product}${price === null ? '' : ` at ${price}${currency === null ? '' : ` ${currency}`}`}`];
      });
      const note = text(order?.['text']);
      return { body: [`Order: ${items.length === 0 ? 'no items named' : items.join(', ')}`, note].filter((part) => part !== null).join('\n'), ...none };
    }
    case 'system': {
      const system = record(m['system']);
      return { body: text(system?.['body']) ?? cannotShow('WhatsApp', 'a notice from WhatsApp'), ...none };
    }
    case 'unsupported': {
      const kind = text(record(m['unsupported'])?.['type']);
      return { body: cannotShow('WhatsApp', kind === null ? null : (WHATSAPP_UNSHOWN[kind] ?? kind)), ...none };
    }
    default:
      return { body: plain ?? cannotShow('WhatsApp'), ...none };
  }
}

function changedNumber(m: Record<string, unknown>): string | null {
  const system = record(m['system']);
  if (text(m['type']) !== 'system' || text(system?.['type']) !== 'user_changed_number') return null;
  const id = text(system?.['wa_id']) ?? text(system?.['new_wa_id']);
  return id !== null && /^[1-9]\d{6,14}$/.test(id) ? `+${id}` : null;
}

function whatsAppReaction(m: Record<string, unknown>): { on: string; emoji: string | null } | null {
  if (text(m['type']) !== 'reaction') return null;
  const reaction = record(m['reaction']);
  const on = text(reaction?.['message_id']);
  return on === null ? null : { on, emoji: text(reaction?.['emoji']) };
}

function accountUpdate(value: Record<string, unknown>): { status: 'failing' | 'revoked'; reason: string } | null {
  const event = (text(value['event']) ?? '').toUpperCase();
  if (event === 'PARTNER_REMOVED' || event === 'PARTNER_APP_UNINSTALLED' || event === 'ACCOUNT_DELETED') return { status: 'revoked', reason: 'The business removed our access to its WhatsApp account in WhatsApp Manager.' };
  if (event === 'DISABLED_UPDATE') {
    const state = text(record(value['ban_info'])?.['waba_ban_state']) ?? '';
    return { status: 'failing', reason: state === 'SCHEDULE_FOR_DISABLE' ? 'WhatsApp scheduled this business account to be disabled; see WhatsApp Manager.' : 'WhatsApp disabled this business account; see WhatsApp Manager.' };
  }
  if (event === 'ACCOUNT_RESTRICTION' || event === 'ACCOUNT_VIOLATION') return { status: 'failing', reason: 'WhatsApp restricted this business account for a policy violation; see WhatsApp Manager.' };
  return null;
}

const SHARED: Readonly<Record<string, ChannelShare['kind']>> = { share: 'post', ig_post: 'post', post: 'post', ig_reel: 'reel', reel: 'reel', story_mention: 'story-mention', story: 'story', ig_story: 'story' };
const SHARED_FILE: Readonly<Record<ChannelShare['kind'], string>> = { post: 'image', reel: 'video', story: 'image', 'story-reply': 'image', 'story-mention': 'image', link: 'file', location: 'file' };

function sharedOnce(first: ChannelShare | null, next: ChannelShare): ChannelShare {
  if (first === null) return next;
  return first.kind === next.kind ? { ...next, ...first, title: first.title ?? next.title } : first;
}

function metaContent(message: Record<string, unknown>, label: string): { body: string; media: ChannelMedia[]; share: ChannelShare | null } {
  const words: string[] = [];
  const said = text(message['text']);
  if (said !== null) words.push(said);
  const media: ChannelMedia[] = [];
  const fetched = new Set<string>();
  let share: ChannelShare | null = null;
  let unshown = message['is_unsupported'] === true;
  const file = (url: string, kind: string): void => {
    if (fetched.has(url)) return;
    fetched.add(url);
    const contentType = MEDIA_TYPES[kind] ?? 'application/octet-stream';
    media.push({ fileName: `${kind}-${media.length + 1}.${extensionOf(contentType)}`, contentType, contentBase64: '', flagged: false, source: { url } });
  };
  for (const a of (Array.isArray(message['attachments']) ? message['attachments'] : []).map(record)) {
    if (!a) continue;
    const type = text(a['type']) ?? '';
    const payload = record(a['payload']) ?? {};
    const url = https(payload['url']);
    const shared = SHARED[type];
    if (shared !== undefined) {
      const mediaId = text(payload['reel_video_id']) ?? text(payload['ig_post_media_id']) ?? text(payload['post_id']) ?? text(payload['id']);
      share = sharedOnce(share, { kind: shared, title: clip(text(payload['title'])), url: null, ...(mediaId === null ? {} : { mediaId }) });
      if (url !== null) file(url, SHARED_FILE[shared]);
      continue;
    }
    switch (type) {
      case 'image':
      case 'video':
      case 'audio':
      case 'file':
      case 'sticker':
        if (url !== null) file(url, type === 'sticker' ? 'image' : type);
        else unshown = true;
        break;
      case 'fallback':
        share ??= { kind: 'link', title: clip(text(payload['title']) ?? text(a['title'])), url };
        break;
      case 'location': {
        const at = record(payload['coordinates']);
        share ??= { kind: 'location', title: clip(text(a['title']) ?? text(payload['title'])), url: mapLink(at?.['lat'], at?.['long']) };
        break;
      }
      case 'template': {
        const elements = Array.isArray(payload['elements']) ? payload['elements'].map(record) : [];
        const parts = [text(payload['text']), ...elements.flatMap((e) => [text(e?.['title']), text(e?.['subtitle'])])].filter((part) => part !== null);
        if (parts.length > 0) words.push(parts.join('\n'));
        else unshown = true;
        break;
      }
      case 'ephemeral':
        words.push(`${label} doesn't hand disappearing photos and videos to other apps; open ${label} to see it.`);
        break;
      default:
        if (url !== null) file(url, 'file');
        else unshown = true;
    }
  }
  const story = record(record(message['reply_to'])?.['story']);
  if (story) {
    share ??= { kind: 'story-reply', title: null, url: null };
    const url = https(story['url']);
    if (url !== null) file(url, 'image');
  }
  if (unshown || (words.length === 0 && media.length === 0 && share === null)) words.push(cannotShow(label));
  return { body: words.join('\n'), media, share };
}

const REACTION_EMOJI: Readonly<Record<string, string>> = { love: '❤️', like: '👍', dislike: '👎', smile: '😆', wow: '😮', sad: '😢', angry: '😠' };

const NETWORK_LABEL: Readonly<Record<string, string>> = { facebook: 'Messenger', instagram: 'Instagram', whatsapp: 'WhatsApp' };

const HISTORY_FILE = '(A file sent on the WhatsApp Business app; open it there.)';

const digitsOf = (value: string | null): string | null => {
  const d = (value ?? '').replace(/\D/g, '');
  return d === '' ? null : d;
};

const waNumber = (id: string): string => (/^[1-9]\d{6,14}$/.test(id) ? `+${id}` : id);

function metaEvents(body: Record<string, unknown>): ChannelEvent[] {
  const channel = META_CHANNEL[String(body['object'])] ?? null;
  const out: ChannelEvent[] = [];
  for (const entryValue of body['entry'] as unknown[]) {
    const entry = record(entryValue);
    if (!entry) continue;
    const own = text(entry['id']);
    for (const changeValue of Array.isArray(entry['changes']) ? entry['changes'] : []) {
      const change = record(changeValue);
      const value = record(change?.['value']);
      if (!change || !value) continue;
      const field = String(change['field']);
      if (field === 'messages') {
        const contacts = Array.isArray(value['contacts']) ? value['contacts'].map(record) : [];
        for (const m of Array.isArray(value['messages']) ? value['messages'].map(record) : []) {
          const from = text(m?.['from']);
          const userId = text(m?.['from_user_id']);
          const id = text(m?.['id']);
          if (!m || (!from && !userId) || !id) continue;
          const reaction = whatsAppReaction(m);
          if (reaction !== null) {
            out.push({ type: 'reaction', channel, by: from !== null ? waNumber(from) : (userId ?? ''), on: reaction.on, emoji: reaction.emoji, own: false });
            continue;
          }
          const content = whatsAppContent(m, id);
          const profile = record(contacts.find((c) => (from !== null && c?.['wa_id'] === from) || (userId !== null && c?.['user_id'] === userId))?.['profile']);
          out.push({
            type: 'message',
            channel,
            from: from !== null ? waNumber(from) : (userId ?? ''),
            name: text(profile?.['name']) ?? text(profile?.['username']),
            body: content.body,
            externalId: id,
            at: iso(m['timestamp']),
            media: content.media,
            postId: null,
            comment: false,
            ...(userId === null ? {} : { userId }),
            share: content.share,
            ...(changedNumber(m) === null ? {} : { changedTo: changedNumber(m) }),
          });
        }
        for (const s of Array.isArray(value['statuses']) ? value['statuses'].map(record) : []) {
          const id = text(s?.['id']);
          const state = deliveryState(String(s?.['status']));
          if (!s || !id || !state) continue;
          const error = record(Array.isArray(s['errors']) ? s['errors'][0] : null);
          const details = text(record(error?.['error_data'])?.['details']);
          out.push({ type: 'status', channel, providerId: id, status: state, reason: details ?? text(error?.['title']) ?? text(error?.['message']), errorCode: text(error?.['code']), ref: text(s['biz_opaque_callback_data']) });
        }
      } else if (field === 'smb_message_echoes') {
        for (const m of Array.isArray(value['message_echoes']) ? value['message_echoes'].map(record) : []) {
          const to = text(m?.['to']);
          const id = text(m?.['id']);
          if (!m || !to || !id) continue;
          const reaction = whatsAppReaction(m);
          if (reaction !== null) {
            out.push({ type: 'reaction', channel, by: waNumber(to), on: reaction.on, emoji: reaction.emoji, own: true });
            continue;
          }
          const content = whatsAppContent(m, id);
          out.push({ type: 'echo', channel, to: waNumber(to), body: content.body, externalId: id, at: iso(m['timestamp']), media: content.media, share: content.share });
        }
      } else if (field === 'history') {
        const own = digitsOf(text(record(value['metadata'])?.['display_phone_number']));
        for (const chunk of Array.isArray(value['history']) ? value['history'].map(record) : []) {
          for (const thread of Array.isArray(chunk?.['threads']) ? chunk['threads'].map(record) : []) {
            const context = record(thread?.['context']);
            const person = [text(thread?.['id']), text(context?.['wa_id'])].find((id): id is string => id !== null && /^\d{7,15}$/.test(id));
            if (person === undefined) continue;
            for (const m of Array.isArray(thread?.['messages']) ? thread['messages'].map(record) : []) {
              const id = text(m?.['id']);
              if (!m || !id) continue;
              const sender = digitsOf(text(m['from']));
              const outbound = own !== null ? sender === own : sender !== null && sender !== person;
              const type = text(m['type']) ?? 'text';
              if (whatsAppReaction(m) !== null) continue;
              const content = type === 'media_placeholder' ? { body: HISTORY_FILE, media: [] } : whatsAppContent(m, id);
              const body = content.body !== '' ? content.body : content.media.length > 0 ? HISTORY_FILE : '';
              if (body === '') continue;
              out.push({ type: 'history', channel, party: waNumber(person), name: text(context?.['username']), outbound, body, externalId: id, at: iso(m['timestamp']) });
            }
          }
        }
      } else if (field === 'smb_app_state_sync') {
        for (const item of Array.isArray(value['state_sync']) ? value['state_sync'].map(record) : []) {
          const contact = record(item?.['contact']);
          const phone = text(contact?.['phone_number']);
          if (!item || item['type'] !== 'contact' || item['action'] !== 'add' || !phone || !/^\+?\d{7,15}$/.test(phone)) continue;
          out.push({ type: 'contact', channel, phone: waNumber(phone), name: text(contact?.['full_name']) ?? text(contact?.['first_name']) });
        }
      } else if (field === 'feed' || field === 'comments') {
        if (field === 'feed' && value['item'] !== 'comment') continue;
        const verb = field === 'feed' ? (text(value['verb']) ?? 'add') : 'add';
        const changed = text(value['comment_id']) ?? text(value['id']);
        const author = text(record(value['from'])?.['id']);
        if (changed !== null && (verb === 'edited' || verb === 'edit')) {
          out.push({ type: 'edit', channel, by: author === own ? null : author, externalId: changed, body: text(value['message']) ?? '', at: iso(value['created_time'] ?? entry['time']) });
          continue;
        }
        if (changed !== null && verb === 'remove') {
          out.push({ type: 'unsent', channel, by: author === own ? null : author, externalId: changed, at: iso(entry['time']) });
          continue;
        }
        if (verb !== 'add') continue;
        const id = text(value['comment_id']) ?? text(value['id']);
        const from = record(value['from']);
        const fromId = text(from?.['id']);
        if (!id || !fromId || fromId === own) continue;
        const post = text(value['post_id']) ?? text(record(value['media'])?.['id']) ?? id;
        out.push({ type: 'message', channel, from: fromId, name: text(from?.['name']) ?? text(from?.['username']), body: text(value['message']) ?? text(value['text']) ?? '', externalId: id, at: iso(entry['time']), media: [], postId: post, comment: true });
      } else if (field === 'deauthorize') {
        out.push({ type: 'account', channel, status: 'revoked', reason: text(value['reason']) ?? 'The provider withdrew our access.', quality: null });
      } else if (field === 'phone_number_quality_update' || field === 'account_update') {
        const event = (text(value['event']) ?? '').toUpperCase();
        const r = rating(value['rating'] ?? value['quality_rating'] ?? value['current_quality']) ?? (event === 'FLAGGED' ? 'low' : event === 'UNFLAGGED' ? 'high' : null);
        const limit = value['messagingLimit'] ?? value['messaging_limit'] ?? value['current_limit'];
        if (r) out.push({ type: 'account', channel, status: 'healthy', reason: null, quality: { rating: r, messagingLimit: messagingLimit(limit) } });
        const update = field === 'account_update' ? accountUpdate(value) : null;
        if (update) out.push({ type: 'account', channel, status: update.status, reason: update.reason, quality: null });
        const verification = field === 'account_update' ? verificationOf(value['business_verification_status'] ?? record(value['business_verification'])?.['status']) : null;
        if (verification !== null) out.push({ type: 'account', channel, status: null, reason: null, quality: null, standing: { businessVerification: verification } });
      } else if (field === 'phone_number_name_update') {
        const decision = (text(value['decision']) ?? '').toUpperCase();
        const nameStatus = decision === 'APPROVED' ? 'approved' : decision === 'REJECTED' ? 'declined' : decision === 'DEFERRED' || decision === 'PENDING' ? 'pending-review' : null;
        if (nameStatus !== null) {
          out.push({ type: 'account', channel, status: null, reason: null, quality: null, standing: { nameStatus, nameRejection: nameStatus === 'declined' ? (text(value['rejection_reason']) ?? 'WhatsApp gave no reason.') : null } });
        }
      } else if (field === 'message_template_status_update') {
        const name = text(value['message_template_name']);
        const event = String(value['event']).toLowerCase();
        const outcome = event === 'approved' || event === 'reinstated' ? 'approved' : event === 'rejected' ? 'rejected' : event === 'paused' || event === 'disabled' ? 'paused' : null;
        const info = record(value['rejection_info']) ?? record(value['other_info']);
        const reason = templateRejection(text(value['reason']), { reason: text(info?.['reason']) ?? text(info?.['description']), recommendation: text(info?.['recommendation']) });
        const said = reason ?? (outcome === 'paused' ? (WHATSAPP_ERRORS[event === 'disabled' ? 132016 : 132015] ?? null) : null);
        if (name && outcome) out.push({ type: 'template', channel, name, language: text(value['message_template_language']) ?? 'en', outcome, reason: said, category: null });
      } else if (field === 'template_category_update') {
        const name = text(value['message_template_name']);
        const next = category(value['new_category']);
        if (name && next) out.push({ type: 'template', channel, name, language: text(value['message_template_language']) ?? 'en', outcome: 'category-changed', reason: null, category: next });
      }
    }
    const events: unknown[] = [...(Array.isArray(entry['messaging']) ? (entry['messaging'] as unknown[]) : []), ...(Array.isArray(entry['standby']) ? (entry['standby'] as unknown[]) : [])];
    for (const eventValue of events) {
      const e = record(eventValue);
      if (!e) continue;
      const message = record(e['message']);
      const sender = text(record(e['sender'])?.['id']);
      const label = NETWORK_LABEL[channel ?? ''] ?? 'The network';
      if (message && message['is_echo'] === true) {
        const to = text(record(e['recipient'])?.['id']);
        const mid = text(message['mid']);
        if (mid && message['is_deleted'] === true) out.push({ type: 'unsent', channel, by: null, externalId: mid, at: iso(e['timestamp']) });
        else if (to && mid) out.push({ type: 'echo', channel, to, externalId: mid, at: iso(e['timestamp']), ...metaContent(message, label) });
        continue;
      }
      if (message && sender && text(message['mid'])) {
        if (message['is_deleted'] === true) {
          out.push({ type: 'unsent', channel, by: sender, externalId: text(message['mid']) ?? '', at: iso(e['timestamp']) });
          continue;
        }
        const content = metaContent(message, label);
        out.push({ type: 'message', channel, from: sender, name: null, body: content.body, externalId: text(message['mid']) ?? '', at: iso(e['timestamp']), media: content.media, postId: text(record(record(message['reply_to'])?.['story'])?.['id']), comment: false, share: content.share });
        continue;
      }
      const edit = record(e['message_edit']);
      const edited = text(edit?.['mid']);
      if (edit && edited) {
        out.push({ type: 'edit', channel, by: sender === text(entry['id']) ? null : sender, externalId: edited, body: text(edit['text']) ?? '', at: iso(e['timestamp']) });
        continue;
      }
      const reaction = record(e['reaction']);
      const on = text(reaction?.['mid']);
      if (reaction && sender && on) {
        const own = sender === text(entry['id']);
        const by = own ? text(record(e['recipient'])?.['id']) : sender;
        if (by !== null) out.push({ type: 'reaction', channel, by, on, emoji: reaction['action'] === 'unreact' ? null : (text(reaction['emoji']) ?? REACTION_EMOJI[text(reaction['reaction']) ?? ''] ?? '👍'), own });
        continue;
      }
      const postback = record(e['postback']);
      if (postback && sender) {
        const id = text(postback['mid']) ?? `postback:${sender}:${text(e['timestamp']) ?? ''}`;
        out.push({ type: 'message', channel, from: sender, name: null, body: text(postback['title']) ?? text(postback['payload']) ?? '', externalId: id, at: iso(e['timestamp']), media: [], postId: null, comment: false });
        continue;
      }
      const receipt = record(e['delivery']) ?? record(e['read']);
      const mids = Array.isArray(receipt?.['mids']) ? (receipt['mids'] as unknown[]) : [];
      const read = record(e['read']);
      const until = mids.length === 0 && read ? iso(read['watermark'] ?? (text(read['mid']) !== null ? e['timestamp'] : undefined)) : null;
      if (until !== null && sender) {
        out.push({ type: 'read', channel, by: sender, until });
        continue;
      }
      const state = deliveryState(text(e['status']) ?? (e['read'] ? 'read' : 'delivered'));
      for (const mid of mids) {
        const id = text(mid);
        if (id && state) out.push({ type: 'status', channel, providerId: id, status: state, reason: text(e['reason']), errorCode: null });
      }
    }
  }
  return out;
}

function mediaName(url: string): string | null {
  const data = /^data:([^,]*),/s.exec(url);
  let raw: string | undefined;
  if (data) raw = data[1]?.split(';').find((part) => part.trim().toLowerCase().startsWith('name='))?.trim().slice('name='.length);
  else {
    try {
      const last = new URL(url).pathname.split('/').at(-1);
      if (last !== undefined && /\.[A-Za-z0-9]{1,8}$/.test(last)) raw = last;
    } catch {
      return null;
    }
  }
  if (raw === undefined || raw === '') return null;
  let name: string;
  try {
    name = decodeURIComponent(raw);
  } catch {
    name = raw;
  }
  name = (name.split(/[\\/]/).at(-1) ?? '').replace(/\p{Cc}/gu, '').trim().slice(0, 255);
  return name === '' || name === '.' || name === '..' ? null : name;
}

export function channelEvents(provider: string, body: Record<string, unknown>): ChannelEvent[] {
  switch (provider) {
    case 'telnyx': {
      const parsed = TelnyxTextEvent.safeParse(body);
      if (!parsed.success) return [];
      const event = parsed.data;
      if (event.kind === 'status') {
        return [{ type: 'status', channel: 'sms', to: event.to, providerId: event.providerId, status: event.status, ref: event.ref, reason: event.reason, errorCode: event.errorCode }];
      }
      const message = event.missedMedia ? [event.text, UNREAD_FILE].filter(Boolean).join('\n') : event.text;
      return [{ type: 'message', channel: 'sms', from: event.from, name: null, body: message, externalId: event.providerId,
        at: event.at, media: event.media.map((m) => ({ ...m, flagged: false })), postId: null, comment: false }];
    }
    case 'meta':
      return metaEvents(body);
    case 'twilio': {
      const sid = text(body['MessageSid']);
      if (!sid) return [];
      if ('MessageStatus' in body) {
        const state = deliveryState(String(body['MessageStatus']));
        return state ? [{ type: 'status', channel: 'sms', providerId: sid, status: state, reason: null, errorCode: text(body['ErrorCode']) }] : [];
      }
      const from = text(body['From']);
      if (!from) return [];
      const count = Number(text(body['NumMedia']) ?? '0');
      const media: ChannelMedia[] = [];
      for (let i = 0; i < (Number.isInteger(count) ? Math.min(count, 10) : 0); i++) {
        const url = text(body[`MediaUrl${i}`]) ?? '';
        const contentType = text(body[`MediaContentType${i}`]) ?? 'application/octet-stream';
        const data = /^data:[^,]*;base64,(.*)$/s.exec(url);
        media.push({ fileName: mediaName(url) ?? `media-${i + 1}`, contentType, contentBase64: data?.[1] ?? '', flagged: body[`MediaFlagged${i}`] === 'true' });
      }
      const optOut = body['OptOutType'] === 'STOP' || body['OptOutType'] === 'START' ? body['OptOutType'] : undefined;
      return [{ type: 'message', channel: 'sms', from, name: null, body: text(body['Body']) ?? '', externalId: sid, at: null, media, postId: null, comment: false, ...(optOut === undefined ? {} : { optOut }) }];
    }
    case 'telegram':
      return telegramEvents(body);
    case 'tiktok': {
      const content = record(body['content']) ?? {};
      const event = String(body['event']);
      if (event === 'message.receive' || event === 'comment.create') {
        const from = text(content['from']);
        const id = text(content['message_id']);
        if (!from || !id) return [];
        const comment = event === 'comment.create';
        return [{ type: 'message', channel: 'tiktok', from, name: null, body: text(content['text']) ?? '', externalId: id, at: iso(body['create_time']), media: [], postId: comment ? (text(content['video_id']) ?? id) : null, comment }];
      }
      if (event === 'message.status') {
        const id = text(content['message_id']);
        const state = deliveryState(String(content['status']));
        return id && state ? [{ type: 'status', channel: 'tiktok', providerId: id, status: state, reason: text(content['reason']), errorCode: null }] : [];
      }
      if (event === 'authorization.removed') return [{ type: 'account', channel: 'tiktok', status: 'revoked', reason: text(content['reason']) ?? 'The account removed our access.', quality: null }];
      return [];
    }
    default:
      return [];
  }
}
