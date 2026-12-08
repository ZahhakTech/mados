// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const APPROVAL_LOOK_MS = { first: 60_000, most: 15 * 60_000 } as const;

export function approvalLookAt(looks: number, now: number): number {
  return now + Math.min(APPROVAL_LOOK_MS.most, APPROVAL_LOOK_MS.first * 2 ** Math.max(0, looks));
}
