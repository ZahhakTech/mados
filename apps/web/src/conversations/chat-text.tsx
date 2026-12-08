// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ReactNode } from 'react';

const INLINE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\s][^*\n]*\*|_[^_\s][^_\n]*_|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

function safeHref(href: string): string | null {
  try {
    const url = new URL(href);
    return ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  let n = 0;
  for (const match of text.matchAll(INLINE)) {
    const token = match[0];
    const index = match.index;
    if (index > at) out.push(text.slice(at, index));
    at = index + token.length;
    const k = `${key}.${String(n++)}`;
    if (token.startsWith('**') || token.startsWith('__')) out.push(<strong key={k}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith('`')) out.push(<code key={k} className="font-mono">{token.slice(1, -1)}</code>);
    else if (token.startsWith('*') || token.startsWith('_')) out.push(<em key={k}>{token.slice(1, -1)}</em>);
    else {
      const named = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      const label = named?.[1] ?? token;
      const href = safeHref(named?.[2] ?? token);
      out.push(
        href === null ? (
          label
        ) : (
          <a key={k} href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-text-accent underline">
            {label}
          </a>
        ),
      );
    }
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

type Block = { kind: 'p'; lines: string[] } | { kind: 'ul' | 'ol'; items: string[] } | { kind: 'h'; text: string };

function blocksOf(body: string): Block[] {
  const blocks: Block[] = [];
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line)?.[1];
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line)?.[1];
    const last = blocks.at(-1);
    if (bullet !== undefined || numbered !== undefined) {
      const kind = bullet !== undefined ? 'ul' : 'ol';
      const item = bullet ?? numbered ?? '';
      if (last && last.kind === kind) last.items.push(item);
      else blocks.push({ kind, items: [item] });
      continue;
    }
    if (line.trim() === '') {
      blocks.push({ kind: 'p', lines: [] });
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line)?.[1];
    if (heading !== undefined) {
      blocks.push({ kind: 'h', text: heading });
      continue;
    }
    if (last && last.kind === 'p') last.lines.push(line);
    else blocks.push({ kind: 'p', lines: [line] });
  }
  return blocks.filter((b) => b.kind !== 'p' || b.lines.length > 0);
}

export function ChatText({ body }: { body: string }) {
  return (
    <div className="flex flex-col gap-2 text-message" data-testid="chat-text">
      {blocksOf(body).map((block, i) => {
        const key = String(i);
        if (block.kind === 'h') return <p key={key}><strong>{inline(block.text, key)}</strong></p>;
        if (block.kind === 'p')
          return (
            <p key={key}>
              {block.lines.flatMap((line, j) => (j === 0 ? inline(line, `${key}.${String(j)}`) : [<br key={`${key}.br${String(j)}`} />, ...inline(line, `${key}.${String(j)}`)]))}
            </p>
          );
        const items = block.items.map((item, j) => <li key={`${key}.${String(j)}`}>{inline(item, `${key}.${String(j)}`)}</li>);
        return block.kind === 'ul' ? (
          <ul key={key} className="list-disc ps-5">
            {items}
          </ul>
        ) : (
          <ol key={key} className="list-decimal ps-5">
            {items}
          </ol>
        );
      })}
    </div>
  );
}
