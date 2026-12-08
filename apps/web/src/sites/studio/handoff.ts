// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

let carried: string | null = null;

export function carryToStudio(words: string): void {
  carried = words.trim() || null;
}

export function peekCarried(): string {
  return carried ?? '';
}

export function clearCarried(): void {
  carried = null;
}
