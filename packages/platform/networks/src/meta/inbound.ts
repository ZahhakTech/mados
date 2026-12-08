// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ProviderConnection } from '@mados/db';
import { refusedForNow } from '@mados/shared';
import { obj, str } from '../http.ts';
import { handshake, hubSignature, hubSignatureMatches, type MetaApp } from './graph.ts';
import type { NumberStore, SendStore } from './store.ts';

export const META_PROVIDER = 'meta';
export const META_WEBHOOK_PATH = '/meta/webhook';
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface MetaWebhookOptions {
  app: MetaApp;
  verifyToken: string;
  sends: SendStore;
  numbers: NumberStore;
  findConnection: (ref: string) => Promise<ProviderConnection | null>;
  deliver: (body: string, signature: string) => Promise<Response>;
  onError: (error: unknown) => void;
  log?: (severity: 'INFO' | 'WARNING', message: string, fields: Record<string, unknown>) => void;
}

function shapeOf(part: Part): string[] {
  const out: string[] = [];
  for (const change of part.changes) {
    const value = obj(obj(change)['value']);
    const types = (Array.isArray(value['messages']) ? value['messages'] : []).map((m) => str(obj(m)['type']) ?? '?');
    const statuses = Array.isArray(value['statuses']) ? value['statuses'].length : 0;
    const threads = (Array.isArray(value['history']) ? value['history'] : []).flatMap((c): unknown[] => {
      const t: unknown = obj(c)['threads'];
      return Array.isArray(t) ? (t as unknown[]) : [];
    });
    const pastMessages = threads.reduce<number>((n, t) => { const m = obj(t)['messages']; return n + (Array.isArray(m) ? m.length : 0); }, 0);
    const items = Array.isArray(value['state_sync']) ? value['state_sync'].length : 0;
    const sized = threads.length > 0 ? `{threads:${threads.length},messages:${pastMessages}}` : items > 0 ? `{items:${items}}` : '';
    out.push(`${str(obj(change)['field']) ?? '?'}${types.length > 0 ? `[${types.join(',')}]` : ''}${statuses > 0 ? `{statuses:${statuses}}` : ''}${sized}`);
  }
  for (const event of part.messaging) out.push(`messaging(${Object.keys(obj(event)).filter((k) => k !== 'sender' && k !== 'recipient').sort().join(',')})`);
  return out;
}

interface Part {
  id: string;
  time?: unknown;
  changes: unknown[];
  messaging: unknown[];
}

const ONE_TIME_FIELDS = new Set(['history', 'smb_app_state_sync']);

function refusalCodeIn(text: string): string | null {
  try {
    return str(obj(obj(JSON.parse(text) as unknown)['error'])['code']) ?? null;
  } catch {
    return null;
  }
}

const ACCOUNT_FIELDS = new Set(['message_template_status_update', 'template_category_update', 'message_template_quality_update', 'phone_number_quality_update', 'phone_number_name_update', 'account_update', 'account_review_update', 'business_capability_update']);

export interface MetaLeadNotice {
  pageId: string;
  formId: string;
  leadId: string;
  adId?: string;
}

function webhookId(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : str(value);
}

interface Messages {
  secrets: readonly string[];
  receive(object: string, entries: Record<string, unknown>[]): Promise<Response>;
}

export interface MetaWebhook {
  messages: Messages;
  fetch(request: Request): Promise<Response>;
  revoked(request: { channel: 'facebook' | 'instagram'; account: string; reason: string; at: number }): Promise<boolean>;
}

export function metaWebhook(options: MetaWebhookOptions): MetaWebhook {
  const messages = { secrets: [options.app.appSecret, ...(options.app.previousSecrets ?? [])], receive };

  const inboxId = async (account: string, mid: string | undefined): Promise<string | undefined> => (mid === undefined ? undefined : ((await options.sends.firstPart(account, mid)) ?? mid));

  async function partNamed(account: string, event: unknown): Promise<unknown> {
    const e = obj(event);
    const reaction = obj(e['reaction']);
    const edit = obj(e['message_edit']);
    const message = obj(e['message']);
    if (str(reaction['mid']) !== undefined) return { ...e, reaction: { ...reaction, mid: await inboxId(account, str(reaction['mid'])) } };
    if (str(edit['mid']) !== undefined) return { ...e, message_edit: { ...edit, mid: await inboxId(account, str(edit['mid'])) } };
    if (message['is_deleted'] === true && str(message['mid']) !== undefined) return { ...e, message: { ...message, mid: await inboxId(account, str(message['mid'])) } };
    return event;
  }

  async function partsNamed(number: string, change: unknown): Promise<unknown> {
    const c = obj(change);
    const value = obj(c['value']);
    if (!Array.isArray(value['messages'])) return change;
    const messages: unknown[] = [];
    for (const m of value['messages'] as unknown[]) {
      const reaction = obj(obj(m)['reaction']);
      messages.push(str(obj(m)['type']) === 'reaction' && str(reaction['message_id']) !== undefined ? { ...obj(m), reaction: { ...reaction, message_id: await inboxId(number, str(reaction['message_id'])) } } : m);
    }
    return { ...c, value: { ...value, messages } };
  }

  async function split(object: string, entries: Record<string, unknown>[]): Promise<Map<string, Part>> {
    const parts = new Map<string, Part>();
    const partOf = (id: string, time: unknown): Part => {
      let part = parts.get(id);
      if (part === undefined) {
        part = { id, ...(time === undefined ? {} : { time }), changes: [], messaging: [] };
        parts.set(id, part);
      }
      return part;
    };
    for (const entry of entries) {
      const id = webhookId(entry['id']);
      if (id === undefined) continue;
      const changes: unknown[] = Array.isArray(entry['changes']) ? (entry['changes'] as unknown[]) : [];
      if (object === 'whatsapp_business_account') {
        for (const change of changes) {
          const field = str(obj(change)['field']) ?? '';
          const value = obj(obj(change)['value']);
          const number = str(obj(value['metadata'])['phone_number_id']);
          let to: string[];
          if (number === undefined && ONE_TIME_FIELDS.has(field)) throw new Error(`A WhatsApp Business app ${field} webhook for account ${id} named no number.`);
          if (number !== undefined) to = [number];
          else if (ACCOUNT_FIELDS.has(field)) {
            const named = str(value['display_phone_number']) ?? str(value['phone_number']);
            const one = named === undefined ? null : await options.numbers.byDisplay(named);
            to = one !== null && one.wabaId === id ? [one.phoneNumberId] : (await options.numbers.ofAccount(id)).map((n) => n.phoneNumberId);
          } else to = [];
          if (number !== undefined) {
            for (const status of Array.isArray(value['statuses']) ? value['statuses'].map(obj) : []) {
              const ref = str(status['biz_opaque_callback_data']);
              const wamid = str(status['id']);
              if (ref !== undefined && wamid !== undefined) await options.sends.named(ref, number, wamid);
            }
          }
          const named = number === undefined ? change : await partsNamed(number, change);
          for (const ref of to) partOf(ref, entry['time']).changes.push(named);
        }
        continue;
      }
      for (const change of changes) {
        if (object !== 'page' || obj(change)['field'] !== 'leadgen') partOf(id, entry['time']).changes.push(change);
      }
      for (const event of [...(Array.isArray(entry['messaging']) ? (entry['messaging'] as unknown[]) : []), ...(Array.isArray(entry['standby']) ? (entry['standby'] as unknown[]) : [])]) {
        const message = obj(obj(event)['message']);
        if (message['is_echo'] === true && message['is_deleted'] !== true) {
          const ref = str(message['metadata']);
          const mid = str(message['mid']);
          if (ref !== undefined && mid !== undefined) await options.sends.named(ref, id, mid);
          const app = message['app_id'];
          if (ref !== undefined || String(app) === options.app.appId || (mid !== undefined && (await options.sends.ours(id, mid)))) continue;
        }
        partOf(id, entry['time']).messaging.push(await partNamed(id, event));
      }
    }
    return parts;
  }

  async function receive(object: string, entries: Record<string, unknown>[]): Promise<Response> {
    if (object !== 'whatsapp_business_account' && object !== 'page' && object !== 'instagram') return new Response('EVENT_RECEIVED', { status: 200 });
    let parts: Map<string, Part>;
    try {
      parts = await split(object, entries);
    } catch (error) {
      options.onError(error);
      return new Response('try again', { status: 503 });
    }
    let again = false;
    for (const part of parts.values()) {
      if (part.changes.length === 0 && part.messaging.length === 0) continue;
      const connection = await options.findConnection(part.id).catch((error: unknown) => {
        options.onError(error);
        again = true;
        return null;
      });
      const secret = connection?.secrets[0];
      if (secret === undefined) {
        if (part.changes.some((c) => ONE_TIME_FIELDS.has(str(obj(c)['field']) ?? ''))) {
          options.log?.('WARNING', 'Meta webhook part', { object, account: part.id, shape: shapeOf(part), status: 503, answer: 'no connection yet; asked again' });
          again = true;
        }
        continue;
      }
      const entry: Record<string, unknown> = { id: part.id, ...(part.time === undefined ? {} : { time: part.time }) };
      if (part.changes.length > 0) entry['changes'] = part.changes;
      if (part.messaging.length > 0) entry['messaging'] = part.messaging;
      const forwarded = JSON.stringify({ object, entry: [entry] });
      try {
        const answer = await options.deliver(forwarded, hubSignature(secret, forwarded));
        const text = await answer.clone().text().catch(() => '');
        const said = text.slice(0, 300);
        options.log?.(answer.status >= 400 ? 'WARNING' : 'INFO', 'Meta webhook part', { object, account: part.id, shape: shapeOf(part), status: answer.status, answer: said });
        if (refusedForNow(answer.status, refusalCodeIn(text)) || (answer.status >= 300 && part.changes.some((c) => ONE_TIME_FIELDS.has(str(obj(c)['field']) ?? '')))) again = true;
      } catch (error) {
        options.onError(error);
        again = true;
      }
    }
    return again ? new Response('try again', { status: 503 }) : new Response('EVENT_RECEIVED', { status: 200 });
  }

  return {
    async revoked({ channel, account, reason, at }) {
      const secret = (await options.findConnection(account))?.secrets[0];
      if (secret === undefined) return false;
      const object = channel === 'facebook' ? 'page' : 'instagram';
      const forwarded = JSON.stringify({ object, entry: [{ id: account, time: Math.floor(at / 1000), changes: [{ field: 'deauthorize', value: { reason } }] }] });
      const answer = await options.deliver(forwarded, hubSignature(secret, forwarded));
      options.log?.(answer.status >= 400 ? 'WARNING' : 'INFO', 'Meta sign-in found revoked', { object, account, status: answer.status });
      return answer.ok;
    },
    messages,
    ...metaWebhookRoute({ verifyToken: options.verifyToken, messages, onError: options.onError }),
  };
}

export function metaWebhookRoute(options: {
  verifyToken: string;
  messages?: Messages;
  leads?: { secrets: readonly string[]; receive(notice: MetaLeadNotice): Promise<void> };
  onError(error: unknown): void;
}): { fetch(request: Request): Promise<Response> } {
  async function receive(request: Request): Promise<Response> {
    const length = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) return new Response('too large', { status: 413 });
    const body = await request.text();
    if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) return new Response('too large', { status: 413 });
    const signature = request.headers.get('x-hub-signature-256');
    const messages = options.messages && hubSignatureMatches(options.messages.secrets, body, signature) ? options.messages : undefined;
    const leads = options.leads && hubSignatureMatches(options.leads.secrets, body, signature) ? options.leads : undefined;
    if (!messages && !leads) return new Response('unauthenticated', { status: 401 });
    let parsed: Record<string, unknown>;
    try {
      parsed = obj(JSON.parse(body) as unknown);
    } catch {
      return new Response('not json', { status: 400 });
    }
    const object = str(parsed['object']);
    const entries = Array.isArray(parsed['entry']) ? parsed['entry'].map(obj) : [];
    try {
      if (object === 'page' && leads) {
        for (const entry of entries) {
          for (const change of Array.isArray(entry['changes']) ? entry['changes'].map(obj) : []) {
            if (change['field'] !== 'leadgen') continue;
            const value = obj(change['value']);
            const pageId = webhookId(value['page_id']);
            const formId = webhookId(value['form_id']);
            const leadId = webhookId(value['leadgen_id']);
            const adId = webhookId(value['ad_id']);
            if (!pageId || pageId !== webhookId(entry['id']) || !formId || !leadId) continue;
            try {
              await leads.receive({ pageId, formId, leadId, ...(adId ? { adId } : {}) });
            } catch (error) {
              options.onError(error);
            }
          }
        }
      }
      const answer = messages && object ? await messages.receive(object, entries) : new Response('EVENT_RECEIVED');
      return answer;
    } catch (error) {
      options.onError(error);
      return new Response('try again', { status: 503 });
    }
  }
  return {
    async fetch(request) {
      if (request.method === 'GET') {
        const challenge = handshake(new URL(request.url), options.verifyToken);
        return challenge === null ? new Response('forbidden', { status: 403 }) : new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return receive(request);
    },
  };
}
