// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, findRecords, invalid, notFound, placeOf, recordTool, rows } from '@mados/record-core';
import { isTimeZone } from '@mados/shared/local-time';
import { defineAttemptLimit, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { QR_FORMATS, renderQr } from '../qr.ts';
import { Instant } from '../schemas.ts';
import { cardLive, cardOfLink } from '../cards.ts';
import { LINK_KIND, MODULE, addressesOf, loadLink, statusOf } from '../store.ts';

const OPENINGS_ADDRESS = defineAttemptLimit({
  name: 'links.openings.address',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'skip',
  onPass: 'none',
  message: 'Openings past this limit name no Contact and start nothing; they are still counted, and the link still leads where it does.',
});

const BREAKDOWNS = ['day', 'device', 'country', 'city'] as const;
type Breakdown = (typeof BREAKDOWNS)[number];

const listOf = <T extends z.ZodType>(item: T) => z.preprocess((v) => (typeof v === 'string' ? v.split(',').filter(Boolean) : v), z.array(item));

async function zoneHere(context: ToolContext): Promise<string> {
  const got = await context.tools.call('settings.get', { key: 'general.time-zone' });
  const value = got.ok ? (got.data as { value?: unknown }).value : null;
  return typeof value === 'string' && isTimeZone(value) ? value : 'UTC';
}

export const LINK_OPENED = 'links.link.opened';
export const TRIGGER_CLICKED = 'links.trigger-link.clicked';

export function statsTools(): AnyTool[] {
  const qr = recordTool({
    name: 'links.qr.render',
    title: "Download a link's QR code",
    description: "The link's QR code as a PNG, SVG or PDF file, in the link's colours. It holds the link's own address (encodes), so it keeps working when the destination changes.",
    input: z.object({ id: Id, format: z.enum(QR_FORMATS) }),
    output: z.object({ contentType: z.string(), contentBase64: z.string(), encodes: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID, format: 'svg' }],
    handler: async (input, context) => {
      const row = await loadLink(dbOf(context), placeOf(context.tenant), input.id);
      if (!row || row.deleted_at !== null) throw notFound();
      const encodes = addressesOf(row).qrUrl;
      const file = await renderQr(encodes, row.style, input.format);
      return { contentType: file.contentType, contentBase64: file.content.toString('base64'), encodes };
    },
  });

  const stats = recordTool({
    name: 'links.stats',
    title: "A link's scans and clicks",
    description:
      "How often a link was opened in a period: scans of its QR code and clicks on its short link, apart, and fetches by link previews and security scanners, counted apart again. by breaks them down by day (in the Sub-account's time zone), device, country and city.",
    input: z.object({ id: Id, from: Instant, to: Instant, by: listOf(z.enum(BREAKDOWNS)).optional() }),
    output: z.object({
      scans: z.number().int(),
      clicks: z.number().int(),
      scanners: z.number().int(),
      rows: z.array(z.object({ key: z.record(z.string(), z.string().nullable()), scans: z.number().int(), clicks: z.number().int() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: ['settings.get'],
    examples: [{ id: EXAMPLE_ID, from: '2027-01-01T00:00:00.000Z', to: '2027-01-08T00:00:00.000Z', by: ['day', 'city'] }],
    handler: async (input, context) => {
      if (Date.parse(input.to) < Date.parse(input.from)) throw invalid('to', 'The period ends before it starts.');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadLink(db, place, input.id);
      if (!row) throw notFound();
      const by: Breakdown[] = [...new Set(input.by ?? [])];
      const zone = by.includes('day') ? await zoneHere(context) : 'UTC';
      const column: Record<Breakdown, string> = { day: `to_char(at AT TIME ZONE $5::text, 'YYYY-MM-DD')`, device: 'device', country: 'country', city: 'city' };
      const keys = by.map((b) => `${column[b]} AS "${b}"`);
      const found = await rows<Record<string, string | null> & { scans: number; clicks: number; scanners: number }>(
        db,
        `SELECT ${[...keys, 'count(*) FILTER (WHERE NOT scanner AND via = \'scan\')::int AS scans', 'count(*) FILTER (WHERE NOT scanner AND via = \'click\')::int AS clicks', 'count(*) FILTER (WHERE scanner)::int AS scanners'].join(', ')}
           FROM link_hits WHERE sub_account_id = $1 AND account_id = $2 AND link_id = $3 AND at >= $4::timestamptz AND at < $6::timestamptz AND $5::text IS NOT NULL
           ${by.length ? `GROUP BY ${by.map((_, i) => i + 1).join(', ')} ORDER BY ${by.map((_, i) => i + 1).join(', ')}` : ''}`,
        [place.subAccountId, place.accountId, row.id, input.from, zone, input.to],
      );
      const total = (k: 'scans' | 'clicks' | 'scanners') => found.reduce((sum, r) => sum + r[k], 0);
      return {
        scans: total('scans'),
        clicks: total('clicks'),
        scanners: total('scanners'),
        rows: by.length === 0 ? [] : found.filter((r) => r.scans + r.clicks > 0).map((r) => ({ key: Object.fromEntries(by.map((b) => [b, r[b] ?? null])), scans: r.scans, clicks: r.clicks })),
      };
    },
  });

  const record = recordTool({
    name: 'links.hits.record',
    title: 'Record an opening of a link',
    description:
      "The platform's own job, run by the link service for each opening of a link's address: records it (a scan or a click, or a link preview's or security scanner's fetch, counted apart) and answers where it leads now, its fallback page once expired or deleted. Every opening is counted. A trigger link's personal address names its Contact for five openings an hour from one address; past them the opening is counted and leads where the link does, but names no Contact and starts nothing.",
    input: z.object({
      linkId: Id,
      via: z.enum(['click', 'scan']),
      scanner: z.boolean(),
      device: z.enum(['mobile', 'tablet', 'desktop', 'other']),
      country: z.string().max(8).nullable(),
      region: z.string().max(200).nullable(),
      city: z.string().max(200).nullable(),
      contactId: Id.nullable().optional(),
    }),
    output: z.object({ target: z.string().nullable(), status: z.enum(['active', 'expired', 'deleted', 'ended']), kind: z.string() }),
    tables: ['link_hits', 'outbox_events'],
    actionClass: 'irreversible',
    undo: { none: 'An opening happened; it is counted as it was.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    platformCalls: ['users.get'],
    attemptLimits: [OPENINGS_ADDRESS],
    examples: [{ linkId: EXAMPLE_ID, via: 'scan', scanner: false, device: 'mobile', country: 'FR', region: null, city: 'Paris' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadLink(db, place, input.linkId);
      if (!row) throw notFound();
      let status: 'active' | 'expired' | 'deleted' | 'ended' = statusOf(row, context.now());
      if (status === 'active' && row.kind === 'card') {
        const card = await cardOfLink(db, place, row.id);
        if (!card || !(await cardLive(context, card, row))) status = 'ended';
      }
      const target = status === 'active' ? row.target : row.fallback_url;
      const at = new Date(context.now());
      const named = input.contactId ?? null;
      const known = named !== null && !input.scanner && (await findRecords(db, place, [named])).get(named)?.kind === 'contact' ? named : null;
      const address = context.clientAddress ?? null;
      const contactId = known !== null && address !== null && 'skipped' in (await context.attempts.count(OPENINGS_ADDRESS, `${row.id}:${address}`)) ? null : known;
      const clean = (value: string | null) => (value === null || value.trim() === '' ? null : value.trim());
      const [country, region, city] = [clean(input.country), clean(input.region), clean(input.city)];
      await db.query(
        'INSERT INTO link_hits (sub_account_id, account_id, id, link_id, at, via, scanner, device, country, region, city, contact_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
        [place.subAccountId, place.accountId, uuidv7(), row.id, at, input.via, input.scanner, input.device, country, region, city, contactId],
      );
      context.activity.event({
        type: LINK_OPENED,
        schemaVersion: 1,
        recordKind: LINK_KIND,
        recordId: row.id,
        data: { linkId: row.id, kind: row.kind, via: input.via, scanner: input.scanner, status, device: input.device, country, at: at.toISOString() },
      });
      if (row.kind === 'trigger' && contactId !== null && status === 'active') {
        context.activity.event({ type: TRIGGER_CLICKED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, linkId: row.id, url: row.target, at: at.toISOString() } });
      }
      return { target, status, kind: row.kind };
    },
  });

  return [qr, stats, record];
}
