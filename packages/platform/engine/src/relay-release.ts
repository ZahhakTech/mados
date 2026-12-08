// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { scheduleEvent } from './control.ts';

export const RELAY_RELEASE_TOOL = 'relay-sign-ins.release';
export const RELAY_RELEASE_DUE = 'relay.sign-in.release';

export const relayReleaseKey = (handle: string): string => `${RELAY_RELEASE_TOOL}:${createHash('sha256').update(handle).digest('hex').slice(0, 32)}`;

export async function releaseLater(tx: Parameters<typeof scheduleEvent>[0], input: { handle: string; name?: string | null; tries?: number; now: number; afterMs?: number }): Promise<void> {
  await scheduleEvent(tx, {
    key: relayReleaseKey(input.handle),
    type: RELAY_RELEASE_DUE,
    data: { handle: input.handle, name: input.name ?? null, tries: input.tries ?? 1 },
    at: new Date(input.now + (input.afterMs ?? 60_000)),
    now: input.now,
    tool: RELAY_RELEASE_TOOL,
  });
}
