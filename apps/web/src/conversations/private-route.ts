// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Message } from './types.ts';

export const META_COMMENT_CHANNELS: ReadonlySet<string> = new Set(['facebook', 'instagram']);

const HOUR = 3_600_000;
const DIRECT_HOURS = 7 * 24;
const PRIVATE_REPLY_HOURS = 7 * 24;

export type PrivateRoute =
  | { kind: 'direct' }
  | { kind: 'private-reply'; comment: Message }
  | { kind: 'closed'; wrote: boolean }
  | { kind: 'unknown' };

export const DIRECT_DAYS = DIRECT_HOURS / 24;

export function privateRoute(thread: { messages: readonly Message[]; cursor: string | null } | undefined, accountId: string | null, now: number): PrivateRoute {
  if (!thread) return { kind: 'unknown' };
  if (thread.cursor !== null || accountId === null) return { kind: 'direct' };
  const heard = thread.messages.filter((m) => m.direction === 'inbound' && m.channelAccountId === accountId && m.deletedAt === null);
  if (!heard.some((m) => m.comment !== null)) return { kind: 'direct' };
  const age = (m: Message) => now - new Date(m.at).getTime();
  const direct = heard.findLast((m) => m.comment === null && m.kind === 'message');
  if (direct && age(direct) <= DIRECT_HOURS * HOUR) return { kind: 'direct' };
  const comment = heard.findLast((m) => m.comment !== null && m.comment.privateReplyId === null && age(m) <= PRIVATE_REPLY_HOURS * HOUR);
  if (comment) return { kind: 'private-reply', comment };
  return { kind: 'closed', wrote: direct !== undefined };
}
