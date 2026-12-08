// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomInt } from 'node:crypto';
import { one, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';

export const SPLIT_KIND = 'sites-split-test';

export function versionFor(testId: string, shareA: number, visitorToken: string | null): 'a' | 'b' {
  const roll = visitorToken === null ? randomInt(100) : createHash('sha256').update(`${testId}:${visitorToken}`).digest().readUInt32BE(0) % 100;
  return roll < shareA ? 'a' : 'b';
}

export async function splitVersionFor(db: ClientBase, place: Place, at: { projectId: string; pageId: string; visitorToken: string | null }): Promise<'a' | 'b' | null> {
  const test = await one<{ id: string; share_a: number }>(
    db,
    `SELECT id, share_a FROM sites_split_tests WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND page_id = $4 AND status = 'running' AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, at.projectId, at.pageId],
  );
  return test ? versionFor(test.id, test.share_a, at.visitorToken) : null;
}

export interface ServedSplit {
  pageId: string;
  html: string;
  kept: boolean;
}

export async function servedSplits(reader: { query<R extends object>(text: string, values?: unknown[]): Promise<{ rows: R[] }> }, row: { sub_account_id: string; account_id: string; id: string; build_id: string | null }): Promise<ServedSplit[]> {
  const { rows } = await reader.query<{ page_id: string; status: string; variant_html: string }>(
    `SELECT page_id::text, status, variant_html FROM sites_split_tests
     WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND deleted_at IS NULL
       AND (status = 'running' OR (kept = 'b' AND kept_build = $4::uuid))`,
    [row.sub_account_id, row.account_id, row.id, row.build_id],
  );
  return rows.map((r) => ({ pageId: r.page_id, html: r.variant_html, kept: r.status === 'ended' }));
}
