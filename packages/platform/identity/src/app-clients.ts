// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isUuid } from '@mados/shared';
import type { AppClient, AppClientService } from './provider.ts';

interface Queryable {
  query<R extends object>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export interface AppClientRegistration {
  accountId: string;
  brandId: string;
  clientId: string;
  name: string;
  secretHash: string;
  redirectUris: readonly string[];
}

export interface AppClientSync {
  sync(wanted: readonly AppClientRegistration[]): Promise<void>;
}

const CLIENT_ID = /^[A-Za-z0-9._~:@-]{1,200}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function createAppClientSync(migrator: Queryable, service: AppClientService): AppClientSync {
  const given = new Map<string, string>();
  const key = (accountId: string, host: string, clientId: string) => `${accountId} ${host} ${clientId}`;

  return {
    async sync(wanted) {
      const hosts = await migrator.query<{ account_id: string; brand_id: string; host: string }>(
        `SELECT account_id, brand_id, host FROM identity.hosts WHERE kind = 'app' AND removed_at IS NULL`,
      );
      const hostsOf = new Map<string, string[]>();
      for (const h of hosts.rows) {
        const brand = `${h.account_id} ${h.brand_id}`;
        hostsOf.set(brand, [...(hostsOf.get(brand) ?? []), h.host]);
      }
      const held = await migrator.query<{ account_id: string; brand_id: string; host: string; client_id: string; app_client_id: string }>(
        `SELECT c.account_id, c.brand_id, c.host, c.client_id, c.app_client_id FROM identity.clients c WHERE c.surface = 'app'`,
      );
      const recorded = new Map(held.rows.map((r) => [key(r.account_id, r.host, r.app_client_id), r.client_id]));

      const failures: unknown[] = [];
      const want = new Map<string, { brandId: string; client: AppClient; accountId: string }>();
      for (const r of wanted) {
        if (!isUuid(r.accountId) || !isUuid(r.brandId) || !CLIENT_ID.test(r.clientId) || !SHA256.test(r.secretHash)) continue;
        for (const host of hostsOf.get(`${r.accountId} ${r.brandId}`) ?? []) {
          const client: AppClient = { host, clientId: r.clientId, name: r.name, secretHash: r.secretHash, redirectUris: [...r.redirectUris] };
          want.set(key(r.accountId, host, r.clientId), { accountId: r.accountId, brandId: r.brandId, client });
        }
      }

      for (const [k, { accountId, brandId, client }] of want) {
        const shape = JSON.stringify([client.name, client.secretHash, client.redirectUris]);
        try {
          let carried = recorded.get(k);
          if (carried === undefined || given.get(k) !== shape) {
            const put = await service.put(client);
            carried = put ? put.clientId : client.clientId;
            given.set(k, shape);
          }
          const before = recorded.get(k);
          if (before !== undefined && before !== carried) {
            await migrator.query(`UPDATE identity.clients SET client_id = $4, audience = $4 WHERE account_id = $1::uuid AND host = $2 AND app_client_id = $3 AND surface = 'app'`, [accountId, client.host, client.clientId, carried]);
          }
          if (!recorded.has(k)) {
            await migrator.query(
              `INSERT INTO identity.clients (account_id, brand_id, host, surface, client_id, audience, app_client_id)
               SELECT $1::uuid, $2::uuid, $3, 'app', $5, $5, $4
                WHERE EXISTS (SELECT 1 FROM identity.hosts h WHERE h.account_id = $1::uuid AND h.brand_id = $2::uuid AND h.host = $3 AND h.removed_at IS NULL)
               ON CONFLICT DO NOTHING`,
              [accountId, brandId, client.host, client.clientId, carried],
            );
          }
        } catch (error) {
          given.delete(k);
          failures.push(error);
        }
      }

      for (const r of held.rows) {
        const k = key(r.account_id, r.host, r.app_client_id);
        if (want.has(k)) continue;
        try {
          await migrator.query(`DELETE FROM identity.clients WHERE account_id = $1::uuid AND host = $2 AND app_client_id = $3 AND surface = 'app'`, [r.account_id, r.host, r.app_client_id]);
          await service.remove({ host: r.host, clientId: r.app_client_id });
          given.delete(k);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, `${failures.length} App client(s) could not be brought in step with the sign-in service`);
    },
  };
}
