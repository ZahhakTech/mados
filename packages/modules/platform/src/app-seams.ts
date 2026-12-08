// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Credential, CredentialEnded, CredentialLookup } from '@mados/identity';
import type { AppInstall, OperatorAccess, Rights, RoleRef, Source } from '@mados/roles';
import type { TenantContext } from '@mados/shared';
import { ROLE_ACTIONS, type AnyTool, type RoleAction } from '@mados/tools';
import type { Pool } from 'pg';
import { staffRealm } from './sign-in.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface KeyData {
  kind: 'master' | 'scoped';
  subAccountIds: string[] | null;
  rights: Record<string, RoleAction[]> | null;
  sensitive: string[];
  secretHash: string;
  previousSecretHash: string | null;
  previousValidUntil: string | null;
  expiresAt: string | null;
  createdBy: string;
  approvedBy?: string;
  cappedByRoleId?: string | null;
  status: 'active' | 'revoked' | 'stopped';
  approvedIn?: string;
  heldSince?: string;
}

interface AppData {
  approvedIn?: string;
  subAccountIds: string[] | null;
  installedBy: string;
  approvedBy?: string;
  cappedByRoleId: string | null;
  scopes: string[];
  status: 'active' | 'needs-approval' | 'uninstalled';
  credentialHash: string;
}

type Row = { id: string; kind: 'key'; data: KeyData } | { id: string; kind: 'app'; data: AppData };

interface OperatorData {
  operatorId: string;
  subAccountIds: string[];
  scope: 'read' | 'read-write';
  status: 'waiting' | 'approved' | 'declined' | 'revoked';
  expiresAt: string;
}

export interface AppSeams {
  credentials: CredentialLookup;
  apps: Source<AppInstall>;
  operators: Source<OperatorAccess> & { installOwn(accountId: string): Promise<boolean> };
}

export function createAppSeams(options: { migrator: Pool; catalog: () => readonly AnyTool[]; now?: () => number }): AppSeams {
  const { migrator } = options;
  const now = options.now ?? Date.now;
  const expired = (at: string | null): boolean => at !== null && Date.parse(at) <= now();

  async function cappingRole(accountId: string, subAccountId: string | null, roleId: string | null | undefined, approver: string): Promise<RoleRef | null> {
    if (roleId) return { roleId };
    if (!UUID.test(approver)) return null;
    const { rows } = await migrator.query<{ built_in: string | null }>(
      `SELECT built_in FROM sub_account_user_roles WHERE account_id = $1 AND sub_account_id = $2 AND user_id = $3
       UNION ALL
       SELECT built_in FROM account_user_roles WHERE account_id = $1 AND user_id = $3
       LIMIT 1`,
      [accountId, subAccountId, approver],
    );
    const builtIn = rows[0]?.built_in;
    return builtIn === 'owner' || builtIn === 'admin' || builtIn === 'user' ? { builtIn } : null;
  }

  async function placeRole(accountId: string, subAccountId: string | null, roleId: string | null | undefined, approver: string): Promise<RoleRef | null> {
    if (!roleId || subAccountId === null || !UUID.test(approver)) return null;
    const { rows } = await migrator.query<{ built_in: string | null; role_id: string | null }>(
      'SELECT built_in, role_id FROM sub_account_user_roles WHERE account_id = $1 AND sub_account_id = $2 AND user_id = $3',
      [accountId, subAccountId, approver],
    );
    const here = rows[0];
    if (!here) return null;
    if (here.role_id !== null) return { roleId: here.role_id };
    return here.built_in === 'owner' || here.built_in === 'admin' || here.built_in === 'user' ? { builtIn: here.built_in } : null;
  }

  async function versionOf(accountId: string, roleId: string | null | undefined): Promise<number | null> {
    if (!roleId) return 1;
    const { rows } = await migrator.query<{ version: string }>('SELECT version FROM roles WHERE account_id = $1 AND id = $2 AND deleted_at IS NULL', [accountId, roleId]);
    return rows[0] ? Number(rows[0].version) : null;
  }

  function sensitiveTools(kinds: readonly string[]): string[] {
    return options.catalog().filter((tool) => tool.sensitive !== false && kinds.includes(tool.sensitive.kind)).map((tool) => tool.name);
  }

  function everyRight(): Rights {
    return Object.fromEntries(options.catalog().map((tool) => [tool.permission.module, ROLE_ACTIONS]));
  }

  function fromScopes(scopes: readonly string[]): { rights: Rights; sensitive: string[] } {
    const rights: Record<string, RoleAction[]> = {};
    const sensitive: string[] = [];
    for (const scope of scopes) {
      const [module = '', action = ''] = scope.split('.');
      if (module === 'sensitive') sensitive.push(action);
      else (rights[module] ??= []).push(action as RoleAction);
    }
    return { rights, sensitive };
  }

  return {
    credentials: {
      async find({ accountId, secretHash }): Promise<Credential | CredentialEnded | null> {
        if (!/^[0-9a-f]{64}$/.test(secretHash)) return null;
        const { rows } = await migrator.query<Row>(
          `SELECT id, kind, data FROM platform_objects
           WHERE account_id = $1 AND kind IN ('key', 'app') AND deleted_at IS NULL
             AND (data->>'secretHash' = $2 OR data->>'credentialHash' = $2
                  OR (data->>'previousSecretHash' = $2 AND (data->>'previousValidUntil')::timestamptz > now()))`,
          [accountId, secretHash],
        );
        const row = rows[0];
        if (!row || rows.length > 1) return null;
        if (row.kind === 'key') {
          if (row.data.status === 'revoked') return { ended: 'revoked' };
          if (row.data.status === 'active' && expired(row.data.expiresAt)) return { ended: 'expired' };
          if (row.data.status !== 'active' || row.data.heldSince !== undefined) return null;
        } else if (row.data.status === 'uninstalled') {
          return null;
        }
        const permissionVersion = await versionOf(accountId, row.data.cappedByRoleId);
        return { appId: row.id, subAccountIds: row.data.subAccountIds, permissionVersion: permissionVersion ?? 1 };
      },
      async findClient({ accountId, brandId, clientId, subAccountId }): Promise<Credential | null> {
        const { rows } = await migrator.query<{ id: string; data: AppData }>(
          `SELECT a.id, a.data FROM platform_objects a
             JOIN platform_objects d ON d.kind = 'developer-app' AND d.deleted_at IS NULL AND d.data->>'clientId' = $2
              AND d.id::text = a.data->>'developerAppId'
              AND d.account_id = CASE WHEN a.data->>'kind' = 'marketplace' AND jsonb_typeof(a.data->'developerAccountId') = 'string'
                                      THEN (a.data->>'developerAccountId')::uuid ELSE a.account_id END
            WHERE a.account_id = $1 AND a.kind = 'app' AND a.deleted_at IS NULL AND a.data->>'status' IS DISTINCT FROM 'uninstalled'
            ORDER BY a.id`,
          [accountId, clientId],
        );
        if (rows.length === 0) return null;
        const brandSubs = new Set(
          (await migrator.query<{ id: string }>('SELECT id FROM sub_accounts WHERE account_id = $1 AND brand_id = $2 AND deleted_at IS NULL', [accountId, brandId])).rows.map((r) => r.id),
        );
        const here = rows.filter((r) => r.data.subAccountIds === null || r.data.subAccountIds.some((id) => brandSubs.has(id)));
        const whole = here.find((r) => r.data.subAccountIds === null);
        const only = here.length === 1 ? here[0] : undefined;
        const chosen =
          subAccountId === null
            ? (only ?? whole)
            : (here.find((r) => r.data.subAccountIds?.includes(subAccountId) === true) ?? whole ?? only);
        if (!chosen) return null;
        const permissionVersion = await versionOf(accountId, chosen.data.cappedByRoleId);
        return { appId: chosen.id, subAccountIds: chosen.data.subAccountIds, permissionVersion: permissionVersion ?? 1 };
      },
    },
    operators: {
      installOwn: (accountId: string) => staffRealm(migrator, accountId),
      async find(tenant: TenantContext): Promise<OperatorAccess | null> {
        const { rows } = await migrator.query<{ data: OperatorData }>(
          `SELECT data FROM platform_objects
            WHERE account_id = $1 AND kind = 'operator-access' AND deleted_at IS NULL
              AND data->>'operatorId' = $2 AND data->>'status' IN ('approved', 'revoked')
            ORDER BY updated_at DESC, id DESC`,
          [tenant.accountId, tenant.principal.id],
        );
        const view = (data: OperatorData): OperatorAccess => ({
          subAccountIds: data.subAccountIds,
          mode: data.scope === 'read-write' ? 'change' : 'read',
          expiresAt: new Date(data.expiresAt),
          revoked: data.status === 'revoked',
          permissionVersion: 1,
        });
        const all = tenant.subAccountId === null ? (await migrator.query<{ id: string }>('SELECT id FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL', [tenant.accountId])).rows.map((r) => r.id) : [];
        const whole = (data: OperatorData) => all.length > 0 && all.every((id) => data.subAccountIds.includes(id));
        const reaches = (data: OperatorData) => (tenant.subAccountId === null ? whole(data) : data.subAccountIds.includes(tenant.subAccountId));
        const live = rows.find((r) => r.data.status === 'approved' && reaches(r.data) && !expired(r.data.expiresAt));
        const chosen = live ?? rows.find((r) => reaches(r.data)) ?? rows[0];
        return chosen ? { ...view(chosen.data), coversAccount: whole(chosen.data) } : null;
      },
    },
    apps: {
      async find(tenant: TenantContext): Promise<AppInstall | null> {
        const movedAway = (approvedIn: string | undefined) => approvedIn !== undefined && approvedIn !== tenant.accountId;
        if (!UUID.test(tenant.principal.id)) return null;
        const { rows } = await migrator.query<Row>(
          `SELECT id, kind, data FROM platform_objects WHERE account_id = $1 AND id = $2 AND kind IN ('key', 'app') AND deleted_at IS NULL`,
          [tenant.accountId, tenant.principal.id],
        );
        const row = rows[0];
        if (!row) return null;
        if (row.kind === 'key') {
          const { data } = row;
          const installerRole = await cappingRole(tenant.accountId, tenant.subAccountId, data.cappedByRoleId, data.approvedBy ?? data.createdBy);
          if (!installerRole) return null;
          const here = await placeRole(tenant.accountId, tenant.subAccountId, data.cappedByRoleId, data.approvedBy ?? data.createdBy);
          const rights: Rights = data.kind === 'master' ? everyRight() : (data.rights ?? {});
          return {
            id: row.id,
            installerRole,
            ...(here === null ? {} : { placeRole: here }),
            scopes: rights,
            sensitiveTools: sensitiveTools(data.sensitive),
            sensitiveKinds: data.sensitive,
            subAccounts: data.subAccountIds ?? 'all',
            expiresAt: data.expiresAt === null ? null : new Date(data.expiresAt),
            revoked: data.status !== 'active' || data.heldSince !== undefined || movedAway(data.approvedIn),
          };
        }
        const { data } = row;
        const installerRole = await cappingRole(tenant.accountId, tenant.subAccountId, data.cappedByRoleId, data.approvedBy ?? data.installedBy);
        if (!installerRole) return null;
        const here = await placeRole(tenant.accountId, tenant.subAccountId, data.cappedByRoleId, data.approvedBy ?? data.installedBy);
        const { rights, sensitive } = fromScopes(data.scopes);
        return {
          id: row.id,
          installerRole,
          ...(here === null ? {} : { placeRole: here }),
          scopes: rights,
          sensitiveTools: sensitiveTools(sensitive),
          sensitiveKinds: sensitive,
          subAccounts: data.subAccountIds ?? 'all',
          expiresAt: null,
          revoked: data.status !== 'active' || movedAway(data.approvedIn),
        };
      },
    },
  };
}
