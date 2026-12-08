// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { splitName } from '@mados/shared';
import { ToolError, appLink, bearerText, defineAttemptLimit, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, text, type ObjectKind, type Row } from '../objects.ts';
import { REPUTATION } from './common.ts';
import { MAX_BYTES, MAX_SECONDS, TESTIMONIAL, checkedVideo, sha256, storeVideo, withdrawByContact, type TestimonialFiles } from './testimonials.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const COLLECTOR: ObjectKind = {
  kind: 'video-collector',
  table: 'video_collectors',
  columns: ['name', 'status', 'config', 'business_name', 'deleted_at'],
  remove: 'trash',
  stamped: true,
};
export const COLLECTOR_TOKEN = 'marketing.video-collector';
const UPSERT = 'contacts.upsert';
const CONSENT = 'consent.record';
const THEME = 'brands.theme.get';
const SETTINGS = 'settings.get';
const SUBMIT_LIMIT = defineAttemptLimit({
  name: 'reputation.collector-submit',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 6, pauseMs: 30 * 60_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many videos came from here at once; try again in a little while.',
});

const Instant = BoundedOffsetInstant;
const Slug = z.string().min(22).max(128);
const Secret = z.string().min(22).max(128);
const Line = (max: number) => z.string().trim().max(max);
const Words = (max: number) => z.string().max(max);
const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour as #RRGGBB.');
const Picture = z.string().trim().max(2_000).regex(/^https?:\/\/\S+$/, 'Use the address of a picture (https://...).');
const COPY = { snapshots: 'copy', sharedItems: 'not-applicable', reason: "The Sub-account's own Video collectors." } as const;
const VISITOR_COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A visitor's own video and permission." } as const;

const Spokesperson = z.object({
  enabled: z.boolean().describe('Whether the welcome page shows a person of the business.'),
  photoUrl: Picture.nullable(),
  name: Line(200),
  title: Line(200).describe('Their job title, or an email.'),
});
const Welcome = z.object({
  title: Line(200).describe('The title visitors see, which may differ from the internal name.'),
  spokesperson: Spokesperson,
  howItWorksTitle: Line(200),
  howItWorks: Words(2_000),
  message: Words(2_000).describe('The welcome message.'),
});
const Questions = z.object({
  items: z.array(Line(500).min(1)).min(1).max(3).describe('One to three questions, asked in order while the visitor records.'),
  hideRecord: z.boolean().describe('Hides the record button: visitors upload a file. At least one of the two buttons stays shown.'),
  hideUpload: z.boolean().describe('Hides the upload button: visitors record in the browser.'),
});
const Attribution = z.object({ headline: Line(200), message: Words(2_000) });
const ThankYou = z.object({
  headline: Line(200),
  message: Words(2_000),
  email: z.union([z.literal(''), z.email().max(320)]).describe("The spokesperson's email shown under the thanks; empty for none."),
});
const Colours = z.object({ background: Hex, text: Hex, secondaryText: Hex, accent: Hex, buttonText: Hex });
const Look = z.object({
  logo: z.object({ enabled: z.boolean(), url: Picture.nullable(), whiteBackground: z.boolean().describe('A white tile behind the logo.') }),
  colours: Colours,
});
const Config = z.object({ welcome: Welcome, questions: Questions, attribution: Attribution, thankYou: ThankYou, look: Look });
type ConfigValue = z.output<typeof Config>;

const Parts = {
  welcome: Welcome.extend({ spokesperson: Spokesperson.partial().optional() }).partial().optional(),
  questions: Questions.partial().optional(),
  attribution: Attribution.partial().optional(),
  thankYou: ThankYou.partial().optional(),
  look: Look.extend({ logo: Look.shape.logo.partial().optional(), colours: Colours.partial().optional() }).partial().optional(),
};

const ResponseStatus = z.enum(['waiting-review', 'approved', 'rejected', 'withdrawn']);
const Recent = z.object({ id: Id, author: z.string(), status: ResponseStatus, receivedAt: Instant });

const Collector = z.object({
  id: Id,
  name: z.string().describe('The internal name; visitors see welcome.title.'),
  status: z.enum(['draft', 'published']).describe('published: its link opens it; draft: its link opens nothing.'),
  url: z.string().describe("Its public page, on the Brand's app host."),
  ...Config.shape,
  statement: z.string().describe('The statement shown beside the send button, which sending accepts.'),
  consentWording: z.string().describe('The words of the marketing consent box on its attribution page.'),
  responses: z.number().int().describe('Videos received through it, withdrawn ones included.'),
  recent: z.array(Recent).describe('Its newest three responses.'),
  createdByUserId: Id.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});

export function collectorStatementFor(business: string): string {
  const who = business.trim() === '' ? 'this business' : business.trim();
  return `By sending this video, I allow ${who} to publish it, with my first name and the initial of my last name, on its website, its review widgets and its social pages. I recorded it myself. I may withdraw this permission at any time, through the link shown once it is sent or by asking ${who}; the video is then taken down.`;
}

export function consentWordingFor(business: string): string {
  const who = business.trim() === '' ? 'this business' : business.trim();
  return `Yes, ${who} may email me news and offers. I can unsubscribe at any time.`;
}

function defaults(business: string): ConfigValue {
  return {
    welcome: {
      title: 'Share your story with us',
      spokesperson: { enabled: true, photoUrl: null, name: business.trim().slice(0, 200), title: '' },
      howItWorksTitle: 'How it works',
      howItWorks: 'Answer a few short questions on camera, right here in your browser. There is nothing to install, and it takes about two minutes.',
      message: 'Thank you for choosing us. A short video from you helps other people decide, and it means a lot to our team.',
    },
    questions: { items: ['What made you choose us?', 'How was your experience?', 'Would you recommend us, and why?'], hideRecord: false, hideUpload: false },
    attribution: { headline: 'About you', message: 'Tell us who you are, so we know who sent this video.' },
    thankYou: { headline: 'Thank you!', message: 'Your video is on its way to our team. We really appreciate you taking the time.', email: '' },
    look: {
      logo: { enabled: false, url: null, whiteBackground: false },
      colours: { background: '#FFFFFF', text: '#000000', secondaryText: '#475467', accent: '#155EEF', buttonText: '#FFFFFF' },
    },
  };
}

type Plain = Record<string, unknown>;
const plain = (value: unknown): value is Plain => value !== null && typeof value === 'object' && !Array.isArray(value);

function merged(base: Plain, patch: unknown): Plain {
  if (!plain(patch)) return base;
  const out: Plain = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const under = base[key];
    out[key] = plain(value) && plain(under) ? merged(under, value) : value;
  }
  return out;
}

function configFrom(base: ConfigValue, parts: Partial<Record<keyof typeof Parts, unknown>>): ConfigValue {
  const next = Config.safeParse(merged(base, parts));
  if (!next.success) {
    const issue = next.error.issues[0];
    throw invalid(issue?.path.join('.') || 'config', issue?.message ?? 'This is not a valid Video collector.');
  }
  if (next.data.questions.hideRecord && next.data.questions.hideUpload) throw invalid('questions.hideUpload', 'At least one of the record and upload buttons stays shown.');
  return next.data;
}

function configOf(row: Row): ConfigValue {
  const parsed = Config.safeParse(merged(defaults(text(row['business_name'])), row['config']));
  return parsed.success ? parsed.data : defaults(text(row['business_name']));
}

async function hostOf(context: ToolContext, strict = false): Promise<string> {
  const theme = await context.tools.call(THEME, {});
  if (strict && !theme.ok) throw new ToolError(theme.error);
  const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
  if (typeof host === 'string' && host !== '') return host;
  if (strict) throw new ToolError({ code: 'internal', message: "The Brand's app host could not be read." });
  return 'video.invalid';
}

const pageLink = (host: string, slug: string) => appLink(host, `/video/${slug}`);

async function businessName(context: ToolContext): Promise<string> {
  const named = await context.tools.call(SETTINGS, { key: 'general.business-name' });
  const value = named.ok ? (named.data as { value?: unknown }).value : null;
  return typeof value === 'string' ? value.trim().slice(0, 200) : '';
}

interface Stats {
  count: number;
  recent: z.input<typeof Recent>[];
}

async function statsOf(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, Stats>> {
  const out = new Map<string, Stats>(ids.map((id) => [id, { count: 0, recent: [] }]));
  if (ids.length === 0) return out;
  const counted = await rows<{ collector_id: string; n: number }>(
    db,
    `SELECT collector_id, count(*)::int AS n FROM video_testimonials WHERE sub_account_id = $1 AND account_id = $2 AND collector_id = ANY ($3::uuid[]) AND status <> 'erased' GROUP BY collector_id`,
    [place.subAccountId, place.accountId, ids],
  );
  for (const c of counted) {
    const stats = out.get(c.collector_id);
    if (stats) stats.count = c.n;
  }
  const newest = await rows<Row & { collector_id: string }>(
    db,
    `SELECT * FROM (SELECT t.*, row_number() OVER (PARTITION BY collector_id ORDER BY received_at DESC, id DESC) AS place_in_line
        FROM video_testimonials t WHERE sub_account_id = $1 AND account_id = $2 AND collector_id = ANY ($3::uuid[]) AND status <> 'erased' AND received_at IS NOT NULL) x
      WHERE place_in_line <= 3 ORDER BY received_at DESC, id DESC`,
    [place.subAccountId, place.accountId, ids],
  );
  for (const r of newest) {
    const status = ResponseStatus.safeParse(r['status']);
    if (status.success) out.get(r.collector_id)?.recent.push({ id: r.id, author: text(r['author']), status: status.data, receivedAt: isoOrNull(r['received_at']) ?? new Date(0).toISOString() });
  }
  return out;
}

function collectorOut(host: string, row: Row, stats: Stats | undefined): z.input<typeof Collector> {
  const business = text(row['business_name']);
  const createdBy = text(row['created_by']);
  return {
    id: row.id,
    name: text(row['name']),
    status: row['status'] === 'draft' ? 'draft' : 'published',
    url: pageLink(host, text(row['slug'])),
    ...configOf(row),
    statement: collectorStatementFor(business),
    consentWording: consentWordingFor(business),
    responses: stats?.count ?? 0,
    recent: stats?.recent ?? [],
    createdByUserId: createdBy.startsWith('user:') ? createdBy.slice('user:'.length) : null,
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? new Date(0).toISOString(),
  };
}

async function answer(context: ToolContext, row: Row): Promise<z.input<typeof Collector>> {
  const place = placeOf(context.tenant);
  return collectorOut(await hostOf(context), row, (await statsOf(dbOf(context), place, [row.id])).get(row.id));
}

async function liveCollector(db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
  const row = await loadRow(db, place, COLLECTOR, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  return row;
}

async function bySlug(db: ClientBase, place: Place, slug: string): Promise<Row> {
  const row = await one<Row>(db, 'SELECT * FROM video_collectors WHERE sub_account_id = $1 AND account_id = $2 AND slug = $3', [place.subAccountId, place.accountId, slug]);
  if (!row) throw notFound();
  return row;
}

export async function collectorLink(context: ToolContext, collectorId: string): Promise<string> {
  const row = await liveCollector(dbOf(context), placeOf(context.tenant), collectorId);
  if (row['status'] !== 'published') throw invalid('collectorId', 'This Video collector is a draft, so its link opens nothing; publish it first (testimonials.collectors.update with status published).');
  return pageLink(await hostOf(context), text(row['slug']));
}

const OwnResponse = z.object({
  status: z.enum(['received', 'withdrawn']),
  receivedAt: Instant,
  withdrawnAt: Instant.nullable(),
});

function responseOf(row: Row): z.input<typeof OwnResponse> {
  return {
    status: row['status'] === 'withdrawn' ? 'withdrawn' : 'received',
    receivedAt: isoOrNull(row['received_at']) ?? new Date(0).toISOString(),
    withdrawnAt: isoOrNull(row['withdrawn_at']),
  };
}

async function responseBySecret(db: ClientBase, place: Place, collectorId: string, secret: string, lock = false): Promise<Row> {
  const row = await one<Row>(
    db,
    `SELECT * FROM video_testimonials WHERE sub_account_id = $1 AND account_id = $2 AND collector_id = $3 AND link_sha256 = $4 AND status <> 'erased' ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, collectorId, sha256(secret)],
  );
  if (!row) throw notFound();
  return row;
}

export function collectorTools(deps: TestimonialFiles): AnyTool[] {
  const create = recordTool({
    name: 'testimonials.collectors.create',
    title: 'Create a Video collector',
    description:
      "Creates a Video collector: a page anyone with its link opens to record or upload a video testimonial (at most 3 minutes), leave their name, email and phone, and allow the business to publish it. It starts with ready words and colours, published, so its link works at once; any part given (welcome, questions, attribution, thankYou, look) replaces the default. Responses arrive for review in testimonials.list.",
    input: z.object({ name: Line(200).min(1), status: z.enum(['draft', 'published']).optional(), ...Parts }),
    output: Collector,
    tables: ['video_collectors'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'create' },
    includes: [THEME, SETTINGS],
    copy: COPY,
    examples: [{ name: 'Happy customers' }, { name: 'After the kitchen fit', questions: { items: ['How did the fitting go?'] } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const business = await businessName(context);
      const { name, status, ...parts } = input;
      const config = configFrom(defaults(business), parts);
      const slug = await addPublicToken(db, { kind: COLLECTOR_TOKEN });
      const row = await insertRow(db, place, COLLECTOR, {
        id: uuidv7(),
        name,
        slug,
        status: status ?? 'published',
        config,
        business_name: business,
        created_by: principalOf(context),
      });
      logChange(context, COLLECTOR, null, row);
      return answer(context, row);
    },
  });

  const list = recordTool({
    name: 'testimonials.collectors.list',
    title: 'List Video collectors',
    description: "The Sub-account's Video collectors, newest first, each with its link, pages, look, how many responses it received and its newest three. By words in the name (q).",
    input: z.object({ q: z.string().trim().max(200).optional() }),
    output: z.object({ collectors: z.array(Collector) }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: [THEME],
    copy: COPY,
    examples: [{}, { q: 'customers' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const words = input.q === undefined || input.q === '' ? null : `%${input.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const found = await rows<Row>(
        db,
        'SELECT * FROM video_collectors WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::text IS NULL OR name ILIKE $3) ORDER BY created_at DESC, id DESC',
        [place.subAccountId, place.accountId, words],
      );
      const stats = await statsOf(db, place, found.map((r) => r.id));
      const host = await hostOf(context);
      return { collectors: found.map((r) => collectorOut(host, r, stats.get(r.id))) };
    },
  });

  const get = recordTool({
    name: 'testimonials.collectors.get',
    title: 'Read a Video collector',
    description: 'One Video collector: its link, status, pages, look, the statement sending accepts, the marketing consent words, and its responses so far.',
    input: z.object({ id: Id }),
    output: Collector,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: [THEME],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => answer(context, await liveCollector(dbOf(context), placeOf(context.tenant), input.id)),
  });

  const update = recordTool({
    name: 'testimonials.collectors.update',
    title: 'Change a Video collector',
    description:
      "Changes a Video collector's internal name, status (draft: its link opens nothing; published: it opens) or any part of its pages and look: each part given replaces what is stored, field by field (welcome.spokesperson, look.logo and look.colours too); questions.items replaces the whole list (one to three). At least one of the record and upload buttons stays shown. Visitors see a change at once. Undo puts the earlier version back.",
    input: z.object({ id: Id, name: Line(200).min(1).optional(), status: z.enum(['draft', 'published']).optional(), ...Parts }),
    output: Collector,
    tables: ['video_collectors'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    includes: [THEME, SETTINGS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, name: 'Spring testimonials' }, { id: EXAMPLE_ID, look: { colours: { accent: '#0E7C66' } } }, { id: EXAMPLE_ID, status: 'draft' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCollector(db, place, input.id, true);
      const parts = { welcome: input.welcome, questions: input.questions, attribution: input.attribution, thankYou: input.thankYou, look: input.look };
      const values: Record<string, unknown> = { config: configFrom(configOf(before), parts) };
      if (input.name !== undefined) values['name'] = input.name;
      if (input.status !== undefined) values['status'] = input.status;
      const business = await businessName(context);
      if (business !== '' || text(before['business_name']) === '') values['business_name'] = business;
      const { row, changed } = await changeRow(context, db, place, COLLECTOR, before, values);
      const out = await answer(context, row);
      return changed ? out : kept(context, out);
    },
  });

  const clone = recordTool({
    name: 'testimonials.collectors.clone',
    title: 'Clone a Video collector',
    description: 'Makes a new Video collector with the same pages and look as another, under a new link and with no responses; its name is the one given, else the original\'s with "(copy)".',
    input: z.object({ id: Id, name: Line(200).min(1).optional() }),
    output: Collector,
    tables: ['video_collectors'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'create' },
    includes: [THEME, SETTINGS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, name: 'Happy customers, winter' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const from = await liveCollector(db, place, input.id);
      const business = await businessName(context);
      const slug = await addPublicToken(db, { kind: COLLECTOR_TOKEN });
      const row = await insertRow(db, place, COLLECTOR, {
        id: uuidv7(),
        name: input.name ?? `${text(from['name']).slice(0, 192)} (copy)`,
        slug,
        status: from['status'] === 'draft' ? 'draft' : 'published',
        config: configOf(from),
        business_name: business === '' ? text(from['business_name']) : business,
        created_by: principalOf(context),
      });
      logChange(context, COLLECTOR, null, row);
      return answer(context, row);
    },
  });

  const remove = recordTool({
    name: 'testimonials.collectors.delete',
    title: 'Delete a Video collector',
    description: 'Puts a Video collector in the trash: its link opens nothing, and its responses stay in testimonials.list (each visitor can still withdraw theirs). Undo brings it back.',
    input: z.object({ id: Id }),
    output: Collector,
    tables: ['video_collectors'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'delete' },
    includes: [THEME],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadRow(db, place, COLLECTOR, input.id, true);
      if (!before) throw notFound();
      if (before['deleted_at'] !== null) return kept(context, await answer(context, before));
      const { row } = await changeRow(context, db, place, COLLECTOR, before, { deleted_at: new Date(context.now()).toISOString() });
      return answer(context, row);
    },
  });

  const Page = z.object({
    businessName: z.string(),
    ...Config.shape,
    statement: z.string().describe('Shown beside the send button; sending the video accepts it.'),
    consentWording: z.string().describe('The marketing consent box, unticked by default.'),
    maxSeconds: z.number().int(),
    maxBytes: z.number().int(),
    response: OwnResponse.nullable().describe("The visitor's own response, when the link names one (response)."),
  });

  const pageOf = (row: Row, response: z.input<typeof OwnResponse> | null): z.input<typeof Page> => {
    const business = text(row['business_name']);
    return {
      businessName: business,
      ...configOf(row),
      statement: collectorStatementFor(business),
      consentWording: consentWordingFor(business),
      maxSeconds: MAX_SECONDS,
      maxBytes: MAX_BYTES,
      response,
    };
  };

  const open = recordTool({
    name: 'testimonials.collectors.open',
    title: 'Open a Video collector',
    description:
      "What a Video collector's link opens, with no sign-in: its pages and look, the statement sending the video accepts, the marketing consent words and the longest video taken. A draft or deleted collector is not found. With response (the secret in the link shown after sending), the visitor's own response, whether received or withdrawn, whatever the collector's state.",
    input: z.object({ collector: Slug, response: Secret.optional() }),
    output: Page,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: COLLECTOR_TOKEN, value: input.collector }) },
    copy: VISITOR_COPY,
    examples: [{ collector: 'vc-0123456789abcdefghijklmnop' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await bySlug(db, place, input.collector);
      if (input.response !== undefined) return pageOf(row, responseOf(await responseBySecret(db, place, row.id, input.response)));
      if (row['deleted_at'] !== null || row['status'] !== 'published') throw notFound();
      return pageOf(row, null);
    },
  });

  const Sent = z.object({
    received: z.literal(true),
    response: OwnResponse,
    withdrawUrl: bearerText().describe("The visitor's own link to withdraw the permission later, shown once."),
  });

  const submit = recordTool({
    name: 'testimonials.collectors.submit',
    title: 'Send a video through a Video collector',
    description: `What a visitor's send on a Video collector's page does: the video (an MP4 or WebM file in base64, at most ${MAX_SECONDS / 60} minutes and ${MAX_BYTES / 1024 / 1024} MB) arrives for review, on the Contact the email (and phone) find or add (the name typed fills only a first or last name that Contact lacks, never one it has), with the statement shown beside the button accepted word for word, its time and the address's SHA-256. A ticked marketing consent box is recorded as the visitor's consent to email for marketing, with its words. A longer or larger video is refused naming the limit, and nothing is kept. Answers the link to withdraw the permission later, once.`,
    input: z.object({
      collector: Slug,
      name: Line(200).min(1),
      email: z.email().max(320),
      phone: Line(40).optional().describe('With its country code, such as +44 7700 900123.'),
      marketingConsent: z.boolean().optional().describe('The marketing consent box, ticked.'),
      contentBase64: z.string().min(1).max(Math.ceil((MAX_BYTES * 4) / 3) + 8),
      durationSeconds: z.number().positive().describe('The length of the video, as the recorder or the file measured it.'),
    }),
    output: Sent,
    tables: ['video_testimonials', 'owned_files'],
    actionClass: 'irreversible',
    undo: { none: 'A received video stays until the business rejects it or the visitor withdraws the permission.' },
    permission: { module: REPUTATION, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: COLLECTOR_TOKEN, value: input.collector }), mayCall: [UPSERT, CONSENT, THEME] },
    attemptLimits: [SUBMIT_LIMIT],
    shownOnce: ['withdrawUrl'],
    copy: VISITOR_COPY,
    examples: [{ collector: 'vc-0123456789abcdefghijklmnop', name: 'Ana Lopez', email: 'ana@example.com', contentBase64: 'AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t', durationSeconds: 42 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (context.clientAddress) await context.attempts.count(SUBMIT_LIMIT, context.clientAddress);
      const collector = await bySlug(db, place, input.collector);
      if (collector['deleted_at'] !== null || collector['status'] !== 'published') throw notFound();
      const phone = input.phone === undefined || input.phone === '' ? undefined : input.phone;
      if (phone !== undefined && !/^\+?[0-9 ()-]{6,40}$/.test(phone)) throw invalid('phone', `${phone} is not a phone number.`);
      const video = checkedVideo(deps, input);
      const host = await hostOf(context, true);
      const page = pageLink(host, text(collector['slug']));
      const typed = splitName(input.name);
      const first = typed.firstName ?? '';
      const last = typed.lastName ?? '';
      const found = await context.tools.call(UPSERT, { email: input.email, ...(phone === undefined ? {} : { phone }), ...typed, fillBlankName: true });
      if (!found.ok) throw new ToolError(found.error);
      const contactId = (found.data as { contact: { id: string } }).contact.id;
      const business = text(collector['business_name']);
      const ticked = input.marketingConsent === true;
      if (ticked) {
        const recorded = await context.tools.call(CONSENT, {
          kind: 'consent',
          channel: 'email',
          purpose: 'marketing',
          source: 'web-form',
          wording: consentWordingFor(business),
          destination: { email: input.email },
          evidence: { pageUrl: page },
        });
        if (!recorded.ok) throw new ToolError(recorded.error);
      }
      const id = uuidv7();
      const secret = randomBytes(24).toString('base64url');
      const now = new Date(context.now()).toISOString();
      const fileId = await storeVideo(context, place, deps, id, video);
      const address = context.clientAddress ?? null;
      const row = await insertRow(db, place, TESTIMONIAL, {
        id,
        contact_id: contactId,
        author: [first, last === '' ? '' : `${last.slice(0, 1)}.`].filter((p) => p !== '').join(' ').slice(0, 200),
        channel: null,
        send_status: null,
        link_sha256: sha256(secret),
        link_secret_id: null,
        expires_at: now,
        status: 'waiting-review',
        business_name: business,
        statement: collectorStatementFor(business),
        accepted_at: now,
        accepted_from: address === null ? null : sha256(address),
        file_id: fileId,
        content_type: video.contentType,
        size_bytes: video.content.length,
        duration_seconds: video.durationSeconds,
        received_at: now,
        requested_by: principalOf(context),
        collector_id: collector.id,
        marketing_consent: ticked,
      });
      logChange(context, TESTIMONIAL, null, row);
      context.activity.event({ type: 'reputation.video-testimonial.received', schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { testimonialId: id, contactId } });
      return { received: true as const, response: responseOf(row), withdrawUrl: `${page}?response=${secret}` };
    },
  });

  const withdraw = recordTool({
    name: 'testimonials.collectors.withdraw',
    title: 'Withdraw the permission given on a Video collector',
    description:
      "The visitor withdraws, through the link shown after sending (response is its secret), the permission their send gave: the video is taken down from every Review widget and site at once, and the withdrawal is kept beside the statement. It works whatever the collector's state.",
    input: z.object({ collector: Slug, response: Secret }),
    output: z.object({ response: OwnResponse }),
    tables: ['video_testimonials', 'owned_files'],
    actionClass: 'irreversible',
    undo: { none: "A withdrawal is the visitor's own; they may send a new video." },
    permission: { module: REPUTATION, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: COLLECTOR_TOKEN, value: input.collector }) },
    copy: VISITOR_COPY,
    examples: [{ collector: 'vc-0123456789abcdefghijklmnop', response: 'r-0123456789abcdefghijklmnop' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const collector = await bySlug(db, place, input.collector);
      const row = await responseBySecret(db, place, collector.id, input.response, true);
      if (row['status'] === 'withdrawn') return kept(context, { response: responseOf(row) });
      return { response: responseOf(await withdrawByContact(context, place, row)) };
    },
  });

  return [create, list, get, update, clone, remove, open, submit, withdraw];
}
