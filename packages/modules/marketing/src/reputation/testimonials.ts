// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { addPublicToken, removePublicToken, secrets } from '@mados/db';
import { EXAMPLE_ID, Id, addOwnedFile, dbOf, fillMergeFields, forbidden, holdRecords, invalid, kept, notFound, one, placeOf, recordTool, rows, unseenIds, visibleRecord, type FileOwner, type FilePut, type Place, type RecordUndoTarget } from '@mados/record-core';
import { EventJobInput, ToolError, appLink, queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, text, undoTarget, type ObjectKind, type Row } from '../objects.ts';
import { REPUTATION } from './common.ts';
import { contactValues } from './requests.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const TESTIMONIAL: ObjectKind = {
  kind: 'video-testimonial',
  table: 'video_testimonials',
  columns: ['status', 'title', 'notes', 'decided_by', 'decided_at', 'withdrawn_at', 'withdrawn_by'],
  remove: { status: 'withdrawn' },
  stamped: true,
};

export const VIDEO_OWNER = 'video-testimonial';
export const TESTIMONIAL_TOKEN = 'marketing.video-testimonial';
const TESTIMONIAL_SECRET = 'marketing.video-testimonial-link';
export const MAX_SECONDS = 180;
export const MAX_BYTES = 45 * 1024 * 1024;
const RECORD_DAYS = 30;
const DAY = 86_400_000;
const ERASURE_READ = 'contacts.erasures.get';

const Channel = z.enum(['sms', 'email', 'whatsapp']);
const Status = z.enum(['requested', 'waiting-review', 'approved', 'rejected', 'withdrawn']);
const Instant = BoundedOffsetInstant;
const Token = z.string().min(22).max(512);
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Contact's own video and permission." } as const;

export const DEFAULT_TESTIMONIAL_MESSAGE = 'Hi {{contact.first_name|there}}, would you record a short video about your experience with us? It takes a minute in your browser: {{link}}';
const DEFAULT_SUBJECT = 'Would you share your experience on video?';

export function statementFor(business: string): string {
  const who = business.trim() === '' ? 'this business' : business.trim();
  return `I allow ${who} to publish this video, with my first name and the initial of my last name, on its website, its review widgets and its social pages. I recorded it myself and may withdraw this permission at any time through this link; the video is then taken down.`;
}

export interface TestimonialFiles {
  files?: FilePut;
  links?: { issue(place: Place, fileId: string): { url: string; expiresAt: string } };
}

const Video = z.object({
  contentType: z.string(),
  sizeBytes: z.number().int(),
  durationSeconds: z.number(),
  receivedAt: Instant,
  link: z.object({ url: z.string(), expiresAt: Instant }).nullable().describe('A short-lived link to watch it; null once taken down.'),
});

const Testimonial = z.object({
  id: Id,
  contactId: Id.nullable().describe('Null to a caller who may not see that Contact.'),
  author: z.string().describe('The name it shows under: the first name and last initial.'),
  channel: Channel.nullable().describe('How the link was sent; null for a response through a Video collector.'),
  sendStatus: z.enum(['sent', 'blocked']).nullable().describe('Null for a response through a Video collector, which was sent nothing.'),
  sendDetail: z.string().nullable(),
  collectorId: Id.nullable().describe('The Video collector it came through; null for one asked of a Contact by a link.'),
  marketingConsent: z.boolean().describe('Whether the visitor ticked the Video collector\'s box allowing the business to email them news and offers (recorded in consent).'),
  status: Status,
  statement: z.string().describe('The statement the Contact accepts (or accepted) before recording.'),
  acceptedAt: Instant.nullable(),
  title: z.string(),
  notes: z.string().describe('Internal, never shown publicly.'),
  video: Video.nullable(),
  decidedAt: Instant.nullable(),
  withdrawnAt: Instant.nullable(),
  withdrawnBy: z.enum(['contact', 'user']).nullable(),
  expiresAt: Instant.describe('Until when the link records a video.'),
  requestedAt: Instant,
});

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function videoOut(row: Row, deps: TestimonialFiles, place: Place): z.input<typeof Video> | null {
  const fileId = row['file_id'];
  if (typeof fileId !== 'string') return null;
  const live = row['status'] !== 'withdrawn' && row['status'] !== 'erased';
  return {
    contentType: text(row['content_type']),
    sizeBytes: Number(row['size_bytes'] ?? 0),
    durationSeconds: Number(row['duration_seconds'] ?? 0),
    receivedAt: isoOrNull(row['received_at']) ?? new Date(0).toISOString(),
    link: live && deps.links ? deps.links.issue(place, fileId) : null,
  };
}

function testimonialOut(row: Row, deps: TestimonialFiles, place: Place, seen: ReadonlySet<string>): z.input<typeof Testimonial> {
  const contactId = String(row['contact_id']);
  const withdrawnBy = row['withdrawn_by'];
  const sendStatus = row['send_status'];
  return {
    id: row.id,
    contactId: seen.has(contactId) ? contactId : null,
    author: text(row['author']),
    channel: row['channel'] === null ? null : Channel.parse(row['channel']),
    sendStatus: sendStatus === 'blocked' || sendStatus === 'sent' ? sendStatus : null,
    sendDetail: typeof row['send_detail'] === 'string' ? row['send_detail'] : null,
    collectorId: typeof row['collector_id'] === 'string' ? row['collector_id'] : null,
    marketingConsent: row['marketing_consent'] === true,
    status: Status.parse(row['status']),
    statement: text(row['statement']),
    acceptedAt: isoOrNull(row['accepted_at']),
    title: text(row['title']),
    notes: text(row['notes']),
    video: videoOut(row, deps, place),
    decidedAt: isoOrNull(row['decided_at']),
    withdrawnAt: isoOrNull(row['withdrawn_at']),
    withdrawnBy: withdrawnBy === 'contact' || withdrawnBy === 'user' ? withdrawnBy : null,
    expiresAt: isoOrNull(row['expires_at']) ?? new Date(0).toISOString(),
    requestedAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
  };
}

async function seenOf(context: ToolContext, place: Place, list: readonly Row[]): Promise<Set<string>> {
  const ids = [...new Set(list.map((r) => String(r['contact_id'])))];
  const hidden = await unseenIds(context, place, ids);
  return new Set(ids.filter((id) => !hidden.has(id)));
}

async function liveTestimonial(db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
  const row = await loadRow(db, place, TESTIMONIAL, id, lock);
  if (!row || row['status'] === 'erased') throw notFound();
  return row;
}

async function byToken(db: ClientBase, place: Place, token: string, lock = false): Promise<Row> {
  const row = await one<Row>(db, `SELECT * FROM video_testimonials WHERE sub_account_id = $1 AND account_id = $2 AND link_sha256 = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    sha256(token),
  ]);
  if (!row || row['status'] === 'erased') throw notFound();
  return row;
}

async function pageUrl(context: ToolContext, token: string): Promise<string> {
  const theme = await context.tools.call('brands.theme.get', {});
  const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
  return appLink(typeof host === 'string' && host !== '' ? host : 'testimonials.invalid', `/testimonial/${token}`);
}

async function takeDown(db: ClientBase, place: Place, row: Row): Promise<void> {
  const fileId = row['file_id'];
  if (typeof fileId !== 'string') return;
  await db.query(`UPDATE owned_files SET deleted_at = coalesce(deleted_at, now()), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND owner_kind = $4`, [
    place.subAccountId,
    place.accountId,
    fileId,
    VIDEO_OWNER,
  ]);
}

function videoType(bytes: Buffer): string | null {
  if (bytes.length >= 12 && bytes.toString('latin1', 4, 8) === 'ftyp') return bytes.toString('latin1', 8, 12) === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
  return null;
}

async function bringBack(db: ClientBase, place: Place, row: Row): Promise<void> {
  const fileId = row['file_id'];
  if (typeof fileId !== 'string') return;
  await db.query(`UPDATE owned_files SET deleted_at = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND owner_kind = $4 AND name <> 'erased'`, [
    place.subAccountId,
    place.accountId,
    fileId,
    VIDEO_OWNER,
  ]);
}

export interface CheckedVideo {
  content: Buffer;
  contentType: string;
  extension: string;
  durationSeconds: number;
}

export function checkedVideo(deps: TestimonialFiles, input: { contentBase64: string; durationSeconds: number }): CheckedVideo {
  if (input.durationSeconds > MAX_SECONDS) throw invalid('durationSeconds', `The video is ${Math.round(input.durationSeconds)} seconds long; the limit is ${MAX_SECONDS / 60} minutes (${MAX_SECONDS} seconds). Record a shorter one.`);
  const clean = input.contentBase64.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) throw invalid('contentBase64', 'The content must be the video file in base64.');
  const content = Buffer.from(clean, 'base64');
  if (content.length > MAX_BYTES) throw invalid('contentBase64', `The video is larger than ${MAX_BYTES / 1024 / 1024} MB; record a shorter one.`);
  const contentType = videoType(content);
  if (contentType === null) throw invalid('contentBase64', 'This is not a video we can take: send an MP4 or WebM recording.');
  if (!deps.files) throw invalid('contentBase64', 'Videos cannot be received here yet: no file store is set up.');
  const extension = contentType === 'video/webm' ? 'webm' : contentType === 'video/quicktime' ? 'mov' : 'mp4';
  return { content, contentType, extension, durationSeconds: Math.round(input.durationSeconds * 1000) / 1000 };
}

export async function storeVideo(context: ToolContext, place: Place, deps: TestimonialFiles, testimonialId: string, video: CheckedVideo): Promise<string> {
  if (!deps.files) throw invalid('contentBase64', 'Videos cannot be received here yet: no file store is set up.');
  const { id } = await addOwnedFile(dbOf(context), place, deps.files, {
    ownerKind: VIDEO_OWNER,
    ownerId: testimonialId,
    name: `testimonial.${video.extension}`,
    contentType: video.contentType,
    content: video.content,
    createdBy: { kind: 'visitor', id: context.tenant.principal.id },
  });
  return id;
}

export async function withdrawByContact(context: ToolContext, place: Place, row: Row): Promise<Row> {
  const db = dbOf(context);
  const [after] = await rows<Row>(
    db,
    `UPDATE video_testimonials SET status = 'withdrawn', withdrawn_at = $4, withdrawn_by = 'contact', updated_at = now(), version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
    [place.subAccountId, place.accountId, row.id, new Date(context.now()).toISOString()],
  );
  if (after) {
    logChange(context, TESTIMONIAL, row, after);
    await takeDown(db, place, after);
  }
  const contactId = String(row['contact_id']);
  context.activity.event({ type: 'reputation.video-testimonial.withdrawn', schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { testimonialId: row.id, contactId, by: 'contact' } });
  return after ?? row;
}

export function testimonialUndo(): RecordUndoTarget {
  return undoTarget(TESTIMONIAL, {
    check: async (db, place, id) => {
      const row = await loadRow(db, place, TESTIMONIAL, id);
      if (row?.['status'] === 'erased') throw notFound();
      if (row?.['status'] === 'withdrawn' && row['withdrawn_by'] === 'contact') throw invalid('id', 'The Contact withdrew the permission to publish this video through the link; that cannot be undone here.');
    },
    after: async (db, place, was, now) => {
      if (!was || !now) return;
      if (was['status'] === 'withdrawn' && now['status'] !== 'withdrawn') await bringBack(db, place, now);
      else if (was['status'] !== 'withdrawn' && now['status'] === 'withdrawn') await takeDown(db, place, now);
    },
  });
}

export const testimonialFileOwner: FileOwner = {
  right: { module: REPUTATION, action: 'view' },
  async canOpen(context, place, ownerId) {
    if (context.db === null) return false;
    const row = await loadRow(context.db, place, TESTIMONIAL, ownerId);
    return row !== undefined && row['status'] !== 'erased' && row['status'] !== 'withdrawn';
  },
};

export function testimonialTools(deps: TestimonialFiles): AnyTool[] {
  const request = recordTool({
    name: 'testimonials.request',
    title: 'Ask a Contact for a video testimonial',
    description:
      "Sends a Contact a link to record a video testimonial in the browser (at most 3 minutes), by SMS, email or WhatsApp, through conversations.send: consent is checked as for any marketing message, and a send it stops is recorded blocked with why. Before recording, the Contact accepts a statement allowing the business to publish it, kept as evidence. The video arrives for review (testimonials.list); approve it with testimonials.update. The link records for 30 days; the Contact may withdraw the permission through it at any time.",
    input: z.object({
      contactId: Id,
      channel: Channel.optional().describe('SMS unless given.'),
      message: z.string().trim().min(1).max(1_600).optional().describe('The words; {{link}} is the recording link, added at the end when left out.'),
      subject: z.string().trim().min(1).max(200).optional().describe("An email's subject."),
      purpose: z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]).optional(),
    }),
    output: z.object({ status: z.enum(['sent', 'blocked']), statusDetail: z.string().nullable(), testimonial: Testimonial, url: z.string() }),
    tables: ['video_testimonials'],
    actionClass: 'irreversible',
    undo: { none: 'A message that went cannot be taken back.' },
    permission: { module: REPUTATION, action: 'send' },
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app'],
    consent: true,
    includes: ['conversations.send', 'contacts.get', 'brands.theme.get', 'settings.get'],
    copy: COPY,
    examples: [{ contactId: EXAMPLE_ID }, { contactId: EXAMPLE_ID, channel: 'email' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await holdRecords(db, place, [input.contactId]);
      const contact = await visibleRecord(context, place, input.contactId);
      if (contact.kind !== 'contact') throw new ToolError({ code: 'not_found', message: 'Not found.' });
      const now = context.now();
      const channel = input.channel ?? 'sms';
      const token = await addPublicToken(db, { kind: TESTIMONIAL_TOKEN });
      const url = await pageUrl(context, token);
      const words = input.message ?? DEFAULT_TESTIMONIAL_MESSAGE;
      const fields = await contactValues(context, input.contactId, words);
      const body = fillMergeFields(/\{\{\s*link\s*\}\}/.test(words) ? words : `${words} {{link}}`, (field, spot) => (field === 'link' ? url : fields(field, spot)));
      const sent = await context.tools.call('conversations.send', {
        contactId: input.contactId,
        channel,
        body,
        purpose: input.purpose ?? 'marketing',
        ...(channel === 'email' ? { subject: input.subject ?? DEFAULT_SUBJECT, system: { action: { label: 'Record your video', url } } } : {}),
      });
      if (!sent.ok) throw new ToolError(sent.error);
      const message = sent.data as { id: string; status: string; statusDetail: string | null };
      const blocked = message.status === 'blocked' || message.status === 'failed';
      const named = await context.tools.call('settings.get', { key: 'general.business-name' });
      const business = named.ok && typeof (named.data as { value?: unknown }).value === 'string' ? String((named.data as { value: string }).value) : '';
      const last = fields('contact.last_name') ?? '';
      const row = await insertRow(db, place, TESTIMONIAL, {
        id: uuidv7(),
        contact_id: input.contactId,
        author: [fields('contact.first_name') ?? '', last === '' ? '' : `${last.slice(0, 1)}.`].filter((p) => p !== '').join(' ').slice(0, 200),
        channel,
        message_id: message.id,
        send_status: blocked ? 'blocked' : 'sent',
        send_detail: blocked ? message.statusDetail : null,
        link_sha256: sha256(token),
        link_secret_id: await secrets.put(db, { purpose: TESTIMONIAL_SECRET, value: token }),
        expires_at: new Date(now + RECORD_DAYS * DAY).toISOString(),
        business_name: business.slice(0, 200),
        statement: statementFor(business),
        requested_by: principalOf(context),
      });
      logChange(context, TESTIMONIAL, null, row);
      context.activity.event({
        type: blocked ? 'reputation.video-testimonial.request-blocked' : 'reputation.video-testimonial.requested',
        schemaVersion: 1,
        recordKind: 'contact',
        recordId: input.contactId,
        data: { testimonialId: row.id, contactId: input.contactId, channel },
      });
      return {
        status: blocked ? ('blocked' as const) : ('sent' as const),
        statusDetail: blocked ? message.statusDetail : null,
        testimonial: testimonialOut(row, deps, place, new Set([input.contactId])),
        url,
      };
    },
  });

  const list = recordTool({
    name: 'testimonials.list',
    title: 'List video testimonials',
    description:
      "Video testimonials asked for and received, newest first: each one's status (requested, waiting-review, approved, rejected, withdrawn), its Contact, the statement accepted and when, the Video collector it came through and whether its visitor ticked the marketing consent box, and its video with a short-lived link to watch it. By status, Contact, Video collector, marketing consent, or words in its name or title (q).",
    input: z.object({
      status: Status.optional(),
      contactId: Id.optional(),
      collectorId: Id.optional().describe('Only the responses through this Video collector.'),
      marketingConsent: queryBoolean().optional().describe('Only the responses whose visitor ticked (true) or did not tick (false) the marketing consent box.'),
      q: z.string().trim().max(200).optional().describe('Words in the name it shows under or its title.'),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ testimonials: z.array(Testimonial) }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{}, { status: 'waiting-review' }, { marketingConsent: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const words = input.q === undefined || input.q === '' ? null : `%${input.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const found = await rows<Row>(
        db,
        `SELECT * FROM video_testimonials WHERE sub_account_id = $1 AND account_id = $2 AND status <> 'erased' AND ($3::text IS NULL OR status = $3) AND ($4::uuid IS NULL OR contact_id = $4)
            AND ($6::uuid IS NULL OR collector_id = $6) AND ($7::boolean IS NULL OR marketing_consent = $7) AND ($8::text IS NULL OR author ILIKE $8 OR title ILIKE $8)
          ORDER BY coalesce(received_at, created_at) DESC, id DESC LIMIT $5`,
        [place.subAccountId, place.accountId, input.status ?? null, input.contactId ?? null, input.limit ?? 50, input.collectorId ?? null, input.marketingConsent ?? null, words],
      );
      const seen = await seenOf(context, place, found);
      return { testimonials: found.map((r) => testimonialOut(r, deps, place, seen)) };
    },
  });

  const get = recordTool({
    name: 'testimonials.get',
    title: 'Read a video testimonial',
    description: 'One video testimonial: its status, Contact, statement and when it was accepted, its video with a short-lived link to watch it, and a withdrawal if any.',
    input: z.object({ id: Id }),
    output: Testimonial,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const row = await liveTestimonial(dbOf(context), place, input.id);
      return testimonialOut(row, deps, place, await seenOf(context, place, [row]));
    },
  });

  const update = recordTool({
    name: 'testimonials.update',
    title: 'Approve, reject or edit a video testimonial',
    description:
      "Approves a received video for widgets and sites (status approved), rejects it (rejected) or puts it back for review (waiting-review); changes its title or internal notes; or records that the Contact withdrew the permission outside the link (withdrawn: true, which outranks a status given with it), which takes the video down for good. A video not received yet cannot be approved, nor one whose permission was withdrawn. Undo puts the earlier status back.",
    input: z.object({
      id: Id,
      status: z.enum(['approved', 'rejected', 'waiting-review']).optional(),
      title: z.string().trim().max(200).optional(),
      notes: z.string().max(4_000).optional(),
      withdrawn: z.literal(true).optional().describe('The Contact withdrew the permission (by email, by phone...): the video is taken down.'),
    }),
    output: Testimonial,
    tables: ['video_testimonials', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, title: 'Ada on her new kitchen' }, { id: EXAMPLE_ID, status: 'approved' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveTestimonial(db, place, input.id, true);
      const now = new Date(context.now()).toISOString();
      const values: Record<string, unknown> = {};
      if (input.title !== undefined) values['title'] = input.title;
      if (input.notes !== undefined) values['notes'] = input.notes;
      const withdrawn = before['status'] === 'withdrawn';
      if (input.withdrawn === true) {
        if (!withdrawn) Object.assign(values, { status: 'withdrawn', withdrawn_at: now, withdrawn_by: 'user' });
      } else if (input.status !== undefined && input.status !== before['status']) {
        if (withdrawn) throw invalid('status', 'The Contact withdrew the permission to publish this video, so it can no longer be approved or reviewed.');
        if (before['file_id'] === null) throw invalid('status', 'No video has been received for this testimonial yet.');
        Object.assign(values, { status: input.status, decided_by: input.status === 'waiting-review' ? null : principalOf(context), decided_at: input.status === 'waiting-review' ? null : now });
      }
      const { row, changed } = await changeRow(context, db, place, TESTIMONIAL, before, values);
      if (changed && row['status'] === 'withdrawn' && before['status'] !== 'withdrawn') {
        await takeDown(db, place, row);
        context.activity.event({ type: 'reputation.video-testimonial.withdrawn', schemaVersion: 1, recordKind: 'contact', recordId: String(row['contact_id']), data: { testimonialId: row.id, contactId: String(row['contact_id']), by: 'user' } });
      }
      const out = testimonialOut(row, deps, place, await seenOf(context, place, [row]));
      return changed ? out : kept(context, out);
    },
  });

  const Page = z.object({
    businessName: z.string(),
    statement: z.string(),
    status: z.enum(['open', 'received', 'withdrawn', 'expired']).describe('open: a video can be recorded; received: one was; withdrawn: the permission was withdrawn; expired: the link no longer records.'),
    accepted: z.boolean().describe('Whether the statement was accepted: recording starts only after.'),
    acceptedAt: Instant.nullable(),
    maxSeconds: z.number().int(),
    expiresAt: Instant,
  });

  const pageOf = (row: Row, now: number): z.input<typeof Page> => {
    const status = row['status'];
    return {
      businessName: text(row['business_name']),
      statement: text(row['statement']),
      status: status === 'withdrawn' ? 'withdrawn' : row['file_id'] !== null ? 'received' : (row['expires_at'] as Date).getTime() <= now ? 'expired' : 'open',
      accepted: row['accepted_at'] !== null,
      acceptedAt: isoOrNull(row['accepted_at']),
      maxSeconds: MAX_SECONDS,
      expiresAt: isoOrNull(row['expires_at']) ?? new Date(0).toISOString(),
    };
  };

  const VISITOR = { token: (input: { testimonial: string }) => ({ kind: TESTIMONIAL_TOKEN, value: input.testimonial }) };

  const open = recordTool({
    name: 'testimonials.open',
    title: 'Open a video testimonial link',
    description: "What a Contact's testimonial link opens, with no sign-in: the business, the statement to accept before recording, whether it was accepted, the longest video taken, and whether a video was received or the permission withdrawn.",
    input: z.object({ testimonial: Token }),
    output: Page,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    principals: ['visitor'],
    visitor: VISITOR,
    copy: COPY,
    examples: [{ testimonial: 'vt-0123456789abcdefghijklmnop' }],
    handler: async (input, context) => pageOf(await byToken(dbOf(context), placeOf(context.tenant), input.testimonial), context.now()),
  });

  const accept = recordTool({
    name: 'testimonials.accept',
    title: 'Accept the statement before recording',
    description: 'The Contact accepts the statement allowing the business to publish the video, before recording; kept word for word with its time as evidence. Recording starts only after.',
    input: z.object({ testimonial: Token }),
    output: Page,
    tables: ['video_testimonials'],
    actionClass: 'irreversible',
    undo: { none: 'An accepted statement is evidence; the Contact withdraws the permission through the same link.' },
    permission: { module: REPUTATION, action: 'create' },
    principals: ['visitor'],
    visitor: VISITOR,
    copy: COPY,
    examples: [{ testimonial: 'vt-0123456789abcdefghijklmnop' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const row = await byToken(db, place, input.testimonial, true);
      if (row['accepted_at'] !== null) return kept(context, pageOf(row, now));
      if (row['status'] === 'withdrawn') throw invalid('testimonial', 'The permission was withdrawn through this link, so no video can be recorded with it.');
      if ((row['expires_at'] as Date).getTime() <= now) throw forbidden('This link no longer records a video. Ask the business for a new one.');
      const address = context.clientAddress ?? null;
      const [after] = await rows<Row>(
        db,
        `UPDATE video_testimonials SET accepted_at = $4, accepted_from = $5, updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
        [place.subAccountId, place.accountId, row.id, new Date(now).toISOString(), address === null ? null : sha256(address)],
      );
      const accepted = after ?? row;
      context.activity.event({ type: 'reputation.video-testimonial.statement-accepted', schemaVersion: 1, recordKind: 'contact', recordId: String(row['contact_id']), data: { testimonialId: row.id, contactId: String(row['contact_id']) } });
      return pageOf(accepted, now);
    },
  });

  const upload = recordTool({
    name: 'testimonials.upload',
    title: 'Send a recorded video testimonial',
    description: `The Contact's recorded video (an MP4 or WebM file in base64, at most ${MAX_SECONDS / 60} minutes), once the statement is accepted. A longer video is refused naming the limit, and nothing is kept. It arrives for review, and a workflow can start on it.`,
    input: z.object({
      testimonial: Token,
      contentBase64: z.string().min(1).max(Math.ceil((MAX_BYTES * 4) / 3) + 8),
      durationSeconds: z.number().positive().describe('The length of the recording, as the recorder measured it.'),
    }),
    output: Page,
    tables: ['video_testimonials', 'owned_files'],
    actionClass: 'irreversible',
    undo: { none: 'A received video stays until the business rejects it or the Contact withdraws the permission.' },
    permission: { module: REPUTATION, action: 'create' },
    principals: ['visitor'],
    visitor: VISITOR,
    copy: COPY,
    examples: [{ testimonial: 'vt-0123456789abcdefghijklmnop', contentBase64: 'AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t', durationSeconds: 42 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const row = await byToken(db, place, input.testimonial, true);
      if (row['file_id'] !== null) return kept(context, pageOf(row, now));
      if (row['status'] === 'withdrawn') throw invalid('testimonial', 'The permission was withdrawn through this link, so no video can be sent with it.');
      if ((row['expires_at'] as Date).getTime() <= now) throw forbidden('This link no longer records a video. Ask the business for a new one.');
      if (row['accepted_at'] === null) throw invalid('testimonial', 'Accept the statement allowing the business to publish the video before recording.');
      const video = checkedVideo(deps, input);
      const fileId = await storeVideo(context, place, deps, row.id, video);
      const [after] = await rows<Row>(
        db,
        `UPDATE video_testimonials SET file_id = $4, content_type = $5, size_bytes = $6, duration_seconds = $7, received_at = $8, status = 'waiting-review', updated_at = now(), version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
        [place.subAccountId, place.accountId, row.id, fileId, video.contentType, video.content.length, video.durationSeconds, new Date(now).toISOString()],
      );
      const contactId = String(row['contact_id']);
      context.activity.event({ type: 'reputation.video-testimonial.received', schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { testimonialId: row.id, contactId } });
      return pageOf(after ?? row, now);
    },
  });

  const withdraw = recordTool({
    name: 'testimonials.withdraw',
    title: 'Withdraw the permission to publish a video testimonial',
    description: 'The Contact withdraws, through the link, the permission given in the statement: the video is taken down from every widget and site at once, and the withdrawal is kept beside the statement.',
    input: z.object({ testimonial: Token }),
    output: Page,
    tables: ['video_testimonials', 'owned_files'],
    actionClass: 'irreversible',
    undo: { none: 'A withdrawal is the Contact\'s own; they may record a new video through a new link.' },
    permission: { module: REPUTATION, action: 'create' },
    principals: ['visitor'],
    visitor: VISITOR,
    copy: COPY,
    examples: [{ testimonial: 'vt-0123456789abcdefghijklmnop' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const row = await byToken(db, place, input.testimonial, true);
      if (row['status'] === 'withdrawn') return kept(context, pageOf(row, now));
      return pageOf(await withdrawByContact(context, place, row), now);
    },
  });

  const erase = recordTool({
    name: 'testimonials.erase-linked',
    title: "Erase an erased Contact's video testimonials",
    description: "The platform's own job: once a Contact is erased, erases every video testimonial they recorded or were asked for: the video's bytes, its name and the statement's evidence go, and the link stops working.",
    input: EventJobInput,
    output: z.object({ testimonials: z.number().int() }),
    tables: ['video_testimonials', 'owned_files'],
    actionClass: 'irreversible',
    undo: { none: 'Erasure is permanent.' },
    principals: ['system'],
    permission: { module: REPUTATION, action: 'delete' },
    copy: COPY,
    onEvents: ['contacts.erased'],
    platformCalls: [ERASURE_READ],
    examples: [{ eventId: EXAMPLE_ID, type: 'contacts.erased', recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordId === null) return kept(context, { testimonials: 0 });
      const read = await context.tools.call(ERASURE_READ, { id: input.recordId });
      if (!read.ok) {
        if (read.error.code !== 'not_found') throw new ToolError(read.error);
        console.warn(JSON.stringify({ message: 'testimonials.erase-linked: contacts.erased names no erased Contact; nothing erased', eventId: input.eventId, contactId: input.recordId }));
        return kept(context, { testimonials: 0 });
      }
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(db, `SELECT * FROM video_testimonials WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND status <> 'erased' FOR UPDATE`, [
        place.subAccountId,
        place.accountId,
        input.recordId,
      ]);
      for (const row of found) {
        const secretId = row['link_secret_id'];
        const token = typeof secretId === 'string' ? await secrets.get(db, secretId, TESTIMONIAL_SECRET) : null;
        if (token !== null) await removePublicToken(db, { kind: TESTIMONIAL_TOKEN, value: token });
        const fileId = row['file_id'];
        if (typeof fileId === 'string') {
          const files = await rows<{ storage_key: string }>(
            db,
            `UPDATE owned_files SET name = 'erased', deleted_at = coalesce(deleted_at, now()), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND owner_kind = $4 RETURNING storage_key`,
            [place.subAccountId, place.accountId, fileId, VIDEO_OWNER],
          );
          if (files.length > 0) {
            await db.query(`UPDATE record_file_blobs SET content = '\\x'::bytea WHERE sub_account_id = $1 AND account_id = $2 AND storage_key = ANY ($3::text[])`, [place.subAccountId, place.accountId, files.map((f) => f.storage_key)]);
          }
        }
        const [after] = await rows<Row>(
          db,
          `UPDATE video_testimonials SET status = 'erased', erased_at = now(), author = '', title = '', notes = '', accepted_from = NULL, link_sha256 = 'erased:' || id::text, updated_at = now(), version = version + 1
            WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
          [place.subAccountId, place.accountId, row.id],
        );
        if (after) logChange(context, TESTIMONIAL, { ...row, title: '', notes: '' }, after);
      }
      return found.length === 0 ? kept(context, { testimonials: 0 }) : { testimonials: found.length };
    },
  });

  return [request, list, get, update, open, accept, upload, withdraw, erase];
}

export async function approvedVideos(db: ClientBase, place: Place, deps: TestimonialFiles, limit: number): Promise<{ id: string; title: string; author: string; durationSeconds: number; receivedAt: string; url: string }[]> {
  if (!deps.links) return [];
  const found = await rows<Row>(
    db,
    `SELECT t.* FROM video_testimonials t JOIN owned_files f ON f.sub_account_id = t.sub_account_id AND f.account_id = t.account_id AND f.id = t.file_id
      WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.status = 'approved' AND f.deleted_at IS NULL ORDER BY t.received_at DESC, t.id DESC LIMIT $3`,
    [place.subAccountId, place.accountId, limit],
  );
  const links = deps.links;
  return found.map((r) => ({
    id: r.id,
    title: text(r['title']),
    author: text(r['author']),
    durationSeconds: Number(r['duration_seconds'] ?? 0),
    receivedAt: isoOrNull(r['received_at']) ?? new Date(0).toISOString(),
    url: links.issue(place, String(r['file_id'])).url,
  }));
}
