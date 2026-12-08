// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface Searchable {
  label: string;
  keywords?: readonly string[];
}

export function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase();
}

function score(item: Searchable, query: string): number {
  const label = fold(item.label);
  if (label === query) return 0;
  if (label.startsWith(query)) return 1;
  if (label.split(/\s+/).some((w) => w.startsWith(query))) return 2;
  const keywords = (item.keywords ?? []).map(fold);
  if (keywords.some((k) => k === query || k.startsWith(query))) return 3;
  if (label.includes(query)) return 4;
  if (keywords.some((k) => k.includes(query))) return 5;
  return -1;
}

export function rankCommands<T extends Searchable>(items: readonly T[], query: string): T[] {
  const q = fold(query.trim());
  if (!q) return [...items];
  return items
    .map((item, index) => ({ item, index, score: score(item, q) }))
    .filter((r) => r.score >= 0)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((r) => r.item);
}
