// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';

export const TEMPLATE_TYPES = [
  'funnel',
  'website',
  'store',
  'webinar',
  'blog',
  'form',
  'survey',
  'quiz',
  'email',
  'social',
  'ad',
  'whatsapp',
  'snippet',
  'document',
  'invoice',
  'estimate',
  'project',
  'workflow',
  'dashboard',
  'review-widget',
  'certificate',
  'custom-object',
  'snapshot-starter',
  'page-starter',
] as const;
export type TemplateType = (typeof TEMPLATE_TYPES)[number];
export const TemplateTypeSchema = z.enum(TEMPLATE_TYPES);

export const TEMPLATE_SOURCES = ['built-in', 'saved', 'shared-item'] as const;
export type TemplateSource = (typeof TEMPLATE_SOURCES)[number];

export const TemplatePreview = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({ kind: z.literal('frame'), url: z.string() }),
  z.object({ kind: z.literal('image'), url: z.string() }),
]);
export type TemplatePreview = z.output<typeof TemplatePreview>;

export const TemplateCard = z.object({
  id: z.string(),
  type: TemplateTypeSchema,
  name: z.string(),
  description: z.string().nullable(),
  category: z.string().nullable(),
  tags: z.array(z.string()),
  source: z.enum(TEMPLATE_SOURCES),
  updatedAt: z.string().nullable(),
  preview: TemplatePreview,
  saved: z.object({ by: z.string().nullable(), from: z.string().nullable() }).nullable().optional(),
});
export type TemplateCard = z.output<typeof TemplateCard>;

export const PREVIEW_TEXT_MAX = 280;

export const TemplateListInput = z.object({
  query: z.string().trim().max(200).optional().describe('Words in the template\'s name or description.'),
  category: z.string().trim().min(1).max(100).optional().describe('One category, as cards name it.'),
  source: z.enum(TEMPLATE_SOURCES).optional().describe('built-in (ours), saved (made here) or shared-item (the Account\'s).'),
  cursor: z.string().max(1000).optional().describe('nextCursor of the page before.'),
});
export type TemplateListInput = z.output<typeof TemplateListInput>;

export function templateListInput<S extends z.ZodRawShape>(own: S) {
  return z.object({ ...own, ...TemplateListInput.shape });
}

export const TEMPLATE_PAGE_SIZE = 500;

export const TemplateCards = z.object({ cards: z.array(TemplateCard) });
export const TemplateCardsPage = z.object({ cards: z.array(TemplateCard), nextCursor: z.string().nullable() });

export function textPreview(text: string | null | undefined): TemplatePreview {
  const words = (text ?? '').replace(/\s+/g, ' ').trim();
  if (words === '') return { kind: 'none' };
  return { kind: 'text', text: words.length > PREVIEW_TEXT_MAX ? `${words.slice(0, PREVIEW_TEXT_MAX - 1)}…` : words };
}

export function cardMatches(card: TemplateCard, input: Pick<TemplateListInput, 'query' | 'category' | 'source'>): boolean {
  if (input.source !== undefined && card.source !== input.source) return false;
  if (input.category !== undefined && (card.category === null || card.category.toLowerCase() !== input.category.toLowerCase())) return false;
  const words = queryWords(input.query);
  if (words.length === 0) return true;
  const text = [card.name, card.description ?? '', card.preview.kind === 'text' ? card.preview.text : ''].join(' ').toLowerCase();
  return words.every((word) => text.includes(word));
}

export function queryWords(query: string | undefined): string[] {
  return (query ?? '').toLowerCase().split(/\s+/).filter((word) => word !== '');
}

export function queryWordsSql(expression: string, param: number): string {
  return `NOT EXISTS (SELECT 1 FROM unnest($${param}::text[]) AS word WHERE strpos(lower(${expression}), word) = 0)`;
}

export function keysetCursor(values: readonly string[]): string {
  return JSON.stringify(values);
}

export function keysetOf(cursor: string | undefined, count: number): { values: string[] } | { problem: string } | null {
  if (cursor === undefined || cursor === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed) || parsed.length !== count || !parsed.every((v) => typeof v === 'string')) return { problem: 'That cursor is not one this list gave: pass nextCursor from its last page, or leave it out for the first.' };
  return { values: parsed };
}

export function matchingCards(cards: readonly TemplateCard[], input: Pick<TemplateListInput, 'query' | 'category' | 'source'>): TemplateCard[] {
  return cards.filter((card) => cardMatches(card, input));
}

export const TEMPLATE_LISTS: Readonly<Record<TemplateType, { tool: string; input?: Readonly<Record<string, string>> }>> = {
  funnel: { tool: 'sites.templates.list', input: { type: 'funnel' } },
  website: { tool: 'sites.templates.list', input: { type: 'website' } },
  store: { tool: 'sites.templates.list', input: { type: 'store' } },
  webinar: { tool: 'sites.templates.list', input: { type: 'webinar' } },
  blog: { tool: 'sites.templates.list', input: { type: 'blog' } },
  form: { tool: 'sites.templates.list', input: { type: 'form' } },
  survey: { tool: 'sites.templates.list', input: { type: 'survey' } },
  quiz: { tool: 'sites.templates.list', input: { type: 'quiz' } },
  email: { tool: 'email-templates.list' },
  social: { tool: 'campaign-templates.list' },
  ad: { tool: 'ad-templates.list' },
  whatsapp: { tool: 'whatsapp-templates.list' },
  snippet: { tool: 'conversations.snippets.list' },
  document: { tool: 'payments.documents.templates.list' },
  invoice: { tool: 'payments.invoice-templates.list', input: { type: 'invoice' } },
  estimate: { tool: 'payments.invoice-templates.list', input: { type: 'estimate' } },
  project: { tool: 'projects.templates.list' },
  workflow: { tool: 'workflows.recipes.list' },
  dashboard: { tool: 'dashboard-templates.list' },
  'review-widget': { tool: 'review-widgets.templates.list' },
  certificate: { tool: 'memberships.certificates.templates.list' },
  'custom-object': { tool: 'custom-objects.templates.list' },
  'snapshot-starter': { tool: 'snapshots.starters.list' },
  'page-starter': { tool: 'builder.starters.list' },
};

export const TEMPLATE_LIST_TOOLS: readonly string[] = [...new Set(Object.values(TEMPLATE_LISTS).map((list) => list.tool))];
