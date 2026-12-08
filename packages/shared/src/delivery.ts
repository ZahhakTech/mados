// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export function reportedState<S extends string>(order: readonly string[], current: string, next: S, settled: readonly string[] = []): S | string {
  if (settled.includes(current)) return current;
  const at = order.indexOf(next);
  return at >= 0 && at < order.indexOf(current) ? current : next;
}

export function refusedForNow(status: number, code: unknown): boolean {
  return status >= 500 || status === 429 || (status === 409 && code === 'operation_in_progress');
}

export const UNREAD_FILE = 'A file the person sent could not be fetched from the network.';
export const UNREAD_SENT_FILE = 'A file sent from the app could not be fetched from the network.';
