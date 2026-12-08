// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export function endsWithGoodbye(reply: string): boolean {
  const text = reply.trim();
  const last = text.split(/(?<=[.!?…])\s+/).at(-1) ?? '';
  if (last.includes('?')) return false;
  const clause = last.replace(/[\s.!…"'”’)\]]+$/u, '').split(/[,;:—–]/).at(-1) ?? '';
  return /^(?:good[\s-]?bye|bye(?:[\s-]bye)?)(?:\s+(?:for\s+)?now)?(?:\s+then)?$/i.test(clause.trim());
}

const CLOSING = new Set(['bye', 'goodbye', 'byebye', 'thanks', 'thank', 'cheers', 'care', 'day', 'one', 'evening', 'night', 'weekend', 'welcome', 'too', 'same', 'later']);
const FAREWELL = new Set([...CLOSING, 'ok', 'okay', 'alright', 'all', 'right', 'great', 'perfect', 'lovely', 'cool', 'good', 'nice', 'wonderful', 'you', 'so', 'much', 'very', 'to', 'take', 'have', 'a', 'yeah', 'yes', 'yep', 'and', 'again', 'for', 'now', 'then', 'see', 'ya', 'youre', 'will', 'do', 'appreciate', 'it', 'oh']);

export function isFarewell(line: string): boolean {
  if (line.includes('?')) return false;
  const words = line
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z]+/g, ' ')
    .split(' ')
    .filter((w) => w !== '');
  return words.length > 0 && words.length <= 12 && words.every((w) => FAREWELL.has(w)) && words.some((w) => CLOSING.has(w));
}
