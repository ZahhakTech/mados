// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isApple, matchesShortcut, type KeyLike } from '@mados/ui';

export const SHORTCUTS = {
  search: 'mod+k',
  assistant: 'mod+j',
} as const;

export type ShortcutAction = keyof typeof SHORTCUTS;

export function shortcutFor(event: KeyLike, apple: boolean): ShortcutAction | null {
  for (const [action, shortcut] of Object.entries(SHORTCUTS) as [ShortcutAction, string][]) {
    if (matchesShortcut(event, shortcut, apple)) return action;
  }
  return null;
}

export function deviceIsApple(): boolean {
  return isApple(navigator.platform || navigator.userAgent);
}
