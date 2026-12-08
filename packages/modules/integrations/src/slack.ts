// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SIGNED_TIMESTAMP_TOLERANCE_MS, ToolError, signatureMatches } from '@mados/tools';
import type { SlackApi } from './index.ts';

export const SLACK_CALLBACK_PATH = '/integrations/callback';
export const SLACK_NETWORK = 'slack';
export const SLACK_EVENTS_PATH = '/slack/events/receive';
export const SLACK_HOSTS: readonly string[] = ['slack.com'];
export const SLACK_SCOPES: readonly string[] = ['chat:write', 'channels:read', 'channels:join', 'channels:history'];

const API = 'https://slack.com/api/';
const AUTHORIZE = 'https://slack.com/oauth/v2/authorize';
const TIMEOUT_MS = 10_000;
const MAX_PAGES = 50;
const DEAD_TOKEN: ReadonlySet<string> = new Set(['token_revoked', 'invalid_auth', 'account_inactive', 'token_expired']);
const OUR_SETUP: ReadonlySet<string> = new Set(['bad_client_secret', 'invalid_client_id', 'bad_redirect_uri', 'oauth_authorization_url_mismatch']);
const TRANSIENT: ReadonlySet<string> = new Set(['ratelimited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']);

export interface SlackApp {
  clientId: string;
  clientSecret: string;
  signingSecret: string;
}

export function slackAppFromEnv(env: Readonly<Record<string, string | undefined>>): SlackApp | null {
  const clientId = env['MADOS_SLACK_CLIENT_ID']?.trim() ?? '';
  const clientSecret = env['MADOS_SLACK_CLIENT_SECRET']?.trim() ?? '';
  const signingSecret = env['MADOS_SLACK_SIGNING_SECRET']?.trim() ?? '';
  return clientId && clientSecret && signingSecret ? { clientId, clientSecret, signingSecret } : null;
}

export interface SlackCall {
  method: 'POST';
  url: string;
  headers?: Readonly<Record<string, string>>;
  form?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

export interface SlackAnswer {
  status: number;
  headers: ReadonlyMap<string, string>;
  json(): unknown;
}

export type SlackCaller = (call: SlackCall) => Promise<SlackAnswer>;

type Answered = { ok: true; body: Record<string, unknown> } | { ok: false; error: string; retryAfter?: number };

const field = (body: Record<string, unknown>, name: string): unknown => (Object.hasOwn(body, name) ? body[name] : undefined);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

function channelName(name: unknown): string | null {
  return typeof name === 'string' && /^[a-z0-9._-]+$/.test(name) ? `#${name}` : null;
}

export function slackWebApi(app: SlackApp, options: { caller: SlackCaller; redirectUri: string }): SlackApi {
  const { caller, redirectUri } = options;

  async function call(method: string, form: Readonly<Record<string, string>>, auth: { token: string } | 'app'): Promise<Answered> {
    const authorization = auth === 'app' ? `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}` : `Bearer ${auth.token}`;
    const answer = await caller({ method: 'POST', url: `${API}${method}`, headers: { authorization }, form, timeoutMs: TIMEOUT_MS });
    if (answer.status === 429) {
      const seconds = Number(answer.headers.get('retry-after') ?? '');
      return { ok: false, error: 'ratelimited', ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfter: seconds } : {}) };
    }
    const body = record(answer.json());
    if (answer.status !== 200 || typeof field(body, 'ok') !== 'boolean') throw new Error(`Slack's ${method} answered HTTP ${answer.status} without its answer.`);
    if (field(body, 'ok') === true) return { ok: true, body };
    return { ok: false, error: text(field(body, 'error')) ?? 'unknown_error' };
  }

  function unwell(method: string, refused: { error: string; retryAfter?: number }): ToolError | Error {
    if (refused.error === 'ratelimited') {
      return new ToolError({ code: 'quota_exceeded', message: 'Slack asked us to slow down; try again shortly.', ...(refused.retryAfter === undefined ? {} : { retryAfterSeconds: refused.retryAfter }) });
    }
    return new Error(`Slack's ${method} failed: ${refused.error}.`);
  }

  return {
    signingSecret: app.signingSecret,

    approvalUrl(state) {
      const url = new URL(AUTHORIZE);
      url.searchParams.set('client_id', app.clientId);
      url.searchParams.set('scope', SLACK_SCOPES.join(','));
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      return url.toString();
    },

    async exchange(code) {
      const granted = await call('oauth.v2.access', { code, redirect_uri: redirectUri }, 'app');
      if (!granted.ok) {
        if (TRANSIENT.has(granted.error)) throw unwell('oauth.v2.access', granted);
        if (OUR_SETUP.has(granted.error)) throw new Error(`Slack refused our Slack app's settings (${granted.error}): check MADOS_SLACK_CLIENT_ID, MADOS_SLACK_CLIENT_SECRET and the app's redirect URL.`);
        return null;
      }
      const token = text(field(granted.body, 'access_token'));
      const team = record(field(granted.body, 'team'));
      const workspace = text(field(team, 'id'));
      if (token === undefined || field(granted.body, 'token_type') !== 'bot' || workspace === undefined) throw new Error("Slack's oauth.v2.access answered no workspace bot token.");
      const ids: Record<string, string> = {};
      let cursor = '';
      for (let page = 0; page < MAX_PAGES; page++) {
        const listed = await call('conversations.list', { types: 'public_channel', exclude_archived: 'true', limit: '200', ...(cursor ? { cursor } : {}) }, { token });
        if (!listed.ok) throw TRANSIENT.has(listed.error) ? unwell('conversations.list', listed) : new Error(`Slack's conversations.list failed: ${listed.error}.`);
        const channels = field(listed.body, 'channels');
        for (const channel of Array.isArray(channels) ? channels : []) {
          const name = channelName(field(record(channel), 'name'));
          const id = text(field(record(channel), 'id'));
          if (name !== null && id !== undefined) ids[name] = id;
        }
        cursor = text(field(record(field(listed.body, 'response_metadata')), 'next_cursor')) ?? '';
        if (cursor === '') break;
      }
      const name = text(field(team, 'name'));
      return { workspace, ...(name === undefined ? {} : { name }), channels: Object.keys(ids), token, ids };
    },

    async join(token, channels) {
      for (const [name, id] of Object.entries(channels)) {
        const joined = await call('conversations.join', { channel: id }, { token });
        if (joined.ok) continue;
        if (TRANSIENT.has(joined.error)) throw unwell('conversations.join', joined);
        throw new ToolError({ code: 'invalid_input', message: `Slack did not let our Slack app join ${name} (${joined.error}).`, fields: [{ path: 'channels', message: `Slack did not let our Slack app join ${name}.` }] });
      }
    },

    async post(token, channel, message) {
      const sent = await call('chat.postMessage', { channel, text: message }, { token });
      if (!sent.ok) {
        if (DEAD_TOKEN.has(sent.error)) return { revoked: true };
        if (TRANSIENT.has(sent.error)) throw unwell('chat.postMessage', sent);
        throw new ToolError({ code: 'invalid_input', message: `Slack refused the post (${sent.error}). Check the channel in Slack, or connect Slack again.`, fields: [{ path: 'channel', message: `Slack refused the post (${sent.error}).` }], setup: true });
      }
      const at = text(field(sent.body, 'ts')) ?? '';
      const where = text(field(sent.body, 'channel')) ?? channel;
      const fallback = `https://slack.com/archives/${encodeURIComponent(where)}/p${at.replace('.', '')}`;
      try {
        const found = await call('chat.getPermalink', { channel: where, message_ts: at }, { token });
        const link = found.ok ? text(field(found.body, 'permalink')) : undefined;
        return { link: link?.startsWith('https://') ? link : fallback };
      } catch {
        return { link: fallback };
      }
    },

    async revoke(token) {
      const revoked = await call('auth.revoke', {}, { token });
      if (revoked.ok ? field(revoked.body, 'revoked') === true : DEAD_TOKEN.has(revoked.error)) return;
      if (revoked.ok) throw new Error("Slack's auth.revoke did not say it revoked the token.");
      throw TRANSIENT.has(revoked.error) ? unwell('auth.revoke', revoked) : new Error(`Slack's auth.revoke failed: ${revoked.error}.`);
    },
  };
}

export function slackSigned(signingSecret: string, request: { timestamp: string | null; signature: string | null; body: string }, now: number): boolean {
  const { timestamp, signature, body } = request;
  if (timestamp === null || !/^\d{1,15}$/.test(timestamp) || Math.abs(Number(timestamp) * 1000 - now) > SIGNED_TIMESTAMP_TOLERANCE_MS) return false;
  if (signature === null || !signature.startsWith('v0=')) return false;
  return signatureMatches(`v0:${timestamp}:${body}`, signature.slice(3), [signingSecret]);
}

export function slackHandshake(signingSecret: string, now: () => number): (request: Request) => Promise<Response | null> {
  return async (request) => {
    if (request.method !== 'POST') return null;
    const body = await request.clone().text();
    if (body.length > 10_000 || !body.includes('url_verification')) return null;
    let parsed: Record<string, unknown>;
    try {
      parsed = record(JSON.parse(body));
    } catch {
      return null;
    }
    const challenge = field(parsed, 'challenge');
    if (field(parsed, 'type') !== 'url_verification' || typeof challenge !== 'string' || challenge === '' || challenge.length > 500) return null;
    const signed = slackSigned(signingSecret, { timestamp: request.headers.get('x-slack-request-timestamp'), signature: request.headers.get('x-slack-signature'), body }, now());
    if (!signed) return null;
    return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  };
}
