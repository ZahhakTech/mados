// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import type { BrandHost } from '../hosts.ts';
import { ZitadelError, instanceDomain, instanceHost, type ZitadelClient } from './client.ts';

export const LOCKOUT_AFTER = 5;

export const STAFF_PROJECT = 'staffproject';
export const PORTAL_PROJECT = 'portalproject';

export const CALLBACK_PATH = '/sign-in/callback';
export const CLI_REDIRECT = 'http://127.0.0.1/callback';
export const MCP_CALLBACK_PATH = '/oauth/mcp/callback';

const hex = (text: string, length = 32) => createHash('sha256').update(text).digest('hex').slice(0, length);

export const portalOrgId = (portalId: string): string => `portal${hex(portalId.toLowerCase())}`;
export const applicationId = (host: string, surface: string): string => `${surface}${hex(host, 40)}`;

export type HostClients = NonNullable<BrandHost['clients']>;

export interface SignInHosts {
  add(host: { accountId: string; host: string; kind: 'app' | 'portal' }): Promise<HostClients>;
  remove(host: { accountId: string; host: string }): Promise<void>;
}

export interface Instances extends SignInHosts {
  ensure(accountId: string): Promise<string>;
  staffOrg(accountId: string): Promise<string>;
  portalOrg(accountId: string, portalId: string): Promise<string>;
  mcpClient(accountId: string, host: string, key: string): Promise<string>;
  removeMcpClient(accountId: string, host: string, key: string): Promise<void>;
}

interface ListResult<T> {
  result?: T[];
}

export const OIDC_LIFETIMES = {
  accessTokenLifetime: '3600s',
  idTokenLifetime: '3600s',
  refreshTokenIdleExpiration: `${30 * 24 * 3600}s`,
  refreshTokenExpiration: `${90 * 24 * 3600}s`,
} as const;

export async function idempotent(step: Promise<unknown>): Promise<void> {
  try {
    await step;
  } catch (error) {
    if (!(error instanceof ZitadelError && (error.alreadyExists || error.unchanged))) throw error;
  }
}

const mcpApplicationId = (host: string, key: string) => `mcp${hex(`${host}\n${key}`, 40)}`;
const mcpApplicationName = (host: string, key: string) => `mcp ${host} ${hex(key, 24)}`;

async function gone(step: Promise<unknown>): Promise<void> {
  try {
    await step;
  } catch (error) {
    if (!(error instanceof ZitadelError && (error.notFound || error.status === 400))) throw error;
  }
}

export function zitadelInstances(zitadel: ZitadelClient, options: { lock?: <T>(key: string, fn: () => Promise<T>) => Promise<T> } = {}): Instances {
  const ids = new Map<string, string>();
  const staffOrgs = new Map<string, string>();
  const ready = new Set<string>();
  const lock = options.lock ?? (<T>(_key: string, fn: () => Promise<T>) => fn());

  async function findInstance(accountId: string): Promise<string | null> {
    const found = await zitadel.call<ListResult<{ id: string }>>(null, 'POST', '/system/v1/instances/_search', { queries: [{ domainQuery: { domains: [instanceHost(accountId)] } }] });
    return found.result?.[0]?.id ?? null;
  }

  async function staffOrg(accountId: string): Promise<string> {
    const known = staffOrgs.get(accountId);
    if (known) return known;
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await zitadel.call<{ org: { id: string } }>(instanceHost(accountId), 'GET', '/admin/v1/orgs/default');
        staffOrgs.set(accountId, answer.org.id);
        return answer.org.id;
      } catch (error) {
        if (!(error instanceof ZitadelError && error.notFound) || attempt >= 40) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  async function opaqueOrgDomain(host: string, org: string): Promise<void> {
    const domain = `o${org}.invalid`;
    await idempotent(zitadel.call(host, 'POST', '/management/v1/orgs/me/domains', { domain }, { org }));
    await idempotent(zitadel.call(host, 'POST', `/management/v1/orgs/me/domains/${domain}/_set_primary`, {}, { org }));
    const listed = await zitadel.call<ListResult<{ domainName: string }>>(host, 'POST', '/management/v1/orgs/me/domains/_search', {}, { org });
    for (const other of listed.result ?? []) {
      if (other.domainName !== domain) await gone(zitadel.call(host, 'DELETE', `/management/v1/orgs/me/domains/${encodeURIComponent(other.domainName)}`, undefined, { org }));
    }
  }

  async function configure(accountId: string): Promise<void> {
    const at = instanceHost(accountId);
    const org = await staffOrg(accountId);
    await idempotent(zitadel.call(at, 'PUT', '/admin/v1/policies/domain', { userLoginMustBeDomain: true, validateOrgDomains: false, smtpSenderAddressMatchesInstanceDomain: false }));
    const current = (await zitadel.call<{ policy: Record<string, unknown> }>(at, 'GET', '/admin/v1/policies/login')).policy;
    const keep = [
      'passwordlessType',
      'defaultRedirectUri',
      'passwordCheckLifetime',
      'externalLoginCheckLifetime',
      'mfaInitSkipLifetime',
      'secondFactorCheckLifetime',
      'multiFactorCheckLifetime',
      'allowDomainDiscovery',
      'disableLoginWithEmail',
      'disableLoginWithPhone',
      'forceMfaLocalOnly',
    ];
    await idempotent(zitadel.call(at, 'PUT', '/admin/v1/policies/login', {
      ...Object.fromEntries(keep.filter((k) => k in current).map((k) => [k, current[k]])),
      allowUsernamePassword: true,
      allowExternalIdp: true,
      allowRegister: false,
      forceMfa: false,
      ignoreUnknownUsernames: true,
      hidePasswordReset: true,
    }));
    await idempotent(zitadel.call(at, 'PUT', '/admin/v1/policies/password/lockout', { maxPasswordAttempts: 0, maxOtpAttempts: LOCKOUT_AFTER }));
    await idempotent(zitadel.call(at, 'PUT', '/admin/v1/policies/password/complexity', { minLength: 8, hasUppercase: false, hasLowercase: false, hasNumber: false, hasSymbol: false }));
    await idempotent(zitadel.call(at, 'PUT', '/admin/v1/settings/oidc', OIDC_LIFETIMES));
    await opaqueOrgDomain(at, org);
    for (const [projectId, name] of [
      [STAFF_PROJECT, 'Staff'],
      [PORTAL_PROJECT, 'Client portals'],
    ] as const) {
      await idempotent(zitadel.rpc(at, 'zitadel.project.v2.ProjectService/CreateProject', { organizationId: org, projectId, name, projectRoleAssertion: false, authorizationRequired: false, projectAccessRequired: true }));
    }
  }

  async function ensure(accountId: string): Promise<string> {
    const known = ids.get(accountId);
    if (known && ready.has(accountId)) return known;
    return lock(`zitadel-instance:${accountId}`, async () => {
      let id = ids.get(accountId) ?? (await findInstance(accountId));
      if (id === null) {
        const made = await zitadel.call<{ instanceId: string }>(null, 'POST', '/system/v1/instances/_create', {
          instanceName: accountId,
          firstOrgName: 'Staff',
          customDomain: instanceHost(accountId),
          defaultLanguage: 'en',
          machine: { userName: 'provisioner', name: 'provisioner' },
        });
        id = made.instanceId;
      }
      ids.set(accountId, id);
      if (!ready.has(accountId)) {
        for (let attempt = 0; ; attempt++) {
          try {
            await configure(accountId);
            break;
          } catch (error) {
            const settling = error instanceof ZitadelError && (error.status >= 500 || error.notFound);
            if (!settling || attempt >= 20) throw error;
            await new Promise((resolve) => setTimeout(resolve, 250 * Math.min(attempt + 1, 4)));
          }
        }
        ready.add(accountId);
      }
      return id;
    });
  }

  const portals = new Set<string>();
  async function portalOrg(accountId: string, portalId: string): Promise<string> {
    const org = portalOrgId(portalId);
    if (portals.has(org)) return org;
    await ensure(accountId);
    const at = instanceHost(accountId);
    await idempotent(zitadel.call(at, 'POST', '/v2/organizations', { name: `Portal ${hex(portalId, 12)}`, organizationId: org }));
    await opaqueOrgDomain(at, org);
    await idempotent(zitadel.rpc(at, 'zitadel.project.v2.ProjectService/CreateProjectGrant', { projectId: PORTAL_PROJECT, grantedOrganizationId: org }));
    portals.add(org);
    return org;
  }

  async function client(accountId: string, host: string, surface: 'web' | 'cli' | 'portal', mcp?: string): Promise<{ surface: 'web' | 'cli' | 'portal'; clientId: string; audience: string }> {
    const at = instanceHost(accountId);
    const projectId = surface === 'portal' ? PORTAL_PROJECT : STAFF_PROJECT;
    const id = mcp === undefined ? applicationId(host, surface) : mcpApplicationId(host, mcp);
    const native = surface === 'cli';
    const oidc = {
      redirectUris: mcp !== undefined ? [`https://${host}${MCP_CALLBACK_PATH}`] : native ? [CLI_REDIRECT] : [`https://${host}${CALLBACK_PATH}`],
      postLogoutRedirectUris: native || mcp !== undefined ? [] : [`https://${host}/`],
      responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
      grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE', 'OIDC_GRANT_TYPE_REFRESH_TOKEN', ...(native ? ['OIDC_GRANT_TYPE_DEVICE_CODE'] : [])],
      applicationType: native ? 'OIDC_APP_TYPE_NATIVE' : 'OIDC_APP_TYPE_USER_AGENT',
      authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
      accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
    };
    const name = mcp === undefined ? `${surface} ${host}` : mcpApplicationName(host, mcp);
    const create = async (applicationId: string): Promise<string | null> => {
      try {
        const made = await zitadel.rpc<{ oidcConfiguration?: { clientId?: string } }>(at, 'zitadel.application.v2.ApplicationService/CreateApplication', { projectId, applicationId, name, oidcConfiguration: oidc });
        return made.oidcConfiguration?.clientId ?? null;
      } catch (error) {
        if (error instanceof ZitadelError && error.alreadyExists) return null;
        throw error;
      }
    };
    let clientId = await create(id);
    if (clientId === null) {
      try {
        const found = await zitadel.rpc<{ application?: { oidcConfiguration?: { clientId?: string } } }>(at, 'zitadel.application.v2.ApplicationService/GetApplication', { applicationId: id });
        clientId = found.application?.oidcConfiguration?.clientId ?? null;
      } catch (error) {
        if (!(error instanceof ZitadelError && error.notFound)) throw error;
      }
    }
    if (clientId === null) {
      const listed = await zitadel.call<ListResult<{ name?: string; oidcConfig?: { clientId?: string } }>>(at, 'POST', `/management/v1/projects/${projectId}/apps/_search`, { queries: [{ nameQuery: { name, method: 'TEXT_QUERY_METHOD_EQUALS' } }] }, { org: await staffOrg(accountId) });
      clientId = listed.result?.find((a) => a.name === name)?.oidcConfig?.clientId ?? (await create(`${id}r${randomBytes(6).toString('hex')}`));
    }
    if (clientId === null) throw new Error(`Zitadel gave no client id for the ${surface} client on ${host}`);
    return { surface, clientId, audience: projectId };
  }

  return {
    ensure,
    staffOrg,
    portalOrg,
    async mcpClient(accountId, host, key) {
      await ensure(accountId);
      return (await client(accountId, host, 'web', key)).clientId;
    },
    async removeMcpClient(accountId, host, key) {
      const at = instanceHost(accountId);
      const name = mcpApplicationName(host, key);
      const listed = await zitadel.call<ListResult<{ id: string; name?: string }>>(at, 'POST', `/management/v1/projects/${STAFF_PROJECT}/apps/_search`, { queries: [{ nameQuery: { name, method: 'TEXT_QUERY_METHOD_EQUALS' } }] }, { org: await staffOrg(accountId) });
      const appIds = new Set([mcpApplicationId(host, key), ...(listed.result ?? []).filter((a) => a.name === name).map((a) => a.id)]);
      for (const appId of appIds) await gone(zitadel.rpc(at, 'zitadel.application.v2.ApplicationService/DeleteApplication', { projectId: STAFF_PROJECT, applicationId: appId }));
    },
    async add({ accountId, host, kind }) {
      const id = await ensure(accountId);
      const domain = instanceDomain(host);
      try {
        await zitadel.call(null, 'POST', `/system/v1/instances/${id}/domains`, { domain });
      } catch (error) {
        if (!(error instanceof ZitadelError && error.alreadyExists)) throw error;
        const holder = await zitadel.call<ListResult<{ id: string }>>(null, 'POST', '/system/v1/instances/_search', { queries: [{ domainQuery: { domains: [domain] } }] });
        if (holder.result?.[0]?.id !== id) throw new Error(`${host} already answers for another Account's sign-in`, { cause: error });
      }
      if (kind === 'portal') return [await client(accountId, host, 'portal')];
      return [await client(accountId, host, 'web'), await client(accountId, host, 'cli')];
    },
    async remove({ accountId, host }) {
      const id = ids.get(accountId) ?? (await findInstance(accountId));
      if (id === null) return;
      const at = instanceHost(accountId);
      const org = await staffOrg(accountId);
      for (const surface of ['web', 'cli', 'portal'] as const) {
        const projectId = surface === 'portal' ? PORTAL_PROJECT : STAFF_PROJECT;
        const listed = await zitadel.call<ListResult<{ id: string; name?: string }>>(at, 'POST', `/management/v1/projects/${projectId}/apps/_search`, { queries: [{ nameQuery: { name: `${surface} ${host}`, method: 'TEXT_QUERY_METHOD_EQUALS' } }] }, { org });
        const appIds = new Set([applicationId(host, surface), ...(listed.result ?? []).filter((a) => a.name === `${surface} ${host}`).map((a) => a.id)]);
        for (const appId of appIds) await gone(zitadel.rpc(at, 'zitadel.application.v2.ApplicationService/DeleteApplication', { projectId, applicationId: appId }));
      }
      const assistants = await zitadel.call<ListResult<{ id: string; name?: string }>>(at, 'POST', `/management/v1/projects/${STAFF_PROJECT}/apps/_search`, { queries: [{ nameQuery: { name: `mcp ${host} `, method: 'TEXT_QUERY_METHOD_STARTS_WITH' } }] }, { org });
      for (const app of assistants.result ?? []) {
        if (app.name?.startsWith(`mcp ${host} `)) await gone(zitadel.rpc(at, 'zitadel.application.v2.ApplicationService/DeleteApplication', { projectId: STAFF_PROJECT, applicationId: app.id }));
      }
      await gone(zitadel.call(null, 'DELETE', `/system/v1/instances/${id}/domains/${encodeURIComponent(instanceDomain(host))}`));
    },
  };
}
