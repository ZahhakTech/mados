// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { Trouble, kindOfStatus, obj, retryAfter, str, type Answer, type Call, type Caller } from '@mados/networks';

function said(answer: Answer): { message: string; reasons: string[]; code: string | undefined } {
  const body = obj(answer.json());
  const error = body['error'];
  const inner = obj(error);
  const reasons = (Array.isArray(inner['errors']) ? inner['errors'] : []).map((e) => str(obj(e)['reason']) ?? '');
  const code = typeof error === 'string' ? error : (str(inner['code']) ?? str(inner['status']) ?? (typeof body['code'] === 'number' ? String(body['code']) : undefined));
  const message = str(inner['message']) ?? str(body['error_description']) ?? str(body['message']) ?? (typeof error === 'string' ? error : answer.text().slice(0, 200));
  return { message, reasons, code };
}

export function clientRefused(answer: Answer, what: string): Trouble | null {
  const { message, code } = said(answer);
  if ((answer.status !== 400 && answer.status !== 401) || code !== 'invalid_client') return null;
  return new Trouble('unavailable', `${what}: ${answer.status} this server's app was refused (invalid_client: ${message}); fix its client id and secret`, { code });
}

export function troubleOf(answer: Answer, what: string, copyTarget?: 'calendar' | 'event'): Trouble {
  const { message, reasons, code } = said(answer);
  const reason = `${what}: ${answer.status} ${message}`;
  const extra = { code, retryAfterSeconds: retryAfter(answer) };
  const ours = clientRefused(answer, what);
  if (ours) return ours;
  if (answer.status === 400 && code === 'invalid_grant') return new Trouble('revoked', reason, extra);
  if (answer.status === 403 && reasons.some((r) => /ratelimit/i.test(r))) return new Trouble('throttled', reason, extra);
  const trouble = new Trouble(kindOfStatus(answer.status), reason, extra);
  if (copyTarget) {
    const permission = reasons.length ? reasons : [code ?? 'forbidden'];
    const denied = answer.status === 403 && permission.some(r => /^(forbidden|insufficientPermissions|requiredAccessLevel|PERMISSION_DENIED|ErrorAccessDenied|accessDenied)$/i.test(r));
    if ((copyTarget === 'calendar' && trouble.kind === 'gone') || denied) {
      return Object.assign(trouble, { name: 'CalendarWriteRefused' });
    }
  }
  return trouble;
}

export function copyAnswer(answer: Answer, what: string, target: 'calendar' | 'event'): Answer {
  if (answer.status >= 200 && answer.status < 300) return answer;
  throw troubleOf(answer, what, target);
}

export async function api(caller: Caller, call: Call, what: string, ok: (status: number) => boolean = (s) => s >= 200 && s < 300): Promise<Answer> {
  const answer = await caller(call);
  if (ok(answer.status)) return answer;
  throw troubleOf(answer, what);
}

export async function json(caller: Caller, call: Call, what: string): Promise<Record<string, unknown>> {
  return obj((await api(caller, call, what)).json());
}

export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function linkOn(url: string, host: string): URL | null {
  try {
    const link = new URL(url);
    return link.protocol === 'https:' && (link.hostname === host || link.hostname.endsWith(`.${host}`)) ? link : null;
  } catch {
    return null;
  }
}

export const orGone = (status: number): boolean => (status >= 200 && status < 300) || status === 404 || status === 410;

export function claimsOf(idToken: string | undefined): Record<string, unknown> {
  const part = idToken?.split('.')[1];
  if (part === undefined) return {};
  try {
    return obj(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));
  } catch {
    return {};
  }
}

export const idFrom = (ourId: string, length: number): string => createHash('sha256').update(ourId, 'utf8').digest('hex').slice(0, length);

export function tokensOf(body: Record<string, unknown>, now: number, what: string): { access: string; until: number; refresh: string | undefined; scope: string[]; idToken: string | undefined } {
  const access = str(body['access_token']);
  if (access === undefined) throw new Trouble('refused', `${what}: no access token`);
  const seconds = Number(body['expires_in']);
  return {
    access,
    until: now + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000,
    refresh: str(body['refresh_token']),
    scope: (str(body['scope']) ?? '').split(/[\s,]+/).filter(Boolean),
    idToken: str(body['id_token']),
  };
}

export const bearer = (token: string) => `Bearer ${token}`;
