// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { senderProven, type SenderAuthentication } from '@mados/shared';
import { untrustedIn, untrustedReason } from '@mados/tools';

export const ON_CALL = 'On a call, caller ID proves nothing about who is calling.';

const CHAT_TYPED = "The one writing does so from an address that is not one of the Contact's own (as a chat linked only by an email or phone the visitor typed), which proves nothing about who they are.";

export interface SenderMessage {
  id: string;
  direction: string;
  kind: string;
  channel: string;
  channelAccountId?: string | null;
  from?: string | null;
  to?: readonly string[] | null;
  authentication?: unknown;
}

export function unverifiedSender(last: SenderMessage | undefined, own: readonly string[]): string | null {
  if (!last) return null;
  const from = (last.from ?? '').trim().toLowerCase();
  if (from !== '' && !own.some((a) => a.trim().toLowerCase() === from)) return CHAT_TYPED;
  const forged = untrustedIn([last]);
  return forged.length ? untrustedReason(forged) : null;
}

export function signedInMember(last: SenderMessage | undefined, contactId: string): boolean {
  return last !== undefined && last.direction === 'inbound' && last.channel === 'live-chat' && last.from === `member-${contactId}`;
}

function proven(m: SenderMessage): boolean {
  return m.channel === 'email' && 'authentication' in m && senderProven(m.authentication as SenderAuthentication | null);
}

export function senderThread<M extends SenderMessage>(entries: readonly M[], last: SenderMessage | undefined): M[] {
  if (!last?.from) return last ? entries.filter((m) => m.id === last.id) : [];
  const address = last.from;
  const mine = entries.filter((m) => (m.channelAccountId ?? null) === (last.channelAccountId ?? null) && m.channel === last.channel && (m.direction === 'inbound' ? m.from === address : (m.to ?? []).includes(address)));
  const cut = mine.findLastIndex((m) => m.direction === 'inbound' && proven(m));
  return mine.slice(cut + 1);
}
