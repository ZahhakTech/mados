// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { safeUrl, LINK_SCHEMES } from '@mados/shared';
import { colour, num, str, type Filled, type Tokens } from './tokens.ts';

export interface WebPage {
  title: string;
  body: Filled[];
  tokens: Tokens;
}

function css(tokens: Tokens): string {
  const font = (value: string | null) => (value ?? 'Helvetica, Arial, sans-serif').replace(/[<>{};]/g, '');
  return `:root{--primary:${tokens['colour.primary'] ?? '#2563eb'};--accent:${tokens['colour.accent'] ?? '#6b7280'};--background:${tokens['colour.background'] ?? '#ffffff'};--text:${tokens['colour.text'] ?? '#1f2937'}}
*{box-sizing:border-box}body{margin:0;background:var(--background);color:var(--text);font-family:${font(tokens['font.body'])};line-height:1.5}
h1,h2,h3{font-family:${font(tokens['font.heading'])};line-height:1.25;margin:0 0 .5em}
.ps-section{padding:48px 16px}.ps-container{max-width:1080px;margin:0 auto}.ps-columns{display:flex;flex-wrap:wrap;gap:24px}.ps-column{flex:1 1 240px}
.ps-button{display:inline-block;padding:12px 20px;border-radius:6px;color:#fff;font-weight:bold;text-decoration:none}
.ps-image{max-width:100%;height:auto;display:block}hr.ps-divider{border:0;border-top:1px solid var(--accent);margin:24px 0}`;
}

function sectionTag(role: unknown): string {
  return role === 'header' || role === 'main' || role === 'footer' || role === 'aside' ? role : 'section';
}

function node(c: Filled, key: number): ReactNode {
  const p = c.props;
  const kids = () => c.children.map(node);
  const align = ['left', 'center', 'right'].includes(str(p['align'])) ? str(p['align']) : undefined;
  switch (c.type) {
    case 'section':
      return h(sectionTag(p['role']), { key, className: 'ps-section', style: { background: colour(p['background'], 'transparent'), padding: p['padding'] === undefined ? undefined : `${num(p['padding'], 48)}px 16px` } }, h('div', { className: 'ps-container' }, kids()));
    case 'container':
      return h('div', { key, className: 'ps-container', style: p['width'] === undefined ? undefined : { maxWidth: `${num(p['width'], 1080)}px` } }, kids());
    case 'columns':
      return h('div', { key, className: 'ps-columns' }, kids());
    case 'column':
      return h('div', { key, className: 'ps-column' }, kids());
    case 'heading': {
      const level = Math.min(3, Math.max(1, Math.round(num(p['level'], 1))));
      return h(`h${level}`, { key, style: { color: colour(p['colour'], 'inherit'), textAlign: align } }, str(p['text']));
    }
    case 'text':
      return h('p', { key, style: { color: colour(p['colour'], 'inherit'), textAlign: align, whiteSpace: 'pre-line' } }, str(p['text']));
    case 'button': {
      const href = safeUrl(str(p['href']), LINK_SCHEMES);
      return h('p', { key, style: { textAlign: align } }, h('a', { className: 'ps-button', href: href ?? undefined, style: { background: colour(p['background'], 'var(--primary)'), color: colour(p['colour'], '#ffffff') } }, str(p['text'])));
    }
    case 'image': {
      const raw = str(p['src']);
      const src = raw.startsWith('data:image/') ? raw : safeUrl(raw);
      if (src === null) return null;
      const image = h('img', { className: 'ps-image', src, alt: str(p['alt']), width: p['width'] === undefined ? undefined : num(p['width'], 0) });
      const href = safeUrl(str(p['href']), LINK_SCHEMES);
      return href === null ? h('div', { key }, image) : h('a', { key, href }, image);
    }
    case 'divider':
      return h('hr', { key, className: 'ps-divider', style: p['colour'] === undefined ? undefined : { borderTopColor: colour(p['colour'], 'var(--accent)') } });
    case 'spacer':
      return h('div', { key, style: { height: `${Math.min(400, num(p['height'], 24))}px` } });
    case 'html':
      return h('div', { key, className: 'ps-html', dangerouslySetInnerHTML: { __html: str(p['html']) } });
    default:
      return h('div', { key }, kids());
  }
}

export function renderWebPage(page: WebPage): string {
  const head = renderToStaticMarkup(
    h('head', null, h('meta', { charSet: 'utf-8' }), h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }), h('title', null, page.title), h('style', { dangerouslySetInnerHTML: { __html: css(page.tokens) } })),
  );
  const body = renderToStaticMarkup(h('body', null, page.body.map(node)));
  return `<!doctype html><html lang="en">${head}${body}</html>`;
}
