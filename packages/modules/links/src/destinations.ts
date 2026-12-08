// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { WEB_SCHEMES, safeUrl } from '@mados/shared';
import { ToolError, type ToolContext } from '@mados/tools';
import type { LinkDestination } from './schemas.ts';

export const DESTINATION_READS = ['sites.projects.get', 'sites.forms.get', 'review-pages.get'] as const;

export interface Problem {
  path: string;
  message: string;
}

export const WEB_ONLY = 'Only http and https addresses and our own pages (a site page, a form, the review page) are allowed.';

export function webAddress(raw: string): string | null {
  const value = safeUrl(raw, WEB_SCHEMES);
  if (value === null) return null;
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

async function read(context: ToolContext, tool: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const got = await context.tools.call(tool, input);
  if (got.ok) return got.data as Record<string, unknown>;
  if (got.error.code === 'not_found' || got.error.code === 'forbidden') return null;
  throw new ToolError(got.error);
}

export async function targetOf(context: ToolContext, destination: LinkDestination, path = 'destination'): Promise<{ target: string } | { problem: Problem }> {
  const problem = (where: string, message: string) => ({ problem: { path: where, message } });
  if ('url' in destination) {
    const url = webAddress(destination.url);
    return url === null ? problem(`${path}.url`, `"${destination.url.slice(0, 80)}" cannot be a link's destination. ${WEB_ONLY}`) : { target: url };
  }
  if ('projectId' in destination) {
    const project = await read(context, 'sites.projects.get', { id: destination.projectId });
    if (project === null) return problem(`${path}.projectId`, 'No such site.');
    const live = project['live'] as { url?: unknown } | null;
    if (typeof live?.url !== 'string') return problem(`${path}.projectId`, `'${String(project['name'])}' is not published yet; publish it first.`);
    const base = live.url.replace(/\/$/, '');
    if (destination.pageId === undefined) return { target: `${base}/` };
    const pages = (project['pages'] as { id?: unknown; path?: unknown }[] | undefined) ?? [];
    const page = pages.find((p) => p.id === destination.pageId);
    if (!page || typeof page.path !== 'string') return problem(`${path}.pageId`, 'No such page in that site.');
    return { target: `${base}${page.path.startsWith('/') ? page.path : `/${page.path}`}` };
  }
  if ('formId' in destination) {
    const form = await read(context, 'sites.forms.get', { id: destination.formId });
    if (form === null) return problem(`${path}.formId`, 'No such form.');
    return typeof form['url'] === 'string' ? { target: form['url'] } : problem(`${path}.formId`, `The form '${String(form['name'])}' is not published yet; publish it first.`);
  }
  if ('reviewPage' in destination) {
    const page = await read(context, 'review-pages.get', {});
    return page !== null && typeof page['url'] === 'string' ? { target: page['url'] } : problem(`${path}.reviewPage`, 'The review page is not set up yet.');
  }
  if ('bookingPageId' in destination) return problem(`${path}.bookingPageId`, "A booking page can't be chosen here yet: give the booking page's address as url.");
  return problem(`${path}.cardUserId`, "Business cards make their own links: turn the card on with links.cards.update.");
}

export function fallbackOf(raw: string | null | undefined, path = 'fallbackUrl'): { value: string | null } | { problem: Problem } {
  if (raw === null || raw === undefined || raw.trim() === '') return { value: null };
  const url = webAddress(raw);
  return url === null ? { problem: { path, message: `"${raw.slice(0, 80)}" cannot be a fallback page. Only http and https addresses are allowed.` } } : { value: url };
}

export function refuse(problems: readonly Problem[]): never {
  throw new ToolError({ code: 'invalid_input', message: problems.map((p) => p.message).join(' ') || 'Not valid.', fields: problems.map((p) => ({ path: p.path, message: p.message })) });
}
