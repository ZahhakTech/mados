// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { avatarSlots } from '../tokens.generated.ts';

export function avatarSlot(name: string): number {
  let sum = 0;
  for (let i = 0; i < name.length; i++) sum += name.charCodeAt(i);
  return (sum % avatarSlots) + 1;
}

export function initials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => /^\p{L}/u.test(w));
  const first = words[0];
  if (!first) return '';
  const last = words.length > 1 ? words.at(-1) : undefined;
  const firstLetter = Array.from(first)[0] ?? '';
  const lastLetter = last ? (Array.from(last)[0] ?? '') : '';
  return `${firstLetter}${lastLetter}`.toLocaleUpperCase();
}
