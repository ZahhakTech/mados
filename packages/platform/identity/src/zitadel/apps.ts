// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { AppClient, AppClientService } from '../provider.ts';
import { ZitadelError, instanceHost, type ZitadelClient } from './client.ts';
import { STAFF_PROJECT, type Instances } from './instances.ts';

export interface AppClientSecrets {
  keep(place: { accountId: string; host: string }, secret: string): Promise<string>;
  read(place: { accountId: string; host: string }, secretId: string): Promise<string | null>;
}

export interface AppClientLink {
  accountId: string;
  host: string;
  appClientId: string;
  serviceClientId: string;
  serviceSecretId: string;
  secretSha256: string;
  redirectUris: readonly string[];
}

const nameOf = (client: AppClient) => `app ${client.clientId} ${client.host}`.slice(0, 200);
const appIdOf = (host: string, clientId: string) => `app${createHash('sha256').update(`${host}\n${clientId}`).digest('hex').slice(0, 40)}`;

interface LinkRow {
  account_id: string;
  host: string;
  app_client_id: string;
  service_app_id: string;
  service_client_id: string;
  service_secret_id: string;
  secret_sha256: string;
  redirect_uris: string[];
}

const linkOf = (row: LinkRow): AppClientLink => ({
  accountId: row.account_id,
  host: row.host,
  appClientId: row.app_client_id,
  serviceClientId: row.service_client_id,
  serviceSecretId: row.service_secret_id,
  secretSha256: row.secret_sha256,
  redirectUris: row.redirect_uris,
});

export interface ZitadelAppClients extends AppClientService {
  link(host: string, appClientId: string): Promise<AppClientLink | null>;
  standsIn(host: string, clientId: string): Promise<boolean>;
  secretOf(link: AppClientLink): Promise<string | null>;
}

export function zitadelAppClients(options: { zitadel: ZitadelClient; instances: Instances; pool: Pool; secrets: AppClientSecrets }): ZitadelAppClients {
  const { zitadel, instances, pool, secrets } = options;

  async function brandOf(host: string): Promise<{ accountId: string; brandId: string } | null> {
    const { rows } = await pool.query<{ account_id: string; brand_id: string; kind: string }>('SELECT account_id, brand_id, kind FROM identity.host_brand($1)', [host]);
    const found = rows[0];
    return found && found.kind === 'app' ? { accountId: found.account_id, brandId: found.brand_id } : null;
  }

  async function existing(host: string, clientId: string): Promise<LinkRow | null> {
    const { rows } = await pool.query<LinkRow>('SELECT * FROM identity.app_client_links WHERE host = $1 AND app_client_id = $2', [host, clientId]);
    return rows[0] ?? null;
  }

  const oidcOf = (client: AppClient) => ({
    redirectUris: [...client.redirectUris],
    responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
    grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE', 'OIDC_GRANT_TYPE_REFRESH_TOKEN'],
    applicationType: 'OIDC_APP_TYPE_WEB',
    authMethodType: 'OIDC_AUTH_METHOD_TYPE_BASIC',
    accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
    developmentMode: client.redirectUris.some((uri) => !uri.startsWith('https://')),
  });

  return {
    async put(client) {
      const place = await brandOf(client.host);
      if (place === null) throw new Error(`${client.host} is no active app host`);
      await instances.ensure(place.accountId);
      const at = instanceHost(place.accountId);
      const known = await existing(client.host, client.clientId);
      if (known) {
        await zitadel.rpc(at, 'zitadel.application.v2.ApplicationService/UpdateApplication', { projectId: STAFF_PROJECT, applicationId: known.service_app_id, oidcConfiguration: oidcOf(client) });
        await pool.query('UPDATE identity.app_client_links SET secret_sha256 = $3, redirect_uris = $4 WHERE host = $1 AND app_client_id = $2', [client.host, client.clientId, client.secretHash, [...client.redirectUris]]);
        return { clientId: known.service_client_id };
      }
      let appId = appIdOf(client.host, client.clientId);
      let made: { clientId: string; secret: string } | null = null;
      try {
        const answer = await zitadel.rpc<{ oidcConfiguration?: { clientId?: string; clientSecret?: string } }>(at, 'zitadel.application.v2.ApplicationService/CreateApplication', {
          projectId: STAFF_PROJECT,
          applicationId: appId,
          name: nameOf(client),
          oidcConfiguration: oidcOf(client),
        });
        const config = answer.oidcConfiguration;
        if (config?.clientId && config.clientSecret) made = { clientId: config.clientId, secret: config.clientSecret };
      } catch (error) {
        if (!(error instanceof ZitadelError && error.alreadyExists)) throw error;
      }
      if (made === null) {
        try {
          const found = await zitadel.rpc<{ application?: { oidcConfiguration?: { clientId?: string } } }>(at, 'zitadel.application.v2.ApplicationService/GetApplication', { applicationId: appId });
          const clientId = found.application?.oidcConfiguration?.clientId;
          if (clientId) {
            const fresh = await zitadel.rpc<{ clientSecret?: string }>(at, 'zitadel.application.v2.ApplicationService/GenerateClientSecret', { projectId: STAFF_PROJECT, applicationId: appId });
            if (fresh.clientSecret) made = { clientId, secret: fresh.clientSecret };
          }
        } catch (error) {
          if (!(error instanceof ZitadelError && error.notFound)) throw error;
        }
      }
      if (made === null) {
        appId = `${appId}r${randomBytes(4).toString('hex')}`;
        const answer = await zitadel.rpc<{ oidcConfiguration?: { clientId?: string; clientSecret?: string } }>(at, 'zitadel.application.v2.ApplicationService/CreateApplication', {
          projectId: STAFF_PROJECT,
          applicationId: appId,
          name: nameOf(client),
          oidcConfiguration: oidcOf(client),
        });
        const config = answer.oidcConfiguration;
        if (!config?.clientId || !config.clientSecret) throw new Error(`Zitadel gave no client for the App ${client.clientId} on ${client.host}`);
        made = { clientId: config.clientId, secret: config.clientSecret };
      }
      const secretId = await secrets.keep({ accountId: place.accountId, host: client.host }, made.secret);
      await pool.query(
        `INSERT INTO identity.app_client_links (account_id, brand_id, host, app_client_id, service_app_id, service_client_id, service_secret_id, secret_sha256, redirect_uris)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (account_id, host, app_client_id) DO UPDATE SET service_app_id = EXCLUDED.service_app_id, service_client_id = EXCLUDED.service_client_id,
           service_secret_id = EXCLUDED.service_secret_id, secret_sha256 = EXCLUDED.secret_sha256, redirect_uris = EXCLUDED.redirect_uris`,
        [place.accountId, place.brandId, client.host, client.clientId, appId, made.clientId, secretId, client.secretHash, [...client.redirectUris]],
      );
      return { clientId: made.clientId };
    },

    async remove({ host, clientId }) {
      const known = await existing(host, clientId);
      if (!known) return;
      await pool.query('DELETE FROM identity.app_client_links WHERE host = $1 AND app_client_id = $2', [host, clientId]);
      try {
        await zitadel.rpc(instanceHost(known.account_id), 'zitadel.application.v2.ApplicationService/DeleteApplication', { projectId: STAFF_PROJECT, applicationId: known.service_app_id });
      } catch (error) {
        if (!(error instanceof ZitadelError && (error.notFound || error.status === 400))) throw error;
      }
    },

    async link(host, appClientId) {
      const row = await existing(host, appClientId);
      return row ? linkOf(row) : null;
    },

    async standsIn(host, clientId) {
      const { rows } = await pool.query<{ ok: boolean }>('SELECT EXISTS (SELECT 1 FROM identity.app_client_links WHERE host = $1 AND service_client_id = $2) AS ok', [host, clientId]);
      return rows[0]?.ok === true;
    },

    secretOf(link) {
      return secrets.read({ accountId: link.accountId, host: link.host }, link.serviceSecretId);
    },
  };
}
