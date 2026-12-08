// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cn } from '@mados/ui';
import type { ReactNode } from 'react';

const INLINE =
  /\*\*([^*]+)\*\*|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])|(?<!\w)_([^_\s][^_]*?)_(?!\w)|\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    const [whole, bold, starred, underscored, label, href, bare] = m;
    const italic = starred ?? underscored;
    if (bold !== undefined) out.push(<strong key={m.index}>{bold}</strong>);
    else if (italic !== undefined) out.push(<em key={m.index}>{italic}</em>);
    else {
      const url = href ?? bare ?? '';
      out.push(
        <a key={m.index} href={url} target="_blank" rel="noreferrer noopener" className="text-text-accent underline">
          {label ?? url}
        </a>,
      );
    }
    at = m.index + whole.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^\s*[*-]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING_STYLE = ['text-title-md', 'text-title-sm', 'text-body font-semibold'] as const;

export function MarkdownText({ text, className }: { text: string; className?: string }) {
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) blocks.push(<p key={blocks.length}>{inline(para.join('\n'))}</p>);
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map((item, i) => <li key={i}>{inline(item)}</li>);
    blocks.push(
      list.ordered ? (
        <ol key={blocks.length} className="list-decimal ps-5">
          {items}
        </ol>
      ) : (
        <ul key={blocks.length} className="list-disc ps-5">
          {items}
        </ul>
      ),
    );
    list = null;
  };
  for (const line of text.split('\n')) {
    const heading = HEADING.exec(line);
    const bullet = heading ? null : BULLET.exec(line);
    const numbered = heading || bullet ? null : NUMBERED.exec(line);
    const item = bullet?.[1] ?? numbered?.[1];
    if (heading) {
      flushPara();
      flushList();
      const level = (heading[1] ?? '#').length;
      blocks.push(
        <p key={blocks.length} role="heading" aria-level={level + 1} className={HEADING_STYLE[level - 1]}>
          {inline(heading[2] ?? '')}
        </p>,
      );
    } else if (item !== undefined) {
      flushPara();
      const ordered = numbered !== null;
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push(item);
    } else if (line.trim() === '') {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return <div className={cn('flex flex-col gap-1.5 whitespace-pre-wrap', className)}>{blocks}</div>;
}

export function plainMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,3}|[*-]|\d+[.)])\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_([^_\s][^_]*?)_(?!\w)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
