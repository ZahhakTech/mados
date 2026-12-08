// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { socketTransport, type Transport } from './http.ts';

export interface TwilioCredentials {
  accountSid: string;
  username: string;
  password: string;
}

export type TwilioHost = 'api' | 'messaging' | 'trusthub' | 'lookups' | 'numbers' | 'numbersUpload' | 'voice' | 'events' | 'pricing';

export const TWILIO_HOSTS: Readonly<Record<TwilioHost, string>> = {
  api: 'https://api.twilio.com',
  messaging: 'https://messaging.twilio.com',
  trusthub: 'https://trusthub.twilio.com',
  lookups: 'https://lookups.twilio.com',
  numbers: 'https://numbers.twilio.com',
  numbersUpload: 'https://numbers-upload.twilio.com',
  voice: 'https://voice.twilio.com',
  events: 'https://events.twilio.com',
  pricing: 'https://pricing.twilio.com',
};

export class NotAccountFile extends Error {
  override readonly name = 'NotAccountFile';
}

const ACCOUNT_FILE = /^\/2010-04-01\/Accounts\/(AC[0-9a-f]{32})\/(?:Messages\/(?:MM|SM)[0-9a-f]{32}\/Media\/ME[0-9a-f]{32}|Recordings\/RE[0-9a-f]{32}\.mp3)$/;

export class TwilioError extends Error {
  override readonly name = 'TwilioError';
  readonly status: number;
  readonly code: string | null;
  readonly retryAfterSeconds: number | undefined;
  constructor(status: number, message: string, code: string | null, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type Form = Readonly<Record<string, string | number | boolean | readonly string[] | undefined | null>>;

export interface Call {
  host?: TwilioHost;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  form?: Form;
  query?: Form;
  json?: unknown;
  multipart?: { fields: Readonly<Record<string, string>>; fileField: string; file: { fileName: string; contentType: string; content: Buffer } };
  beforeWrite?: () => boolean;
  timeoutMs?: number;
  auth?: { username: string; password: string };
  parent?: string;
}

export interface SignIn {
  username: string;
  password: string;
}

export interface TwilioClient {
  readonly accountSid: string;
  readonly parents: readonly string[];
  call(request: Call): Promise<unknown>;
  fetchFile(url: string, maxBytes: number, owner: { account: string; token: string }): Promise<{ contentType: string; content: Buffer }>;
  url(host: TwilioHost, path: string): string;
}

export interface ClientOptions {
  credentials: TwilioCredentials;
  parents?: readonly TwilioCredentials[];
  signIn?: (account: string) => Promise<SignIn | null>;
  hosts?: Partial<Record<TwilioHost, string>>;
  transport?: Transport;
  timeoutMs?: number;
}

export function accountIn(path: string): string | null {
  return /\/2010-04-01\/Accounts\/(AC[0-9a-f]{32})(?:[/.]|$)/.exec(path)?.[1] ?? null;
}

export function encodeForm(form: Form): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(form)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) for (const item of value as readonly string[]) params.append(name, item);
    else params.append(name, String(value));
  }
  return params.toString();
}

async function bodyOf(request: Call): Promise<{ body: Buffer | null; contentType: string | null }> {
  if (request.json !== undefined) return { body: Buffer.from(JSON.stringify(request.json), 'utf8'), contentType: 'application/json' };
  if (request.multipart) {
    const data = new FormData();
    for (const [name, value] of Object.entries(request.multipart.fields)) data.append(name, value);
    const { file } = request.multipart;
    data.append(request.multipart.fileField, new Blob([new Uint8Array(file.content)], { type: file.contentType }), file.fileName);
    const encoded = new Request('http://multipart.invalid/', { method: 'POST', body: data });
    return { body: Buffer.from(await encoded.arrayBuffer()), contentType: encoded.headers.get('content-type') };
  }
  return request.form ? { body: Buffer.from(encodeForm(request.form), 'utf8'), contentType: 'application/x-www-form-urlencoded' } : { body: null, contentType: null };
}

function parse(body: Buffer): unknown {
  if (body.length === 0) return null;
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

export function createClient(options: ClientOptions): TwilioClient {
  const transport = options.transport ?? socketTransport;
  const hosts = { ...TWILIO_HOSTS, ...options.hosts };
  const basic = (username: string, password: string) => `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const auth = basic(options.credentials.username, options.credentials.password);
  const parents = new Map<string, string>([[options.credentials.accountSid, auth], ...(options.parents ?? []).map((p) => [p.accountSid, basic(p.username, p.password)] as const)]);
  const authFor = async (account: string | null): Promise<string> => {
    if (account === null) return auth;
    const parent = parents.get(account);
    if (parent !== undefined) return parent;
    const found = options.signIn ? await options.signIn(account) : null;
    return found === null ? auth : basic(found.username, found.password);
  };
  const timeoutMs = options.timeoutMs ?? 15_000;
  const url = (host: TwilioHost, path: string) => `${hosts[host].replace(/\/+$/, '')}${path}`;
  return {
    accountSid: options.credentials.accountSid,
    parents: [...parents.keys()],
    url,
    async call(request) {
      const query = request.query ? encodeForm(request.query) : '';
      const { body, contentType } = await bodyOf(request);
      const answer = await transport({
        method: request.method,
        url: `${url(request.host ?? 'api', request.path)}${query === '' ? '' : `?${query}`}`,
        headers: { authorization: request.auth ? basic(request.auth.username, request.auth.password) : await authFor(request.parent ?? accountIn(request.path)), accept: 'application/json', ...(contentType === null ? {} : { 'content-type': contentType }) },
        body,
        timeoutMs: request.timeoutMs ?? timeoutMs,
        ...(request.beforeWrite ? { beforeWrite: request.beforeWrite } : {}),
      });
      const json = parse(answer.body);
      if (answer.status >= 200 && answer.status < 300) return json;
      const err = (json ?? {}) as { code?: unknown; message?: unknown };
      const retry = Number(answer.headers['retry-after']);
      throw new TwilioError(
        answer.status,
        typeof err.message === 'string' && err.message !== '' ? err.message : `The carrier answered ${answer.status}.`,
        typeof err.code === 'number' || typeof err.code === 'string' ? String(err.code) : null,
        Number.isFinite(retry) && retry > 0 ? retry : undefined,
      );
    },
    async fetchFile(link, maxBytes, owner) {
      let target: URL;
      try {
        target = new URL(link);
      } catch {
        throw new NotAccountFile('The file address is not a URL.');
      }
      if (target.origin !== new URL(hosts.api).origin || target.username !== '' || target.password !== '' || target.search !== '' || target.hash !== '' || ACCOUNT_FILE.exec(target.pathname)?.[1] !== owner.account) {
        throw new NotAccountFile("The file address is not one of the posting account's own media or recordings.");
      }
      const first = { authorization: basic(owner.account, owner.token) };
      for (let hop = 0; hop < 2; hop++) {
        const answer = await transport({ method: 'GET', url: target.toString(), headers: hop === 0 ? first : {}, body: null, timeoutMs, maxBytes });
        if (answer.status >= 300 && answer.status < 400 && answer.headers['location'] && hop === 0) {
          target = new URL(answer.headers['location'], target);
          if (target.protocol !== 'https:' && target.protocol !== new URL(link).protocol) break;
          continue;
        }
        if (answer.status < 200 || answer.status >= 300) throw new TwilioError(answer.status, `The carrier's file answered ${answer.status}.`, null);
        return { contentType: (answer.headers['content-type'] ?? 'application/octet-stream').split(';')[0]?.trim() ?? 'application/octet-stream', content: answer.body };
      }
      throw new TwilioError(502, "The carrier's file could not be reached.", null);
    },
  };
}
