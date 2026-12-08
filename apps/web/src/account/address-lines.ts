// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const laterLines = (lines: readonly string[] | undefined): string => (lines ?? []).slice(1).join(', ');

export function linesFrom(first: string, second: string, had: readonly string[] | undefined): string[] {
  const rest = second === laterLines(had) ? (had ?? []).slice(1) : [second];
  return [first, ...rest].map((l) => l.trim()).filter(Boolean);
}
