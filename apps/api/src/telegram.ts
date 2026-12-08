// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import type { Network } from '@mados/code-runtime';
import type { ChannelProvider } from '@mados/conversations';
import type { SendProvider, SendRequest } from '@mados/engine';
import { imageSize } from '@mados/media';
import { Unreached, callerFor, obj, str, type Call } from '@mados/networks';

const HOST = 'api.telegram.org';
const TOKEN = /^(\d+):[a-zA-Z0-9_-]+$/;
const DOWNLOAD_LIMIT = 20 * 1024 * 1024;
export const TELEGRAM_PATH = '/hooks/telegram';

export async function telegramUpdate(request: Request, deliver: (body: string, headers: Record<string, string>) => Promise<Response>): Promise<Response> {
  const bot = new URL(request.url).pathname.split('/').at(-1);
  const secret = request.headers.get('x-telegram-bot-api-secret-token');
  if (!bot || !/^\d+$/.test(bot) || !secret) return new Response(null, { status: 401 });
  const body = JSON.stringify({ provider: 'telegram', connection: bot, payload: await request.text() });
  const answer = await deliver(body, { 'x-telegram-bot-api-secret-token': secret });
  return new Response(null, { status: answer.status });
}

async function fileKind(contentType: string, bytes: Buffer): Promise<'photo' | 'video' | 'audio' | 'voice' | 'document'> {
  switch (contentType.toLowerCase().split(';')[0]) {
    case 'image/jpeg':
    case 'image/png': {
      if (bytes.length > 10 * 1024 * 1024) return 'document';
      const size = await imageSize(bytes, contentType);
      if (size && (size.width + size.height > 10000 || Math.max(size.width, size.height) > 20 * Math.min(size.width, size.height))) return 'document';
      return 'photo';
    }
    case 'video/mp4': return 'video';
    case 'audio/mpeg':
    case 'audio/mp4': return 'audio';
    case 'audio/ogg': return 'voice';
    default: return 'document';
  }
}

async function sendCall(request: SendRequest): Promise<{ method: string; data: Pick<Call, 'json' | 'bytes' | 'headers'> }> {
  const files = await Promise.all((request.media ?? []).map(async (file) => {
    const bytes = Buffer.from(file.contentBase64, 'base64');
    return { file, bytes, kind: await fileKind(file.contentType, bytes) };
  }));
  const first = files[0];
  if (!first) return { method: 'sendMessage', data: { json: { chat_id: request.to, text: request.body } } };
  const form = new FormData();
  form.set('chat_id', request.to);
  const album = files.length > 1;
  const documents = album && !(files.every(({ kind }) => kind === 'photo' || kind === 'video') || files.every(({ kind }) => kind === 'audio'));
  const media = files.map(({ file, bytes, kind: fileType }, i) => {
    const kind = documents ? 'document' : fileType;
    const field = album ? `file${i}` : kind;
    form.set(field, new Blob([bytes], { type: file.contentType }), file.fileName);
    return { type: kind, media: `attach://${field}`, ...(i === 0 ? { caption: request.body } : {}) };
  });
  if (album) form.set('media', JSON.stringify(media));
  else form.set('caption', request.body);
  const encoded = new Response(form);
  const methods = { photo: 'sendPhoto', video: 'sendVideo', audio: 'sendAudio', voice: 'sendVoice', document: 'sendDocument' };
  return { method: album ? 'sendMediaGroup' : methods[first.kind], data: { headers: { 'content-type': encoded.headers.get('content-type') ?? '' }, bytes: new Uint8Array(await encoded.arrayBuffer()) } };
}

export function telegramMessaging(network: Network, hookBase: string, secretKey: Buffer): { connector: ChannelProvider; provider: SendProvider } {
  const call = callerFor(network, [HOST]);
  const endpoint = (token: string, method: string) => `https://${HOST}/bot${token}/${method}`;
  async function ask(token: string, method: string, json: unknown = {}) {
    const answer = await call({ url: endpoint(token, method), method: 'POST', json }).catch(() => null);
    const body = obj(answer?.json());
    if (!answer || answer.status >= 500 || (answer.status === 200 && typeof body['ok'] !== 'boolean')) throw new Unreached(`Telegram did not answer ${method}.`, false);
    if (answer.status === 401) throw new Error('Telegram rejected this token. Reconnect the bot with its current token from BotFather.');
    if (answer.status !== 200 || body['ok'] !== true) throw new Error(`Telegram refused ${method} (HTTP ${answer.status}).`);
    return body['result'];
  }
  const connector: ChannelProvider = {
    async connect(credentials, options) {
      const token = credentials['token']?.trim() ?? '';
      if (!TOKEN.test(token) || !options.place) return { ok: false, reason: 'Paste the bot token from BotFather.' };
      const bot = obj(await ask(token, 'getMe').catch(() => null));
      if (bot['is_bot'] !== true || String(bot['id']) !== token.split(':')[0]) return { ok: false, reason: 'Telegram could not verify the bot token with getMe.' };
      const externalId = String(bot['id']);
      const username = str(bot['username']);
      const address = username ? `@${username}` : null;
      const name = str(bot['first_name']) ?? address ?? externalId;
      const webhookSecret = createHmac('sha256', secretKey).update(`${options.place.subAccountId}/${externalId}`).digest('base64url');
      return { ok: true, accounts: [{ channel: 'telegram', externalId, name, address, displayName: name, abilities: ['text', 'media'], key: token, webhookSecret }], offered: [] };
    },
    async webhook(token, accountId, secret, newAccount = false) {
      const bot = TOKEN.exec(token)?.[1];
      if (!bot) throw new Error('Reconnect with the bot token from BotFather.');
      const url = new URL(`${TELEGRAM_PATH}/${bot}`, hookBase);
      url.searchParams.set('account', accountId);
      const read = async () => {
        const current = obj(await ask(token, 'getWebhookInfo'))['url'];
        if (typeof current !== 'string') throw new Error('Telegram did not give the current webhook address.');
        return current;
      };
      if (secret === null && await read() !== url.href) return;
      const method = secret === null ? 'deleteWebhook' : 'setWebhook';
      const params = secret === null ? {} : { url: url.href, secret_token: secret, allowed_updates: ['message', 'edited_message'], max_connections: 1, drop_pending_updates: newAccount };
      try {
        await ask(token, method, params);
      } catch (error) {
        if (!(error instanceof Unreached)) throw error;
        if (await read() !== (secret === null ? '' : url.href)) throw new Error(`Telegram did not confirm the webhook after ${method}.`, { cause: error });
      }
    },
    async media({ key, source, maxBytes }) {
      if (!key || !TOKEN.test(key) || !source.id) return null;
      const file = obj(await ask(key, 'getFile', { file_id: source.id }));
      const path = str(file['file_path']);
      const limit = Math.min(maxBytes ?? DOWNLOAD_LIMIT, DOWNLOAD_LIMIT);
      if (!path || Number(file['file_size']) > limit) return null;
      const answer = await call({ method: 'GET', url: `https://${HOST}/file/bot${key}/${path}`, maxBytes: limit }).catch(() => null);
      if (!answer || answer.status !== 200) return null;
      return { fileName: source.fileName ?? 'file', contentType: answer.headers.get('content-type') ?? source.contentType ?? 'application/octet-stream', contentBase64: Buffer.from(answer.bytes).toString('base64') };
    },
  };
  const provider: SendProvider = {
    async send(request, options) {
      const token = request.headers?.['authorization']?.replace(/^Bearer /, '') ?? '';
      if (!TOKEN.test(token) || token.split(':')[0] !== request.account) return { status: 'refused', reason: 'Reconnect this Telegram bot with its BotFather token.' };
      const files = request.media ?? [];
      const limit = files.length ? 1024 : 4096;
      if ([...request.body].length > limit) return { status: 'refused', reason: `Telegram takes up to ${limit} characters ${files.length ? 'in a caption' : 'in a message'}.` };
      if (files.length > 10) return { status: 'refused', reason: 'Telegram takes up to ten files in an album.' };
      const { method, data } = await sendCall(request);
      let wrote = false;
      const guarded = callerFor({
        lookup: (host) => network.lookup(host),
        send: (address, outgoing) => {
          if (!options.mayWrite()) throw new Error('The send lease ended.');
          wrote = true;
          return network.send(address, outgoing);
        },
      }, [HOST]);
      const answer = await guarded({ method: 'POST', url: endpoint(token, method), timeoutMs: options.timeoutMs, ...data }).catch(() => null);
      if (!answer) return { status: wrote ? 'uncertain' : 'not_written' };
      const body = obj(answer.json());
      if (answer.status >= 500) return { status: 'uncertain' };
      if (answer.status === 429) {
        const after = obj(body['parameters'])['retry_after'];
        return { status: 'throttled', ...(typeof after === 'number' ? { retryAfterSeconds: after } : {}) };
      }
      if (body['ok'] === false) return { status: 'refused', reason: (str(body['description']) ?? 'Telegram refused the message.').replaceAll(token, '…'), code: answer.status === 401 ? 'revoked' : String(typeof body['error_code'] === 'number' ? body['error_code'] : answer.status) };
      const result = body['result'];
      const id = obj(Array.isArray(result) ? result[0] : result)['message_id'];
      return body['ok'] === true && typeof id === 'number' ? { status: 'sent', providerId: `${request.to}:${id}` } : { status: 'uncertain' };
    },
    lookup: () => Promise.resolve({ unknown: true }),
  };
  return { connector, provider };
}
