// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { APP_ROUTES } from './app-routes.generated.ts';
import { ROLE_ACTIONS } from './define-tool.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Fix = z.object({ label: z.string().min(1), tool: z.string().nullable(), input: z.unknown(), url: z.string().nullable() });

export const AttentionData = z.object({
  key: z.string().min(1),
  kind: z.string().min(1).optional(),
  title: z.string().min(1),
  detail: z.string().optional(),
  about: z.object({ kind: z.string().min(1), id: z.string().min(1) }).nullable().optional(),
  fix: Fix.optional(),
  deadline: BoundedOffsetInstant.nullable().optional(),
  right: z.object({ module: z.string().min(1), action: z.enum(ROLE_ACTIONS) }).optional(),
  forAccount: z.boolean().optional(),
  othersSee: z.string().min(1).optional(),
  accountSees: z.string().min(1).optional(),
  period: z.enum(['day', 'month']).optional(),
});
export type AttentionData = z.infer<typeof AttentionData>;

export const ATTENTION_RAISED = 'needs-attention.raised';

const issuesOf = (error: z.ZodError, at: string) => error.issues.map((issue) => `${[at, ...issue.path].filter((p) => p !== '').join('.')}: ${issue.message}`).join('; ');

export interface FixTool {
  actionClass: string;
  input: z.ZodType;
}

export function fixProblem(fix: unknown, toolOf: (name: string) => FixTool | undefined): string | null {
  if (fix === null || typeof fix !== 'object') return null;
  const { tool, input, url } = fix as { tool?: unknown; input?: unknown; url?: unknown };
  if (typeof url === 'string' && url.startsWith('/') && !isAppPage(url)) return `fix.url ${url} is no page of the web app (fixPage builds one)`;
  if (typeof tool !== 'string') return null;
  const found = toolOf(tool);
  if (found === undefined) return `fix.tool names ${tool}, which is no tool`;
  if (found.actionClass === 'read') return `fix.tool names ${tool}, a read whose answer the button would throw away: open its page instead (fix.url)`;
  if (typeof url === 'string') return null;
  let parsed: ReturnType<z.ZodType['safeParse']>;
  try {
    parsed = found.input.safeParse(input);
  } catch {
    return null;
  }
  return parsed.success ? null : `fix.input is not valid for ${tool} (${issuesOf(parsed.error, 'input')}): a fix the person must complete opens its page or dialog instead (fix.url)`;
}

export function attentionProblem(type: string, data: unknown, toolOf?: (name: string) => FixTool | undefined): string | null {
  if (data === null || typeof data !== 'object') return null;
  const kept = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
  if ('attentionResolved' in kept && (typeof kept['attentionResolved'] !== 'string' || kept['attentionResolved'] === '')) return 'attentionResolved must be the key of the item it takes away';
  const fixOf = (item: unknown) => (toolOf === undefined ? null : fixProblem((item as { fix?: unknown } | null)?.fix, toolOf));
  if (type === ATTENTION_RAISED) {
    const parsed = AttentionData.omit({ key: true }).extend({ fix: Fix.nullable().optional() }).safeParse(kept);
    return parsed.success ? fixOf(kept) : issuesOf(parsed.error, '');
  }
  if (!('attention' in kept)) return null;
  const parsed = AttentionData.safeParse(kept['attention']);
  return parsed.success ? fixOf(kept['attention']) : issuesOf(parsed.error, 'attention');
}

export function fixPage(subAccountId: string | null, path: string): string {
  return subAccountId === null ? `/agency/${path}` : `/s/${subAccountId}/${path}`;
}

const PAGES = APP_ROUTES.map((route) => new RegExp(`^${route.replace(/[.+*?^{}()|[\]\\]/g, '\\$&').replace(/\$[A-Za-z]+/g, '[^/]+')}/?$`));

export function isAppPage(address: string): boolean {
  const path = address.split(/[?#]/)[0] ?? '';
  return PAGES.some((page) => page.test(path));
}

export function appLink(host: string, path: string): string {
  if (!isAppPage(path) && process.env['NODE_ENV'] !== 'production') throw new Error(`${path} is no page of the web app: build it with fixPage`);
  return `${host.includes('://') ? host : `https://${host}`}${path}`;
}

const BEARER_PART = /^\$(\w*[tT]oken|checkoutId)$/;
const BEARER_PAGES = APP_ROUTES.flatMap((route, n) => {
  const at = route.split('/').flatMap((part, i) => (BEARER_PART.test(part) ? [i] : []));
  const page = PAGES[n];
  return at.length > 0 && page !== undefined ? [{ page, at }] : [];
});
const hidden = (value: string) => `${value.slice(0, 4)}••••`;

export function maskAppLinks(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/g, (link) => {
    const m = /^(https?:\/\/[^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(link);
    if (!m) return link;
    const [, origin = '', path = '', query = '', hash = ''] = m;
    const bearer = BEARER_PAGES.find((b) => b.page.test(path));
    const masked = bearer ? path.split('/').map((part, i) => (bearer.at.includes(i) && part !== '' ? hidden(part) : part)).join('/') : path;
    const asked = isAppPage(path) ? query.replace(/([?&](?:amp;)?(?:token|secret)=)([^&#]*)/gi, (_all: string, key: string, value: string) => `${key}${hidden(value)}`) : query;
    return `${origin}${masked}${asked}${hash}`;
  });
}

export function walletTopUpPage(subAccountId: string | null): string {
  return fixPage(subAccountId, 'wallet?topUp=1');
}
