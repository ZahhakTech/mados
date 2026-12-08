// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { StaffSeatPrice } from './schemas.ts';
import { createHash } from 'node:crypto';
import type { JsonObject } from '@mados/outbox';
import { ToolError, actingUserOf, type PrincipalKind, type TenantContext, type ToolContext } from '@mados/tools';
import type { ClientBase, QueryResultRow } from 'pg';

export const PRINCIPALS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app'];

export const AGENT_PRINCIPALS: readonly PrincipalKind[] = [...PRINCIPALS, 'live-ai-agent'];

export const RECORD_DATA = {
  snapshots: 'not-applicable',
  sharedItems: 'not-applicable',
  reason: 'Record data, not configuration.',
} as const;

export const CONFIGURATION = { snapshots: 'copy', sharedItems: 'link' } as const;

export const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

export { AGENT_BULK_LIMIT } from '@mados/tools';

export function notFound(): ToolError {
  return new ToolError({ code: 'not_found', message: 'Not found.' });
}

export function forbidden(message: string, next?: string): ToolError {
  return new ToolError({ code: 'forbidden', message, ...(next === undefined ? {} : { next }) });
}

export function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

export { kept } from '@mados/tools';

export function dbOf(context: ToolContext): ClientBase {
  if (!context.db) throw new Error('Records tools run on the database; give the runtime one.');
  return context.db;
}

export interface Place {
  subAccountId: string;
  accountId: string;
}

export function placeOf(tenant: TenantContext): Place {
  if (tenant.subAccountId === null) throw new ToolError({ code: 'invalid_input', message: 'Records live in a Sub-account; choose one.' });
  return { subAccountId: tenant.subAccountId, accountId: tenant.accountId };
}

export async function rows<R extends QueryResultRow>(db: ClientBase, text: string, values: unknown[] = []): Promise<R[]> {
  return (await db.query<R>(text, values)).rows;
}

export async function one<R extends QueryResultRow>(db: ClientBase, text: string, values: unknown[] = []): Promise<R | undefined> {
  return (await db.query<R>(text, values)).rows[0];
}

export async function lockKey(db: ClientBase, ...parts: string[]): Promise<void> {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [parts.join(':')]);
}

export async function lockContactValues(db: ClientBase, place: Place, values: readonly { kind: 'email' | 'phone' | 'handle'; value: string }[]): Promise<void> {
  const keys = [...new Set(values.map((v) => `${v.kind}:${v.value}`))].sort();
  if (keys.length === 0) return;
  if (keys.length > MANY_VALUES) {
    await lockAllContactValues(db, place);
    return;
  }
  await db.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('contact-values:' || $1, 0))`, [place.subAccountId]);
  await db.query(`SELECT count(pg_advisory_xact_lock(hashtextextended('contact-value:' || $1 || ':' || k, 0))) FROM unnest($2::text[]) AS x(k)`, [place.subAccountId, keys]);
}

const MANY_VALUES = 20;

export async function lockAllContactValues(db: ClientBase, place: Place): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('contact-values:' || $1, 0))`, [place.subAccountId]);
}

export async function refreshStatistics(db: ClientBase, tables: readonly string[]): Promise<void> {
  if (tables.length) await db.query('SELECT tenancy.refresh_statistics($1::text[])', [[...tables]]);
}

export function contactDisplayName(c: { firstName?: string | null; lastName?: string | null; email?: string | null; phone?: string | null }): string {
  const name = [c.firstName, c.lastName].filter((p) => typeof p === 'string' && p.trim() !== '').join(' ');
  return name || c.email || c.phone || '';
}

export function actingUser(tenant: TenantContext): string | null {
  return actingUserOf(tenant.principal);
}

export function principalRef(tenant: TenantContext): { kind: string; id: string } {
  return { kind: tenant.principal.kind, id: tenant.principal.id };
}

export function json(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

export const SECRET_MARKER = { $secret: true } as const;

export function rowSnapshot(relation: string, value: JsonObject): JsonObject {
  return { ...value, [RELATION_KEY]: relation };
}

export function tableRelation(table: string): string {
  return table.includes('.') ? table : `public.${table}`;
}

export const RELATION_KEY = '$relation';

export function isSecretMarker(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>)['$secret'] === true;
}

export function withoutSecrets<T extends Record<string, unknown>>(state: T): Partial<T> {
  return Object.fromEntries(Object.entries(state).filter(([, value]) => !isSecretMarker(value))) as Partial<T>;
}

export function changed(
  context: ToolContext,
  recordKind: string,
  recordId: string,
  before: { value: unknown; version: number } | null,
  after: { value: unknown; version: number },
): void {
  context.activity.change({
    recordKind,
    recordId,
    before: before === null ? null : json(before.value),
    after: json(after.value),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function slug(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function derivedId(...parts: string[]): string {
  const hex = createHash('sha256').update(parts.join('\n')).digest('hex');
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function isoOf(value: Date | string | null | undefined, column: string): string {
  if (value === null || value === undefined) throw new Error(`a row without its ${column}`);
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export async function lockRoom(db: ClientBase, subAccountId: string, kind: 'user' | 'contact'): Promise<void> {
  await lockKey(db, 'plan-room', subAccountId, kind);
}

export const PLAN_ROOM_CHECK = 'client-plans.room.check';

export async function planRoom(
  context: ToolContext,
  kind: 'user' | 'contact',
  subAccountId?: string,
): Promise<{ left: number | null; overLimit?: boolean; message: string; seatPrice: { amountMicros: number; currency: string } | null }> {
  const room = await context.tools.call(PLAN_ROOM_CHECK, { kind }, subAccountId === undefined ? undefined : { subAccountId });
  if (!room.ok) {
    if (room.error.code === 'unknown_tool') return { left: null, message: '', seatPrice: null };
    throw new ToolError(room.error);
  }
  const answer = room.data as { left: number | null; overLimit?: boolean; message: string | null; seatPrice: { amountMicros: number; currency: string } | null };
  return { left: answer.left, ...(answer.overLimit ? { overLimit: true } : {}), message: answer.message ?? "The Sub-account's plan has no room for one more.", seatPrice: answer.seatPrice };
}

export const PLAN_SEAT_ADD = 'client-plans.seats.add';

export async function planSeatAdd(context: ToolContext, expectedSeatPrice?: StaffSeatPrice): Promise<number | null> {
  const added = await context.tools.call(PLAN_SEAT_ADD, expectedSeatPrice === undefined ? {} : { expectedSeatPrice });
  if (!added.ok) {
    if (added.error.code === 'not_found' || added.error.code === 'unknown_tool') return null;
    throw new ToolError(added.error);
  }
  return (added.data as { seats: number | null }).seats;
}

export async function requirePlanRoom(context: ToolContext, kind: 'user' | 'contact', path: string): Promise<void> {
  const room = await planRoom(context, kind);
  if (room.left !== null && room.left <= 0) throw invalid(path, room.message);
}

export const ACCOUNT_PLAN_LIMIT = 'billing.limits.check';

export type AccountPlanLimit = 'contacts' | 'active-workflows' | 'sites' | 'calendars' | 'brand-domains' | 'branding' | 'rebilling' | 'own-carrier';

const UPGRADE = 'Upgrade the Plan in Settings › Billing (billing.plans.list, then billing.plan.change).';

export async function accountPlanLimit(context: ToolContext, limit: AccountPlanLimit): Promise<{ limit: number | null; message: string }> {
  const asked = await context.tools.call(ACCOUNT_PLAN_LIMIT, { limit });
  if (!asked.ok) {
    if (asked.error.code === 'unknown_tool') return { limit: null, message: '' };
    throw new ToolError(asked.error);
  }
  const answer = asked.data as { limit: number | null; message: string | null };
  return { limit: answer.limit, message: answer.message ?? "The Account's Plan has no room for one more." };
}

export function accountPlanRefusal(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }], next: UPGRADE });
}

export async function requireAccountPlanRoom(context: ToolContext, limit: AccountPlanLimit, path: string, count: () => Promise<number>): Promise<void> {
  const found = await accountPlanLimit(context, limit);
  if (found.limit === null) return;
  if (found.limit > 0) {
    await lockKey(dbOf(context), 'plan-limit', context.tenant.accountId, context.tenant.subAccountId ?? 'account', limit);
    if ((await count()) < found.limit) return;
  }
  throw accountPlanRefusal(path, found.message);
}

export async function requireAccountPlanFeature(context: ToolContext, feature: 'brand-domains' | 'branding' | 'rebilling' | 'own-carrier', path: string): Promise<void> {
  const found = await accountPlanLimit(context, feature);
  if (found.limit !== null) throw accountPlanRefusal(path, found.message);
}

export async function refuseUndoPastAccountPlan(context: ToolContext, place: { accountId: string; subAccountId: string | null }, limit: AccountPlanLimit, back: number, count: () => Promise<number>): Promise<void> {
  if (back === 0) return;
  const found = await accountPlanLimit(context, limit);
  if (found.limit === null) return;
  await lockKey(dbOf(context), 'plan-limit', place.accountId, place.subAccountId ?? 'account', limit);
  if ((await count()) <= found.limit) return;
  throw accountPlanRefusal('id', `${found.message} Nothing was undone.`);
}
