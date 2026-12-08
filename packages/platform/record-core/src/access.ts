// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { allows, builtInRole, canSeeRecord, isBuiltInRole, visibilityOf, type Role } from '@mados/roles';
import { lacksRight, rightInWords, type RecordVisibility, type RoleAction, type TenantContext, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { resolveKind } from './kinds.ts';
import { actingUser, forbidden, invalid, notFound, one, rows, type Place } from './util.ts';

interface RoleRow {
  built_in: string | null;
  rights: string[] | null;
  only_assigned: boolean | null;
  hidden_fields: string[] | null;
  deleted_at: Date | null;
}

export async function userAccess(
  db: ClientBase,
  place: Place,
  userId: string,
): Promise<{ may: (module: string, action: RoleAction) => boolean; visibility: RecordVisibility } | null> {
  if (!(await userInSubAccount(db, place, userId)).ok) return null;
  const standing = await one<{ live: boolean }>(db, 'SELECT tenancy.sub_account_live($2::uuid, $1::uuid) AS live', [place.subAccountId, place.accountId]);
  if (standing?.live !== true) return null;
  const role = await roleOf(db, place, userId);
  if (role === null) return null;
  const seen = visibilityOf(role, userId);
  return { may: (module, action) => allows(role, module, action), visibility: { viewerId: userId, onlyAssigned: seen.onlyAssigned, hiddenFields: [...seen.hiddenFields] } };
}

export async function roleOf(db: ClientBase, place: Place, userId: string): Promise<Role | null> {
  const row =
    (await one<RoleRow>(
      db,
      `SELECT a.built_in, r.rights, r.only_assigned, r.hidden_fields, r.deleted_at
       FROM sub_account_user_roles a LEFT JOIN roles r ON r.account_id = a.account_id AND r.id = a.role_id
       WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.user_id = $3`,
      [place.subAccountId, place.accountId, userId],
    )) ?? (await accountRoleRow(db, place.accountId, userId));
  return roleFrom(row);
}

async function accountRoleRow(db: ClientBase, accountId: string, userId: string): Promise<RoleRow | undefined> {
  return one<RoleRow>(
    db,
    `SELECT a.built_in, r.rights, r.only_assigned, r.hidden_fields, r.deleted_at
     FROM account_user_roles a LEFT JOIN roles r ON r.account_id = a.account_id AND r.id = a.role_id
     WHERE a.account_id = $1 AND a.user_id = $2`,
    [accountId, userId],
  );
}

export async function accountRoleAllows(db: ClientBase, tenant: TenantContext, module: string, action: RoleAction): Promise<boolean> {
  const userId = actingUser(tenant);
  if (userId === null) return false;
  const role = roleFrom(await accountRoleRow(db, tenant.accountId, userId));
  return role !== null && allows(role, module, action);
}

function roleFrom(row: RoleRow | undefined): Role | null {
  if (!row) return null;
  if (isBuiltInRole(row.built_in)) return builtInRole(row.built_in);
  if (row.rights === null || row.deleted_at !== null) return null;
  const rights: Record<string, RoleAction[]> = {};
  for (const entry of row.rights) {
    const at = entry.lastIndexOf(':');
    (rights[entry.slice(0, at)] ??= []).push(entry.slice(at + 1) as RoleAction);
  }
  return {
    id: null,
    builtIn: null,
    name: '',
    subAccountId: null,
    rights,
    onlyAssigned: row.only_assigned ?? false,
    hiddenFields: row.hidden_fields ?? [],
    version: 1,
    deleted: false,
  };
}

export async function mayDo(context: ToolContext, place: Place, module: string, action: RoleAction): Promise<boolean> {
  if (context.mayDo && place.subAccountId === context.tenant.subAccountId) return context.mayDo(module, action);
  if (context.tenant.principal.kind === 'app' && context.checkFor) return (await context.checkFor({ permission: { module, action }, subAccountId: place.subAccountId })).outcome === 'allow';
  return roleAllows(context.db as ClientBase, place, context.tenant, module, action);
}

export async function mayDoAll(context: ToolContext, place: Place, rights: readonly { module: string; action: RoleAction }[]): Promise<boolean[]> {
  if (context.mayDoAll && place.subAccountId === context.tenant.subAccountId) return context.mayDoAll(rights);
  const out: boolean[] = [];
  for (const { module, action } of rights) out.push(await mayDo(context, place, module, action));
  return out;
}

export async function mayDoIn(context: ToolContext, places: readonly Place[], module: string, action: RoleAction): Promise<Set<string>> {
  const out = new Set<string>();
  const others: Place[] = [];
  for (const place of places) {
    if ((context.mayDo && place.subAccountId === context.tenant.subAccountId) || context.tenant.principal.kind === 'app') {
      if (await mayDo(context, place, module, action)) out.add(place.subAccountId);
    } else others.push(place);
  }
  for (const id of await rolesAllowIn(context.db as ClientBase, others, context.tenant, module, action)) out.add(id);
  return out;
}

export async function rolesAllowIn(db: ClientBase, places: readonly Place[], tenant: TenantContext, module: string, action: RoleAction): Promise<Set<string>> {
  const out = new Set<string>();
  if (places.length === 0) return out;
  if (tenant.principal.kind === 'workflow' || tenant.principal.kind === 'workflow-ai-step') {
    const { role } = await workflowRole(db, tenant.accountId, tenant.principal.id.split('/')[0] ?? '');
    if (role !== null && allows(role, module, action)) for (const place of places) out.add(place.subAccountId);
    return out;
  }
  const userId = actingUser(tenant);
  if (userId === null) return out;
  const byAccount = new Map<string, Place[]>();
  for (const place of places) {
    const list = byAccount.get(place.accountId);
    if (list) list.push(place);
    else byAccount.set(place.accountId, [place]);
  }
  for (const [accountId, list] of byAccount) {
    const own = await rows<RoleRow & { sub_account_id: string }>(
      db,
      `SELECT a.sub_account_id, a.built_in, r.rights, r.only_assigned, r.hidden_fields, r.deleted_at
       FROM sub_account_user_roles a LEFT JOIN roles r ON r.account_id = a.account_id AND r.id = a.role_id
       WHERE a.sub_account_id = ANY ($1::uuid[]) AND a.account_id = $2 AND a.user_id = $3`,
      [list.map((place) => place.subAccountId), accountId, userId],
    );
    const found = new Map(own.map((row) => [row.sub_account_id, roleFrom(row)]));
    const accountRole = found.size < new Set(list.map((place) => place.subAccountId)).size ? roleFrom(await accountRoleRow(db, accountId, userId)) : null;
    for (const place of list) {
      const role = found.has(place.subAccountId) ? (found.get(place.subAccountId) ?? null) : accountRole;
      if (role !== null && allows(role, module, action)) out.add(place.subAccountId);
    }
  }
  return out;
}

export async function roleAllows(db: ClientBase, place: Place, tenant: TenantContext, module: string, action: RoleAction): Promise<boolean> {
  if (tenant.principal.kind === 'workflow' || tenant.principal.kind === 'workflow-ai-step') {
    const { role } = await workflowRole(db, tenant.accountId, tenant.principal.id.split('/')[0] ?? '');
    return role !== null && allows(role, module, action);
  }
  const userId = actingUser(tenant);
  if (userId === null) return false;
  const role = await roleOf(db, place, userId);
  return role !== null && allows(role, module, action);
}

async function workflowRole(db: ClientBase, accountId: string, workflowId: string): Promise<{ role: Role | null; publisherUserId: string | null }> {
  const found = await one<{ publisher_role: { builtIn?: unknown; roleId?: unknown } | null; publisher_user_id: string | null }>(
    db,
    'SELECT publisher_role, publisher_user_id FROM engine.workflow_version WHERE account_id = $1 AND workflow_id = $2 ORDER BY version DESC LIMIT 1',
    [accountId, workflowId],
  );
  const ref = found?.publisher_role;
  const publisherUserId = found?.publisher_user_id ?? null;
  if (!ref) return { role: null, publisherUserId };
  if (isBuiltInRole(ref.builtIn)) return { role: builtInRole(ref.builtIn), publisherUserId };
  if (typeof ref.roleId !== 'string') return { role: null, publisherUserId };
  const row = await one<RoleRow>(db, 'SELECT NULL::text AS built_in, rights, only_assigned, hidden_fields, deleted_at FROM roles WHERE account_id = $1 AND id = $2', [accountId, ref.roleId]);
  return { role: roleFrom(row), publisherUserId };
}

export async function holdsOwnerRole(db: ClientBase, tenant: TenantContext, subAccountId: string | null = null): Promise<boolean> {
  const userId = actingUser(tenant);
  if (userId === null) return false;
  const row =
    subAccountId === null
      ? await one(db, "SELECT 1 FROM account_user_roles WHERE account_id = $1 AND user_id = $2 AND built_in = 'owner'", [tenant.accountId, userId])
      : await one(db, "SELECT 1 FROM sub_account_user_roles WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3 AND built_in = 'owner'", [subAccountId, tenant.accountId, userId]);
  return row !== undefined;
}

export async function requireKindRight(context: ToolContext, place: Place, kind: string, action: RoleAction, ownModule = 'contacts', ownAction: RoleAction = action): Promise<void> {
  const module = (await resolveKind(context.db as ClientBase, place, kind)).module;
  if (module === ownModule && action === ownAction) return;
  if (!(await mayDo(context, place, module, action))) {
    throw forbidden(`Your Role does not allow you to ${rightInWords(module, action)}.`);
  }
}

export async function requireRight(context: ToolContext, place: Place, module: string, action: RoleAction, what: string): Promise<void> {
  const may = context.mayTake && place.subAccountId === context.tenant.subAccountId ? await context.mayTake(module, action) : await mayDo(context, place, module, action);
  if (!may) throw forbidden(lacksRight(module, action, what));
  context.activity.needed({ module, action, subAccountId: place.subAccountId });
}

export async function isAdmin(context: ToolContext, place: Place, module = 'contacts'): Promise<boolean> {
  return mayDo(context, place, module, 'manage-settings');
}

interface UserRow {
  name: string;
  reach: 'all' | 'chosen' | 'none';
  deactivated_at: Date | null;
  reaches: boolean;
}

export async function userInSubAccount(db: ClientBase, place: Place, userId: string): Promise<{ ok: boolean; name: string }> {
  const row = await one<UserRow>(
    db,
    `SELECT u.name, u.reach, u.deactivated_at,
            EXISTS (SELECT 1 FROM user_reach r WHERE r.sub_account_id = $1 AND r.account_id = u.account_id AND r.user_id = u.id) AS reaches
     FROM users u WHERE u.account_id = $2 AND u.id = $3`,
    [place.subAccountId, place.accountId, userId],
  );
  if (!row) return { ok: false, name: 'that User' };
  const ok = row.deactivated_at === null && (row.reach === 'all' || (row.reach === 'chosen' && row.reaches));
  return { ok, name: row.name };
}

export async function usersByEmail(db: ClientBase, place: Place, emails: readonly string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e !== ''))];
  if (wanted.length === 0) return new Map();
  const found = await db.query<{ id: string; email: string }>(
    `SELECT u.id, lower(u.email) AS email FROM users u
      WHERE u.account_id = $2 AND u.deactivated_at IS NULL AND lower(u.email) = ANY ($3::text[])
        AND (u.reach = 'all' OR (u.reach = 'chosen' AND EXISTS (SELECT 1 FROM user_reach r WHERE r.sub_account_id = $1 AND r.account_id = u.account_id AND r.user_id = u.id)))
      ORDER BY u.id`,
    [place.subAccountId, place.accountId, wanted],
  );
  const out = new Map<string, string>();
  for (const row of found.rows) if (!out.has(row.email)) out.set(row.email, row.id);
  return out;
}

export async function requireStaff(db: ClientBase, place: Place, userId: string, path: string): Promise<string> {
  const user = await userInSubAccount(db, place, userId);
  if (!user.ok) throw invalid(path, `${user.name} cannot work in this Sub-account.`);
  return user.name;
}

export async function userSeesRecord(db: ClientBase, place: Place, userId: string, record: { ownerId: string | null; followerIds: readonly string[] }): Promise<boolean> {
  const role = await roleOf(db, place, userId);
  if (role === null) return false;
  if (!role.onlyAssigned) return true;
  return record.ownerId === userId || record.followerIds.includes(userId);
}

export async function workflowSees(db: ClientBase, accountId: string, workflowId: string): Promise<(record: { ownerId: string | null; followerIds: readonly string[] }) => boolean> {
  const { role, publisherUserId } = await workflowRole(db, accountId, workflowId);
  if (role === null) return () => true;
  const visibility = visibilityOf(role, publisherUserId);
  return (record) => canSeeRecord(visibility, { ownerIds: record.ownerId === null ? [] : [record.ownerId], followerIds: record.followerIds });
}

export function ownerOf(tenant: TenantContext): string {
  const userId = actingUser(tenant);
  if (userId === null) throw forbidden('Only a User, or an agent acting for one, keeps smart lists.');
  return userId;
}

export function defaultOwner(context: ToolContext): string | null {
  return context.visibility.onlyAssigned ? context.visibility.viewerId : null;
}

export async function requireOwnBrand(context: ToolContext, brandId: unknown): Promise<void> {
  const subAccountId = context.tenant.subAccountId;
  if (subAccountId === null || typeof brandId !== 'string') return;
  const own = await one<{ brand_id: string }>(context.db as ClientBase, 'SELECT brand_id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1', [subAccountId]);
  if (own?.brand_id !== brandId) throw notFound();
}

export interface CallReach {
  readonly whole: boolean;
  has(subAccountId: string): boolean;
}

export async function callReach(db: ClientBase): Promise<CallReach> {
  const whole = (await one<{ whole: boolean }>(db, 'SELECT tenancy.whole_account() AS whole'))?.whole === true;
  if (whole) return { whole, has: () => true };
  const ids = new Set((await one<{ ids: string[] }>(db, 'SELECT tenancy.sub_account_ids()::text[] AS ids'))?.ids ?? []);
  return { whole, has: (subAccountId) => ids.has(subAccountId) };
}

const reaches = new WeakMap<ToolContext, Promise<CallReach>>();

export function callReachOf(context: ToolContext): Promise<CallReach> {
  let reach = reaches.get(context);
  if (reach === undefined) {
    reach = callReach(context.db as ClientBase);
    reaches.set(context, reach);
  }
  return reach;
}
