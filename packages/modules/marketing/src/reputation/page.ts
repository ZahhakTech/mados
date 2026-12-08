// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { EXAMPLE_ID, Id, MOVED_SINCE, dbOf, holdRecords, invalid, kept, notFound, one, placeOf, recordTool, rows, takeAgain, type Place } from '@mados/record-core';
import { splitName } from '@mados/shared';
import { EventJobInput, ToolError, defineAttemptLimit, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, loadRow, logChange, type ObjectKind, type Row } from '../objects.ts';
import { FEEDBACK, REPUTATION, REQUEST, type Sites } from './common.ts';
import { pageLink } from './requests.ts';

export const PAGE: ObjectKind = {
  kind: 'review-page',
  table: 'review_pages',
  columns: ['status', 'title', 'intro', 'ask_rating', 'feedback', 'published_at'],
  remove: { status: 'draft' },
};
export const PAGE_TOKEN = 'marketing.review-page';
const PUBLIC_PROFILE = 'clients.public-profile.get';
const PUBLIC_LINK = 'media.files.public-link';
const FEEDBACK_SENT = 'reputation.review-page.feedback-sent';
const FEEDBACK_ADD = 'conversations.feedback.add';
const UPSERT = 'contacts.upsert';
const SAME_FEEDBACK_MS = 86_400_000;
const FEEDBACK_LIMIT = defineAttemptLimit({
  name: 'reputation.page-feedback',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 10, pauseMs: 15 * 60_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too much feedback came from here at once; try again in a few minutes.',
});

const Token = z.string().min(1).max(64);
const PublicSite = z.object({ sourceId: Id, site: z.string(), label: z.string(), name: z.string(), url: z.string(), favoured: z.boolean() });
const ReviewPage = z.object({
  id: Id,
  slug: z.string(),
  status: z.enum(['draft', 'published']).describe('published: review links open it (as they do from the start); draft: it was unpublished, and a visitor finds nothing there.'),
  title: z.string(),
  intro: z.string(),
  askRating: z.boolean(),
  feedback: z.boolean(),
  url: z.string(),
  sites: z.array(PublicSite),
});
const Business = z.object({
  name: z.string(),
  logoUrl: z.string().nullable().describe("The business's logo (its media library image's public address), null when it has none."),
  website: z.string().nullable(),
});
const OpenedPage = ReviewPage.extend({ business: Business });
const COPY = { snapshots: 'copy', sharedItems: 'not-applicable', reason: "The Sub-account's own review page." } as const;

async function pageRow(db: ClientBase, place: Place, lock = false): Promise<Row> {
  const row = await one<Row>(db, `SELECT * FROM review_pages WHERE sub_account_id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId]);
  if (!row) throw notFound();
  return row;
}

async function visitorPage(db: ClientBase, place: Place, slug: string): Promise<Row> {
  const row = await pageRow(db, place);
  if (slug !== row['slug'] || row['status'] !== 'published') throw notFound();
  return row;
}

async function businessOf(context: ToolContext): Promise<z.input<typeof Business>> {
  const profile = await context.tools.call(PUBLIC_PROFILE, {});
  if (!profile.ok) throw new ToolError(profile.error);
  const { name, logoFileId, website } = profile.data as { name: string; logoFileId: string | null; website: string | null };
  let logoUrl: string | null = null;
  if (logoFileId !== null) {
    const link = await context.tools.call(PUBLIC_LINK, { id: logoFileId });
    if (link.ok) logoUrl = (link.data as { publicUrl: string }).publicUrl;
    else if (link.error.code === 'internal') throw new ToolError(link.error);
  }
  return { name, logoUrl, website };
}

async function requestBySlug(db: ClientBase, place: Place, slug: string | undefined, lock = false): Promise<Row | null> {
  if (slug === undefined || !/^[a-z0-9]{16,40}$/.test(slug)) return null;
  return (await one<Row>(db, `SELECT * FROM review_requests WHERE sub_account_id = $1 AND account_id = $2 AND slug = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, slug])) ?? null;
}

async function requestUnderContact(db: ClientBase, place: Place, slug: string | undefined): Promise<Row | null> {
  return takeAgain(db, "This request's Contact is being merged. Send it again in a moment.", async () => {
    const seen = await requestBySlug(db, place, slug);
    if (!seen) return null;
    await holdRecords(db, place, [String(seen['contact_id'])]);
    const locked = await requestBySlug(db, place, slug, true);
    if (!locked) return null;
    return locked['contact_id'] === seen['contact_id'] ? locked : MOVED_SINCE;
  });
}

async function pageOut(context: ToolContext, db: ClientBase, place: Place, sites: Sites, row: Row, request: Row | null): Promise<z.input<typeof ReviewPage>> {
  const sources = await rows<Row>(db, `SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND status = 'connected' ORDER BY connected_at, id`, [place.subAccountId, place.accountId]);
  const favoured = (request?.['source_id'] as string | null | undefined) ?? null;
  const shown = request?.['only_site'] === true && sources.some((s) => s.id === favoured) ? sources.filter((s) => s.id === favoured) : sources;
  const list = shown.map((s) => ({
    sourceId: s.id,
    site: String(s['site']),
    label: sites.get(String(s['site']))?.label ?? String(s['site']),
    name: String(s['name']),
    url: String(s['review_url']),
    favoured: s.id === favoured,
  }));
  list.sort((a, b) => Number(b.favoured) - Number(a.favoured));
  return {
    id: row.id,
    slug: String(row['slug']),
    status: row['status'] === 'published' ? 'published' : 'draft',
    title: String(row['title']),
    intro: String(row['intro']),
    askRating: row['ask_rating'] === true,
    feedback: row['feedback'] === true,
    url: context.tenant.principal.kind === 'visitor' ? '' : await pageLink(context, db, place, null),
    sites: list,
  };
}

async function setStatus(context: ToolContext, sites: Sites, before: Row, status: 'draft' | 'published'): Promise<z.input<typeof ReviewPage>> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  if (before['status'] === status) return kept(context, await pageOut(context, db, place, sites, before, null));
  const { row } = await changeRow(context, db, place, PAGE, before, status === 'published' ? { status, published_at: new Date(context.now()).toISOString() } : { status });
  return pageOut(context, db, place, sites, row, null);
}

export function pageTools(sites: Sites): AnyTool[] {
  const get = recordTool({
    name: 'review-pages.get',
    title: 'Open the review page',
    description:
      "The review page a review request's link opens: its words and every connected review site with its review link (the one the request favoured first), whether it asks a rating first or offers a private feedback form, and the business it speaks for (the Sub-account's name, logo and website). Visitors open it by the page's slug (page) with no sign-in, while it is published (a draft is not found to them); request is the request's part of the link. Staff read it, draft or published, without page.",
    input: z.object({ page: Token.optional(), request: z.string().max(64).optional() }),
    output: OpenedPage,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app', 'visitor'],
    visitor: { token: (input) => (input.page === undefined ? null : { kind: PAGE_TOKEN, value: input.page }), mayCall: [PUBLIC_PROFILE, PUBLIC_LINK] },
    includes: [PUBLIC_PROFILE, PUBLIC_LINK],
    copy: COPY,
    examples: [{}, { page: 'rv-0123456789abcdef01234567' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const visitor = context.tenant.principal.kind === 'visitor';
      if (visitor && input.page === undefined) throw notFound();
      const row = visitor && input.page !== undefined ? await visitorPage(db, place, input.page) : await pageRow(db, place);
      if (input.page !== undefined && input.page !== row['slug']) throw notFound();
      const page = await pageOut(context, db, place, sites, row, await requestBySlug(db, place, input.request));
      return { ...page, business: await businessOf(context) };
    },
  });

  const update = recordTool({
    name: 'review-pages.update',
    title: 'Change the review page',
    description: "Changes the review page's title and words, whether it asks a rating first, and whether it offers a private feedback form beside the review sites (never in their place).",
    input: z.object({ title: z.string().trim().min(1).max(200).optional(), intro: z.string().max(2_000).optional(), askRating: z.boolean().optional(), feedback: z.boolean().optional() }),
    output: ReviewPage,
    tables: ['review_pages'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{ title: 'Thanks for visiting!' }, { askRating: true, feedback: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await pageRow(db, place, true);
      const values: Record<string, unknown> = {};
      if (input.title !== undefined) values['title'] = input.title;
      if (input.intro !== undefined) values['intro'] = input.intro;
      if (input.askRating !== undefined) values['ask_rating'] = input.askRating;
      if (input.feedback !== undefined) values['feedback'] = input.feedback;
      const { row, changed } = await changeRow(context, db, place, PAGE, before, values);
      const out = await pageOut(context, db, place, sites, row, null);
      return changed ? out : kept(context, out);
    },
  });

  const publish = recordTool({
    name: 'review-pages.publish',
    title: 'Publish the review page',
    description:
      'Publishes the review page, so review links open it with every connected review site. A review page is published from the start; this publishes it again after review-pages.unpublish. With no review site connected it shows only the private feedback form.',
    input: z.object({}),
    output: ReviewPage,
    tables: ['review_pages'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await pageRow(db, place, true);
      return setStatus(context, sites, before, 'published');
    },
  });

  const unpublish = recordTool({
    name: 'review-pages.unpublish',
    title: 'Unpublish the review page',
    description:
      "Takes the review page down: it becomes a draft, which a visitor's link no longer opens (not found), while staff still read and change it. Review requests can still be sent; their link opens nothing until review-pages.publish, or an undo, publishes it again.",
    input: z.object({}),
    output: ReviewPage,
    tables: ['review_pages'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => setStatus(context, sites, await pageRow(dbOf(context), placeOf(context.tenant), true), 'draft'),
  });

  const click = recordTool({
    name: 'review-pages.click',
    title: 'Pick a review site on the review page',
    description:
      "What a visitor's pick of a review site on the review page does: answers the site's review link, and records the pick on the review request the link came from (none for a link without one, or another Sub-account's).",
    input: z.object({ page: Token, request: z.string().max(64).optional(), sourceId: Id }),
    output: z.object({ url: z.string(), recorded: z.boolean() }),
    tables: ['review_requests'],
    actionClass: 'irreversible',
    undo: { none: "A visitor's pick stays recorded." },
    permission: { module: REPUTATION, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: PAGE_TOKEN, value: input.page }) },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ page: 'rv-0123456789abcdef01234567', sourceId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await visitorPage(db, place, input.page);
      const source = await one<Row>(db, `SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'connected'`, [place.subAccountId, place.accountId, input.sourceId]);
      if (!source) throw notFound();
      const url = String(source['review_url']);
      const request = await requestBySlug(db, place, input.request, true);
      if (!request) return kept(context, { url, recorded: false });
      const { changed } = await changeRow(context, db, place, REQUEST, request, {
        clicked_at: new Date(context.now()).toISOString(),
        clicked_source_id: source.id,
        ...(request['opened_at'] === null ? { opened_at: new Date(context.now()).toISOString() } : {}),
      });
      if (!changed) return kept(context, { url, recorded: true });
      context.activity.event({ type: 'reputation.review-request.clicked', schemaVersion: 1, recordKind: 'contact', recordId: String(request['contact_id']), data: { requestId: request.id, sourceId: source.id } });
      return { url, recorded: true };
    },
  });

  const feedback = recordTool({
    name: 'review-pages.feedback',
    title: 'Send feedback from the review page',
    description:
      "What a visitor's private feedback on the review page does, while the page offers its feedback form: the words (and the stars, when given) go to Conversations on the Contact the review request was sent to. A visitor on the page without a request's link leaves an email or a phone (and a name), which finds or adds their Contact. The same words from the same Contact again within a day are kept as one. The review sites stay on the page whatever is sent.",
    input: z.object({
      page: Token,
      request: z.string().max(64).optional(),
      body: z.string().trim().min(1).max(5_000),
      rating: z.number().int().min(1).max(5).optional(),
      name: z.string().trim().max(200).optional(),
      email: z.email().max(320).optional(),
      phone: z.string().trim().min(3).max(40).optional(),
    }),
    output: z.object({ received: z.boolean() }),
    tables: ['review_feedback', 'review_requests'],
    actionClass: 'irreversible',
    undo: { none: 'What the visitor sent goes to their conversation.' },
    permission: { module: REPUTATION, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: PAGE_TOKEN, value: input.page }), mayCall: [UPSERT] },
    attemptLimits: [FEEDBACK_LIMIT],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ page: 'rv-0123456789abcdef01234567', body: 'The wait was too long.', rating: 2 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const page = await visitorPage(db, place, input.page);
      if (page['feedback'] !== true) throw invalid('body', 'This review page takes no feedback; pick one of its review sites instead.');
      if (context.clientAddress) await context.attempts.count(FEEDBACK_LIMIT, context.clientAddress);
      const request = await requestUnderContact(db, place, input.request);
      const contactId = request !== null ? String(request['contact_id']) : await visitorContact(context, input);
      const sha = createHash('sha256').update(input.body).digest('hex');
      const since = new Date(context.now() - SAME_FEEDBACK_MS).toISOString();
      const same = await one<Row>(db, 'SELECT id FROM review_feedback WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND body_sha256 = $4 AND created_at > $5 LIMIT 1', [
        place.subAccountId,
        place.accountId,
        contactId,
        sha,
        since,
      ]);
      if (same) return kept(context, { received: true });
      const row = await insertRow(db, place, FEEDBACK, {
        id: uuidv7(),
        request_id: request?.id ?? null,
        contact_id: contactId,
        body: input.body,
        body_sha256: sha,
        rating: input.rating ?? null,
        created_at: new Date(context.now()).toISOString(),
      });
      logChange(context, FEEDBACK, null, row);
      if (request !== null && request['feedback_at'] === null) await changeRow(context, db, place, REQUEST, request, { feedback_at: new Date(context.now()).toISOString() });
      context.activity.event({ type: FEEDBACK_SENT, schemaVersion: 1, recordKind: FEEDBACK.kind, recordId: row.id, data: { feedbackId: row.id, contactId, requestId: request?.id ?? null, rating: input.rating ?? null } });
      return { received: true };
    },
  });

  const deliver = recordTool({
    name: 'review-pages.feedback.deliver',
    title: "Put a review page's feedback in Conversations",
    description: "The platform's own job: once a visitor sends feedback on the review page, it goes to Conversations on their Contact (an entry of kind feedback, with the stars), once; the words are then kept only there.",
    input: EventJobInput,
    output: z.object({ status: z.string() }),
    tables: ['review_feedback'],
    actionClass: 'irreversible',
    undo: { none: 'The feedback stays in the conversation.' },
    principals: ['system'],
    permission: { module: REPUTATION, action: 'create' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    onEvents: [FEEDBACK_SENT],
    examples: [{ eventId: EXAMPLE_ID, type: FEEDBACK_SENT, recordKind: FEEDBACK.kind, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordKind !== FEEDBACK.kind || input.recordId === null) return kept(context, { status: 'none' });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const id = input.recordId;
      const before = await takeAgain(db, "This feedback's Contact is being merged. It is tried again.", async () => {
        const seen = await loadRow(db, place, FEEDBACK, id);
        if (!seen) return null;
        await holdRecords(db, place, [String(seen['contact_id'])]);
        const locked = await loadRow(db, place, FEEDBACK, id, true);
        if (!locked) return null;
        return locked['contact_id'] === seen['contact_id'] ? locked : MOVED_SINCE;
      });
      if (!before || before['status'] !== 'waiting') return kept(context, { status: typeof before?.['status'] === 'string' ? before['status'] : 'none' });
      const rating = before['rating'] === null ? undefined : Number(before['rating']);
      const added = await context.tools.call(FEEDBACK_ADD, {
        contactId: String(before['contact_id']),
        body: String(before['body']),
        ...(rating === undefined ? {} : { rating }),
        subject: 'Feedback from the review page',
        externalId: `review-feedback:${before.id}`,
      });
      if (!added.ok && added.error.code === 'internal') throw new ToolError(added.error);
      const now = new Date(context.now()).toISOString();
      const values = added.ok
        ? { status: 'delivered', message_id: (added.data as { id?: unknown }).id ?? null, delivered_at: now, body: '' }
        : { status: 'failed', reason: added.error.message.slice(0, 500), body: '' };
      const { row } = await changeRow(context, db, place, FEEDBACK, before, values);
      return { status: String(row['status']) };
    },
  });

  return [get, update, publish, unpublish, click, feedback, deliver];
}

async function visitorContact(context: ToolContext, input: { name?: string | undefined; email?: string | undefined; phone?: string | undefined }): Promise<string> {
  if (input.email === undefined && input.phone === undefined) throw invalid('email', 'Leave an email or a phone number, so the business can answer you.');
  const got = await context.tools.call(UPSERT, {
    ...(input.email === undefined ? {} : { email: input.email }),
    ...(input.phone === undefined ? {} : { phone: input.phone }),
    ...splitName(input.name ?? ''),
    fillBlankName: true,
  });
  if (!got.ok) throw new ToolError(got.error);
  return (got.data as { contact: { id: string } }).contact.id;
}
