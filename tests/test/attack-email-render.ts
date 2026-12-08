// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const KEPT = new Set(['table', 'tr', 'td', 'th', 'img', 'a', 'p', 'h1', 'h2', 'h3', 'ul', 'ol', 'li']);

function token(name: string, attributes: string): string | null {
  const tag = name.toLowerCase();
  if (tag === 'div') return /class="[^"]*mj-column/.test(attributes) ? 'column' : null;
  if (!KEPT.has(tag)) return null;
  if (tag === 'td' && /\bbgcolor=/.test(attributes)) return 'td*';
  if (tag === 'img') return `img${/\bwidth="\d+"/.test(attributes) ? '' : '!width'}${/\balt="/.test(attributes) ? '' : '!alt'}`;
  if (tag === 'a') return /\bhref="/.test(attributes) ? 'a' : 'a!href';
  return tag;
}

export function shapeOf(html: string): string {
  const body = html.slice(Math.max(0, html.search(/<body/i)));
  const out: string[] = [];
  const parts = /<!--\[if mso[^\]]*\]>([\s\S]*?)<!\[endif\]-->|<!--[\s\S]*?-->|<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
  for (const match of body.matchAll(parts)) {
    if (match[1] !== undefined) {
      const inner = [...match[1].matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9:]*)\b([^>]*)>/g)].flatMap((m) => {
        const name = (m[2] ?? '').toLowerCase();
        if (name !== 'table' && name !== 'td') return [];
        if (m[1] === '/') return [`/${name}`];
        const width = /\bwidth="(\d+)/.exec(m[3] ?? '')?.[1] ?? /width:\s*(\d+)px/.exec(m[3] ?? '')?.[1];
        return [width === undefined ? name : `${name}=${width}`];
      });
      if (inner.length > 0) out.push(`[${inner.join(' ')}]`);
    } else if (match[2] !== undefined) {
      const one = token(match[2], match[3] ?? '');
      if (one !== null) out.push(one);
    }
  }
  return out.join(' ');
}

const VOID = new Set(['img', 'br', 'hr', 'meta', 'input', 'link', 'col', 'wbr']);

function wordsSizedInline(body: string): boolean {
  const clean = body.replace(/<!--[\s\S]*?-->/g, '');
  const sized: boolean[] = [];
  let last = 0;
  for (const tag of clean.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g)) {
    const between = clean.slice(last, tag.index).replace(/&[a-z#0-9]+;/gi, '');
    if (between.trim() !== '' && !sized.some(Boolean)) return false;
    last = tag.index + tag[0].length;
    const name = (tag[2] ?? '').toLowerCase();
    if (tag[1] === '/') sized.pop();
    else if (!VOID.has(name) && !(tag[3] ?? '').trimEnd().endsWith('/')) sized.push(/style="[^"]*font-size:\s*[1-9]/.test(tag[3] ?? ''));
  }
  return true;
}

export function rulesOf(html: string, text: string): Record<string, boolean> {
  const at = Math.max(0, html.search(/<body/i));
  const head = html.slice(0, at);
  const body = html.slice(at);
  const tables = body.match(/<table\b[^>]*>/g) ?? [];
  const images = body.match(/<img\b[^>]*>/g) ?? [];
  const styles = [...body.matchAll(/\bstyle="([^"]*)"/g)].map((m) => m[1] ?? '');
  const buttons = [...body.matchAll(/<td\b([^>]*\bbgcolor=[^>]*)>\s*<a\b([^>]*)>/g)];
  return {
    doctype: /^\s*<!doctype html/i.test(html),
    officeNamespaces: /<html[^>]*xmlns:v="urn:schemas-microsoft-com:vml"/.test(head) && /<html[^>]*xmlns:o="urn:schemas-microsoft-com:office:office"/.test(head),
    outlookSettings: /<!--\[if mso\]>[\s\S]*?<o:PixelsPerInch>96<\/o:PixelsPerInch>[\s\S]*?<!\[endif\]-->/.test(head),
    outlookFixedWidth: /<!--\[if mso \| IE\]><table[^>]*\bwidth="600"/.test(body),
    layoutTables: tables.length > 0 && tables.every((t) => /role="presentation"/.test(t) && /cellpadding="0"/.test(t) && /cellspacing="0"/.test(t) && /border="0"/.test(t)),
    noCssOutlookDrops: styles.every((s) => !/display:\s*(inline-)?(flex|grid)|position:\s*(absolute|fixed|sticky)|float:\s*(left|right)|background-image|(^|;)\s*gap:|(^|;)\s*transform:/.test(s)),
    imagesSized: images.every((i) => /\bwidth="\d+"/.test(i) && /\balt="[^"]*"/.test(i)),
    buttonCells: buttons.every((b) => /mso-padding-alt/.test(b[1] ?? '') && /\bhref="/.test(b[2] ?? '')) && buttons.length === (body.match(/<a\b[^>]*style="[^"]*background:/g) ?? []).length,
    inlineTextStyles: wordsSizedInline(body),
    noScriptsOrSheets: !/<script|<link[^>]+stylesheet|@import|<iframe|<form/i.test(html),
    underGmailClip: Buffer.byteLength(html, 'utf8') < 102_000,
    viewport: /<meta name="viewport" content="width=device-width/.test(head),
    phoneStacking: /@media only screen and \(min-width:\s*480px\)/.test(head),
    darkMode: /<meta name="color-scheme" content="light dark">/.test(head) && /<meta name="supported-color-schemes" content="light dark">/.test(head) && /@media \(prefers-color-scheme:\s*dark\)/.test(head),
    plainText: text.trim().length > 0 && !/<[a-z!/]/i.test(text),
  };
}

export const KEPT_RULES: Record<string, boolean> = Object.fromEntries(
  ['doctype', 'officeNamespaces', 'outlookSettings', 'outlookFixedWidth', 'layoutTables', 'noCssOutlookDrops', 'imagesSized', 'buttonCells', 'inlineTextStyles', 'noScriptsOrSheets', 'underGmailClip', 'viewport', 'phoneStacking', 'darkMode', 'plainText'].map((rule) => [rule, true]),
);

export const broken = (html: string, text: string): string[] =>
  Object.entries(rulesOf(html, text))
    .filter(([, kept]) => !kept)
    .map(([rule]) => rule);
