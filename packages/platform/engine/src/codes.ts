// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const STATE = { timer: 0, ready: 1, stopped: 2, held: 3 } as const;

export const KIND = { tool: 1, send: 2, wait: 3, end: 4 } as const;

export const OUTCOME = {
  done: 1,
  sent: 2,
  refused: 3,
  unknown: 4,
  foundSent: 5,
  resent: 6,
  skipped: 7,
  ended: 8,
} as const;
export type Outcome = (typeof OUTCOME)[keyof typeof OUTCOME];
