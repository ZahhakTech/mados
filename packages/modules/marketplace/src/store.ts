// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, json, one, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { ListingRow } from './catalog.ts';
import type { Version } from './shapes.ts';

export const LISTING_KIND = 'marketplace-listing';
export const BLOCK_KIND = 'marketplace-block';
export const REVIEW_KIND = 'marketplace-review';
export const DECISION_KIND = 'marketplace-decision';

const LISTING_COLUMNS = 'account_id, id, sub_account_id, live, pending, withdrawn, private_link_hash, version::text AS version';

export async function ownListing(context: ToolContext, developerAppId: string, lock = false): Promise<ListingRow | null> {
  const row = await one<ListingRow>(dbOf(context), `SELECT ${LISTING_COLUMNS} FROM marketplace_listings WHERE account_id = tenancy.account_id() AND id = $1 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [developerAppId]);
  const here = context.tenant.subAccountId;
  return row && (here === null || row.sub_account_id === here) ? row : null;
}

export async function ownListingIds(context: ToolContext): Promise<string[]> {
  const here = context.tenant.subAccountId;
  const { rows } = await dbOf(context).query<{ id: string }>(
    'SELECT id FROM marketplace_listings WHERE account_id = tenancy.account_id() AND deleted_at IS NULL AND ($1::uuid IS NULL OR sub_account_id = $1) ORDER BY created_at, id',
    [here],
  );
  return rows.map((r) => r.id);
}

export interface ListingLine {
  subAccountId: string | null;
  live: Version | null;
  pending: Version | null;
  withdrawn: boolean;
  hasPrivateLink: boolean;
}

export const listingLine = (row: Pick<ListingRow, 'sub_account_id' | 'live' | 'pending' | 'withdrawn' | 'private_link_hash'>): ListingLine => ({
  subAccountId: row.sub_account_id,
  live: row.live,
  pending: row.pending,
  withdrawn: row.withdrawn,
  hasPrivateLink: row.private_link_hash !== null,
});

export async function writeListing(
  context: ToolContext,
  before: ListingRow | null,
  next: { id: string; subAccountId: string | null; live: Version | null; pending: Version | null; withdrawn: boolean; privateLinkHash: string | null },
): Promise<ListingRow> {
  const db = dbOf(context);
  const written = before
    ? await one<ListingRow>(
        db,
        `UPDATE marketplace_listings SET live = $2, pending = $3, withdrawn = $4, private_link_hash = $5, version = version + 1, updated_at = now()
          WHERE account_id = tenancy.account_id() AND id = $1 RETURNING ${LISTING_COLUMNS}`,
        [next.id, json(next.live), json(next.pending), next.withdrawn, next.privateLinkHash],
      )
    : await one<ListingRow>(
        db,
        `INSERT INTO marketplace_listings (account_id, id, sub_account_id, live, pending, withdrawn, private_link_hash)
         VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id, id) DO UPDATE SET sub_account_id = EXCLUDED.sub_account_id, live = EXCLUDED.live, pending = EXCLUDED.pending, withdrawn = EXCLUDED.withdrawn,
           private_link_hash = EXCLUDED.private_link_hash, deleted_at = NULL, version = marketplace_listings.version + 1, updated_at = now()
           WHERE marketplace_listings.deleted_at IS NOT NULL
         RETURNING ${LISTING_COLUMNS}`,
        [next.id, next.subAccountId, json(next.live), json(next.pending), next.withdrawn, next.privateLinkHash],
      );
  if (!written) throw new Error(`the listing ${next.id} was not written`);
  context.activity.change({
    recordKind: LISTING_KIND,
    recordId: next.id,
    subAccountId: written.sub_account_id,
    before: before ? json(listingLine(before)) : null,
    after: json(listingLine(written)),
    versionBefore: before ? Number(before.version) : null,
    versionAfter: Number(written.version),
  });
  return written;
}

export interface BlockRow {
  developer_app_id: string;
  blocked: boolean;
  version: string;
}

export async function blockOf(db: ClientBase, developerAppId: string, lock = false): Promise<BlockRow | null> {
  const row = await one<BlockRow>(
    db,
    `SELECT developer_app_id, blocked, version::text AS version FROM marketplace_blocks WHERE account_id = tenancy.account_id() AND developer_app_id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [developerAppId],
  );
  return row ?? null;
}

export async function blockedOf(db: ClientBase, developerAppIds: readonly string[]): Promise<Set<string>> {
  if (developerAppIds.length === 0) return new Set();
  const { rows } = await db.query<{ developer_app_id: string }>(
    'SELECT developer_app_id FROM marketplace_blocks WHERE account_id = tenancy.account_id() AND blocked AND developer_app_id = ANY ($1::uuid[])',
    [[...developerAppIds]],
  );
  return new Set(rows.map((r) => r.developer_app_id));
}

export async function writeBlock(db: ClientBase, developerAppId: string, blocked: boolean): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO marketplace_blocks (account_id, developer_app_id, blocked) VALUES (tenancy.account_id(), $1, $2)
     ON CONFLICT (account_id, developer_app_id) DO UPDATE SET blocked = EXCLUDED.blocked, version = marketplace_blocks.version + 1, updated_at = now()
     RETURNING version::text AS version`,
    [developerAppId, blocked],
  );
  return Number(row?.version ?? 1);
}

export interface ReviewRow {
  id: string;
  sub_account_id: string | null;
  developer_app_id: string;
  user_id: string;
  stars: number;
  body: string;
  version: string;
  created_at: Date;
  updated_at: Date;
}

const REVIEW_COLUMNS = 'id, sub_account_id, developer_app_id, user_id, stars, body, version::text AS version, created_at, updated_at';

export async function reviewOf(db: ClientBase, developerAppId: string, userId: string, lock = false): Promise<ReviewRow | null> {
  const row = await one<ReviewRow>(
    db,
    `SELECT ${REVIEW_COLUMNS} FROM marketplace_reviews WHERE account_id = tenancy.account_id() AND developer_app_id = $1 AND user_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [developerAppId, userId],
  );
  return row ?? null;
}

export const reviewLine = (row: Pick<ReviewRow, 'sub_account_id' | 'developer_app_id' | 'user_id' | 'stars' | 'body'>) => ({
  subAccountId: row.sub_account_id,
  developerAppId: row.developer_app_id,
  userId: row.user_id,
  stars: row.stars,
  body: row.body,
});

export async function writeReview(db: ClientBase, id: string, line: ReturnType<typeof reviewLine>): Promise<ReviewRow> {
  const row = await one<ReviewRow>(
    db,
    `INSERT INTO marketplace_reviews (account_id, id, sub_account_id, developer_app_id, user_id, stars, body)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6)
     ON CONFLICT (account_id, id) DO UPDATE SET stars = EXCLUDED.stars, body = EXCLUDED.body, version = marketplace_reviews.version + 1, updated_at = now()
     RETURNING ${REVIEW_COLUMNS}`,
    [id, line.subAccountId, line.developerAppId, line.userId, line.stars, line.body],
  );
  if (!row) throw new Error(`the review ${id} was not written`);
  return row;
}

const versionAfter = (row: { version: string } | null | undefined) => Number(row?.version ?? 0);

export function undoTargets(): Record<string, RecordUndoTarget> {
  const listing: RecordUndoTarget = {
    account: { module: 'apps', action: 'publish' },
    async lockVersion(db, _place, id) {
      const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM marketplace_listings WHERE account_id = tenancy.account_id() AND id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
      return row ? Number(row.version) : null;
    },
    async restore(db, _place, id, state) {
      if (state === null) {
        const gone = await one<{ version: string }>(
          db,
          'UPDATE marketplace_listings SET deleted_at = now(), version = version + 1, updated_at = now() WHERE account_id = tenancy.account_id() AND id = $1 AND deleted_at IS NULL RETURNING version::text AS version',
          [id],
        );
        return { version: versionAfter(gone) };
      }
      const line = state as ListingLine;
      const row = await one<{ version: string }>(
        db,
        `UPDATE marketplace_listings SET live = $2, pending = $3, withdrawn = $4, deleted_at = NULL, version = version + 1, updated_at = now()
          WHERE account_id = tenancy.account_id() AND id = $1 RETURNING version::text AS version`,
        [id, json(line.live), json(line.pending), line.withdrawn],
      );
      return { version: versionAfter(row) };
    },
  };
  const block: RecordUndoTarget = {
    account: { module: 'apps', action: 'manage-settings' },
    async lockVersion(db, _place, id) {
      const row = await blockOf(db, id, true);
      return row ? Number(row.version) : null;
    },
    async restore(db, _place, id, state) {
      if (state === null) {
        const gone = await one<{ version: string }>(db, 'DELETE FROM marketplace_blocks WHERE account_id = tenancy.account_id() AND developer_app_id = $1 RETURNING (version + 1)::text AS version', [id]);
        return { version: versionAfter(gone) };
      }
      return { version: await writeBlock(db, id, (state as { blocked: boolean }).blocked) };
    },
  };
  const review: RecordUndoTarget = {
    account: { module: 'apps', action: 'create' },
    async lockVersion(db, _place, id) {
      const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM marketplace_reviews WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
      return row ? Number(row.version) : null;
    },
    async restore(db, _place, id, state) {
      if (state === null) {
        const gone = await one<{ version: string }>(db, 'DELETE FROM marketplace_reviews WHERE account_id = tenancy.account_id() AND id = $1 RETURNING (version + 1)::text AS version', [id]);
        return { version: versionAfter(gone) };
      }
      return { version: versionAfter(await writeReview(db, id, state as ReturnType<typeof reviewLine>)) };
    },
  };
  return { [LISTING_KIND]: listing, [BLOCK_KIND]: block, [REVIEW_KIND]: review };
}
