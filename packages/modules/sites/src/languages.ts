// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { PageFile, contentFileOf, contentOf, contentPath, pageOf, writeJson, type ContentFile, type Files, type Seo, type SiteNode } from './format.ts';

const TRANSLATED = new Set(['text', 'title', 'label', 'alt', 'src', 'message', 'html']);

export function textsOf(body: readonly SiteNode[], base = 'body'): Map<string, string> {
  const out = new Map<string, string>();
  body.forEach((node, i) => {
    const at = `${base}.${i}`;
    for (const [name, value] of Object.entries(node.props ?? {})) if (TRANSLATED.has(name) && typeof value === 'string') out.set(`${at}.${name}`, value);
    for (const [key, value] of textsOf(node.children ?? [], `${at}.children`)) out.set(key, value);
  });
  return out;
}

export function translatedBody(body: readonly SiteNode[], texts: Readonly<Record<string, string>>, base = 'body'): SiteNode[] {
  return body.map((node, i) => {
    const at = `${base}.${i}`;
    const props = { ...(node.props ?? {}) };
    for (const name of Object.keys(props)) {
      const text = texts[`${at}.${name}`];
      if (text !== undefined) props[name] = text;
    }
    return { ...node, ...(node.props ? { props } : {}), ...(node.children ? { children: translatedBody(node.children, texts, `${at}.children`) } : {}) };
  });
}

export function translate(files: Files, pageId: string, language: string, document: { body: readonly unknown[] } | undefined, seo: Seo | undefined): Files {
  const page = pageOf(files, pageId);
  const current: ContentFile = contentOf(files, language, pageId) ?? {};
  const texts: Record<string, string> = { ...(current.texts ?? {}) };
  if (document && page) {
    const base = textsOf(page.body);
    for (const [key, value] of textsOf(document.body as SiteNode[])) {
      if (base.get(key) !== value) texts[key] = value;
      else delete texts[key];
    }
  }
  const next: ContentFile = { texts, ...(seo || current.seo ? { seo: { ...current.seo, ...seo } } : {}) };
  return { ...files, [contentPath(language, pageId)]: writeJson(next) };
}

export function contentFromPages(files: Files): Files {
  let out: Files | null = null;
  for (const [path, text] of Object.entries(files)) {
    const at = contentFileOf(path);
    if (at === null || text === undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      continue;
    }
    if (value === null || typeof value !== 'object' || !Array.isArray((value as { body?: unknown }).body)) continue;
    const document = PageFile.safeParse(value);
    const page = pageOf(files, at.pageId);
    if (!document.success || !page) continue;
    const base = textsOf(page.body);
    const texts: Record<string, string> = {};
    for (const [key, translated] of textsOf(document.data.body)) if (base.get(key) !== translated) texts[key] = translated;
    out ??= { ...files };
    out[path] = writeJson({ texts, ...(document.data.seo ? { seo: document.data.seo } : {}) } satisfies ContentFile);
  }
  return out ?? files;
}
