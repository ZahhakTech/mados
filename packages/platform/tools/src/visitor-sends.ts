// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { normaliseEmail } from '@mados/shared';
import { visitorNetwork } from '@mados/shared/network';
import { defineAttemptLimit, type AttemptLimit } from './attempts.ts';
import type { ToolContext } from './define-tool.ts';
import { ToolError } from './errors.ts';

const HOUR = 3_600_000;
const limit = (name: string, pauseMs: number, message: string) =>
  defineAttemptLimit({ name, per: 'place', rule: { slowAfter: null, pauseAfter: 10, pauseMs, quietMs: pauseMs }, past: 'skip', onPass: 'none', message });
const TO = limit('visitor-sends.recipient', 24 * HOUR, 'Too many messages were asked for this address or number. Try again tomorrow.');
const FROM = limit('visitor-sends.visitor', HOUR, 'Too many messages were asked for from here. Try again in an hour.');

export const VISITOR_SENDS: readonly AttemptLimit[] = [TO, FROM];

export async function countVisitorSends(context: ToolContext, recipients: readonly string[], visitor?: string | null): Promise<ToolError | null> {
  const from = visitor !== undefined ? visitor : context.clientAddress ? visitorNetwork(context.clientAddress) : null;
  for (const to of new Set(recipients.map((r) => (r.includes('@') ? (normaliseEmail(r) ?? r.trim().toLowerCase()) : r.replace(/[^0-9+]/g, ''))))) {
    for (const [counted, key] of [[FROM, from], [TO, to]] as const) {
      const got = key === null || key === '' ? null : await context.attempts.count(counted, key);
      if (got !== null && 'skipped' in got) return new ToolError({ code: 'quota_exceeded', message: counted.message, retryAfterSeconds: got.wait });
    }
  }
  return null;
}
