// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { COMPONENT_SETS, FORMAT_VERSION, type Component as PageComponent, type Document } from '@mados/pages';
import { fillMergeFields, mergeFieldsIn as sharedMergeFieldsIn, type MergeValue } from '@mados/record-core';
import { markLink, markParts } from '@mados/shared';
import type { Component, RenderCheck } from './schemas.ts';

export const SAFE_COMPONENTS: readonly string[] = [...COMPONENT_SETS.email.map((c) => c.type), 'block'];

export interface Problem {
  path: string;
  message: string;
}

export function unsafeComponent(document: readonly Component[], path = 'document'): Problem | null {
  for (const [i, component] of document.entries()) {
    if (!SAFE_COMPONENTS.includes(component.type)) {
      return { path: `${path}.${i}.type`, message: `"${component.type}" is not an email-safe component. Use one of: ${SAFE_COMPONENTS.join(', ')}.` };
    }
    if (component.children) {
      const inner = unsafeComponent(component.children, `${path}.${i}.children`);
      if (inner) return inner;
    }
  }
  return null;
}

export function mergeFieldsIn(text: string): string[] {
  return sharedMergeFieldsIn(text);
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) strings(item, out);
  return out;
}

export function documentFields(document: readonly Component[]): string[] {
  return [...new Set(strings(document.map((c) => ({ props: c.props, children: c.children ?? [] }))).flatMap(mergeFieldsIn))];
}

export function fill(text: string, value: MergeValue): string {
  return fillMergeFields(text, value);
}

const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : fallback);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null);

export function pageDocument(document: readonly Component[], blocks: ReadonlyMap<string, readonly Component[]>): Document {
  const convert = (components: readonly Component[], depth: number): PageComponent[] =>
    components.flatMap((c): PageComponent[] => {
      if (c.type === 'block') {
        const block = blocks.get(str(c.props['blockId']));
        return block && depth < 3 ? convert(block, depth + 1) : [];
      }
      const props: Record<string, unknown> = { ...c.props };
      if (c.type === 'button' && props['color'] !== undefined && props['background'] === undefined) props['background'] = props['color'];
      if (c.type === 'image' && typeof props['width'] === 'string') props['width'] = num(props['width']) ?? undefined;
      const children = c.children ? convert(c.children, depth + 1) : undefined;
      if (c.type === 'columns' && children) return [{ type: 'columns', props, children: children.map((child) => (child.type === 'column' ? child : { type: 'column', props: {}, children: [child] })) }];
      return [children === undefined ? { type: c.type, props } : { type: c.type, props, children }];
    });
  return { format: FORMAT_VERSION, kind: 'email', body: convert(document, 0) };
}

export function isPlain(document: readonly Component[]): boolean {
  const only = document.length === 1 ? document[0] : undefined;
  return only?.type === 'text' && only.props['plain'] === true;
}

export function flatten(document: readonly Component[], blocks: ReadonlyMap<string, readonly Component[]>, depth = 0): Component[] {
  const out: Component[] = [];
  for (const c of document) {
    if (c.type === 'block') {
      const block = blocks.get(str(c.props['blockId']));
      if (block && depth < 3) for (const entry of flatten(block, blocks, depth + 1)) out.push(entry);
      continue;
    }
    out.push(c);
    if (c.children) for (const entry of flatten(c.children, blocks, depth + 1)) out.push(entry);
  }
  return out;
}

const CLIENTS = ['gmail', 'outlook', 'apple-mail'] as const;

function imagesIn(html: string): { alt: boolean; width: boolean }[] {
  return (html.match(/<img\b[^>]*>/gi) ?? []).map((tag) => {
    const value = (name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    const alt = value('alt');
    const width = value('width');
    return { alt: (alt?.[1] ?? alt?.[2] ?? alt?.[3] ?? '').trim() !== '', width: /^\d+(px)?$/i.test((width?.[1] ?? width?.[2] ?? width?.[3] ?? '').trim()) };
  });
}

export function renderChecks(document: readonly Component[], blocks: ReadonlyMap<string, readonly Component[]>): RenderCheck[] {
  const all = flatten(document, blocks);
  const written = all.filter((c) => c.type === 'html').flatMap((c) => imagesIn(str(c.props['html'])));
  const checks: RenderCheck[] = [];
  for (const client of CLIENTS) {
    for (const device of ['desktop', 'mobile'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        let problem: string | null = null;
        const image = all.find((c) => c.type === 'image' && !str(c.props['alt'])) ?? written.find((i) => !i.alt);
        const button = all.find((c) => ['button', 'video-link', 'review'].includes(c.type) && !str(c.props['href']));
        if (image) problem = 'An image has no alt text, so readers who block images see nothing there.';
        else if (button) problem = 'A button has no link.';
        else if (client === 'outlook' && (all.some((c) => c.type === 'image' && num(c.props['width']) === null) || written.some((i) => !i.width))) problem = 'Outlook ignores CSS widths: give each image a width.';
        checks.push({ client, device, mode, passed: problem === null, problem });
      }
    }
  }
  return checks;
}

export interface SpamWarning {
  code: string;
  message: string;
  fix: string;
  blocking: boolean;
}

const LINK = /^(https?:\/\/[^\s/?#]+\.[^\s/?#]+([/?#]\S*)?|mailto:\S+@\S+|tel:\+?[\d\s()-]+)$/i;

export function linkWorks(href: string): boolean {
  if (href.includes('{{')) return true;
  return LINK.test(href.trim());
}

export function placeholderLink(href: string): boolean {
  if (href.includes('{{') || !LINK.test(href.trim())) return false;
  try {
    return /(^|\.)example\.(com|net|org)$/i.test(new URL(href.trim()).hostname.replace(/\.$/, ''));
  } catch {
    return false;
  }
}

const SPAM_WORDS = ['buy now', 'act now', 'free money', 'risk-free', '100% free', 'winner', 'urgent', 'cash bonus', 'click here'];

export function subjectProblem(subject: string): string | null {
  const letters = subject.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 4 && letters === letters.toUpperCase()) return 'The subject is all capital letters.';
  if (/[!?]{2,}|\${2,}/.test(subject)) return 'The subject repeats punctuation or symbols.';
  const lower = subject.toLowerCase();
  const word = SPAM_WORDS.find((w) => lower.includes(w));
  if (word) return `The subject says "${word}", a phrase spam filters look for.`;
  return null;
}

export function contentWarnings(input: { links: string[]; images: { width: number; height: number }[]; textLength: number; subject: string }): SpamWarning[] {
  const warnings: SpamWarning[] = [];
  const broken = [...new Set(input.links.filter((href) => !linkWorks(href)))];
  if (broken.length) {
    warnings.push({
      code: 'broken-link',
      message: `${broken.length === 1 ? 'A link does' : `${broken.length} links do`} not work as written: ${broken.join(', ')}.`,
      fix: 'Write each link in full, starting with https://, such as https://example.com/page.',
      blocking: false,
    });
  }
  const placeholders = [...new Set(input.links.filter(placeholderLink))];
  if (placeholders.length) {
    warnings.push({
      code: 'placeholder-link',
      message: `${placeholders.length === 1 ? 'A link still goes' : `${placeholders.length} links still go`} to a placeholder address, there to be replaced with your own page: ${placeholders.join(', ')}.`,
      fix: 'Change each to the address of your own page.',
      blocking: false,
    });
  }
  if (input.images.length > 0) {
    const area = input.images.reduce((sum, image) => sum + image.width * image.height, 0);
    if (input.textLength < 200 * input.images.length || area / Math.max(input.textLength, 1) > 2000) {
      warnings.push({
        code: 'image-text-balance',
        message: 'The email is mostly images and little text, which spam filters distrust.',
        fix: 'Add a few sentences of text, or use smaller or fewer images.',
        blocking: false,
      });
    }
  }
  const subject = subjectProblem(input.subject);
  if (subject) warnings.push({ code: 'subject', message: subject, fix: 'Write the subject in sentence case, without repeated punctuation or pushy phrases.', blocking: false });
  return warnings;
}

export function documentContent(document: readonly Component[], blocks: ReadonlyMap<string, readonly Component[]>) {
  const all = flatten(document, blocks);
  const links = all.filter((c) => c.type === 'button' || (c.type === 'text' && typeof c.props['href'] === 'string')).map((c) => str(c.props['href']));
  for (const c of all) {
    if ((c.type === 'text' || c.type === 'footer') && c.props['marks'] === true) for (const href of markedLinks(str(c.props['text']))) links.push(href);
    if (['logo', 'video-link', 'review'].includes(c.type) && str(c.props['href']) !== '') links.push(str(c.props['href']));
    if (c.type === 'products' && Array.isArray(c.props['items'])) {
      for (const item of c.props['items'] as unknown[]) if (item !== null && typeof item === 'object' && str((item as Record<string, unknown>)['href']) !== '') links.push(str((item as Record<string, unknown>)['href']));
    }
  }
  const images = all.filter((c) => c.type === 'image').map((c) => ({ width: num(c.props['width']) ?? 600, height: num(c.props['height']) ?? 300 }));
  for (const c of all) if (c.type === 'image' && typeof c.props['href'] === 'string') links.push(str(c.props['href']));
  const textLength = all
    .filter((c) => c.type === 'heading' || c.type === 'text' || c.type === 'button' || c.type === 'footer')
    .map((c) => str(c.props['text']))
    .join(' ').length;
  return { links, images, textLength };
}

export function markedLinks(text: string): string[] {
  return markParts(text).flatMap((part) => (part.kind === 'lines' ? part.lines : part.items).flat().flatMap((run) => (run.href === undefined ? [] : [markLink(run.href)])));
}

export function htmlContent(html: string) {
  const links = [...html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']*)["']/gi)].map((m) => m[1] ?? '');
  const images = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => {
    const tag = m[0];
    const w = /\bwidth\s*=\s*["']?(\d+)/i.exec(tag)?.[1];
    const h = /\bheight\s*=\s*["']?(\d+)/i.exec(tag)?.[1];
    return { width: w ? Number(w) : 600, height: h ? Number(h) : 300 };
  });
  const textLength = html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length;
  return { links, images, textLength };
}

export function placements(document: readonly Component[], path = 'document'): { path: string; blockId: string }[] {
  return document.flatMap((c, i) => [
    ...(c.type === 'block' ? [{ path: `${path}.${i}.props.blockId`, blockId: str(c.props['blockId']) }] : []),
    ...(c.children ? placements(c.children, `${path}.${i}.children`) : []),
  ]);
}

export function blockIdsIn(document: readonly Component[]): string[] {
  const out: string[] = [];
  const walk = (components: readonly Component[]) => {
    for (const c of components) {
      if (c.type === 'block' && typeof c.props['blockId'] === 'string') out.push(c.props['blockId']);
      if (c.children) walk(c.children);
    }
  };
  walk(document);
  return [...new Set(out)];
}

export function detach(document: readonly Component[], blockId: string, copy: readonly Component[]): Component[] {
  const out: Component[] = [];
  for (const c of document) {
    if (c.type === 'block' && c.props['blockId'] === blockId) {
      for (const entry of copy.map((x) => structuredClone(x))) out.push(entry);
      continue;
    }
    out.push(c.children ? { ...c, children: detach(c.children, blockId, copy) } : c);
  }
  return out;
}
