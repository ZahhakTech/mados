// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { loggedPath } from '@mados/shared/log';
import type pg from 'pg';
import { log, reportError } from './log.ts';

const WEBHOOK_PATHS = ['/twilio/', '/telnyx/', '/meta/webhook', '/hooks/', '/ses/sns', '/github/events', '/relay/v1/event', '/calendars/outlook/', '/calendars/zoom/', '/conversations/events/receive', '/slack/events/receive'];

const KEPT_HEADERS = ['content-type', 'idempotency-key', 'x-twilio-signature', 'x-hub-signature', 'x-hub-signature-256', 'x-github-event', 'x-github-delivery', 'tiktok-signature', 'stripe-signature', 'telnyx-signature-ed25519', 'telnyx-timestamp',
  'x-amz-sns-message-type', 'x-amz-sns-message-id', 'x-amz-sns-topic-arn', 'x-zm-signature', 'x-zm-request-timestamp', 'x-slack-signature', 'x-slack-request-timestamp', 'webhook-id', 'webhook-timestamp', 'webhook-signature', 'relay-key', 'x-mados-signature', 'x-routine-signature'];

const MAX_BODY_BYTES = 1024 * 1024;

const BODY_CREDENTIAL_PATHS = ['/hooks/google-ads/'];

export type Answered = (answer: Response | Error) => void;

export type KeepRaw = (method: string, url: URL, headers: Headers, body: Buffer) => Promise<Answered | null>;

export function rawInbound(pool: pg.Pool, hookBase: string): KeepRaw {
  const hookHost = new URL(hookBase).host;
  return async (method, url, headers, body) => {
    if (method !== 'POST' || url.host !== hookHost || !WEBHOOK_PATHS.some((p) => url.pathname.startsWith(p))) return null;
    const id = newId();
    const path = `${url.pathname}${url.search}`;
    const kept = Object.fromEntries(KEPT_HEADERS.flatMap((name) => (headers.has(name) ? [[name, headers.get(name)]] : [])));
    const row = [id, method, url.host, path, kept, body.length > MAX_BODY_BYTES || BODY_CREDENTIAL_PATHS.some((p) => url.pathname.startsWith(p)) ? null : body];
    const inserted = pool.query('INSERT INTO inbound_requests (id, method, host, path, headers, body) VALUES ($1, $2, $3, $4, $5, $6)', row).then(() => true, (error: unknown) => (reportError('keeping an inbound request', error), false));
    let waited: NodeJS.Timeout | undefined;
    await Promise.race([inserted, new Promise((done) => (waited = setTimeout(done, 1_000)))]);
    clearTimeout(waited);
    return (answer) => {
      const code = answer instanceof Error ? null : answer.status;
      const status = code === null ? 'failed' : code >= 200 && code < 300 ? 'processed' : code === 401 || code === 403 ? 'rejected' : 'failed';
      if (status === 'failed') log('WARNING', 'an inbound request failed', { id, path: loggedPath(path), status: code });
      try {
        const words = answer instanceof Error ? answer.message : status === 'failed' ? answer.clone().text() : null;
        void Promise.all([inserted, words])
          .then(([ok, error]) => (ok ? pool.query('UPDATE inbound_requests SET status = $2, response_status = $3, error = $4 WHERE id = $1', [id, status, code, error?.slice(0, 2000) ?? null]) : null))
          .catch((error: unknown) => reportError('marking an inbound request', error));
      } catch (error) {
        reportError('marking an inbound request', error);
      }
    };
  };
}
