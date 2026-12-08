// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, type ObjectKind, type Row } from '../objects.ts';
import { REPUTATION, SOURCE, labelOf, type Sites } from './common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const QR: ObjectKind = {
  kind: 'review-qr-code',
  table: 'review_qr_codes',
  columns: ['name', 'source_id', 'link_id', 'qr_url', 'deleted_at'],
  remove: 'trash',
};

const LINK_CREATE = 'links.create';
const LINK_UPDATE = 'links.update';
const LINK_STATS = 'links.stats';
const LINK_RENDER = 'links.qr.render';
const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own printed codes." } as const;

const ReviewQr = z.object({
  id: Id,
  name: z.string(),
  sourceId: Id.nullable(),
  siteLabel: z.string().nullable(),
  linkId: Id,
  qrUrl: z.string(),
  scans: z.number().int().nonnegative(),
  createdAt: Instant,
});

function qrOut(sites: Sites, row: Row, site: string | null, scans: number): z.input<typeof ReviewQr> {
  return {
    id: row.id,
    name: String(row['name']),
    sourceId: (row['source_id'] as string | null) ?? null,
    siteLabel: site === null ? null : labelOf(sites, site),
    linkId: String(row['link_id']),
    qrUrl: String(row['qr_url']),
    scans,
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
  };
}

async function destinationOf(db: ClientBase, place: Place, sourceId: string | null): Promise<{ destination: Record<string, unknown>; site: string | null }> {
  if (sourceId === null) return { destination: { reviewPage: true }, site: null };
  const source = await loadRow(db, place, SOURCE, sourceId);
  if (!source || source['status'] === 'disconnected') throw invalid('sourceId', 'Not a connected review site of this Sub-account.');
  return { destination: { url: String(source['review_url']) }, site: String(source['site']) };
}

async function scansOf(context: ToolContext, row: Row, from: string | null, to: string | null): Promise<number> {
  const got = await context.tools.call(LINK_STATS, {
    id: String(row['link_id']),
    from: from ?? isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    to: to ?? new Date(context.now() + 60_000).toISOString(),
  });
  return got.ok ? Number((got.data as { scans?: unknown }).scans ?? 0) : 0;
}

export async function qrScans(context: ToolContext, place: Place, from: string, to: string): Promise<{ codes: number; scans: number }> {
  const codes = await rows<Row>(dbOf(context), 'SELECT * FROM review_qr_codes WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [place.subAccountId, place.accountId]);
  let scans = 0;
  for (const code of codes) scans += await scansOf(context, code, from, to);
  return { codes: codes.length, scans };
}

async function siteOf(db: ClientBase, place: Place, row: Row): Promise<string | null> {
  const id = row['source_id'] as string | null;
  if (id === null) return null;
  const source = await loadRow(db, place, SOURCE, id);
  return source ? String(source['site']) : null;
}

async function liveCode(db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
  const row = await loadRow(db, place, QR, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  return row;
}

export function qrTools(sites: Sites): AnyTool[] {
  const create = recordTool({
    name: 'review-qr.create',
    title: 'Make a review QR code',
    description:
      'Makes a QR code people scan to leave a review: it opens the review page, or one review site\'s page when sourceId names a connected site. Its scans are counted (review-qr.list); review-qr.render draws it as SVG, PNG or PDF. It also shows in Sites\' list of links.',
    input: z.object({ name: z.string().trim().min(1).max(200), sourceId: Id.optional() }),
    output: ReviewQr,
    tables: ['review_qr_codes'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'create' },
    includes: [LINK_CREATE],
    copy: COPY,
    examples: [{ name: 'Front desk' }, { name: 'Receipts', sourceId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const { destination, site } = await destinationOf(dbOf(context), place, input.sourceId ?? null);
      const made = await context.tools.call(LINK_CREATE, { kind: 'qr', name: input.name, destination });
      if (!made.ok) throw new ToolError(made.error);
      const link = (made.data as { link: { id: string; qrUrl: string } | null }).link;
      if (link === null) throw new Error('links.create made no QR code');
      const db = dbOf(context);
      const row = await insertRow(db, place, QR, { id: uuidv7(), name: input.name, source_id: input.sourceId ?? null, link_id: link.id, qr_url: link.qrUrl, created_by: principalOf(context) });
      logChange(context, QR, null, row);
      return qrOut(sites, row, site, 0);
    },
  });

  const update = recordTool({
    name: 'review-qr.update',
    title: 'Change a review QR code',
    description: "Renames a review QR code, or changes the page it opens (sourceId: a connected review site, null for the review page); the printed code keeps working and opens the new page.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), sourceId: Id.nullable().optional() }),
    output: ReviewQr,
    tables: ['review_qr_codes'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    includes: [LINK_UPDATE],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, name: 'Front desk, left' }, { id: EXAMPLE_ID, sourceId: null }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const first = await liveCode(dbOf(context), place, input.id);
      const values: Record<string, unknown> = {};
      if (input.name !== undefined) values['name'] = input.name;
      if (input.sourceId !== undefined && input.sourceId !== first['source_id']) {
        const { destination } = await destinationOf(dbOf(context), place, input.sourceId);
        values['source_id'] = input.sourceId;
        const moved = await context.tools.call(LINK_UPDATE, { id: String(first['link_id']), destination, ...(input.name === undefined ? {} : { name: input.name }) });
        if (!moved.ok) throw new ToolError(moved.error);
      } else if (input.name !== undefined && input.name !== first['name']) {
        const renamed = await context.tools.call(LINK_UPDATE, { id: String(first['link_id']), name: input.name });
        if (!renamed.ok) throw new ToolError(renamed.error);
      }
      const db = dbOf(context);
      const before = await liveCode(db, place, input.id, true);
      const { row, changed } = await changeRow(context, db, place, QR, before, values);
      const out = qrOut(sites, row, await siteOf(db, place, row), await scansOf(context, row, null, null));
      return changed ? out : kept(context, out);
    },
  });

  const remove = recordTool({
    name: 'review-qr.delete',
    title: 'Delete a review QR code',
    description: 'Deletes a review QR code: its printed code stops opening the review page. Undo brings it back.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, deleted: z.boolean() }),
    tables: ['review_qr_codes'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'delete' },
    includes: [LINK_UPDATE],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadRow(db, place, QR, input.id, true);
      if (!row) throw notFound();
      if (row['deleted_at'] !== null) return kept(context, { id: row.id, deleted: true });
      const gone = await context.tools.call(LINK_UPDATE, { id: String(row['link_id']), delete: true });
      if (!gone.ok && gone.error.code !== 'not_found' && gone.error.code !== 'forbidden') throw new ToolError(gone.error);
      const tx = dbOf(context);
      const now = await loadRow(tx, place, QR, input.id, true);
      if (!now) throw notFound();
      await changeRow(context, tx, place, QR, now, { deleted_at: new Date(context.now()).toISOString() });
      return { id: row.id, deleted: true };
    },
  });

  const list = recordTool({
    name: 'review-qr.list',
    title: 'List review QR codes',
    description: 'The review QR codes, newest first, each with its scans in the period (from, to), else since it was made, and the total.',
    input: z.object({ from: Instant.optional(), to: Instant.optional() }),
    output: z.object({ codes: z.array(ReviewQr), scans: z.number().int().nonnegative() }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: [LINK_STATS],
    copy: COPY,
    examples: [{}, { from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z' }],
    handler: async (input, context) => {
      if (input.from !== undefined && input.to !== undefined && Date.parse(input.to) < Date.parse(input.from)) throw invalid('to', 'The period ends before it starts.');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row & { site: string | null }>(
        db,
        `SELECT q.*, s.site FROM review_qr_codes q LEFT JOIN review_sources s ON s.sub_account_id = q.sub_account_id AND s.account_id = q.account_id AND s.id = q.source_id
          WHERE q.sub_account_id = $1 AND q.account_id = $2 AND q.deleted_at IS NULL ORDER BY q.created_at DESC, q.id DESC LIMIT 200`,
        [place.subAccountId, place.accountId],
      );
      const codes = [];
      let total = 0;
      for (const row of found) {
        const scans = await scansOf(context, row, input.from ?? null, input.to ?? null);
        total += scans;
        codes.push(qrOut(sites, row, row.site, scans));
      }
      return { codes, scans: total };
    },
  });

  const render = recordTool({
    name: 'review-qr.render',
    title: 'Download a review QR code',
    description: "A review QR code as a PNG, SVG or PDF file to print (contentBase64), with the address it holds (encodes).",
    input: z.object({ id: Id, format: z.enum(['svg', 'png', 'pdf']) }),
    output: z.object({ contentType: z.string(), contentBase64: z.string(), encodes: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: [LINK_RENDER],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, format: 'svg' }],
    handler: async (input, context) => {
      const row = await liveCode(dbOf(context), placeOf(context.tenant), input.id);
      const drawn = await context.tools.call(LINK_RENDER, { id: String(row['link_id']), format: input.format });
      if (!drawn.ok) throw new ToolError(drawn.error);
      return drawn.data as { contentType: string; contentBase64: string; encodes: string };
    },
  });

  return [create, update, remove, list, render];
}
