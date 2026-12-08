// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets, type TenantDatabase } from '@mados/db';
import type { OwnEmailProvider } from '@mados/email';
import type { SendRequest } from '@mados/engine';
import { isUuid } from '@mados/shared';
import type { Pool } from 'pg';

export function ownEmailCredentials(system: Pick<Pool, 'query'>, db: TenantDatabase) {
  return async (provider: OwnEmailProvider, request: SendRequest): Promise<Record<string, string> | null> => {
    const { ref, subAccountId, account, from } = request;
    if (!isUuid(ref) || !isUuid(subAccountId) || !isUuid(account) || !from) return null;
    const { rows } = await system.query<{ account_id: string }>(
      'SELECT account_id FROM email_messages WHERE sub_account_id = $1 AND id = $2 AND own_provider_id = $3 AND own_provider = $4',
      [subAccountId, ref, account, provider],
    );
    const accountId = rows[0]?.account_id;
    if (!accountId) return null;
    return db.withTenantClient({ accountId, subAccountId, principal: { kind: 'system', id: 'dispatcher' }, permissionVersion: 1 }, async (client) => {
      const found = await client.query<{ secret_id: string }>(
        `SELECT p.data->>'secretId' AS secret_id FROM email_messages e
         JOIN platform_objects p ON (p.account_id,p.sub_account_id,p.id) = (e.account_id,e.sub_account_id,e.own_provider_id)
         JOIN email_senders s ON (s.account_id,s.sub_account_id,s.address) = (e.account_id,e.sub_account_id,e.from_address)
         JOIN email_domains d ON (d.account_id,d.sub_account_id,d.id) = (s.account_id,s.sub_account_id,s.domain_id)
         WHERE (e.account_id,e.sub_account_id,e.id,e.own_provider_id) = ($1,$2,$3,$4)
           AND e.via = 'own-provider' AND e.own_provider = $5 AND e.from_address = $6 AND e.status IN ('queued','held')
           AND p.kind = 'own-provider' AND p.deleted_at IS NULL AND p.data->>'kind' = 'email'
           AND p.data->>'provider' = $5 AND p.data->>'status' = 'healthy' AND p.data->'domainIds' ? d.id::text
           AND s.deleted_at IS NULL AND d.deleted_at IS NULL AND d.status = 'verified'`,
        [accountId, subAccountId, ref, account, provider, from],
      );
      const secretId = found.rows[0]?.secret_id;
      if (!secretId) return null;
      const sealed = await secrets.get(client, secretId, 'platform.own-provider-keys');
      return sealed === null ? null : JSON.parse(sealed) as Record<string, string>;
    });
  };
}
