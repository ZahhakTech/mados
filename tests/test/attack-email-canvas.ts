// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

function outlookTakes(condition: string): boolean {
  return condition.split('|').some((term) => {
    const one = term.trim();
    const negated = one.startsWith('!');
    const name = (negated ? one.slice(1) : one).trim();
    const mso = /^((gt|gte|lt|lte)\s+)?mso(\s+\d+)?$/i.test(name);
    return negated ? !mso : mso;
  });
}

export function outlookView(html: string): string {
  const opener = /<!--\[if ([^\]]+)\]>(?:<!-->)?/g;
  let out = '';
  let at = 0;
  for (;;) {
    opener.lastIndex = at;
    const m = opener.exec(html);
    if (!m) {
      out += html.slice(at);
      break;
    }
    out += html.slice(at, m.index);
    if (outlookTakes(m[1] ?? '')) {
      at = m.index + m[0].length;
      continue;
    }
    const end = html.indexOf('<![endif]', m.index + m[0].length);
    if (end < 0) break;
    const close = html.indexOf('>', end);
    at = close < 0 ? html.length : close + 1;
  }
  return out
    .replace(/<!--<!\[endif\]-->|<!\[endif\]-->/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

export function wordsOf(html: string): string {
  const body = html.slice(Math.max(0, html.search(/<body/i)));
  return body
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/?(strong|em|b|i|a|span)\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function tagBalance(html: string): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const name of ['table', 'tr', 'td']) {
    const opened = (html.match(new RegExp(`<${name}\\b`, 'gi')) ?? []).length;
    const closed = (html.match(new RegExp(`</${name}>`, 'gi')) ?? []).length;
    out[name] = [opened, closed];
  }
  return out;
}

export function outlookColumnWidths(html: string): number[][] {
  const rows: number[][] = [];
  for (const m of html.matchAll(/<!--\[if mso \| IE\]>([\s\S]*?)<!\[endif\]-->/g)) {
    const cells = [...(m[1] ?? '').matchAll(/<td\b[^>]*style="[^"]*vertical-align:top;width:(\d+)px;/g)].map((x) => Number(x[1]));
    if (cells.length === 0) continue;
    if (/<table\b/.test(m[1] ?? '') || rows.length === 0) rows.push(cells);
    else rows.at(-1)?.push(...cells);
  }
  return rows;
}

export function linksOf(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/gi)].map((m) => (m[1] ?? '').replace(/&amp;/g, '&'));
}
