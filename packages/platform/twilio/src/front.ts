// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ProviderConnection } from '@mados/db';
import { refusedForNow } from '@mados/shared';
import { twilioSignatureMatches } from '@mados/tools';
import type * as z from 'zod';
import { NotAccountFile, type TwilioClient } from './client.ts';
import { InboundText, TextStatus, formParams, forConversations, twilioSignature } from './params.ts';
import { MEDIA_PATH, TEXTS_PATH, TEXT_STATUS_PATH } from './paths.ts';
import { SENDER_REF } from './messages.ts';
import type { Store } from './store.ts';

export interface FrontRoute {
  path: string;
  method: 'GET' | 'POST';
  fetch(request: Request): Promise<Response>;
}

export interface FrontOptions {
  client: TwilioClient;
  store: Store;
  hookBase: string;
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  deliver: (path: string, body: string) => Promise<Response>;
  onError?: (error: unknown) => void;
}

export const PROVIDER = 'twilio';
const CONVERSATIONS_RECEIVE = '/conversations/events/receive';

const INBOUND_MEDIA_BYTES = 5 * 1024 * 1024;

const refused = () => new Response(null, { status: 403 });

export async function refusalCode(answer: Response): Promise<string | null> {
  const body = (await answer.clone().json().catch(() => null)) as { error?: { code?: unknown } } | null;
  return typeof body?.error?.code === 'string' ? body.error.code : null;
}
const twiml = (body = '') => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { status: 200, headers: { 'content-type': 'text/xml' } });

export interface Verified<T> {
  params: T;
  account: ProviderConnection;
  url: string;
}

export async function verifiedPost<T extends Record<string, string>>(
  options: Pick<FrontOptions, 'hookBase' | 'findConnection' | 'onError'>,
  request: Request,
  path: string,
  schema: z.ZodType<T>,
): Promise<Verified<T> | null> {
  const refuse = (why: string) => {
    options.onError?.(new Error(`twilio: a post to ${path} was refused: ${why.slice(0, 500)}`));
    return null;
  };
  const signature = request.headers.get('x-twilio-signature');
  if (signature === null || signature === '') return refuse('it is not signed');
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')) return refuse('it is not a form');
  const body = await request.text();
  const params = formParams(body);
  const accountSid = params?.['AccountSid'];
  if (params === null || typeof accountSid !== 'string') return refuse('its form repeats a parameter or names no account');
  const parsed = schema.safeParse(params);
  if (!parsed.success) return refuse(parsed.error.issues.map((issue) => issue.message).join('; '));
  const account = await options.findConnection(PROVIDER, accountSid);
  if (account === null) return refuse(`no connection holds its account ${accountSid}`);
  const query = new URL(request.url).search;
  const url = `${options.hookBase.replace(/\/+$/, '')}${path}${query}`;
  const matched = twilioSignatureMatches(params, signature, account.secrets, { urls: [url], schema });
  return matched === null ? refuse(`its signature does not match the URL we set with its account's token`) : { params: matched, account, url };
}

const samePlace = (a: ProviderConnection, b: ProviderConnection) => a.accountId === b.accountId && a.subAccountId === b.subAccountId;

async function accountHolds(store: Store, number: string, accountSid: string | undefined): Promise<boolean> {
  const kept = await store.number(number);
  return kept === null || kept.accountSid === accountSid;
}

export function textRoutes(options: FrontOptions): FrontRoute[] {
  const fail = (error: unknown) => options.onError?.(error);

  async function hand(number: string, params: Record<string, string>, url: string, connection: ProviderConnection): Promise<Response> {
    const secret = connection.secrets[0];
    if (secret === undefined) return refused();
    const payload = JSON.stringify(params);
    const answer = await options.deliver(CONVERSATIONS_RECEIVE, JSON.stringify({ provider: PROVIDER, connection: number, payload, signature: twilioSignature(secret, url, params) }));
    if (answer.ok) return twiml();
    if (refusedForNow(answer.status, await refusalCode(answer))) return new Response(null, { status: 503 });
    return refused();
  }

  async function withMedia(params: Record<string, string>, account: ProviderConnection): Promise<Record<string, string> | null> {
    const out = { ...params };
    const count = Number(params['NumMedia'] ?? '0');
    const owner = { account: params['AccountSid'] ?? '', token: account.secrets[0] ?? '' };
    if (count > 0 && (owner.account === '' || owner.token === '')) return null;
    for (let i = 0; i < count; i++) {
      const link = params[`MediaUrl${i}`];
      if (link === undefined) return null;
      let file: { contentType: string; content: Buffer };
      try {
        file = await options.client.fetchFile(link, INBOUND_MEDIA_BYTES, owner);
      } catch (error) {
        if (error instanceof NotAccountFile) return null;
        throw error;
      }
      const type = params[`MediaContentType${i}`] ?? file.contentType;
      out[`MediaUrl${i}`] = `data:${type};base64,${file.content.toString('base64')}`;
    }
    return out;
  }

  return [
    {
      path: TEXTS_PATH,
      method: 'POST',
      async fetch(request) {
        try {
          const verified = await verifiedPost(options, request, TEXTS_PATH, InboundText);
          if (verified === null) return refused();
          const number = verified.params['To'];
          const connection = number === undefined ? null : await options.findConnection(PROVIDER, number);
          if (number === undefined || connection === null || !samePlace(connection, verified.account) || !(await accountHolds(options.store, number, verified.params['AccountSid']))) return refused();
          const params = await withMedia(forConversations(verified.params, false), verified.account);
          if (params === null) return refused();
          return await hand(number, params, verified.url, connection);
        } catch (error) {
          fail(error);
          return new Response(null, { status: 503 });
        }
      },
    },
    {
      path: TEXT_STATUS_PATH,
      method: 'POST',
      async fetch(request) {
        try {
          const verified = await verifiedPost(options, request, TEXT_STATUS_PATH, TextStatus);
          if (verified === null) return refused();
          const from = verified.params['From'];
          const sender = new URL(request.url).searchParams.get('sender');
          if (sender !== null) {
            const named = SENDER_REF.test(sender) ? await options.store.senderName(sender) : null;
            const connection = named === null ? null : await options.findConnection(PROVIDER, sender);
            if (named === null || connection === null || from === undefined || from.startsWith('+') || named.accountSid !== verified.params['AccountSid'] || !samePlace(connection, verified.account)) return refused();
            return await hand(sender, { ...forConversations(verified.params, true), From: sender }, `${options.hookBase.replace(/\/+$/, '')}${TEXT_STATUS_PATH}`, connection);
          }
          if (from === undefined || !from.startsWith('+')) return refused();
          const connection = await options.findConnection(PROVIDER, from);
          if (connection === null || !samePlace(connection, verified.account) || !(await accountHolds(options.store, from, verified.params['AccountSid']))) return refused();
          return await hand(from, forConversations(verified.params, true), verified.url, connection);
        } catch (error) {
          fail(error);
          return new Response(null, { status: 503 });
        }
      },
    },
    {
      path: `${MEDIA_PATH}/*`,
      method: 'GET',
      async fetch(request) {
        const token = new URL(request.url).pathname.slice(MEDIA_PATH.length + 1);
        return stagedMedia(await options.store.media(token).catch(() => null));
      },
    },
  ];
}

const SHOWN = /^(image\/(jpeg|jpg|png|gif|bmp|tiff|heic|heif|webp)|video\/[a-z0-9.-]+|audio\/[a-z0-9.-]+|application\/pdf|text\/(vcard|x-vcard))$/;

export function stagedMedia(file: { contentType: string; content: Buffer } | null): Response {
  const headers = { 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' };
  if (file === null) return new Response(null, { status: 404, headers });
  const type = (file.contentType.split(';')[0] ?? '').trim().toLowerCase();
  const shown = SHOWN.test(type);
  const written = file.contentType.includes(',') ? type : file.contentType;
  return new Response(new Uint8Array(file.content), {
    status: 200,
    headers: { ...headers, 'content-type': shown ? written : 'application/octet-stream', ...(shown ? {} : { 'content-disposition': 'attachment' }) },
  });
}

export function textUrls(hookBase: string): string[] {
  const base = hookBase.replace(/\/+$/, '');
  return [`${base}${TEXTS_PATH}`, `${base}${TEXT_STATUS_PATH}`];
}
