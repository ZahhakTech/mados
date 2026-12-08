// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineAttemptLimit, type ToolContext } from '@mados/tools';

export const TRACKING_ADDRESS = defineAttemptLimit({
  name: 'sites.tracking-address',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 120, pauseMs: 60_000, quietMs: 60_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many tracking calls from here: try again in a minute.',
});

export const TRACKING_KEY = defineAttemptLimit({
  name: 'sites.tracking-key',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 6_000, pauseMs: 60_000, quietMs: 60_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'This website sent more tracking calls than a minute takes: try again in a minute.',
});

export const IDENTIFY_ADDRESS = defineAttemptLimit({
  name: 'sites.tracking-identify',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 20, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many visitors were named from here: try again in an hour.',
});

export const TRACKING_LIMITS = [TRACKING_ADDRESS, TRACKING_KEY] as const;

export async function countTracking(context: ToolContext, options: { ceiling?: boolean } = {}): Promise<void> {
  const minute = String(Math.floor(context.now() / 60_000));
  if (context.clientAddress) await context.attempts.count(TRACKING_ADDRESS, `${minute}\n${context.clientAddress}`);
  if (options.ceiling !== false) await context.attempts.count(TRACKING_KEY, minute);
}
