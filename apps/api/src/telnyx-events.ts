// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { signAppWebhook, TelnyxTextEvent } from '@mados/conversations';
import { secrets, type ProviderConnection, type TenantDatabase } from '@mados/db';
import { telnyxMessageError, telnyxSigned, type createTelnyx } from './telnyx.ts';

type Event = ReturnType<typeof TelnyxTextEvent.parse>;
type RecordData = Record<string, unknown>;
const record = (value: unknown): RecordData => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RecordData : {};
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const E164 = /^\+[1-9]\d{6,14}$/;
const MEDIA_LIMIT = 5 * 1024 * 1024;
const STATUS = { sent: 'sent', delivered: 'delivered', sending_failed: 'failed', delivery_failed: 'undelivered' } as const;
const refused = () => new Response(null, { status: 403 });

export function telnyxEventKey(db: TenantDatabase) {
  return async (connection: ProviderConnection, number: string, profile: string, ability: 'sms' | 'mms'): Promise<string | null> => {
    const { accountId, subAccountId } = connection;
    if (!subAccountId) return null;
    return db.withTenantClient({ accountId, subAccountId, principal: { kind: 'system', id: 'carrier' }, permissionVersion: 1 }, async (client) => {
      const result = await client.query<{ secret_id: string }>(
        `SELECT p.data->>'secretId' AS secret_id FROM phone.objects n
           JOIN phone.objects c ON (c.account_id,c.sub_account_id)=(n.account_id,n.sub_account_id)
             AND c.kind='own-carrier' AND c.key=n.data->>'ownProviderId'
           JOIN platform_objects p ON (p.account_id,p.sub_account_id)=(n.account_id,n.sub_account_id)
             AND p.id::text=c.key AND p.kind='own-provider'
          WHERE n.account_id=$1 AND n.sub_account_id=$2 AND n.kind='number' AND n.key=$3 AND n.deleted_at IS NULL
            AND n.data->>'status'='active' AND n.data->>'source'='own-provider' AND n.data->>'messagingProfileId'=$4
            AND n.data->'abilities' ? $5 AND c.deleted_at IS NULL AND c.data->>'connectionId'=$6
            AND c.data->>'status'='connected' AND p.deleted_at IS NULL AND p.data->>'provider'='telnyx'
            AND p.data->>'kind'='phone' AND p.data->>'status'='healthy' LIMIT 1`,
        [accountId, subAccountId, number, profile, ability, connection.id],
      );
      const id = result.rows[0]?.secret_id;
      const value = id ? await secrets.get(client, id, 'platform.own-provider-keys') : null;
      return value ? string(record(JSON.parse(value))['publicKey']) || null : null;
    });
  };
}

type MediaFile = { contentType: string; bytes: Uint8Array };
export interface TelnyxEventOptions {
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  keyFor: ReturnType<typeof telnyxEventKey>;
  receiptRef: ReturnType<typeof createTelnyx>['receiptRef'];
  getMedia: (url: URL, maxBytes: number) => Promise<MediaFile | null>;
  deliver: (path: string, body: string) => Promise<Response>;
  now: () => number;
}

async function receivedMedia(options: TelnyxEventOptions, items: unknown[]): Promise<Pick<Extract<Event, { kind: 'message' }>, 'media' | 'missedMedia'>> {
  const media: Extract<Event, { kind: 'message' }>['media'] = [];
  let missedMedia = items.length > 10;
  let remaining = MEDIA_LIMIT;
  for (const item of items.slice(0, 10)) {
    const entry = record(item);
    try {
      const url = new URL(string(entry['url']));
      if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || remaining <= 0 ||
          (typeof entry['size'] === 'number' && entry['size'] > remaining)) {
        missedMedia = true;
        continue;
      }
      const file = await options.getMedia(url, remaining);
      if (!file?.bytes.length || file.bytes.length > remaining) {
        missedMedia = true;
        continue;
      }
      const contentType = (file.contentType || string(entry['content_type'])).split(';')[0]?.trim() || 'application/octet-stream';
      const fileName = url.pathname.split('/').pop()?.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180) || `media-${media.length + 1}`;
      media.push({ fileName, contentType, contentBase64: Buffer.from(file.bytes).toString('base64') });
      remaining -= file.bytes.length;
    } catch {
      missedMedia = true;
    }
  }
  return { media, missedMedia };
}

export function telnyxEventRoute(options: TelnyxEventOptions) {
  return async (request: Request): Promise<Response> => {
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json') || !request.headers.has('telnyx-signature-ed25519')) return refused();
    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.length > 256 * 1024) return new Response(null, { status: 413 });
    let data: RecordData;
    try { data = record(record(JSON.parse(raw.toString('utf8')))['data']); } catch { return refused(); }
    const payload = record(data['payload']);
    const type = string(data['event_type']);
    const inbound = type === 'message.received';
    if (!inbound && type !== 'message.sent' && type !== 'message.finalized') return refused();
    if (payload['direction'] !== (inbound ? 'inbound' : 'outbound') || !['SMS','MMS'].includes(string(payload['type']))) return refused();
    const recipient = Array.isArray(payload['to']) && payload['to'].length === 1 ? record(payload['to'][0]) : {};
    const to = string(recipient['phone_number']);
    const from = string(record(payload['from'])['phone_number']);
    const number = inbound ? to : from;
    const organization = string(payload['organization_id']);
    const profile = string(payload['messaging_profile_id']);
    const eventId = string(data['id']);
    const providerId = string(payload['id']);
    if (![organization, profile, eventId, providerId].every((id) => id.length > 0 && id.length <= 200) || !E164.test(to) || !E164.test(from)) return refused();

    const account = await options.findConnection('telnyx', organization);
    if (!account?.subAccountId) return refused();
    const publicKey = await options.keyFor(account, number, profile, payload['type'] === 'MMS' ? 'mms' : 'sms');
    const now = options.now();
    if (!publicKey || !telnyxSigned(raw, request.headers, publicKey, now)) return refused();
    const line = await options.findConnection('twilio', number);
    const secret = line?.secrets[0];
    if (!line || !secret || line.accountId !== account.accountId || line.subAccountId !== account.subAccountId) return refused();

    const base = { carrier: 'telnyx', organization, number, eventId, providerId } as const;
    let event: Event;
    if (inbound) {
      const acquired = await receivedMedia(options, Array.isArray(payload['media']) ? payload['media'] : []);
      const time = Date.parse(string(payload['received_at']) || string(data['occurred_at']));
      event = { ...base, kind: 'message', from, text: string(payload['text']), at: Number.isFinite(time) ? new Date(time).toISOString() : null, ...acquired };
    } else {
      const status = STATUS[string(recipient['status']) as keyof typeof STATUS];
      if (!status) return new Response(null, { status: 204 });
      const error = telnyxMessageError(status === 'failed' || status === 'undelivered' ? payload['errors'] : undefined);
      const ref = options.receiptRef(string(payload['webhook_url']), profile, from, to);
      event = { ...base, kind: 'status', status, to, ref, errorCode: error.code, reason: error.reason };
    }
    const body = JSON.stringify(TelnyxTextEvent.parse(event));
    const answer = await options.deliver('/conversations/events/receive', JSON.stringify({
      provider: 'telnyx', connection: number, payload: body, signature: signAppWebhook(secret, body, Math.floor(now / 1000)),
    }));
    return answer.ok ? new Response(null, { status: 204 }) : answer.status === 429 || answer.status >= 500 ? new Response(null, { status: 503 }) : refused();
  };
}
