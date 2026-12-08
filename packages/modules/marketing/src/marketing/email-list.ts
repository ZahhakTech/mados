// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, kept, listParam, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { keysetCursor, keysetOf } from '@mados/shared/templates';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, logChange, principalOf, text, type ObjectKind, type Row } from '../objects.ts';
import { overdueAttention, watchApproval } from './approval-state.ts';
import { ApprovalState, CAMPAIGN, CampaignStatus, MARKETING, liveCampaign } from './common.ts';
import { BULK_STATUS, emailContentOf, emailOut, EmailCampaign, jobsOf, liveEmailStatuses, noHiddenFields } from './email-campaigns.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own Campaigns, not configuration." } as const;

export const EMAIL_FOLDER: ObjectKind = {
  kind: 'email-campaign-folder',
  table: 'email_campaign_folders',
  columns: ['name', 'deleted_at'],
  remove: 'trash',
  stamped: true,
};

export const ListStatus = z.enum(['draft', 'waiting-approval', 'scheduled', 'sending', 'paused', 'sent', 'failed', 'cancelled']);
const FolderName = z.string().trim().min(1).max(100);
const NO_FOLDER = 'none';

const Folder = z.object({ id: Id, name: z.string(), campaigns: z.number().int().describe('How many email Campaigns are filed in it.') });
const ListItem = z.object({
  id: Id,
  name: z.string(),
  status: CampaignStatus,
  subject: z.string(),
  templateName: z.string(),
  folderId: Id.nullable(),
  scheduledAt: Instant.nullable(),
  approval: ApprovalState,
  abTest: z.boolean().describe('Whether it tests a second version.'),
  tags: z.array(z.string()),
  createdAt: Instant,
  updatedAt: Instant,
});

const liveFolder = (db: ClientBase, place: Place, id: string, lock = false) =>
  one<Row>(db, `SELECT * FROM email_campaign_folders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id]);

async function folderOr404(db: ClientBase, place: Place, id: string, path: string, lock = false): Promise<Row> {
  const row = await liveFolder(db, place, id, lock);
  if (!row) throw invalid(path, 'No such folder: it was deleted, or it is not in this Sub-account.');
  return row;
}

async function nameTaken(db: ClientBase, place: Place, name: string, except: string | null): Promise<boolean> {
  const found = await one(db, 'SELECT 1 FROM email_campaign_folders WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND lower(name) = lower($3) AND id IS DISTINCT FROM $4', [
    place.subAccountId,
    place.accountId,
    name,
    except,
  ]);
  return found !== undefined;
}

async function folderOut(db: ClientBase, place: Place, row: Row): Promise<z.input<typeof Folder>> {
  const count = await one<{ n: string }>(db, "SELECT count(*) AS n FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND type = 'email' AND deleted_at IS NULL AND folder_id = $3", [
    place.subAccountId,
    place.accountId,
    row.id,
  ]);
  return { id: row.id, name: text(row['name']), campaigns: Number(count?.n ?? 0) };
}

function itemOut(row: Row & { filed?: boolean }, status: z.infer<typeof CampaignStatus>): z.input<typeof ListItem> {
  const c = emailContentOf(row);
  return {
    id: row.id,
    name: text(row['name']),
    status,
    subject: c.subject,
    templateName: c.templateName,
    folderId: row.filed === true ? ((row['folder_id'] as string | null) ?? null) : null,
    scheduledAt: isoOrNull(row['scheduled_at']),
    approval: ApprovalState.parse(row['approval']),
    abTest: c.abTest !== null,
    tags: (row['tags'] as string[] | null) ?? [],
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? new Date(0).toISOString(),
  };
}

const KEPT = 'Only a Campaign no email of which ever went out, and none is set to go, can be deleted: one that went holds its delivery and unsubscribe history.';
export const WENT_OUT = 'email-logs.went-out';

export interface SendsEmails {
  wentOut: boolean;
  waiting: boolean;
}

export async function emailsOfSends(context: ToolContext, jobs: readonly string[]): Promise<SendsEmails | null> {
  const out: SendsEmails = { wentOut: false, waiting: false };
  for (let at = 0; at < jobs.length; at += 50) {
    const asked = await context.tools.call(WENT_OUT, { bulkJobIds: jobs.slice(at, at + 50) });
    if (!asked.ok) return null;
    const read = asked.data as SendsEmails;
    out.wentOut ||= read.wentOut;
    out.waiting ||= read.waiting;
  }
  return out;
}

export function whyNotDeleted(status: z.infer<typeof CampaignStatus> | null, emails: SendsEmails | null): string | null {
  const stop = 'Cancel it first: once cancelled, it can be deleted if none of its emails went out.';
  const file = 'File it in a folder to tidy the list.';
  if (status === null) return `This Campaign was sent or set to send, and where its send stands could not be read. ${KEPT}`;
  if (status === 'scheduled') return `This Campaign is scheduled to send. ${KEPT} ${stop}`;
  if (status === 'sending' || status === 'publishing') return `This Campaign is sending. ${KEPT} ${stop}`;
  if (status === 'paused') return `This Campaign's send is paused. ${KEPT} ${stop}`;
  if (emails === null) return `Whether any email of this Campaign went out or still waits to go could not be read. ${KEPT}`;
  if (emails.waiting) return `Some of this Campaign's emails are still waiting to go (held for a later day, or queued to send). ${KEPT} ${stop}`;
  if (!emails.wentOut) return null;
  return `${status === 'cancelled' ? 'This Campaign was cancelled after some of its emails went out.' : 'This Campaign was sent: its emails went out.'} ${KEPT} ${file}`;
}

function storedFor(wanted: readonly string[]): string[] {
  return [...new Set([...wanted, 'scheduled', 'sending'])];
}

export function emailListTools(): AnyTool[] {
  const list = recordTool({
    name: 'email-campaigns.list',
    title: 'List email Campaigns',
    description:
      "Every email Campaign of the Sub-account, newest change first, a page at a time (cursor): by status as its send stands (draft, waiting-approval, scheduled, sending, paused, sent, failed, cancelled; one whose every email went reads sent), by folder (folderId, or none for those in no folder), and searched by name or subject (q).",
    input: z.object({
      statuses: listParam(ListStatus).optional(),
      folderId: z.union([Id, z.literal(NO_FOLDER)]).optional(),
      q: z.string().trim().max(200).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().max(200).optional(),
    }),
    output: z.object({ campaigns: z.array(ListItem), nextCursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [BULK_STATUS],
    copy: COPY,
    examples: [{}, { statuses: ['sent'], q: 'newsletter' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      const keyset = keysetOf(input.cursor, 2);
      if (keyset !== null && 'problem' in keyset) throw invalid('cursor', keyset.problem);
      let after = keyset === null ? null : { at: keyset.values[0] ?? '', id: keyset.values[1] ?? '' };
      if (after !== null && (Number.isNaN(Date.parse(after.at)) || !Id.safeParse(after.id).success)) throw invalid('cursor', 'That cursor is not one this list gave: pass nextCursor from its last page, or leave it out for the first.');
      const wanted = input.statuses === undefined ? null : [...new Set(input.statuses)];
      const stored = wanted === null ? null : storedFor(wanted);
      const q = input.q === undefined || input.q === '' ? null : `%${input.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      const folder = input.folderId === undefined ? null : input.folderId;
      const out: { item: z.input<typeof ListItem>; key: { at: string; id: string } }[] = [];
      let more = true;
      for (let round = 0; round < 10 && out.length <= limit && more; round++) {
        const batch = await rows<Row & { at_key: string; filed: boolean }>(
          db,
          `SELECT *, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_key, EXISTS (SELECT 1 FROM email_campaign_folders f WHERE f.sub_account_id = campaigns.sub_account_id AND f.account_id = campaigns.account_id AND f.id = campaigns.folder_id AND f.deleted_at IS NULL) AS filed FROM campaigns
            WHERE sub_account_id = $1 AND account_id = $2 AND type = 'email' AND deleted_at IS NULL
              AND ($3::text[] IS NULL OR status = ANY ($3::text[]))
              AND ($4::text IS NULL OR name ILIKE $4 OR content->>'subject' ILIKE $4)
              AND ($5::text IS NULL OR ($5 = 'none' AND NOT EXISTS (SELECT 1 FROM email_campaign_folders f WHERE f.sub_account_id = campaigns.sub_account_id AND f.account_id = campaigns.account_id AND f.id = campaigns.folder_id AND f.deleted_at IS NULL)) OR folder_id::text = $5)
              AND ($6::timestamptz IS NULL OR (updated_at, id) < ($6::timestamptz, $7::uuid))
            ORDER BY updated_at DESC, id DESC LIMIT $8`,
          [place.subAccountId, place.accountId, stored, q, folder, after?.at ?? null, after?.id ?? null, limit + 1],
        );
        more = batch.length > limit;
        const live = await liveEmailStatuses(context, db, place, batch);
        for (const row of batch) {
          const key = { at: row.at_key, id: row.id };
          after = key;
          const status = live.get(row.id) ?? CampaignStatus.parse(row['status']);
          if (wanted === null || (wanted as readonly string[]).includes(status)) out.push({ item: itemOut(row, status), key });
          if (out.length > limit) break;
        }
      }
      const page = out.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = out.length > limit && last !== undefined ? keysetCursor([last.key.at, last.key.id]) : more && after !== null ? keysetCursor([after.at, after.id]) : null;
      return { campaigns: page.map((p) => p.item), nextCursor };
    },
  });

  const folders = recordTool({
    name: 'email-campaigns.folders.list',
    title: 'List email Campaign folders',
    description: 'The folders email Campaigns are filed in, by name, each with how many Campaigns it holds.',
    input: z.object({}),
    output: z.object({ folders: z.array(Folder), unfiled: z.number().int().describe('How many email Campaigns are in no folder.') }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row & { n: string }>(
        db,
        `SELECT f.id, f.name, (SELECT count(*) FROM campaigns c WHERE c.sub_account_id = f.sub_account_id AND c.account_id = f.account_id AND c.type = 'email' AND c.deleted_at IS NULL AND c.folder_id = f.id) AS n
           FROM email_campaign_folders f WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.deleted_at IS NULL ORDER BY lower(f.name), f.id`,
        [place.subAccountId, place.accountId],
      );
      const unfiled = await one<{ n: string }>(
        db,
        "SELECT count(*) AS n FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND type = 'email' AND deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM email_campaign_folders f WHERE f.sub_account_id = campaigns.sub_account_id AND f.account_id = campaigns.account_id AND f.id = campaigns.folder_id AND f.deleted_at IS NULL)",
        [place.subAccountId, place.accountId],
      );
      return { folders: found.map((f) => ({ id: f.id, name: text(f['name']), campaigns: Number(f.n) })), unfiled: Number(unfiled?.n ?? 0) };
    },
  });

  const folderCreate = recordTool({
    name: 'email-campaigns.folders.create',
    title: 'Add an email Campaign folder',
    description: 'Adds a folder to file email Campaigns in. Names are unique in any letter case: asked again for a name a folder has, it answers that folder.',
    input: z.object({ name: FolderName }),
    output: Folder,
    tables: ['email_campaign_folders'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ name: 'Monthly newsletters' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const same = await one<Row>(db, 'SELECT * FROM email_campaign_folders WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND lower(name) = lower($3)', [place.subAccountId, place.accountId, input.name]);
      if (same) return kept(context, await folderOut(db, place, same));
      const row = await insertRow(db, place, EMAIL_FOLDER, { id: uuidv7(), name: input.name, created_by: principalOf(context) });
      logChange(context, EMAIL_FOLDER, null, row);
      return folderOut(db, place, row);
    },
  });

  const folderUpdate = recordTool({
    name: 'email-campaigns.folders.update',
    title: 'Rename an email Campaign folder',
    description: 'Renames a folder of email Campaigns. Names are unique, in any letter case.',
    input: z.object({ id: Id, name: FolderName }),
    output: Folder,
    tables: ['email_campaign_folders'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, name: 'Seasonal offers' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveFolder(db, place, input.id, true);
      if (!before) throw notFound();
      if (await nameTaken(db, place, input.name, before.id)) throw invalid('name', `There is already a folder named "${input.name}".`);
      const { row, changed } = await changeRow(context, db, place, EMAIL_FOLDER, before, { name: input.name });
      if (!changed) return kept(context, await folderOut(db, place, row));
      return folderOut(db, place, row);
    },
  });

  const folderDelete = recordTool({
    name: 'email-campaigns.folders.delete',
    title: 'Delete an email Campaign folder',
    description: 'Puts a folder of email Campaigns in the trash. Its Campaigns move to the top level; none is deleted. Undo puts the folder back with its Campaigns.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, moved: z.array(Id).describe('The Campaigns that moved to the top level.') }),
    tables: ['email_campaign_folders', 'campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveFolder(db, place, input.id, true);
      if (!before) throw notFound();
      const inside = await rows<Row>(db, "SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND type = 'email' AND folder_id = $3 ORDER BY id FOR UPDATE", [
        place.subAccountId,
        place.accountId,
        before.id,
      ]);
      const moved: string[] = [];
      for (const campaign of inside) {
        await changeRow(context, db, place, CAMPAIGN, campaign, { folder_id: null }, { observed: true });
        moved.push(campaign.id);
      }
      await changeRow(context, db, place, EMAIL_FOLDER, before, { deleted_at: new Date(context.now()).toISOString() });
      return { id: before.id, moved };
    },
  });

  const move = recordTool({
    name: 'email-campaigns.move',
    title: 'File email Campaigns in a folder',
    description: 'Files email Campaigns in a folder, or at the top level with folderId null, whatever their status; nothing about what they send changes. One undo takes each back.',
    input: z.object({ ids: z.array(Id).min(1).max(100), folderId: Id.nullable() }),
    output: z.object({ moved: z.array(Id), kept: z.array(Id).describe('Those already in that folder.') }),
    tables: ['campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    copy: COPY,
    examples: [{ ids: [EXAMPLE_ID], folderId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.folderId !== null) await folderOr404(db, place, input.folderId, 'folderId');
      const moved: string[] = [];
      const already: string[] = [];
      for (const [i, id] of [...new Set(input.ids)].entries()) {
        let row: Row;
        try {
          row = await liveCampaign(db, place, id, true, 'email');
        } catch {
          throw invalid(`ids.${i}`, 'No such email Campaign: it was deleted, or it is not in this Sub-account.');
        }
        const { changed } = await changeRow(context, db, place, CAMPAIGN, row, { folder_id: input.folderId }, { observed: true });
        (changed ? moved : already).push(id);
      }
      if (moved.length === 0) return kept(context, { moved, kept: already });
      return { moved, kept: already };
    },
  });

  const duplicate = recordTool({
    name: 'email-campaigns.duplicate',
    title: 'Duplicate an email Campaign',
    description:
      'Copies an email Campaign, whatever its status, as a new draft in the same folder: its template, subject, preview text, sender, reply-to, audience, Purpose, A/B test, tags and notes, named "<name> (copy)" unless name is given. Its time, approval, sends and results are not copied.',
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional() }),
    output: EmailCampaign,
    tables: ['campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const source = await liveCampaign(db, place, input.id, false, 'email');
      const content = emailContentOf(source);
      noHiddenFields(context, { subject: content.subject, previewText: content.previewText });
      const folder = (source['folder_id'] as string | null) ?? null;
      const stillThere = folder === null ? null : ((await liveFolder(db, place, folder)) ?? null);
      const row = await insertRow(db, place, CAMPAIGN, {
        id: uuidv7(),
        type: 'email',
        name: input.name ?? `${text(source['name'])} (copy)`.slice(0, 200),
        status: 'draft',
        scheduled_at: null,
        content,
        tags: source['tags'] ?? [],
        notes: text(source['notes']),
        folder_id: stillThere === null ? null : stillThere.id,
        created_by: principalOf(context),
      });
      logChange(context, CAMPAIGN, null, row);
      context.activity.event({ type: 'marketing.email-campaign.drafted', schemaVersion: 1, data: { campaignId: row.id, copiedFrom: source.id } });
      return emailOut(context, row);
    },
  });

  const remove = recordTool({
    name: 'email-campaigns.delete',
    title: 'Delete an email Campaign',
    description:
      'Use this to put an email Campaign in the trash (off the list, its folder and the calendar) when no email of it went out and none is set to go: a draft, one waiting for approval, or one cancelled or failed before any email went. One scheduled, sending, paused, or with emails waiting (held for a later day by a warming domain, though it reads sent) is refused: cancel it first (email-campaigns.cancel). One from which any email went out, even one cancelled or failed partway, is refused: file it in a folder (email-campaigns.move). Its delivery and unsubscribe history stay. An approval asked for it no longer opens, and Undo puts it back as it was. When Email cannot say whether any went out or waits, it is refused.',
    input: z.object({ id: Id }),
    output: EmailCampaign,
    tables: ['campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'delete' },
    includes: [BULK_STATUS, WENT_OUT],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'email');
      const hasSend = jobsOf(before).length > 0;
      const stored = CampaignStatus.parse(before['status']);
      const status = (await liveEmailStatuses(context, db, place, [before])).get(before.id) ?? (hasSend && (stored === 'scheduled' || stored === 'sending') ? null : stored);
      const why = whyNotDeleted(status, await emailsOfSends(context, jobsOf(before)));
      if (why !== null) throw invalid('id', why);
      const { row } = await changeRow(context, db, place, CAMPAIGN, before, { deleted_at: new Date(context.now()).toISOString() });
      await watchApproval(db, row, context.now());
      context.activity.event({ type: 'marketing.email-campaign.deleted', schemaVersion: 1, data: { campaignId: row.id, ...(before['status'] === 'waiting-approval' ? { attentionResolved: overdueAttention(row.id) } : {}) } });
      return emailOut(context, row);
    },
  });

  return [list, folders, folderCreate, folderUpdate, folderDelete, move, duplicate, remove];
}
