// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes, createHash, randomUUID } from 'node:crypto';

const INSTANCE_HEADER = 'x-mados-instance-host';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const ACCESS_SECONDS = 300;

export interface IssuedRefresh {
  token: string;
  instance: string;
  host: string;
  clientId: string;
  subject: string;
}

export interface FakeZitadelRequest {
  method: string;
  path: string;
  host: string;
  grant: string | null;
  status: number;
}

export interface FakeZitadelTokens {
  readonly origin: string;
  fetch: typeof fetch;
  code(o: { host: string; clientId: string; subject: string; scope?: string; redirectUri?: string }): { code: string; verifier: string; redirectUri: string };
  approvedDevice(o: { host: string; clientId: string; subject: string; scope?: string }): string;
  deactivate(host: string, subject: string): void;
  reactivate(host: string, subject: string): void;
  readonly issued: readonly IssuedRefresh[];
  readonly revoked: readonly { token: string; clientId: string; host: string }[];
  readonly requests: readonly FakeZitadelRequest[];
  live(token: string): boolean;
  holdRefreshes(n: number): void;
}

interface Code {
  instance: string;
  host: string;
  clientId: string;
  subject: string;
  scope: string;
  redirectUri: string;
  challenge: string;
  used: boolean;
}

interface Refresh {
  instance: string;
  host: string;
  clientId: string;
  subject: string;
  scope: string;
  used: boolean;
  revoked: boolean;
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'RS256', kid: 'fake', typ: 'JWT' })}.${b64(claims)}.${randomBytes(32).toString('base64url')}`;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
const refusal = (status: number, error: string, description: string) => json(status, { error, error_description: description });

export function fakeZitadelTokens(options: { instanceOf(domain: string): string; origin?: string; now?: () => number }): FakeZitadelTokens {
  const origin = options.origin ?? 'https://zitadel.internal';
  const now = options.now ?? Date.now;
  const codes = new Map<string, Code>();
  const devices = new Map<string, Omit<Code, 'redirectUri' | 'challenge'>>();
  const refreshes = new Map<string, Refresh>();
  const inactive = new Set<string>();
  const issued: IssuedRefresh[] = [];
  const revoked: { token: string; clientId: string; host: string }[] = [];
  const requests: FakeZitadelRequest[] = [];
  let hold: { left: number; waiting: (() => void)[] } | null = null;

  const personKey = (instance: string, subject: string) => `${instance} ${subject}`;
  const instanceOfHost = (host: string) => options.instanceOf(host.replace(/:\d+$/, ''));

  async function formOf(request: Request): Promise<URLSearchParams> {
    const form = new URLSearchParams();
    const type = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (['POST', 'PUT', 'PATCH'].includes(request.method) && type === 'application/x-www-form-urlencoded') {
      for (const [k, v] of new URLSearchParams(await request.text())) form.append(k, v);
    }
    for (const [k, v] of new URL(request.url).searchParams) form.append(k, v);
    return form;
  }

  function clientOf(request: Request, form: URLSearchParams): string | null {
    const basic = /^Basic\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (basic) {
      const decoded = Buffer.from(basic, 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      return colon < 0 ? null : decodeURIComponent(decoded.slice(0, colon));
    }
    return form.get('client_id');
  }

  function tokens(o: { instance: string; host: string; clientId: string; subject: string; scope: string }): Response {
    const iat = Math.floor(now() / 1000);
    const iss = `https://${o.host}`;
    const body: Record<string, unknown> = {
      access_token: jwt({ aud: [o.clientId, 'staff-project'], client_id: o.clientId, exp: iat + ACCESS_SECONDS, iat, iss, jti: randomUUID(), nbf: iat, sub: o.subject }),
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
      scope: o.scope,
    };
    if (o.scope.split(' ').includes('openid')) body['id_token'] = jwt({ iss, sub: o.subject, aud: [o.clientId], azp: o.clientId, client_id: o.clientId, exp: iat + ACCESS_SECONDS, iat, auth_time: iat, amr: ['pwd'] });
    if (o.scope.split(' ').includes('offline_access')) {
      const token = randomBytes(48).toString('base64url');
      refreshes.set(token, { instance: o.instance, host: o.host, clientId: o.clientId, subject: o.subject, scope: o.scope, used: false, revoked: false });
      issued.push({ token, instance: o.instance, host: o.host, clientId: o.clientId, subject: o.subject });
      body['refresh_token'] = token;
    }
    return json(200, body);
  }

  async function waitTurn(): Promise<void> {
    const held = hold;
    if (held === null) return;
    held.left -= 1;
    if (held.left <= 0) {
      hold = null;
      for (const go of held.waiting) go();
      return;
    }
    await new Promise<void>((resolve) => held.waiting.push(resolve));
  }

  async function token(request: Request, host: string, instance: string, form: URLSearchParams): Promise<Response> {
    const clientId = clientOf(request, form);
    if (clientId === null || clientId === '') return refusal(401, 'invalid_client', 'client_id missing');
    const grant = form.get('grant_type');
    if (grant === 'authorization_code') {
      const code = codes.get(form.get('code') ?? '');
      if (!code || code.used || code.instance !== instance || code.clientId !== clientId) return refusal(400, 'invalid_grant', 'Errors.AuthRequest.NotFound');
      code.used = true;
      if (code.redirectUri !== form.get('redirect_uri')) return refusal(400, 'invalid_grant', 'redirect_uri does not match');
      if (createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== code.challenge) return refusal(400, 'invalid_grant', 'invalid code challenge');
      if (inactive.has(personKey(instance, code.subject))) return refusal(400, 'invalid_grant', 'Errors.User.NotActive');
      return tokens({ instance, host, clientId, subject: code.subject, scope: code.scope });
    }
    if (grant === 'refresh_token') {
      await waitTurn();
      const old = refreshes.get(form.get('refresh_token') ?? '');
      if (!old || old.used || old.revoked || old.instance !== instance || old.clientId !== clientId) return refusal(400, 'invalid_grant', 'Errors.OIDCSession.RefreshTokenInvalid');
      if (inactive.has(personKey(instance, old.subject))) return refusal(400, 'invalid_grant', 'Errors.User.NotActive');
      old.used = true;
      return tokens({ instance, host, clientId, subject: old.subject, scope: old.scope });
    }
    if (grant === DEVICE_GRANT) {
      const device = devices.get(form.get('device_code') ?? '');
      if (!device || device.used || device.instance !== instance || device.clientId !== clientId) return refusal(400, 'invalid_grant', 'device code not valid');
      device.used = true;
      if (inactive.has(personKey(instance, device.subject))) return refusal(400, 'invalid_grant', 'Errors.User.NotActive');
      return tokens({ instance, host, clientId, subject: device.subject, scope: device.scope });
    }
    return refusal(400, 'unsupported_grant_type', `${grant ?? ''} is not supported`);
  }

  function revoke(request: Request, host: string, instance: string, form: URLSearchParams): Response {
    const clientId = clientOf(request, form);
    if (clientId === null || clientId === '') return refusal(401, 'invalid_client', 'client_id missing');
    const value = form.get('token') ?? '';
    const known = refreshes.get(value);
    if (known && known.instance === instance) {
      if (known.clientId !== clientId) return refusal(400, 'invalid_request', 'the token was issued to another client');
      known.revoked = true;
      revoked.push({ token: value, clientId, host });
    }
    return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
  }

  const fetchFake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== origin) throw new TypeError(`fetch failed: the fake Zitadel serves ${origin} only, not ${url.origin}`);
    const domain = request.headers.get(INSTANCE_HEADER) ?? '';
    const host = request.headers.get('x-mados-public-host') ?? domain;
    const instance = options.instanceOf(domain);
    const form = await formOf(request);
    let answer: Response;
    if (url.pathname === '/oauth/v2/token') answer = await token(request, host, instance, form);
    else if (url.pathname === '/oauth/v2/revoke') answer = revoke(request, host, instance, form);
    else answer = refusal(404, 'not_found', `${url.pathname} is not served by this fake`);
    requests.push({ method: request.method, path: url.pathname, host, grant: form.get('grant_type'), status: answer.status });
    return answer;
  };

  return {
    origin,
    fetch: fetchFake,
    code(o) {
      const verifier = randomBytes(32).toString('base64url');
      const redirectUri = o.redirectUri ?? `https://${o.host}/auth/callback`;
      const code = randomBytes(24).toString('base64url');
      codes.set(code, {
        instance: instanceOfHost(o.host),
        host: o.host,
        clientId: o.clientId,
        subject: o.subject,
        scope: o.scope ?? 'openid profile email offline_access',
        redirectUri,
        challenge: createHash('sha256').update(verifier).digest('base64url'),
        used: false,
      });
      return { code, verifier, redirectUri };
    },
    approvedDevice(o) {
      const code = randomBytes(24).toString('base64url');
      devices.set(code, { instance: instanceOfHost(o.host), host: o.host, clientId: o.clientId, subject: o.subject, scope: o.scope ?? 'openid profile email offline_access', used: false });
      return code;
    },
    deactivate(host, subject) {
      inactive.add(personKey(instanceOfHost(host), subject));
    },
    reactivate(host, subject) {
      inactive.delete(personKey(instanceOfHost(host), subject));
    },
    issued,
    revoked,
    requests,
    live(value) {
      const known = refreshes.get(value);
      return known !== undefined && !known.used && !known.revoked && !inactive.has(personKey(known.instance, known.subject));
    },
    holdRefreshes(n) {
      hold = { left: n, waiting: [] };
    },
  };
}
