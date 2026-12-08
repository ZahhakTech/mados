// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantContext } from '@mados/shared';
import type { Pool } from 'pg';
import { MANIFEST_FILE, fileKind, manifestOf, visibleFile, type Files } from './format.ts';

export interface RepositoryShape {
  holds(path: string): boolean;
  bytes(path: string): boolean;
}

export const PROJECT_SHAPE: RepositoryShape = {
  holds: (path) => path === MANIFEST_FILE || (visibleFile(path) && fileKind(path) !== null),
  bytes: (path) => fileKind(path) === 'asset',
};

export interface RepositoryFiles {
  commit: string | null;
  files: Record<string, string>;
}

export interface GitProvider {
  exchange(code: string, repository: string): Promise<{ token: string; repository?: string } | { refused: string } | null>;
  create?(code: string, repository: string): Promise<{ token: string; repository?: string } | { refused: string } | null>;
  read(token: string, repository: string, ref: string, shape: RepositoryShape, known?: Readonly<Record<string, string>>): Promise<RepositoryFiles | { revoked: true }>;
  write(token: string, repository: string, branch: string, files: Readonly<Record<string, string>>, message: string, parent: string | null, shape: RepositoryShape): Promise<{ commit: string } | { moved: true } | { revoked: true }>;
  report?(token: string, repository: string, commit: string, outcome: { state: 'success' | 'failure'; description: string; url: string | null }): Promise<void>;
  revoke?(token: string): Promise<void>;
  approvalUrl?(state: string, redirectUri: string, repository: string): string;
  installUrl?: string;
  signingSecret?: string;
}

export interface GitSignIn {
  redirectUri(network: string): string;
  state(place: { subAccountId: string; startedBy?: string | null }, network: string, origin: string | null, object?: string): string;
  check(state: string, place: { subAccountId: string }, network: string, object?: string): boolean;
  callback(request: Request): Promise<Response>;
}

export const GIT_CALLBACK_PATH = '/sites/git/callback';

export interface GitSetup {
  name: string;
  provider: GitProvider;
}

export function repositoryFiles(files: Files): Record<string, string> {
  return { ...Object.fromEntries(Object.entries(files).filter(([path]) => visibleFile(path))), [MANIFEST_FILE]: manifestOf(files) };
}

const at = (files: Readonly<Record<string, string>>, path: string) => (Object.hasOwn(files, path) ? files[path] : undefined);

export function mergeFiles(base: Readonly<Record<string, string>>, ours: Readonly<Record<string, string>>, theirs: Readonly<Record<string, string>>): { files: Record<string, string>; conflicts: string[] } {
  const merged = new Map<string, string>();
  const conflicts: string[] = [];
  for (const path of new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)])) {
    const b = at(base, path);
    const o = at(ours, path);
    const t = at(theirs, path);
    let pick = t;
    if (o === t || t === b) pick = o;
    else if (o !== b) conflicts.push(path);
    if (pick !== undefined) merged.set(path, pick);
  }
  return { files: Object.fromEntries(merged), conflicts: conflicts.sort() };
}

export const PUSH_DUE = 'sites.git.push-due';

export const connectionRef = (repository: string, branch: string): string => `${repository}@${branch}`;

type RoleRef = { builtIn: 'owner' | 'admin' | 'user' } | { roleId: string };

export interface LinkApp {
  id: string;
  installerRole: RoleRef;
  scopes: Readonly<Record<string, readonly ('view' | 'edit' | 'publish')[]>>;
  sensitiveTools: readonly string[];
  subAccounts: readonly string[];
  expiresAt: Date | null;
  revoked: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LINK_SCOPES = { sites: ['view', 'edit'] } as const;
const PUBLISHING_SCOPES = { sites: ['view', 'edit', 'publish'] } as const;

export function linkApps(migrator: Pool): { find(tenant: TenantContext): Promise<LinkApp | null> } {
  return {
    async find(tenant) {
      if (tenant.principal.kind !== 'app' || !UUID.test(tenant.principal.id) || !UUID.test(tenant.accountId)) return null;
      const { rows } = await migrator.query<{ sub_account_id: string; status: string; publish_on_push: boolean; built_in: string | null; role_id: string | null }>(
        `SELECT l.sub_account_id::text, l.status, l.publish_on_push, r.built_in, r.role_id::text
           FROM sites_git_links l
           LEFT JOIN users u ON u.id = l.linked_by AND u.deactivated_at IS NULL
           LEFT JOIN LATERAL (
             SELECT built_in, role_id FROM (
               SELECT built_in, role_id, 0 AS rank FROM sub_account_user_roles WHERE account_id = l.account_id AND sub_account_id = l.sub_account_id AND user_id = l.linked_by
               UNION ALL
               SELECT built_in, role_id, 1 AS rank FROM account_user_roles WHERE account_id = l.account_id AND user_id = l.linked_by
             ) x WHERE u.id IS NOT NULL ORDER BY rank LIMIT 1
           ) r ON true
          WHERE l.account_id = $1 AND l.app_id = $2`,
        [tenant.accountId, tenant.principal.id],
      );
      const row = rows[0];
      if (!row) return null;
      const role: RoleRef | null =
        row.role_id !== null ? { roleId: row.role_id } : row.built_in === 'owner' || row.built_in === 'admin' || row.built_in === 'user' ? { builtIn: row.built_in } : null;
      return { id: tenant.principal.id, installerRole: role ?? { builtIn: 'user' }, scopes: row.publish_on_push ? PUBLISHING_SCOPES : LINK_SCOPES, sensitiveTools: [], subAccounts: [row.sub_account_id], expiresAt: null, revoked: row.status !== 'linked' || role === null };
    },
  };
}

export function linkStandsOf(migrator: Pool): (place: { accountId: string; subAccountId: string }, appId: string) => Promise<boolean> {
  const apps = linkApps(migrator);
  return async (place, appId) => {
    const app = await apps.find({ accountId: place.accountId, subAccountId: place.subAccountId, principal: { kind: 'app', id: appId }, permissionVersion: 1 });
    return app !== null && !app.revoked;
  };
}
