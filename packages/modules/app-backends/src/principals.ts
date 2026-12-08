// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AppInstall, MemberAccess, RoleRef, Source } from '@mados/roles';
import type { TenantContext } from '@mados/shared';
import type { Pool } from 'pg';
import { SESSION_TOOLS } from './tools/users.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;

export interface AppUserSession {
  memberId: string;
  permissionVersion: number;
  subAccountId: string;
  tools: readonly string[];
  object: string;
  expiresAt: number;
}

export interface AppUserSessions {
  find(query: { accountId: string; brandId: string; secretHash: string }): Promise<AppUserSession | null>;
}

export interface AppBackendPrincipals {
  sessions: AppUserSessions;
  members: Source<MemberAccess>;
  apps: Source<AppInstall>;
}

export function appBackendPrincipals(migrator: Pool, now: () => number): AppBackendPrincipals {
  return {
    sessions: {
      async find({ accountId, brandId, secretHash }) {
        if (!HASH.test(secretHash) || !UUID.test(accountId) || !UUID.test(brandId)) return null;
        const { rows } = await migrator.query<{ user_id: string; permission_version: string; sub_account_id: string; project_id: string; expires_at: Date }>(
          `SELECT s.user_id, u.permission_version::text AS permission_version, s.sub_account_id, s.project_id, s.expires_at
             FROM app_backend_sessions s
             JOIN app_backend_users u ON u.sub_account_id = s.sub_account_id AND u.account_id = s.account_id AND u.id = s.user_id AND u.status = 'active'
             JOIN sub_accounts a ON a.id = s.sub_account_id AND a.account_id = s.account_id AND a.brand_id = $2 AND a.deleted_at IS NULL
             JOIN sites_projects p ON p.sub_account_id = s.sub_account_id AND p.account_id = s.account_id AND p.id = s.project_id
              AND p.live IS NOT NULL AND p.deleted_at IS NULL AND p.purged_at IS NULL
            WHERE s.account_id = $1 AND s.session_sha256 = $3 AND s.ended_at IS NULL AND s.expires_at > $4`,
          [accountId, brandId, secretHash, new Date(now())],
        );
        const row = rows[0];
        if (!row) return null;
        return { memberId: row.user_id, permissionVersion: Number(row.permission_version), subAccountId: row.sub_account_id, tools: SESSION_TOOLS, object: row.project_id, expiresAt: row.expires_at.getTime() };
      },
    },
    members: {
      async find(tenant: TenantContext): Promise<MemberAccess | null> {
        if (!UUID.test(tenant.principal.id)) return null;
        const { rows } = await migrator.query<{ sub_account_id: string; status: string; permission_version: string }>(
          'SELECT sub_account_id, status, permission_version::text AS permission_version FROM app_backend_users WHERE account_id = $1 AND id = $2',
          [tenant.accountId, tenant.principal.id],
        );
        const row = rows[0];
        if (!row) return null;
        return { subAccountId: row.sub_account_id, active: row.status === 'active', permissionVersion: Number(row.permission_version) };
      },
    },
    apps: {
      async find(tenant: TenantContext): Promise<AppInstall | null> {
        if (!UUID.test(tenant.principal.id)) return null;
        const { rows } = await migrator.query<{ app_id: string; sub_account_id: string; app_role: RoleRef | null; trashed: boolean }>(
          `SELECT b.app_id, b.sub_account_id, b.app_role,
                  (p.deleted_at IS NOT NULL OR p.purged_at IS NOT NULL) AS trashed
             FROM app_backends b JOIN sites_projects p ON p.sub_account_id = b.sub_account_id AND p.account_id = b.account_id AND p.id = b.project_id
            WHERE b.account_id = $1 AND b.app_id = $2`,
          [tenant.accountId, tenant.principal.id],
        );
        const row = rows[0];
        if (!row?.app_role) return null;
        return {
          id: row.app_id,
          installerRole: row.app_role,
          scopes: { sites: ['view', 'create'] },
          sensitiveTools: [],
          subAccounts: [row.sub_account_id],
          expiresAt: null,
          revoked: row.trashed,
        };
      },
    },
  };
}
