// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { rows, type Place } from '@mados/record-core';
import { ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { ObjectRow } from './store.ts';

export interface PageData {
  projectId: string;
  pageId: string;
  publishedAt?: string | null;
  publishedVersion?: number | null;
}

export const PAGE_LINK = 'sites.previews.create';

export async function pageHolders(db: ClientBase, place: Place, pageIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(pageIds.map((id) => [id, []]));
  if (pageIds.length === 0) return out;
  const found = await rows<{ offer_id: string; page_id: string }>(
    db,
    `SELECT o.id AS offer_id, i->>'id' AS page_id FROM membership_objects o CROSS JOIN LATERAL jsonb_array_elements(coalesce(o.data->'items', '[]'::jsonb)) i
      WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.kind = 'offer' AND o.deleted_at IS NULL AND i->>'kind' = 'page' AND i->>'id' = ANY ($3::text[])
      ORDER BY o.created_at, o.id`,
    [place.subAccountId, place.accountId, [...pageIds]],
  );
  for (const r of found) out.get(r.page_id)?.push(r.offer_id);
  return out;
}

export async function publishedPageLink(context: ToolContext, row: ObjectRow<Partial<PageData>>): Promise<{ url: string; expiresAt: string } | null> {
  const version = row.data.publishedVersion ?? null;
  const shown = await context.tools.call(PAGE_LINK, { projectId: row.data.projectId ?? '', pageId: row.data.pageId ?? '', pageOnly: true, ...(version === null ? {} : { version }) });
  if (!shown.ok) {
    if (shown.error.code === 'not_found') return null;
    throw new ToolError(shown.error);
  }
  return shown.data as { url: string; expiresAt: string };
}
