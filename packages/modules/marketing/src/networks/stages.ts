// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type pg from 'pg';
import type { GrantPlace } from './grants.ts';

export interface OpenStage {
  id: string;
  sentAs: string;
  status: 'processing' | 'published' | 'failed';
  postId: string | null;
  reason: string | null;
  createdAt: number;
}

export interface Stages {
  open(place: GrantPlace, network: string, accountRef: string): Promise<OpenStage[]>;
  mark(id: string, change: { status: 'published'; postId: string | null } | { status: 'failed'; reason: string }): Promise<void>;
}

export function stagesOn(system: pg.Pool): Stages {
  return {
    async open(place, network, accountRef) {
      const { rows } = await system.query<{ id: string; sent_as: string; status: 'processing' | 'published' | 'failed'; post_id: string | null; reason: string | null; created_at: Date }>(
        `SELECT id, sent_as, status, post_id, reason, created_at FROM social_stages
          WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND account_ref = $4
            AND (status = 'processing' OR (status IN ('published', 'failed') AND created_at > now() - interval '90 days'))
          ORDER BY created_at DESC LIMIT 100`,
        [place.subAccountId, place.accountId, network, accountRef],
      );
      return rows.map((r) => ({ id: r.id, sentAs: r.sent_as, status: r.status, postId: r.post_id, reason: r.reason, createdAt: r.created_at.getTime() }));
    },
    async mark(id, change) {
      if (change.status === 'published') await system.query(`UPDATE social_stages SET status = 'published', post_id = $2, updated_at = now() WHERE id = $1`, [id, change.postId]);
      else await system.query(`UPDATE social_stages SET status = 'failed', reason = $2, updated_at = now() WHERE id = $1`, [id, change.reason.slice(0, 1000)]);
    },
  };
}
