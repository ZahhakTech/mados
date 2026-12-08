// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, createPublicKey, verify as verifySignature } from 'node:crypto';
import { httpsTransport, type AwsTransport } from '@mados/email';
import type { SendOptions, SendRequest, SendResult } from '@mados/engine';
import { TELNYX_STOP, telnyxStop } from '@mados/conversations';
import { isUuid } from '@mados/shared';
import type { OwnCarrierLine, OwnProviderVerdict } from '@mados/platform-module';

const HOST = 'api.telnyx.com';
const E164 = /^\+[1-9]\d{6,14}$/;
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PAGE_SIZE = 100;

type Keys = Readonly<Record<string, string>>;
type Row = Record<string, unknown>;
const object = (value: unknown): Row => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Row : {};
const field = (row: Row, key: string): string => typeof row[key] === 'string' ? row[key] : '';

function publicKeyOf(value: string | undefined): Buffer | null {
  if (!value) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value ? bytes : null;
}

export function telnyxMessageError(errors: unknown): { code: string | null; reason: string | null } {
  const list = Array.isArray(errors) ? errors.map(object) : [];
  const error = list.find(row => telnyxStop(row['code'], row['title'])) ?? list[0];
  if (!error) return { code: null, reason: null };
  const code = field(error, 'code');
  const title = field(error, 'title');
  if (telnyxStop(code, title)) return { code: TELNYX_STOP, reason: title.trim() };
  return { code: code === '21610' || code === TELNYX_STOP ? `Telnyx ${code}` : code || null, reason: title.slice(0, 200) || null };
}

export function telnyxSigned(raw: Buffer, received: Headers, publicKey: string, now: number): boolean {
  const key = publicKeyOf(publicKey);
  const time = received.get('telnyx-timestamp') ?? '';
  const signature = received.get('telnyx-signature-ed25519') ?? '';
  if (!key || !/^\d{10}$/.test(time) || Math.abs(Math.floor(now / 1_000) - Number(time)) > 300) return false;
  const bytes = Buffer.from(signature, 'base64');
  if (bytes.length !== 64 || bytes.toString('base64') !== signature) return false;
  return verifySignature(null, Buffer.concat([Buffer.from(`${time}|`), raw]), createPublicKey({ key: Buffer.concat([SPKI_PREFIX, key]), format: 'der', type: 'spki' }), bytes);
}

export function createTelnyx(options: {
  hookBase: string;
  eventKey: Buffer;
  transport?: AwsTransport;
  putMedia: (contentType: string, bytes: Buffer) => Promise<string>;
}) {
  const transport = options.transport ?? httpsTransport();
  const base = options.hookBase.replace(/\/+$/, '');
  function call(path: string, apiKey: string, input?: Row, write?: SendOptions) {
    return transport({
      host: HOST, method: input ? 'POST' : 'GET', path: `/v2${path}`,
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: input ? Buffer.from(JSON.stringify(input)) : Buffer.alloc(0),
      timeoutMs: write?.timeoutMs ?? 10_000, mayWrite: write?.mayWrite,
    });
  }

  async function inventory(path: string, apiKey: string, optional = false): Promise<Row[]> {
    const rows: Row[] = [];
    for (let page = 1; ; page++) {
      const answer = await call(`${path}?page[number]=${page}&page[size]=${PAGE_SIZE}`, apiKey);
      if (answer.kind !== 'answered') throw new Error('Telnyx could not be reached. Check the connection again shortly.');
      if (optional && page === 1 && answer.answer.status === 403) return [];
      if (answer.answer.status !== 200) throw new Error(`Telnyx refused the number inventory (HTTP ${answer.answer.status}). Check the account and the API key’s read access.`);
      const result = object(JSON.parse(answer.answer.body));
      if (!Array.isArray(result['data'])) throw new Error('Telnyx returned an unreadable number inventory.');
      const list = result['data'].map(object);
      for (const row of list) rows.push(row);
      if (rows.length > 1_000) throw new Error('This connection supports up to 1,000 existing phone numbers.');
      const total = object(result['meta'])['total_pages'];
      if (typeof total === 'number' ? page >= total : list.length < PAGE_SIZE) break;
      if (!list.length || page > 1_000) throw new Error('Telnyx returned an incomplete number inventory.');
    }
    return rows;
  }

  async function verify(keys: Keys): Promise<OwnProviderVerdict> {
    if (!keys['apiKey'] || !publicKeyOf(keys['publicKey'])) return { ok: false, reason: 'Enter the Telnyx API key and the Base64 public webhook signing key from Keys & Credentials.' };
    try {
      const voiceId = keys['voiceApplicationId']?.trim();
      const [owned, messaging] = await Promise.all([inventory('/phone_numbers', keys['apiKey']), inventory('/phone_numbers/messaging', keys['apiKey'], Boolean(voiceId))]);
      const organizationIds = new Set(messaging.map((row) => field(row, 'organization_id')).filter(Boolean));
      if (organizationIds.size > 1) return { ok: false, reason: 'Telnyx returned numbers from more than one organization.' };
      if (voiceId) {
        if (!/^[0-9]{1,24}$/.test(voiceId)) return { ok: false, reason: 'Enter the numeric ID of the existing Telnyx Call Control application.' };
        const response = await call(`/call_control_applications/${voiceId}`, keys['apiKey']);
        if (response.kind !== 'answered' || response.answer.status !== 200) return { ok: false, reason: 'The Telnyx Call Control application could not be read. Check its ID and API key access.' };
        const app = object(object(JSON.parse(response.answer.body))['data']);
        if (field(app, 'id') !== voiceId || app['active'] !== true || app['webhook_api_version'] !== '2' || app['webhook_event_url'] !== `${base}/telnyx/voice`) {
          return { ok: false, reason: `Select an active Telnyx Call Control application with a v2 webhook at ${base}/telnyx/voice.` };
        }
      }
      const settings = new Map(messaging.map((row) => [field(row, 'phone_number'), row]));
      const lines: OwnCarrierLine[] = [];
      for (const row of owned) {
        const number = field(row, 'phone_number');
        const config = settings.get(number);
        if (row['status'] !== 'active' || !E164.test(number)) continue;
        const voiceConnectionId = voiceId && field(row, 'connection_id') === voiceId ? voiceId : null;
        if ((!config || !field(config, 'organization_id')) && !voiceConnectionId) continue;
        const messagingProfileId = config && field(config, 'organization_id') ? field(config, 'messaging_profile_id') : '';
        const capabilities = object(config?.['features']);
        const abilities: OwnCarrierLine['abilities'] = [];
        for (const channel of ['sms', 'mms'] as const) {
          const feature = object(capabilities[channel]);
          if (messagingProfileId && (feature['domestic_two_way'] === true || feature['international_outbound'] === true)) abilities.push(channel);
        }
        if (voiceConnectionId) abilities.push('voice');
        if (abilities.length) lines.push({ number, abilities, ...(messagingProfileId ? { messagingProfileId } : {}), ...(voiceConnectionId ? { voiceConnectionId } : {}) });
      }
      const org = [...organizationIds][0] ?? (voiceId ? `voice-app:${voiceId}` : undefined);
      if (lines.length && !org) return { ok: false, reason: 'Telnyx did not identify the organization that owns the numbers.' };
      const secret = org ? createHmac('sha256', options.eventKey).update(org).digest('base64url') : undefined;
      return { ok: true, numbers: lines.map((line) => line.number), lines, ...(org && secret ? { events: { provider: 'telnyx', account: org, secret } } : {}) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      return { ok: false, reason: /^(Telnyx (could not|refused|returned)|This connection supports)/.test(reason) ? reason : 'The Telnyx number inventory could not be read.' };
    }
  }

  function callback(ref: string, profile: string, from: string, to: string): string {
    const url = new URL(`${base}/telnyx/events`);
    if (isUuid(ref)) {
      url.searchParams.set('ref', ref);
      url.searchParams.set('proof', createHmac('sha256', options.eventKey).update(JSON.stringify([ref, profile, from, to])).digest('base64url'));
    }
    return url.toString();
  }

  function receiptRef(url: string, profile: string, from: string, to: string): string | null {
    try {
      const ref = new URL(url).searchParams.get('ref');
      return ref && isUuid(ref) && callback(ref, profile, from, to) === url ? ref : null;
    } catch {
      return null;
    }
  }

  async function sendText(request: SendRequest, write: SendOptions, apiKey: string, profile: string): Promise<SendResult> {
    if (!request.from || !E164.test(request.from) || !E164.test(request.to) || !profile) return { status: 'refused', reason: 'The Telnyx sender needs an existing number on a messaging profile.' };
    const urls: string[] = [];
    for (const file of request.media ?? []) {
      if (file.url && /^https:\/\//.test(file.url)) urls.push(file.url);
      else if (file.contentBase64) urls.push(`${base}/telnyx/media/${await options.putMedia(file.contentType, Buffer.from(file.contentBase64, 'base64'))}`);
      else return { status: 'refused', reason: 'The attachment carries no file to send.' };
    }
    const answer = await call('/messages', apiKey, {
      from: request.from, to: request.to, text: request.body, type: urls.length ? 'MMS' : 'SMS',
      messaging_profile_id: profile, ...(urls.length ? { media_urls: urls } : {}),
      webhook_url: callback(request.ref, profile, request.from, request.to), use_profile_webhooks: false,
    }, write);
    if (answer.kind !== 'answered') return { status: answer.kind };
    const { status, headers, body } = answer.answer;
    if (status === 429) {
      const seconds = Number(headers['retry-after']);
      return { status: 'throttled', ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterSeconds: seconds } : {}) };
    }
    if (status >= 500 || status === 408) return { status: 'uncertain' };
    if (status < 200 || status >= 300) {
      const reason = `Telnyx refused the message (HTTP ${status}). Check the number’s registration and messaging profile.`;
      if (status >= 400 && status !== 401) {
        let errors: unknown;
        try { errors = object(JSON.parse(body))['errors']; } catch { }
        const error = telnyxMessageError(errors);
        if (error.code === TELNYX_STOP) return { status: 'refused', code: TELNYX_STOP, reason: error.reason ?? reason };
        if (error.code === '40300') return { status: 'refused', code: error.code, reason };
      }
      return { status: 'refused', reason, code: String(status) };
    }
    try {
      const id = field(object(object(JSON.parse(body))['data']), 'id');
      return id ? { status: 'sent', providerId: id } : { status: 'uncertain' };
    } catch {
      return { status: 'uncertain' };
    }
  }
  return { verify, sendText, receiptRef };
}
