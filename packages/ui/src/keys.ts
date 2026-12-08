// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface KeyLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export function isApple(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function matchesShortcut(event: KeyLike, shortcut: string, apple: boolean): boolean {
  const parts = shortcut.toLowerCase().split('+');
  const key = parts.at(-1) ?? '';
  const mods = new Set(parts.slice(0, -1));
  const wantMeta = mods.has('meta') || (mods.has('mod') && apple);
  const wantCtrl = mods.has('ctrl') || (mods.has('mod') && !apple);
  if (event.metaKey !== wantMeta || event.ctrlKey !== wantCtrl) return false;
  if (event.altKey !== mods.has('alt') || event.shiftKey !== mods.has('shift')) return false;
  if (event.key.toLowerCase() === key) return true;
  return /^[a-z]$/.test(key) && event.code === `Key${key.toUpperCase()}`;
}

export function shortcutLabel(shortcut: string, apple: boolean): string {
  const names: Record<string, [string, string]> = {
    mod: ['⌘', 'Ctrl'],
    meta: ['⌘', 'Meta'],
    ctrl: ['⌃', 'Ctrl'],
    alt: ['⌥', 'Alt'],
    shift: ['⇧', 'Shift'],
  };
  const parts = shortcut.split('+').map((p) => {
    const name = names[p.toLowerCase()];
    return name ? (apple ? name[0] : name[1]) : p.length === 1 ? p.toUpperCase() : p;
  });
  return parts.join(apple ? '' : ' ');
}
