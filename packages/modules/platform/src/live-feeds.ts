// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ownFeed, type LiveChange, type PlaceChanges } from '@mados/live';
import type { Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { LIVE_NARROW } from './tools/live.ts';

const CHANGES_PER_CALL = 1000;
const USERS_PER_CALL = 200;

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

export function ownFeedsOf(options: { migrator: Pool; runtime: () => Runtime; onError?: (error: unknown) => void }) {
  return async (places: readonly PlaceChanges[]): Promise<{ subAccountId: string; feed: string; changes: LiveChange[] }[]> => {
    const { rows } = await options.migrator.query<{ sub_account_id: string; user_id: string }>(
      'SELECT sub_account_id, user_id FROM live_followers WHERE sub_account_id = ANY($1::uuid[]) AND until > now()',
      [places.map((p) => p.subAccountId)],
    );
    const followers = new Map<string, string[]>();
    for (const row of rows) followers.set(row.sub_account_id, [...(followers.get(row.sub_account_id) ?? []), row.user_id]);
    const out: { subAccountId: string; feed: string; changes: LiveChange[] }[] = [];
    for (const place of places) {
      const users = followers.get(place.subAccountId);
      if (users === undefined || place.changes.length === 0) continue;
      const told = new Map<string, LiveChange[]>();
      try {
        for (const userIds of chunks(users, USERS_PER_CALL)) {
          for (const changes of chunks(place.changes, CHANGES_PER_CALL)) {
            const result = await options.runtime().run(LIVE_NARROW, { userIds, changes }, {
              tenant: { accountId: place.accountId, subAccountId: place.subAccountId, principal: { kind: 'system', id: 'live.updates' }, permissionVersion: 1 },
              surface: 'workflow',
            });
            if (!result.ok) throw new Error(`${LIVE_NARROW} in ${place.subAccountId}: ${result.error.code} ${result.error.message}`);
            for (const feed of (result.data as { feeds: { userId: string; changes: LiveChange[] }[] }).feeds) {
              told.set(feed.userId, [...(told.get(feed.userId) ?? []), ...feed.changes]);
            }
          }
        }
      } catch (error) {
        options.onError?.(error);
        continue;
      }
      for (const [userId, changes] of told) out.push({ subAccountId: place.subAccountId, feed: ownFeed(place.subAccountId, userId), changes });
    }
    return out;
  };
}
