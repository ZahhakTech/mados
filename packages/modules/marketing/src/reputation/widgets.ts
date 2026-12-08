// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addPublicToken } from '@mados/db';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { atAccountPrice, ToolError, appLink, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { TemplateCardsPage, TemplateListInput, cardMatches, type TemplateCard } from '@mados/shared/templates';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, type ObjectKind, type Row } from '../objects.ts';
import { AI_DRAFT_ESTIMATE, DRAFT, MANUAL, REPUTATION, labelOf, notSpamSql, type Sites } from './common.ts';
import { approvedVideos, type TestimonialFiles } from './testimonials.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const WIDGET: ObjectKind = {
  kind: 'review-widget',
  table: 'review_widgets',
  columns: ['name', 'source_ids', 'hand_reviews', 'videos', 'min_rating', 'max_reviews', 'layout', 'ai_summary', 'summary', 'status', 'design', 'is_default', 'deleted_at'],
  remove: 'trash',
  stamped: true,
};
export const WIDGET_TOKEN = 'marketing.review-widget';
const SUMMARY_REVIEWS = 100;
const SUMMARY_CHARS = 2_000;
const THEME = 'brands.theme.get';

const Instant = BoundedOffsetInstant;
export const LAYOUTS = ['list', 'grid', 'masonry', 'carousel', 'slider', 'badge', 'classic'] as const;
const Layout = z.enum(LAYOUTS).describe('The type: list (one card a row), grid (four columns), masonry (four uneven columns), carousel (a row of cards with paging), slider (one large card at a time beside the summary), badge (a small card floating at the bottom left, one review at a time) or classic (the older look, two reviews a page).');
const Token = z.string().min(22).max(128);
const COPY = { snapshots: 'copy', sharedItems: 'not-applicable', reason: "The Sub-account's own widgets of its own reviews." } as const;

const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'A colour is a hex code such as #155eef.');
export const COLOR_KEYS = ['widgetPrimary', 'widgetSecondary', 'widgetBackground', 'reviewPrimary', 'reviewSecondary', 'reviewBackground', 'star', 'border', 'aiSummary', 'button', 'buttonText', 'avatarBackground', 'avatarText'] as const;
type ColorKey = (typeof COLOR_KEYS)[number];
type Colors = Record<ColorKey, string>;
const Colors = z
  .object(Object.fromEntries(COLOR_KEYS.map((k) => [k, Hex])) as Record<ColorKey, typeof Hex>)
  .describe('The colours with the custom theme: the widget\'s title and figures (widgetPrimary), its quieter words (widgetSecondary) and background; each review\'s words, date and name, and card; the stars; the cards\' border; the AI summary\'s title; the write-a-review button and its words; the reviewer\'s initials circle and its letters.');

export const THEMES: Readonly<Record<'light' | 'dark', Colors>> = {
  light: {
    widgetPrimary: '#2a3135',
    widgetSecondary: '#98a2b3',
    widgetBackground: '#ffffff',
    reviewPrimary: '#2a3135',
    reviewSecondary: '#667085',
    reviewBackground: '#ffffff',
    star: '#ffbc00',
    border: '#f2f4f7',
    aiSummary: '#6941c6',
    button: '#155eef',
    buttonText: '#ffffff',
    avatarBackground: '#99a2b4',
    avatarText: '#ffffff',
  },
  dark: {
    widgetPrimary: '#f9fafb',
    widgetSecondary: '#98a2b3',
    widgetBackground: '#101828',
    reviewPrimary: '#f2f4f7',
    reviewSecondary: '#98a2b3',
    reviewBackground: '#1d2939',
    star: '#fdb022',
    border: '#344054',
    aiSummary: '#b692f6',
    button: '#2e90fa',
    buttonText: '#ffffff',
    avatarBackground: '#475467',
    avatarText: '#f9fafb',
  },
};

export const FONTS = ['system', 'page', 'sans', 'serif', 'rounded', 'mono'] as const;

export const Design = z.object({
  reviewType: z.enum(['reviews', 'videos']).describe('What its cards show: the reviews, or the approved video testimonials.'),
  title: z.string().max(200).describe('The heading above it; empty for none.'),
  description: z.string().max(500).describe('A line under the heading (the classic type shows it as its subtitle); empty for none.'),
  showRating: z.boolean().describe('Whether the header shows the average and its stars.'),
  showCount: z.boolean().describe('Whether the header shows how many reviews there are.'),
  showWriteReview: z.boolean().describe('Whether the header shows the write-a-review button (only where there is a link for it).'),
  writeReviewUrl: z.string().nullable().describe("The write-a-review button's own link (http or https); null for the Sub-account's published review page."),
  poweredBy: z.boolean().describe('Whether "Powered by" and the Brand\'s name show small at the bottom right.'),
  sliderSeconds: z.number().int().min(2).max(30).describe('How long the slider and the badge show each review before the next.'),
  theme: z.enum(['light', 'dark', 'custom']).describe('Light or dark colours, or the custom colours in `colors`.'),
  pagination: z.enum(['numbers', 'dots']).describe('How the carousel, slider and classic types show their pages.'),
  font: z.enum(FONTS).describe("The type face: the device's own (system), the website's (page), or a sans serif, serif, rounded or monospaced face the device has."),
  colors: Colors,
  summaryType: z.enum(['short', 'detailed', 'action-points']).describe('What review-widgets.summary.refresh writes: a few sentences, a fuller paragraph, or points the business could act on.'),
  summaryPosition: z.enum(['inline', 'top']).describe('Where the AI summary shows: as the first card with the reviews (above them in the list), or across the top.'),
  showDate: z.boolean().describe('Whether each review shows its date.'),
  showAvatar: z.boolean().describe("Whether each review shows its reviewer's initials in a circle."),
  excludeEmpty: z.boolean().describe('Whether reviews with a rating but no words are left out.'),
});
export type Design = z.output<typeof Design>;

export const DEFAULT_DESIGN: Design = {
  reviewType: 'reviews',
  title: 'What our customers say',
  description: '',
  showRating: true,
  showCount: true,
  showWriteReview: true,
  writeReviewUrl: null,
  poweredBy: true,
  sliderSeconds: 5,
  theme: 'light',
  pagination: 'numbers',
  font: 'system',
  colors: THEMES.light,
  summaryType: 'short',
  summaryPosition: 'inline',
  showDate: true,
  showAvatar: true,
  excludeEmpty: false,
};

export function designOf(stored: unknown): Design {
  const raw = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...DEFAULT_DESIGN };
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'colors' || !(key in DEFAULT_DESIGN)) continue;
    const field = Design.shape[key as keyof Design];
    if (field.safeParse(value).success) out[key] = value;
  }
  const colors: Record<string, string> = { ...DEFAULT_DESIGN.colors };
  const given = raw['colors'];
  if (given !== null && typeof given === 'object') {
    for (const key of COLOR_KEYS) {
      const value = (given as Record<string, unknown>)[key];
      if (typeof value === 'string' && Hex.safeParse(value).success) colors[key] = value.toLowerCase();
    }
  }
  out['colors'] = colors;
  return Design.parse(out);
}

const DesignPatch = z
  .object({
    ...Design.partial().omit({ colors: true }).shape,
    colors: Colors.partial().optional(),
  })
  .describe('Parts of the design to change; only the parts named change (colours too, each on its own).');
type DesignPatch = z.output<typeof DesignPatch>;

function webLink(value: string, path: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid(path, 'The write-a-review link is a full web address, such as https://g.page/r/your-business/review.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalid(path, 'The write-a-review link starts with https:// or http://.');
  if (url.href.length > 2048) throw invalid(path, 'The write-a-review link is longer than 2048 characters.');
  return url.href;
}

function patched(base: Design, patch: DesignPatch | undefined): Design {
  if (patch === undefined) return base;
  const out: Record<string, unknown> = { ...base, colors: { ...base.colors } };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || key === 'colors') continue;
    out[key] = value;
  }
  if (patch.colors !== undefined) {
    for (const [key, value] of Object.entries(patch.colors)) if (value !== undefined) (out['colors'] as Record<string, string>)[key] = value.toLowerCase();
  }
  const link = out['writeReviewUrl'];
  out['writeReviewUrl'] = typeof link === 'string' && link.trim() !== '' ? webLink(link, 'design.writeReviewUrl') : null;
  return Design.parse(out);
}

export const TEMPLATES = [
  { id: 'bright-list', name: 'Bright list', layout: 'list', design: { summaryPosition: 'inline' } },
  { id: 'simple-grid', name: 'Simple grid', layout: 'grid', design: {} },
  { id: 'masonry-wall', name: 'Masonry wall', layout: 'masonry', design: {} },
  { id: 'carousel', name: 'Carousel', layout: 'carousel', design: {} },
  { id: 'spotlight', name: 'Spotlight', layout: 'slider', design: { pagination: 'dots', sliderSeconds: 6 } },
  { id: 'corner-badge', name: 'Corner badge', layout: 'badge', design: { title: '', showDate: false } },
  { id: 'midnight-grid', name: 'Midnight grid', layout: 'grid', design: { theme: 'dark', colors: THEMES.dark } },
  {
    id: 'sunrise-carousel',
    name: 'Sunrise carousel',
    layout: 'carousel',
    design: {
      theme: 'custom',
      font: 'rounded',
      pagination: 'dots',
      colors: { widgetPrimary: '#ffffff', widgetSecondary: '#fff4ed', widgetBackground: '#f38744', reviewPrimary: '#3e2a1e', reviewSecondary: '#93370d', reviewBackground: '#fffaf5', star: '#f79009', border: '#fddcab', aiSummary: '#c4320a', button: '#ffffff', buttonText: '#c4320a', avatarBackground: '#fdba8c', avatarText: '#7a2e0e' },
    },
  },
  { id: 'classic', name: 'Classic', layout: 'classic', design: { title: 'Kind words from our customers', font: 'serif', showAvatar: false } },
] as const satisfies readonly { id: string; name: string; layout: (typeof LAYOUTS)[number]; design: Partial<Design> }[];
const TEMPLATE_IDS = TEMPLATES.map((t) => t.id) as [(typeof TEMPLATES)[number]['id'], ...(typeof TEMPLATES)[number]['id'][]];
const TemplateId = z.enum(TEMPLATE_IDS);

function templateOf(id: string): { layout: (typeof LAYOUTS)[number]; design: Design } | null {
  const found = TEMPLATES.find((t) => t.id === id);
  return found ? { layout: found.layout, design: designOf(found.design) } : null;
}

const Widget = z.object({
  id: Id,
  name: z.string(),
  sourceIds: z.array(Id),
  handReviews: z.boolean().describe('Whether it also shows the reviews added by hand, labelled so.'),
  videos: z.boolean().describe('Whether it also shows the approved video testimonials (below the reviews; with reviewType videos they are its cards).'),
  minRating: z.number().int(),
  maxReviews: z.number().int(),
  layout: Layout,
  aiSummary: z.boolean().describe('Whether it shows its AI summary of the reviews.'),
  summary: z.string().nullable().describe('The AI summary as last written (review-widgets.summary.refresh).'),
  summaryAt: Instant.nullable(),
  status: z.enum(['draft', 'published']),
  design: Design,
  isDefault: z.boolean().describe("Whether it is the Sub-account's default widget, the one the Review widgets screen opens with."),
  embedCode: z.string().describe("The HTML to paste into any website as a frame: the widget's page on the Brand's app host (url)."),
  frameCode: z.string().describe('The frame with the small script that fits its height to what it shows, as one paste.'),
  scriptCode: z.string().describe('The script tag to paste into any website: it draws the widget in the page itself, fitting its width, from the Brand\'s app host.'),
  url: z.string(),
  createdAt: Instant,
  updatedAt: Instant,
});

function originOf(host: string): string {
  return host.includes('://') ? host.replace(/\/+$/, '') : `https://${host}`;
}

async function hostOf(context: ToolContext): Promise<string> {
  const theme = await context.tools.call(THEME, {});
  const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
  return typeof host === 'string' && host !== '' ? host : 'widgets.invalid';
}

const attr = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

async function widgetOut(context: ToolContext, row: Row): Promise<z.input<typeof Widget>> {
  const host = await hostOf(context);
  const slug = String(row['slug']);
  const url = appLink(host, `/review-widget/${slug}`);
  const origin = originOf(host);
  const name = attr(String(row['name']));
  const embedCode = `<iframe src="${url}" title="${name}" style="border:0;width:100%;min-height:320px" loading="lazy"></iframe>`;
  return {
    id: row.id,
    name: String(row['name']),
    sourceIds: (row['source_ids'] as string[] | null) ?? [],
    handReviews: row['hand_reviews'] !== false,
    videos: row['videos'] !== false,
    minRating: Number(row['min_rating']),
    maxReviews: Number(row['max_reviews']),
    layout: Layout.parse(row['layout']),
    aiSummary: row['ai_summary'] === true,
    summary: typeof row['summary'] === 'string' ? row['summary'] : null,
    summaryAt: isoOrNull(row['summary_at']),
    status: row['status'] === 'published' ? 'published' : 'draft',
    design: designOf(row['design']),
    isDefault: row['is_default'] === true,
    embedCode,
    frameCode: `${embedCode.replace('<iframe ', '<iframe class="ps-reviews" scrolling="no" ')}<script async src="${origin}/_ps/reviews.js"></script>`,
    scriptCode: `<script async src="${origin}/_ps/reviews.js" data-review-widget="${attr(slug)}"></script>`,
    url,
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? new Date(0).toISOString(),
  };
}

async function liveWidget(db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
  const row = await loadRow(db, place, WIDGET, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  return row;
}

const live = `sub_account_id = $1 AND account_id = $2 AND (source_id = ANY ($3::uuid[]) OR ($4 AND source_id IS NULL AND site = '${MANUAL}')) AND deleted_at IS NULL AND removed_at IS NULL AND ${notSpamSql('reviews')}`;

async function sourcesHere(db: ClientBase, place: Place, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const found = await rows<{ id: string }>(db, 'SELECT id FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, unique]);
  if (found.length !== unique.length) throw notFound();
  return unique;
}

async function dropOtherDefaults(context: ToolContext, db: ClientBase, place: Place, keep: string): Promise<void> {
  const others = await rows<Row>(db, 'SELECT * FROM review_widgets WHERE sub_account_id = $1 AND account_id = $2 AND is_default AND id <> $3 FOR UPDATE', [place.subAccountId, place.accountId, keep]);
  for (const other of others) await changeRow(context, db, place, WIDGET, other, { is_default: false });
}

const ShownReview = z.object({ id: Id, rating: z.number().int(), body: z.string(), author: z.string(), site: z.string(), siteLabel: z.string(), leftAt: Instant });
const ShownVideo = z.object({ id: Id, title: z.string(), author: z.string(), durationSeconds: z.number(), receivedAt: Instant, url: z.string().describe('A short-lived link on the file host to play it.') });
const Shown = z.object({
  name: z.string(),
  status: z.enum(['draft', 'published']),
  layout: Layout,
  summary: z.string().nullable().describe('Its AI summary of the reviews, when it shows one.'),
  averageRating: z.number().nullable().describe('Over every review from its sites, whatever the lowest rating shown.'),
  reviewCount: z.number().int().describe('Every review from its sites.'),
  reviews: z.array(ShownReview).describe('The reviews it shows, newest first; none with reviewType videos.'),
  videos: z.array(ShownVideo).describe('The approved video testimonials whose permission stands, newest first, when it shows them.'),
  design: Design,
  brandName: z.string().nullable().describe('The Brand\'s name, for "Powered by"; null when unknown.'),
  writeReviewUrl: z.string().nullable().describe("Where the write-a-review button goes: the design's own link, else the Sub-account's review page while it is published; null for no button."),
});
type ShownOut = z.input<typeof Shown>;

interface Settings {
  sourceIds: string[];
  handReviews: boolean;
  videos: boolean;
  minRating: number;
  maxReviews: number;
  design: Design;
}

function settingsOf(row: Row): Settings {
  return {
    sourceIds: (row['source_ids'] as string[] | null) ?? [],
    handReviews: row['hand_reviews'] !== false,
    videos: row['videos'] !== false,
    minRating: Number(row['min_rating']),
    maxReviews: Number(row['max_reviews']),
    design: designOf(row['design']),
  };
}

async function brandOf(context: ToolContext, db: ClientBase, place: Place): Promise<{ name: string | null; reviewPage: string | null }> {
  const theme = await context.tools.call(THEME, {});
  const data = theme.ok ? (theme.data as { name?: unknown; appHost?: unknown }) : {};
  const name = typeof data.name === 'string' && data.name.trim() !== '' ? data.name : null;
  const host = typeof data.appHost === 'string' && data.appHost !== '' ? data.appHost : null;
  const page = await one<{ slug: string }>(db, "SELECT slug FROM review_pages WHERE sub_account_id = $1 AND account_id = $2 AND status = 'published'", [place.subAccountId, place.accountId]);
  return { name, reviewPage: host !== null && page ? appLink(host, `/reviews/${page.slug}`) : null };
}

async function shownOf(context: ToolContext, db: ClientBase, place: Place, files: TestimonialFiles, sites: Sites, s: Settings): Promise<Omit<ShownOut, 'name' | 'status' | 'layout' | 'summary'>> {
  const totals = await one<{ n: number; average: string | null }>(db, `SELECT count(*)::int AS n, avg(rating)::text AS average FROM reviews WHERE ${live}`, [place.subAccountId, place.accountId, s.sourceIds, s.handReviews]);
  const videosOnly = s.design.reviewType === 'videos';
  const shown = videosOnly
    ? []
    : await rows<{ id: string; rating: number; body: string; author: string; site: string; left_at: Date }>(
        db,
        `SELECT id, rating, body, author, site, left_at FROM reviews WHERE ${live} AND rating >= $5 ${s.design.excludeEmpty ? "AND btrim(body) <> ''" : ''} ORDER BY left_at DESC, id DESC LIMIT $6`,
        [place.subAccountId, place.accountId, s.sourceIds, s.handReviews, s.minRating, s.maxReviews],
      );
  const brand = await brandOf(context, db, place);
  return {
    averageRating: totals?.average === null || totals?.average === undefined ? null : Math.round(Number(totals.average) * 10) / 10,
    reviewCount: totals?.n ?? 0,
    reviews: shown.map((r) => ({ id: r.id, rating: Number(r.rating), body: r.body, author: r.author, site: r.site, siteLabel: labelOf(sites, r.site), leftAt: r.left_at.toISOString() })),
    videos: videosOnly || s.videos ? await approvedVideos(db, place, files, s.maxReviews) : [],
    design: s.design,
    brandName: brand.name,
    writeReviewUrl: s.design.writeReviewUrl ?? brand.reviewPage,
  };
}

function summaryAsk(type: Design['summaryType']): string {
  switch (type) {
    case 'detailed':
      return 'Write one fuller paragraph of five to seven sentences on what customers say in these reviews: what they praise most, what they complain about, and how they feel overall.';
    case 'action-points':
      return "List three to five points the business could act on from what customers say in these reviews, one a line, each starting with '- '. Keep each point short.";
    case 'short':
      return 'Sum up what customers say in these reviews in two or three short sentences.';
  }
}

export function widgetTools(sites: Sites, files: TestimonialFiles = {}): AnyTool[] {
  const Inputs = {
    sourceIds: z.array(Id).max(20).optional().describe('The review sites whose reviews it shows.'),
    handReviews: z.boolean().optional().describe('Whether it also shows the reviews added by hand, labelled so (on by default).'),
    videos: z.boolean().optional().describe('Whether it also shows the approved video testimonials (on by default).'),
    minRating: z.number().int().min(1).max(5).optional().describe('The lowest rating it shows; the average and count still cover every rating.'),
    maxReviews: z.number().int().min(1).max(100).optional(),
    layout: Layout.optional(),
    aiSummary: z.boolean().optional().describe('Whether it shows an AI summary of its reviews (off by default); review-widgets.summary.refresh writes it.'),
    design: DesignPatch.optional(),
    isDefault: z.boolean().optional().describe("Makes it the Sub-account's default widget (true), which the other widget that was the default stops being; false leaves the Sub-account with no default."),
  };

  const create = recordTool({
    name: 'review-widgets.create',
    title: 'Build a review widget',
    description:
      "Builds a review widget: its review sites, the lowest rating it shows, how many, the type and its design, starting from one of our templates (review-widgets.templates.list) when named. It is a draft until published (review-widgets.update with status published), which needs a site or the reviews added by hand; then the Sub-account's sites or any website show it through its embed code. The Sub-account's first widget is its default.",
    input: z.object({ name: z.string().trim().min(1).max(200), template: TemplateId.optional().describe('A template to start from: its type and design, under whatever else is given.'), ...Inputs }),
    output: Widget,
    tables: ['review_widgets'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'create' },
    includes: [THEME],
    copy: COPY,
    examples: [{ name: 'Home page reviews', minRating: 4, layout: 'grid' }, { name: 'Footer badge', template: 'corner-badge', design: { title: 'Loved by our customers' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const sourceIds = await sourcesHere(db, place, input.sourceIds ?? []);
      const template = input.template === undefined ? null : templateOf(input.template);
      const design = patched(template?.design ?? DEFAULT_DESIGN, input.design);
      const others = await one<{ n: number; defaults: number }>(db, 'SELECT count(*)::int AS n, count(*) FILTER (WHERE is_default)::int AS defaults FROM review_widgets WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [place.subAccountId, place.accountId]);
      const isDefault = input.isDefault ?? (others?.defaults ?? 0) === 0;
      const slug = await addPublicToken(db, { kind: WIDGET_TOKEN });
      const id = uuidv7();
      if (isDefault) await dropOtherDefaults(context, db, place, id);
      const row = await insertRow(db, place, WIDGET, {
        id,
        name: input.name,
        source_ids: sourceIds,
        hand_reviews: input.handReviews ?? true,
        videos: input.videos ?? true,
        min_rating: input.minRating ?? 1,
        max_reviews: input.maxReviews ?? 10,
        layout: input.layout ?? template?.layout ?? 'list',
        ai_summary: input.aiSummary ?? false,
        design,
        is_default: isDefault,
        slug,
        created_by: principalOf(context),
      });
      logChange(context, WIDGET, null, row);
      return widgetOut(context, row);
    },
  });

  const update = recordTool({
    name: 'review-widgets.update',
    title: 'Change or publish a review widget',
    description:
      "Changes a widget's name, review sites, lowest rating shown, how many, type or design (only the parts of the design named change), makes it the default, or publishes it (status published), which needs a review site or the reviews added by hand (handReviews); status draft takes it off the pages that embed it. A published widget shows a change within seconds (its embed keeps an answer 5 seconds); one left with neither goes back to a draft.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), ...Inputs, status: z.enum(['draft', 'published']).optional() }),
    output: Widget,
    tables: ['review_widgets'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    includes: [THEME],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, minRating: 4, layout: 'grid' }, { id: EXAMPLE_ID, design: { theme: 'dark', pagination: 'dots' }, isDefault: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveWidget(db, place, input.id, true);
      const values: Record<string, unknown> = {};
      if (input.name !== undefined) values['name'] = input.name;
      if (input.sourceIds !== undefined) values['source_ids'] = await sourcesHere(db, place, input.sourceIds);
      if (input.handReviews !== undefined) values['hand_reviews'] = input.handReviews;
      if (input.videos !== undefined) values['videos'] = input.videos;
      if (input.minRating !== undefined) values['min_rating'] = input.minRating;
      if (input.maxReviews !== undefined) values['max_reviews'] = input.maxReviews;
      if (input.layout !== undefined) values['layout'] = input.layout;
      if (input.aiSummary !== undefined) values['ai_summary'] = input.aiSummary;
      if (input.design !== undefined) values['design'] = patched(designOf(before['design']), input.design);
      if (input.isDefault !== undefined) values['is_default'] = input.isDefault;
      if (input.status !== undefined) values['status'] = input.status;
      const sites = (values['source_ids'] as string[] | undefined) ?? ((before['source_ids'] as string[] | null) ?? []);
      const hand = (values['hand_reviews'] as boolean | undefined) ?? before['hand_reviews'] === true;
      if (sites.length === 0 && !hand) {
        if (input.status === 'published') throw invalid('status', 'The widget shows no reviews: choose a review site or show the reviews added by hand before it is published.');
        values['status'] = 'draft';
      }
      if (input.isDefault === true && before['is_default'] !== true) await dropOtherDefaults(context, db, place, before.id);
      const { row, changed } = await changeRow(context, db, place, WIDGET, before, values);
      return changed ? widgetOut(context, row) : kept(context, await widgetOut(context, row));
    },
  });

  const remove = recordTool({
    name: 'review-widgets.delete',
    title: 'Delete a review widget',
    description: 'Puts a widget in the trash: pages that embed it show nothing. Undo brings it back.',
    input: z.object({ id: Id }),
    output: Widget,
    tables: ['review_widgets'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'delete' },
    includes: [THEME],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadRow(db, place, WIDGET, input.id, true);
      if (!before) throw notFound();
      if (before['deleted_at'] !== null) return kept(context, await widgetOut(context, before));
      const { row } = await changeRow(context, db, place, WIDGET, before, { deleted_at: new Date(context.now()).toISOString() });
      return widgetOut(context, row);
    },
  });

  const get = recordTool({
    name: 'review-widgets.get',
    title: 'Read a review widget',
    description: 'One widget: its sites, lowest rating, how many, type, design, status, whether it is the default, and its embed codes.',
    input: z.object({ id: Id }),
    output: Widget,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: [THEME],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => widgetOut(context, await liveWidget(dbOf(context), placeOf(context.tenant), input.id)),
  });

  const list = recordTool({
    name: 'review-widgets.list',
    title: 'List review widgets',
    description: "The Sub-account's review widgets, the default first.",
    input: z.object({}),
    output: z.object({ widgets: z.array(Widget) }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: [THEME],
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<Row>(dbOf(context), 'SELECT * FROM review_widgets WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY is_default DESC, created_at, id', [place.subAccountId, place.accountId]);
      const out = [];
      for (const [i, row] of found.entries()) out.push({ ...(await widgetOut(context, row)), ...(i > 0 ? { isDefault: false } : {}) });
      return { widgets: out };
    },
  });

  const templates = recordTool({
    name: 'review-widgets.templates.list',
    title: 'List review widget templates',
    description:
      'Our designed templates to start a widget from (review-widgets.create with template): each with its type and whole design; the light and dark themes\' colours; and previewUrl, the page an editor frames to draw a draft (it draws what its parent window posts and calls nothing). Also as template cards (cards: category is the layout).',
    input: TemplateListInput,
    output: z
      .object({
        templates: z.array(z.object({ id: TemplateId, name: z.string(), layout: Layout, design: Design })),
        themes: z.object({ light: Colors, dark: Colors }),
        previewUrl: z.string(),
      })
      .extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: [THEME],
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const card = (t: (typeof TEMPLATES)[number]): TemplateCard => ({ id: t.id, type: 'review-widget', name: t.name, description: null, category: t.layout, tags: [], source: 'built-in', updatedAt: null, preview: { kind: 'none' } });
      const found = TEMPLATES.filter((t) => cardMatches(card(t), input));
      return {
        templates: found.map((t) => ({ id: t.id, name: t.name, layout: t.layout, design: designOf(t.design) })),
        themes: THEMES,
        previewUrl: `${originOf(await hostOf(context))}/_ps/review-preview`,
        cards: found.map(card),
        nextCursor: null,
      };
    },
  });

  const Shows = z.object({ widget: Token });

  const show = recordTool({
    name: 'review-widgets.show',
    title: 'Show a review widget',
    description:
      'What a published widget shows a visitor of any website, with no sign-in: the reviews from its sites (and those added by hand, labelled so, unless it leaves them out) at or above its lowest rating, newest first, up to its number (none with reviewType videos; those with no words left out when the design says), the average and count of every review from those sites, the approved video testimonials (unless it leaves them out), each with a short-lived link, its type and design, the Brand\'s name and where its write-a-review button goes. It holds nothing from a third party.',
    input: Shows,
    output: Shown,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app', 'visitor'],
    visitor: { token: (input) => ({ kind: WIDGET_TOKEN, value: input.widget }), mayCall: [THEME] },
    includes: [THEME],
    copy: COPY,
    examples: [{ widget: 'rw-0123456789abcdefghijklmn' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await one<Row>(db, 'SELECT * FROM review_widgets WHERE sub_account_id = $1 AND account_id = $2 AND slug = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, input.widget]);
      if (!row || (row['status'] !== 'published' && context.tenant.principal.kind === 'visitor')) throw notFound();
      return widgetShown(context, db, place, row);
    },
  });

  async function widgetShown(context: ToolContext, db: ClientBase, place: Place, row: Row): Promise<ShownOut> {
    return {
      name: String(row['name']),
      status: row['status'] === 'published' ? 'published' : 'draft',
      layout: Layout.parse(row['layout']),
      summary: row['ai_summary'] === true && typeof row['summary'] === 'string' ? row['summary'] : null,
      ...(await shownOf(context, db, place, files, sites, settingsOf(row))),
    };
  }

  const embed = recordTool({
    name: 'review-widgets.embed',
    title: "A published review widget's embed",
    description:
      "The platform's own read for a published widget's embed (the script and frame pages our hosts serve by its public token): what review-widgets.show answers a visitor, read at the moment of the view; a draft or deleted widget is not found.",
    input: Shows,
    output: Shown,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    principals: ['system'],
    platformCalls: [THEME],
    examples: [{ widget: 'rw-0123456789abcdefghijklmn' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await one<Row>(db, "SELECT * FROM review_widgets WHERE sub_account_id = $1 AND account_id = $2 AND slug = $3 AND deleted_at IS NULL AND status = 'published'", [place.subAccountId, place.accountId, input.widget]);
      if (!row) throw notFound();
      return widgetShown(context, db, place, row);
    },
  });

  const preview = recordTool({
    name: 'review-widgets.preview',
    title: 'Preview a review widget',
    description:
      "What a widget with these settings would show, saved or not, for an editor's preview (the look is the editor's own draft): the reviews from the sites given (and those added by hand unless handReviews is false) at or above the lowest rating, newest first, up to the number (none with reviewType videos; those with no words left out with excludeEmpty), the average and count, the approved videos, the Brand's name and where the write-a-review button would go without a link of its own. Saves nothing.",
    input: z.object({
      sourceIds: z.array(Id).max(20).describe('The review sites whose reviews it would show.'),
      handReviews: z.boolean().optional(),
      videos: z.boolean().optional(),
      minRating: z.number().int().min(1).max(5).optional(),
      maxReviews: z.number().int().min(1).max(100).optional(),
      reviewType: Design.shape.reviewType.optional(),
      excludeEmpty: z.boolean().optional(),
    }),
    output: Shown,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: [THEME],
    copy: COPY,
    examples: [{ sourceIds: [], minRating: 4, excludeEmpty: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const settings: Settings = {
        sourceIds: await sourcesHere(db, place, input.sourceIds),
        handReviews: input.handReviews ?? true,
        videos: input.videos ?? true,
        minRating: input.minRating ?? 1,
        maxReviews: input.maxReviews ?? 10,
        design: { ...DEFAULT_DESIGN, reviewType: input.reviewType ?? 'reviews', excludeEmpty: input.excludeEmpty ?? false },
      };
      return { name: '', status: 'draft' as const, layout: 'list' as const, summary: null, ...(await shownOf(context, db, place, files, sites, settings)) };
    },
  });

  const summarise = recordTool({
    name: 'review-widgets.summary.refresh',
    title: "Write a review widget's AI summary",
    description:
      "Has AI sum up a widget's reviews (every live review it covers, the newest 100, whatever the lowest rating it shows) as its design's summary type says (a few sentences, a fuller paragraph, or points to act on), shown on the widget while its aiSummary is on. Charged to the Wallet as AI. Write it again when new reviews come in; undo puts the earlier summary back, and the AI charge stays.",
    input: z.object({ id: Id }),
    output: Widget,
    tables: ['review_widgets'],
    actionClass: 'irreversible',
    undo: { none: 'The AI charge stays; write the summary again, or turn aiSummary off.' },
    spends: { estimate: atAccountPrice([['ai', 1]], AI_DRAFT_ESTIMATE) },
    permission: { module: REPUTATION, action: 'edit' },
    includes: [THEME, DRAFT],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveWidget(db, place, input.id, true);
      const reviews = await rows<{ rating: number; body: string }>(db, `SELECT rating, body FROM reviews WHERE ${live} AND btrim(body) <> '' ORDER BY left_at DESC, id DESC LIMIT ${SUMMARY_REVIEWS}`, [
        place.subAccountId,
        place.accountId,
        before['source_ids'] ?? [],
        before['hand_reviews'] !== false,
      ]);
      if (reviews.length === 0) throw invalid('id', 'The widget covers no reviews with words yet, so there is nothing to sum up.');
      const words = reviews.map((r) => `${Number(r.rating)}/5: ${r.body.replace(/\s+/g, ' ').trim()}`).join('\n').slice(0, 20_000);
      const type = designOf(before['design']).summaryType;
      const reviewsText = `What customers say in their reviews, one review a line with its rating out of 5:\n${words}`;
      const drafted = await context.tools.call(DRAFT, type === 'short' ? { action: 'summarise', text: reviewsText } : { action: 'draft', brief: `${summaryAsk(type)}\n\n${reviewsText}` });
      if (!drafted.ok) throw new ToolError(drafted.error);
      const summary = (drafted.data as { suggestion: string }).suggestion.trim().slice(0, SUMMARY_CHARS);
      const { row } = await changeRow(context, db, place, WIDGET, before, { summary, summary_at: new Date(context.now()).toISOString() });
      return widgetOut(context, row);
    },
  });

  return [create, update, remove, get, list, templates, show, embed, preview, summarise];
}
