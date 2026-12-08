// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, mayDo, rows, type Place, type TimelineEntry, type TimelineSubject } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import { REPUTATION, labelOf, type Sites } from './common.ts';

const TIMELINE_LIMIT = 200;

export function reviewTimeline(sites: Sites) {
  return async (context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> => {
    if (subject.record.kind !== 'contact') return [];
    const reviews = subject.types.includes('review');
    const requests = subject.types.includes('review-request');
    if ((!reviews && !requests) || !(await mayDo(context, place, REPUTATION, 'view'))) return [];
    const db = dbOf(context);
    const params = [place.subAccountId, place.accountId, subject.record.id];
    const out: TimelineEntry[] = [];
    if (reviews) {
      const found = await rows<{ id: string; site: string; rating: number; body: string; left_at: Date }>(
        db,
        `SELECT id, site, rating, body, left_at FROM reviews WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND deleted_at IS NULL
         ORDER BY left_at DESC, id DESC LIMIT ${TIMELINE_LIMIT}`,
        params,
      );
      for (const r of found) {
        const words = r.body.trim();
        out.push({ id: `review:${r.id}`, type: 'review', at: r.left_at.toISOString(), refId: r.id, field: null, summary: `${r.rating}-star review on ${labelOf(sites, r.site)}${words === '' ? '' : `: ${words}`}`.slice(0, 140) });
      }
    }
    if (requests) {
      const found = await rows<{ id: string; channel: string; status: string; status_detail: string | null; sent_at: Date; clicked_at: Date | null }>(
        db,
        `SELECT id, channel, status, status_detail, sent_at, clicked_at FROM review_requests WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3
         ORDER BY sent_at DESC, id DESC LIMIT ${TIMELINE_LIMIT}`,
        params,
      );
      for (const r of found) {
        const by = r.channel === 'sms' ? 'text' : r.channel === 'whatsapp' ? 'WhatsApp' : 'email';
        const what = r.status === 'blocked' ? `Review request by ${by} not sent${r.status_detail ? `: ${r.status_detail}` : ''}` : `Review request sent by ${by}${r.clicked_at ? '; they picked a review site' : ''}`;
        out.push({ id: `review-request:${r.id}`, type: 'review-request', at: r.sent_at.toISOString(), refId: r.id, field: null, summary: what.slice(0, 140) });
      }
    }
    return out;
  };
}
