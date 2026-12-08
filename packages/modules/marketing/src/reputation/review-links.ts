// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, notFound, one, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { changeRow, type Row } from '../objects.ts';
import { REPUTATION, REQUEST } from './common.ts';
import { REVIEW_LINK_PATH } from './requests.ts';

export const REVIEW_LINK_PATHS = [`${REVIEW_LINK_PATH}*`] as const;
export const OPEN_TOOL = 'review-requests.open';
const SLUG = /^[a-z0-9]{16,40}$/;

const plain = (status: number, text: string) => new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

export function reviewLinks(options: { reader: Pool; runtime: () => Runtime }): { fetch(request: Request): Promise<Response> } {
  return {
    async fetch(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed.');
      const path = new URL(request.url).pathname;
      const slug = path.startsWith(REVIEW_LINK_PATH) ? path.slice(REVIEW_LINK_PATH.length) : '';
      if (!SLUG.test(slug)) return plain(404, 'No such review link.');
      const { rows } = await options.reader.query<{ sub_account_id: string; account_id: string }>(
        `SELECT sub_account_id::text, account_id::text FROM public.review_requests
          WHERE slug = $1 AND link_url IS NOT NULL AND collector_id IS NULL AND tenancy.sub_account_live(account_id, sub_account_id) LIMIT 2`,
        [slug],
      );
      const found = rows.length === 1 ? rows[0] : undefined;
      if (!found) return plain(404, 'No such review link.');
      const out = await options.runtime().run(OPEN_TOOL, { request: slug }, {
        tenant: { accountId: found.account_id, subAccountId: found.sub_account_id, principal: { kind: 'system', id: 'marketing.review-link' }, permissionVersion: 1 },
        surface: 'workflow',
      });
      const url = out.ok ? (out.data as { url?: unknown }).url : null;
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return plain(404, 'No such review link.');
      return new Response(null, { status: 302, headers: { location: url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
    },
  };
}

export function reviewLinkTools(): AnyTool[] {
  const open = recordTool({
    name: OPEN_TOOL,
    title: 'Open a tracked review link',
    description:
      "For the platform's tracked review links only: a Contact opened their request's link, which goes to the custom review link. It records the click on the request (its reminders stop) and answers the address to send them on to.",
    input: z.object({ request: z.string().regex(SLUG) }),
    output: z.object({ url: z.string() }),
    tables: ['review_requests'],
    actionClass: 'irreversible',
    undo: { none: "A Contact's click stays recorded." },
    principals: ['system'],
    permission: { module: REPUTATION, action: 'create' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ request: '0123456789abcdef01234567' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const request = await one<Row>(db, 'SELECT * FROM review_requests WHERE sub_account_id = $1 AND account_id = $2 AND slug = $3 FOR UPDATE', [place.subAccountId, place.accountId, input.request]);
      const url = (request?.['link_url'] as string | null | undefined) ?? null;
      if (!request || url === null || request['collector_id'] !== null) throw notFound();
      if (request['clicked_at'] !== null) return kept(context, { url });
      const now = new Date(context.now()).toISOString();
      await changeRow(context, db, place, REQUEST, request, { clicked_at: now, ...(request['opened_at'] === null ? { opened_at: now } : {}), next_repeat_at: null });
      context.activity.event({ type: 'reputation.review-request.clicked', schemaVersion: 1, recordKind: 'contact', recordId: String(request['contact_id']), data: { requestId: request.id, sourceId: null } });
      return { url };
    },
  });
  return [open];
}
