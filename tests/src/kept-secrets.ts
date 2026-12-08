// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import type { Harness } from './boot.ts';

const PLAIN_TABLES = ['public.email_mailboxes', 'mail_sync.sign_ins'];

export interface KeptSecret {
  sealed: number;
  plain: number;
}

export async function keptSecret(h: Harness, subAccount: string, value: string): Promise<KeptSecret> {
  const place = h.world.subAccount(subAccount);
  const { rows } = await h.pools.migrator.query<{ id: string; purpose: string }>('SELECT id::text, purpose FROM secrets.secrets WHERE sub_account_id = $1', [place.id]);
  const sealed = await h.db.withTenantClient({ accountId: place.accountId, subAccountId: place.id, principal: { kind: 'system', id: 'harness' }, permissionVersion: 1 }, async (client) => {
    let n = 0;
    for (const row of rows) {
      const opened = await secrets.get(client, row.id, row.purpose).catch(() => null);
      if (opened !== null && opened.includes(value)) n++;
    }
    return n;
  });
  let plain = 0;
  for (const table of PLAIN_TABLES) {
    const { rows: hits } = await h.pools.migrator.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} t WHERE t.sub_account_id = $1 AND strpos(to_jsonb(t)::text, $2) > 0`, [place.id, value]);
    plain += hits[0]?.n ?? 0;
  }
  return { sealed, plain };
}
