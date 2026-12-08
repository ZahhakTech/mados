// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface MarkRun {
  text: string;
  bold?: true;
  italic?: true;
  href?: string;
}

export type MarkPart = { kind: 'lines'; lines: MarkRun[][] } | { kind: 'bullets' | 'numbers'; items: MarkRun[][] };

const INLINE = /\*\*([^*\n]+?)\*\*|(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])|(?<![\w_])_([^_\s][^_\n]*?)_(?![\w_])|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const BULLET = /^\s*[-*]\s+(.*)$/;
const NUMBER = /^\s*\d{1,3}[.)]\s+(.*)$/;

export const inlineMarks = (): RegExp => new RegExp(INLINE.source, 'g');

export function markRuns(line: string): MarkRun[] {
  const out: MarkRun[] = [];
  let at = 0;
  for (const m of line.matchAll(INLINE)) {
    const [whole, bold, starred, underscored, words, href] = m;
    if (m.index > at) out.push({ text: line.slice(at, m.index) });
    if (bold !== undefined) out.push({ text: bold, bold: true });
    else if (starred !== undefined || underscored !== undefined) out.push({ text: starred ?? underscored ?? '', italic: true });
    else if (words !== undefined && href !== undefined) out.push({ text: words, href });
    at = m.index + whole.length;
  }
  if (at < line.length) out.push({ text: line.slice(at) });
  return out;
}

export function markParts(text: string): MarkPart[] {
  const parts: MarkPart[] = [];
  for (const line of text.split(/\r?\n/)) {
    const bullet = BULLET.exec(line);
    const number = bullet ? null : NUMBER.exec(line);
    const kind = bullet ? 'bullets' : number ? 'numbers' : 'lines';
    const runs = markRuns((bullet ?? number)?.[1] ?? line);
    const last = parts.at(-1);
    if (kind === 'lines') {
      if (last?.kind === 'lines') last.lines.push(runs);
      else parts.push({ kind, lines: [runs] });
    } else if (last?.kind === kind) last.items.push(runs);
    else parts.push({ kind, items: [runs] });
  }
  return parts;
}

const BARE_ADDRESS = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:[/?#]\S*)?$/i;

export function markLink(href: string): string {
  const written = href.trim();
  return !written.includes('{{') && BARE_ADDRESS.test(written) ? `https://${written}` : written;
}
