// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import type { ListingStatus, Version } from './shapes.ts';

export interface ListingRow {
  account_id: string;
  id: string;
  sub_account_id: string | null;
  live: Version | null;
  pending: Version | null;
  withdrawn: boolean;
  private_link_hash: string | null;
  version: string;
}

export interface Decision {
  n: number;
  decision: 'approve' | 'reject' | 'take-down';
  note: string | null;
  at: Date;
}

export interface ListingState {
  accountId: string;
  developerAppId: string;
  subAccountId: string | null;
  live: Version | null;
  pending: Version | null;
  pendingState: 'in-review' | 'rejected' | null;
  pendingApproved: boolean;
  reviewNote: string | null;
  withdrawn: boolean;
  takenDown: boolean;
  listed: boolean;
  status: ListingStatus;
  privateLinkHash: string | null;
  row: ListingRow;
  decisions: readonly Decision[];
}

export function stateOf(row: ListingRow, decisions: readonly Decision[]): ListingState {
  let pendingDecision: Decision | null = null;
  let approvedAt: number | null = null;
  let takeDown: Decision | null = null;
  for (const d of decisions) {
    if (d.decision === 'take-down') takeDown = d;
    else {
      if (d.decision === 'approve') approvedAt = Math.max(approvedAt ?? 0, d.at.getTime());
      if (row.pending !== null && d.n === row.pending.n) pendingDecision = d;
    }
  }
  const pendingApproved = row.pending !== null && pendingDecision?.decision === 'approve';
  const live = pendingApproved ? row.pending : row.live;
  const takenDown = takeDown !== null && (approvedAt === null || takeDown.at.getTime() >= approvedAt);
  const listed = live !== null && !row.withdrawn && !takenDown;
  const pending = pendingApproved ? null : row.pending;
  const pendingState = pending === null ? null : pendingDecision?.decision === 'reject' ? 'rejected' : 'in-review';
  const status: ListingStatus = listed ? 'listed' : live !== null ? 'unlisted' : pendingState === 'rejected' ? 'rejected' : 'in-review';
  return {
    accountId: row.account_id,
    developerAppId: row.id,
    subAccountId: row.sub_account_id,
    live,
    pending,
    pendingState,
    pendingApproved,
    reviewNote: takenDown ? (takeDown?.note ?? null) : pendingState === 'rejected' ? (pendingDecision?.note ?? null) : null,
    withdrawn: row.withdrawn,
    takenDown,
    listed,
    status,
    privateLinkHash: row.private_link_hash,
    row,
    decisions,
  };
}

const ROW = 'l.account_id, l.id, l.sub_account_id, l.live, l.pending, l.withdrawn, l.private_link_hash, l.version::text AS version';

export interface Catalog {
  listing(developerAppId: string): Promise<ListingState | null>;
  listings(developerAppIds: readonly string[]): Promise<ListingState[]>;
  decisions(accountId: string, developerAppId: string): Promise<Decision[]>;
  listed(query: string | null, from: number, limit: number): Promise<{ states: ListingState[]; next: number | null }>;
  waiting(): Promise<(ListingState & { accountName: string })[]>;
  ratings(developerAppIds: readonly string[]): Promise<Map<string, { average: number | null; count: number }>>;
  reviews(developerAppId: string, limit: number): Promise<{ accountId: string; userId: string; stars: number; body: string; updatedAt: Date }[]>;
}

export function createCatalog(migrator: Pool): Catalog {
  async function decisionsOf(rows: readonly Pick<ListingRow, 'account_id' | 'id'>[]): Promise<Map<string, Decision[]>> {
    const byListing = new Map<string, Decision[]>();
    if (rows.length === 0) return byListing;
    const { rows: found } = await migrator.query<{ listing_account_id: string; listing_id: string; n: number; decision: Decision['decision']; note: string | null; decided_at: Date }>(
      `SELECT listing_account_id, listing_id, n, decision, note, decided_at FROM marketplace_decisions
        WHERE account_id = tenancy.install_account_id() AND listing_id = ANY ($1::uuid[])
        ORDER BY decided_at, id`,
      [[...new Set(rows.map((r) => r.id))]],
    );
    for (const d of found) {
      const key = `${d.listing_account_id}/${d.listing_id}`;
      byListing.set(key, [...(byListing.get(key) ?? []), { n: d.n, decision: d.decision, note: d.note, at: d.decided_at }]);
    }
    return byListing;
  }

  async function select(where: string, values: unknown[], tail = ''): Promise<ListingState[]> {
    const { rows } = await migrator.query<ListingRow>(`SELECT ${ROW} FROM marketplace_listings l WHERE l.deleted_at IS NULL AND (${where}) ${tail}`, values);
    const decisions = await decisionsOf(rows);
    return rows.map((row) => stateOf(row, decisions.get(`${row.account_id}/${row.id}`) ?? []));
  }

  return {
    async listing(developerAppId) {
      return (await select('l.id = $1', [developerAppId]))[0] ?? null;
    },
    async listings(developerAppIds) {
      if (developerAppIds.length === 0) return [];
      return select('l.id = ANY ($1::uuid[])', [[...new Set(developerAppIds)]]);
    },
    async decisions(accountId, developerAppId) {
      return (await decisionsOf([{ account_id: accountId, id: developerAppId }])).get(`${accountId}/${developerAppId}`) ?? [];
    },
    async listed(query, from, limit) {
      const like = query === null ? null : `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const lower = query?.toLowerCase() ?? null;
      const chunk = Math.max(limit + 1, 50);
      const states: ListingState[] = [];
      for (let at = from; ; ) {
        const found = await select(
          `NOT l.withdrawn AND (l.live IS NOT NULL OR l.pending IS NOT NULL)
            AND ($1::text IS NULL OR concat_ws(' ', l.live->>'name', l.live->>'tagline', l.live->>'description', l.pending->>'name', l.pending->>'tagline', l.pending->>'description') ILIKE $1)`,
          [like, at, chunk],
          `ORDER BY lower(coalesce(l.live->>'name', l.pending->>'name')) COLLATE "C", l.id OFFSET $2 LIMIT $3`,
        );
        for (const s of found) {
          const shows = s.listed && s.live !== null && (lower === null || [s.live.name, s.live.tagline, s.live.description].some((text) => typeof text === 'string' && text.toLowerCase().includes(lower)));
          if (shows && states.length === limit) return { states, next: at };
          if (shows) states.push(s);
          at += 1;
        }
        if (found.length < chunk) return { states, next: null };
      }
    },
    async waiting() {
      const found = await select('l.pending IS NOT NULL', []);
      const names = new Map<string, string>();
      const accounts = [...new Set(found.map((s) => s.accountId))];
      if (accounts.length > 0) {
        const { rows } = await migrator.query<{ id: string; name: string }>('SELECT id, name FROM accounts WHERE id = ANY ($1::uuid[])', [accounts]);
        for (const r of rows) names.set(r.id, r.name);
      }
      return found
        .filter((s) => s.pendingState === 'in-review')
        .map((s) => ({ ...s, accountName: names.get(s.accountId) ?? '' }))
        .sort((a, b) => (a.pending?.submittedAt ?? '').localeCompare(b.pending?.submittedAt ?? ''));
    },
    async ratings(developerAppIds) {
      if (developerAppIds.length === 0) return new Map();
      const { rows } = await migrator.query<{ developer_app_id: string; average: number | null; count: number }>(
        'SELECT developer_app_id, avg(stars)::float8 AS average, count(*)::int AS count FROM marketplace_reviews WHERE developer_app_id = ANY ($1::uuid[]) GROUP BY developer_app_id',
        [[...new Set(developerAppIds)]],
      );
      return new Map(rows.map((r) => [r.developer_app_id, { average: r.average === null ? null : Math.round(r.average * 10) / 10, count: r.count }]));
    },
    async reviews(developerAppId, limit) {
      const { rows } = await migrator.query<{ account_id: string; user_id: string; stars: number; body: string; updated_at: Date }>(
        'SELECT account_id, user_id, stars, body, updated_at FROM marketplace_reviews WHERE developer_app_id = $1 ORDER BY updated_at DESC, id DESC LIMIT $2',
        [developerAppId, limit],
      );
      return rows.map((r) => ({ accountId: r.account_id, userId: r.user_id, stars: r.stars, body: r.body, updatedAt: r.updated_at }));
    },
  };
}
