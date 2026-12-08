// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import type { TenantTransaction } from '@mados/db';
import { allows, builtInRole, findRole, roleOfUser, type BuiltInRole, type Role } from '@mados/roles';
import { rightInWords, ToolError, actingUserOf, defineTool, type PrincipalKind, type RoleAction, type TenantContext, type ToolContext, type ToolDefinition } from '@mados/tools';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { ClientBase, PoolClient, QueryResultRow } from 'pg';
import * as z from 'zod';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const UNDO_TOOL = 'activity-log.undo';

export const STAFF: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app'];
export const PEOPLE: readonly PrincipalKind[] = ['user'];

export const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Access, trust and account data, not setup.' } as const;
export const SETUP = { snapshots: 'copy', sharedItems: 'link' } as const;

export const Id = z.uuid();
export const Scope = z.string().regex(/^[a-z][a-z0-9-]{0,62}\.[a-z-]+$/);
export const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
export const Instant = BoundedOffsetInstant;

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'undo' | 'copy';

export function platformTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const undo =
    definition.undo ??
    (definition.actionClass === 'reversible'
      ? { tool: UNDO_TOOL }
      : definition.actionClass === 'read'
        ? { none: 'Reads change nothing.' }
        : definition.actionClass === 'irreversible'
          ? { none: 'It acts at once and cannot be taken back.' }
          : { none: 'Correct it with a new action.' });
  return defineTool({
    scope: 'either',
    caps: {},
    spends: false,
    principals: STAFF,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: NOT_COPIED,
    ...definition,
    undo,
  });
}

export function dbOf(context: ToolContext): ClientBase {
  if (!context.db) throw new Error('The platform tools run on the database; give the runtime one.');
  return context.db;
}

const wrapped = new WeakMap<ClientBase, TenantTransaction>();

export function txOf(context: ToolContext): TenantTransaction {
  const db = dbOf(context);
  let tx = wrapped.get(db);
  if (!tx) {
    tx = drizzle(db as PoolClient) as unknown as TenantTransaction;
    wrapped.set(db, tx);
  }
  return tx;
}

export function notFound(): ToolError {
  return new ToolError({ code: 'not_found', message: 'Not found.' });
}

export function forbidden(message: string): ToolError {
  return new ToolError({ code: 'forbidden', message });
}

export function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

export async function rows<R extends QueryResultRow>(db: ClientBase, text: string, values: unknown[] = []): Promise<R[]> {
  return (await db.query<R>(text, values)).rows;
}

export async function one<R extends QueryResultRow>(db: ClientBase, text: string, values: unknown[] = []): Promise<R | undefined> {
  return (await db.query<R>(text, values)).rows[0];
}

export async function requestHost(context: ToolContext): Promise<string | null> {
  const row = await one<{ host: string | null }>(dbOf(context), `SELECT current_setting('mados.request_host', true) AS host`);
  return row?.host === undefined || row.host === null || row.host === '' ? null : row.host;
}

export function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function actingUser(tenant: TenantContext): string | null {
  return actingUserOf(tenant.principal);
}

export function requireUser(tenant: TenantContext): string {
  const id = actingUser(tenant);
  if (id === null) throw forbidden('Only a User, or an agent acting for one, does this.');
  return id;
}

export async function roleHere(context: ToolContext, userId: string | null = actingUser(context.tenant)): Promise<Role | null> {
  if (userId === null) {
    const { rows } = await dbOf(context).query<{ built_in: BuiltInRole | null; role_id: string | null }>('SELECT built_in, role_id::text AS role_id FROM tenancy.caller_role()');
    const held = rows[0];
    if (!held) return null;
    return held.built_in !== null ? builtInRole(held.built_in) : held.role_id !== null ? findRole(txOf(context), { roleId: held.role_id }) : null;
  }
  return roleOfUser(txOf(context), context.tenant.subAccountId, userId);
}

export async function may(context: ToolContext, module: string, action: RoleAction): Promise<boolean> {
  const role = await roleHere(context);
  return role !== null && allows(role, module, action);
}

export async function requireRight(context: ToolContext, module: string, action: RoleAction, message?: string): Promise<void> {
  if (!(await may(context, module, action))) throw forbidden(message ?? `Your Role does not allow you to ${rightInWords(module, action)}.`);
}

export async function requireOwner(context: ToolContext): Promise<Role> {
  const role = await roleHere(context);
  if (role?.builtIn !== 'owner') throw forbidden('Only an Owner may do this.');
  return role;
}

export function secret(prefix: string, bytes = 32): string {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`;
}

export const PASSWORD_RESET = 'password-reset';

export const INVITATION_LINK = 'invitation';

export async function dbNow(context: ToolContext): Promise<number> {
  const row = await one<{ ms: string }>(dbOf(context), 'SELECT (extract(epoch FROM now()) * 1000)::bigint::text AS ms');
  return Number(row?.ms ?? Number.NaN);
}

export function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function derivedId(...parts: string[]): string {
  const hex = createHash('sha256').update(parts.join('\n')).digest('hex');
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

export function omit<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}
