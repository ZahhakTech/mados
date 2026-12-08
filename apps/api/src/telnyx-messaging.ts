// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets, type TenantDatabase } from '@mados/db';
import { sendThrough, type SendProvider } from '@mados/engine';
import { isUuid } from '@mados/shared';
import type { Pool } from 'pg';
import type { createTelnyx } from './telnyx.ts';

type Sender = {
  account_id: string;
  sub_account_id: string;
  number: string;
  provider: string | null;
  profile: string | null;
  abilities: string[] | null;
  active: boolean;
  secret_id: string | null;
  message_provider_id: string | null;
};

export const TELNYX_SEND_TIMEOUT_MS = 15_000;

export function telnyxTextRoute(
  system: Pick<Pool, 'query'>,
  db: TenantDatabase,
  telnyx: Pick<ReturnType<typeof createTelnyx>, 'sendText'>,
  shared: () => SendProvider | undefined,
): SendProvider {
  async function sender(ref: string): Promise<Sender | undefined> {
    if (!isUuid(ref)) return undefined;
    const { rows } = await system.query<Sender>(
      `SELECT m.account_id, m.sub_account_id, a.address AS number,
              p.data->>'provider' AS provider, n.data->>'messagingProfileId' AS profile,
              n.data->'abilities' AS abilities, p.data->>'secretId' AS secret_id, m.provider_id AS message_provider_id,
              (m.status IN ('queued','scheduled') AND p.deleted_at IS NULL AND p.data->>'status' = 'healthy'
               AND n.deleted_at IS NULL AND n.data->>'status' = 'active') AS active
         FROM messages m JOIN channel_accounts a ON (a.account_id,a.sub_account_id,a.id)=(m.account_id,m.sub_account_id,m.channel_account_id)
         LEFT JOIN phone.objects n ON (n.account_id,n.sub_account_id,n.key)=(a.account_id,a.sub_account_id,a.address)
           AND n.id = a.id AND n.kind = 'number' AND n.data->>'source' = 'own-provider'
         LEFT JOIN platform_objects p ON (p.account_id,p.sub_account_id)=(m.account_id,m.sub_account_id)
           AND p.id::text = n.data->>'ownProviderId' AND p.kind = 'own-provider' AND p.data->>'kind' = 'phone'
        WHERE m.id = $1 AND m.direction = 'outbound' AND m.channel IN ('sms','mms') AND a.own_account
        ORDER BY n.deleted_at NULLS FIRST, n.version DESC LIMIT 1`, [ref],
    );
    return rows[0];
  }
  return sendThrough([shared], {
    timeoutMs: TELNYX_SEND_TIMEOUT_MS,
    async send(request, write) {
      const row = await sender(request.ref);
      if (!row || row.provider === 'twilio') {
        if (!row && request.from && isUuid(request.subAccountId)) {
          const own = await system.query(
            `SELECT 1 FROM phone.objects n JOIN platform_objects p ON (p.account_id,p.sub_account_id)=(n.account_id,n.sub_account_id)
               AND p.id::text=n.data->>'ownProviderId' AND p.kind='own-provider' AND p.data->>'provider'='telnyx'
             WHERE n.sub_account_id=$1 AND n.kind='number' AND n.key=$2 AND n.deleted_at IS NULL LIMIT 1`,
            [request.subAccountId, request.from],
          );
          if (own.rowCount) return { status: 'refused', reason: 'The Telnyx sender does not match a queued message here.' };
        }
        return shared()?.send(request, write) ?? { status: 'unavailable', reason: 'No carrier is configured for this sender.' };
      }
      if (row.provider !== 'telnyx' || !row.active || !row.secret_id || !row.profile || row.sub_account_id !== request.subAccountId ||
          row.number !== request.from || !row.abilities?.includes(request.media?.length ? 'mms' : 'sms')) {
        return { status: 'refused', reason: 'Not sent: check the own carrier connection, number and messaging profile.' };
      }
      const { account_id: accountId, sub_account_id: subAccountId, secret_id: secretId } = row;
      const sealed = await db.withTenantClient({ accountId, subAccountId, principal: { kind: 'system', id: 'dispatcher' }, permissionVersion: 1 },
        async (client) => {
          const current = await client.query(
            `SELECT 1 FROM platform_objects p JOIN phone.objects n ON n.account_id=p.account_id AND n.sub_account_id=p.sub_account_id
              AND n.data->>'ownProviderId'=p.id::text
              WHERE p.kind='own-provider' AND p.data->>'provider'='telnyx' AND p.data->>'secretId'=$1 AND p.data->>'status'='healthy'
                AND p.deleted_at IS NULL AND n.kind='number' AND n.key=$2 AND n.deleted_at IS NULL AND n.data->>'status'='active'
                AND n.data->>'messagingProfileId'=$3 AND p.account_id=$4 AND p.sub_account_id=$5`,
            [secretId, row.number, row.profile, accountId, subAccountId],
          );
          return current.rowCount ? secrets.get(client, secretId, 'platform.own-provider-keys') : null;
        });
      const key = sealed ? (JSON.parse(sealed) as Record<string, unknown>)['apiKey'] : null;
      return typeof key === 'string' && key ? telnyx.sendText(request, write, key, row.profile) : { status: 'refused', reason: 'Reconnect the Telnyx account for this number.' };
    },
    async lookup(ref, options) {
      const row = await sender(ref);
      if (!row || row.provider === 'twilio') return shared()?.lookup(ref, options) ?? null;
      return row.message_provider_id ? { providerId: row.message_provider_id } : { unknown: true };
    },
  });
}
