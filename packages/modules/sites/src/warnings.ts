// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { contentPath, pageOf, siteOf, type Files, type SiteNode } from './format.ts';

export const WARNING_KINDS = ['no-title', 'shared-title', 'long-title', 'no-description', 'long-description', 'no-main-heading', 'several-main-headings', 'missing-alt', 'broken-link', 'untranslated', 'never-shown'] as const;
export type WarningKind = (typeof WARNING_KINDS)[number];

export interface PageWarning {
  pageId: string;
  kind: WarningKind;
  message: string;
}

const TITLE_SHOWN = 60;
const DESCRIPTION_SHOWN = 160;

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const items = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)) : []);

function each(nodes: readonly SiteNode[], visit: (node: SiteNode) => void): void {
  for (const node of nodes) {
    visit(node);
    if (node.children) each(node.children, visit);
  }
}

function mainHeadings(nodes: readonly SiteNode[]): number {
  let n = 0;
  each(nodes, (node) => {
    if (node.type === 'heading' && (node.props?.['level'] === undefined || node.props['level'] === 1)) n++;
    if (node.type === 'hero' && text(node.props?.['headline']) !== '') n++;
  });
  return n;
}

function picturesWithoutWords(nodes: readonly SiteNode[]): string[] {
  const out: string[] = [];
  each(nodes, (node) => {
    const p = node.props ?? {};
    if (node.type === 'image' && text(p['src']) !== '' && text(p['alt']) === '') out.push('a picture');
    if ((node.type === 'hero' || node.type === 'feature-row') && text(p['image']) !== '' && text(p['imageAlt']) === '') out.push(`the ${node.type === 'hero' ? 'hero' : 'feature'} picture`);
    if (node.type === 'logos') for (const item of items(p['items'])) if (text(item['src']) !== '' && text(item['name']) === '') out.push('a logo');
  });
  return out;
}

function linksOf(node: SiteNode): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(node.props ?? {})) {
    if (/^(href|buttonHref|secondaryHref|mapHref)$/.test(key)) out.push(text(value));
    for (const item of items(value)) for (const field of ['href', 'buttonHref']) out.push(text(item[field]));
  }
  return out.filter(Boolean);
}

function brokenLinks(files: Files, nodes: readonly SiteNode[]): string[] {
  const site = siteOf(files);
  const paths = new Set(site.pages.map((p) => p.path));
  const languages = site.languages.others;
  const ids = new Set<string>();
  each(nodes, (node) => {
    const id = node.props?.['id'];
    if (typeof id === 'string') ids.add(id);
  });
  const found = (path: string) => {
    if (paths.has(path) || site.redirects.some((r) => r.from === path)) return true;
    if (/^\/(blog|feed|products|watch)(\/|$)/.test(path)) return true;
    if (path.startsWith('/assets/')) return Object.hasOwn(files, path.slice(1));
    const language = /^\/([a-z]{2,3}(?:-[A-Za-z]{2,4})?)(\/.*)?$/.exec(path);
    return language !== null && languages.includes(language[1] ?? '') && paths.has(language[2] || '/');
  };
  const broken = new Set<string>();
  each(nodes, (node) => {
    for (const link of linksOf(node)) {
      if (link === '#' || link === '#next' || link.startsWith('#popup:')) continue;
      if (link.startsWith('#')) {
        if (!ids.has(link.slice(1))) broken.add(link);
        continue;
      }
      if (!link.startsWith('/') || link.startsWith('//')) continue;
      const path = (link.split(/[?#]/)[0] ?? '').replace(/(.)\/+$/, '$1');
      if (!found(path)) broken.add(link);
    }
  });
  return [...broken];
}

export function pageWarnings(files: Files): PageWarning[] {
  const site = siteOf(files);
  const out: PageWarning[] = [];
  const titles = new Map<string, string[]>();
  for (const entry of site.pages) {
    const page = pageOf(files, entry.id);
    if (!page) continue;
    const add = (kind: WarningKind, message: string) => out.push({ pageId: entry.id, kind, message });
    const searched = site.notFound !== entry.id && page.seo?.noindex !== true;
    const title = page.seo?.title?.trim() ?? '';
    if (title === '' && site.notFound !== entry.id) add('no-title', `The page ${entry.name} has no title for search engines and link previews.`);
    if (title.length > TITLE_SHOWN) add('long-title', `The page ${entry.name}'s title has ${title.length} characters; search results show about ${TITLE_SHOWN}.`);
    if (title !== '') titles.set(title.toLowerCase(), [...(titles.get(title.toLowerCase()) ?? []), entry.id]);
    const description = page.seo?.description?.trim() || site.seo.description?.trim() || '';
    if (description === '' && searched) add('no-description', `The page ${entry.name} has no description, so search engines pick words from it themselves.`);
    if (description.length > DESCRIPTION_SHOWN) add('long-description', `The page ${entry.name}'s description has ${description.length} characters; search results show about ${DESCRIPTION_SHOWN}.`);
    const headings = mainHeadings(page.body);
    if (headings > 1) add('several-main-headings', `The page ${entry.name} has ${headings} main headings; search engines expect one.`);
    if (headings === 0 && searched) add('no-main-heading', `The page ${entry.name} has no main heading; give it a hero or a level 1 heading saying what it is about.`);
    const unworded = picturesWithoutWords(page.body);
    if (unworded.length > 0) add('missing-alt', `The page ${entry.name} has ${unworded.length === 1 ? unworded[0] : `${unworded.length} pictures`} with no description for people who cannot see ${unworded.length === 1 ? 'it' : 'them'}.`);
    for (const link of brokenLinks(files, page.body)) add('broken-link', link.startsWith('#') ? `The page ${entry.name} links to ${link}, but no part of it has that id.` : `The page ${entry.name} links to ${link}, which is no page or redirect of this site.`);
    for (const language of site.languages.others) {
      if (!Object.hasOwn(files, contentPath(language, entry.id))) add('untranslated', `The page ${entry.name} has no ${language} text yet, so it shows the default language's.`);
    }
  }
  for (const [title, ids] of titles) {
    if (ids.length < 2) continue;
    for (const id of ids) {
      const name = site.pages.find((p) => p.id === id)?.name ?? '';
      out.push({ pageId: id, kind: 'shared-title', message: `The page ${name} shares its title "${title}" with ${ids.length - 1} other page${ids.length === 2 ? '' : 's'}.` });
    }
  }
  return out;
}
