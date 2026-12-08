// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { reviewSaved } from '../metrics.ts';
import { isoOrNull, type Row } from '../objects.ts';
import type { ReviewSite } from '../providers.ts';
import { REPUTATION, type Sites } from './common.ts';

export const SOURCE_FORGET_TOOL = 'review-sources.forget';
const DAY_MS = 86_400_000;

export async function planSourceForget(db: ClientBase, context: ToolContext, source: Row, site: ReviewSite | undefined, why: 'disconnected' | 'revoked'): Promise<void> {
  const keeps = site?.keeps;
  if (keeps === undefined) return;
  const now = context.now();
  const read = isoOrNull(source['synced_at']) ?? isoOrNull(source['connected_at']);
  const stale = Math.max(now, (read === null ? now : Date.parse(read)) + keeps.refreshDays * DAY_MS);
  const at = why === 'disconnected' ? Math.min(now + keeps.disconnectedDays * DAY_MS, stale) : stale;
  await scheduleEvent(db, { key: `${SOURCE_FORGET_TOOL}:${source.id}`, type: 'review-sources.forget-due', data: { sourceId: source.id }, at: new Date(at), now, tool: SOURCE_FORGET_TOOL });
}

export async function forgetSource(context: ToolContext, db: ClientBase, place: Place, site: ReviewSite, source: Row): Promise<{ reviews: number; details: boolean; renamed: boolean }> {
  const reviews = await rows<Row>(
    db,
    `UPDATE reviews SET body = '', author = '', reply_body = NULL, removed_at = coalesce(removed_at, now()), updated_at = now(), version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND source_id = $3
        AND (body <> '' OR author <> '' OR reply_body IS NOT NULL OR removed_at IS NULL)
      RETURNING *`,
    [place.subAccountId, place.accountId, source.id],
  );
  const details = await one<{ id: string }>(
    db,
    `UPDATE business_profiles SET details = '{}'::jsonb, pending_review = false, updated_at = now(), version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND details <> '{}'::jsonb RETURNING id`,
    [place.subAccountId, place.accountId, source.id],
  );
  const renamed = await one<{ id: string }>(
    db,
    'UPDATE review_sources SET name = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND name <> $4 RETURNING id',
    [place.subAccountId, place.accountId, source.id, site.label],
  );
  for (const review of reviews) context.activity.event(reviewSaved(review));
  if (reviews.length > 0 || details !== undefined || renamed !== undefined) {
    await db.query('SELECT public.marketing_forget_review_lines($1::uuid[], $2::uuid[])', [reviews.map((r) => r.id), details === undefined ? [] : [details.id]]);
    context.activity.event({ type: 'reputation.source.forgotten', schemaVersion: 1, data: { sourceId: source.id, site: String(source['site']), reviews: reviews.length } });
  }
  return { reviews: reviews.length, details: details !== undefined, renamed: renamed !== undefined };
}

export function sourceForgetTools(sites: Sites): AnyTool[] {
  const forget = recordTool({
    name: SOURCE_FORGET_TOOL,
    title: 'Forget what a review site answered for a location',
    description:
      "For the platform's timers only: forgets what a review site whose terms limit how long its content may be kept (Google Business Profile) answered for a location that was disconnected or whose access the site took back, unless it is connected again: its reviews lose their words, author and replies and show as removed at the site, its details go and it is named by the site; Metrics and the Activity log forget the same. Connecting it again reads it anew.",
    input: DueEvent,
    output: z.object({ sourceId: Id.nullable(), reviews: z.number().int() }),
    tables: ['reviews', 'business_profiles', 'review_sources'],
    actionClass: 'irreversible',
    undo: { none: 'What the site answered is forgotten for good; connecting the location again reads it anew.' },
    principals: ['system'],
    purges: true,
    permission: { module: REPUTATION, action: 'manage-settings' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ eventId: EXAMPLE_ID, type: 'review-sources.forget-due', recordKind: null, recordId: null, data: { sourceId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { sourceId: null, reviews: 0 };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['sourceId'] === 'string' && Id.safeParse(input.data['sourceId']).success ? input.data['sourceId'] : null;
      if (id === null) return kept(context, none);
      const source = await one<Row>(db, 'SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      if (!source || source['status'] === 'connected') return kept(context, { ...none, sourceId: id });
      const site = sites.get(String(source['site']));
      if (site?.keeps === undefined) return kept(context, { ...none, sourceId: id });
      const got = await forgetSource(context, db, place, site, source);
      const out = { sourceId: id, reviews: got.reviews };
      return got.reviews > 0 || got.details || got.renamed ? out : kept(context, out);
    },
  });
  return [forget];
}
