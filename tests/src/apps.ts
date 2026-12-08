// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { putAppReach, type TenantDatabase } from '@mados/db';
import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';

export { createAppSeams, type AppSeams } from '@mados/platform-module';

export async function standInApp(
  h: { db: Pick<TenantDatabase, 'withTenantClient'>; pools: { migrator: pg.Pool } },
  place: { accountId: string; subAccountId: string },
): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    `SELECT u.id FROM users u JOIN account_user_roles r ON r.account_id = u.account_id AND r.user_id = u.id
      WHERE u.account_id = $1 AND r.built_in = 'owner' AND u.reach = 'all' AND u.deactivated_at IS NULL ORDER BY u.id LIMIT 1`,
    [place.accountId],
  );
  const owner = rows[0]?.id;
  if (owner === undefined) throw new Error(`Account ${place.accountId} has no Owner who reaches every Sub-account to record a stand-in App's reach`);
  const appId = newId();
  const tenant: TenantContext = { accountId: place.accountId, subAccountId: place.subAccountId, principal: { kind: 'user', id: owner }, permissionVersion: 1 };
  await h.db.withTenantClient(tenant, (client) => putAppReach(client, { appId, subAccountIds: [place.subAccountId] }));
  return appId;
}
