// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import { actingUser, dbOf, invalid, mayDo, mayDoIn, notFound, one, rows, userInSubAccount, type FilePut, type Place } from '@mados/record-core';
import { isTimeZone } from '@mados/shared/local-time';
import { ToolError, type RecordVisibility, type RoleAction, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { Reader } from './engine.ts';
import type { Registry } from './registry.ts';
import type { Rollups } from './rollups.ts';

export interface Deps {
  db: TenantDatabase;
  registry: Registry;
  files: FilePut;
  now: () => number;
  rollups?: Pick<Rollups, 'want'>;
}

export const MODULE = 'reporting';

export const ZONE_READ = 'settings.get';

export async function zoneHere(context: ToolContext, given: string | undefined): Promise<string | undefined> {
  if (given !== undefined || context.tenant.subAccountId === null) return given;
  const read = await context.tools.call(ZONE_READ, { key: 'general.time-zone' });
  const value = read.ok ? (read.data as { value?: unknown }).value : undefined;
  return typeof value === 'string' && isTimeZone(value) ? value : undefined;
}

export function seenWith(context: ToolContext, visibility: RecordVisibility, as?: { userId: string; db: ClientBase; may: (module: string, action: RoleAction) => boolean }): ToolContext {
  const own: PropertyDescriptorMap = { visibility: { value: visibility, enumerable: true } };
  if (as !== undefined) {
    own['db'] = { value: as.db, enumerable: true };
    own['tenant'] = { value: { ...context.tenant, principal: { kind: 'user', id: as.userId } }, enumerable: true };
    own['mayDo'] = { value: (module: string, action: RoleAction) => Promise.resolve(as.may(module, action)), enumerable: true };
  }
  return Object.create(context, own) as ToolContext;
}

export function readerOf(context: ToolContext, deps: Deps, paths?: Reader['paths']): Reader {
  return {
    db: dbOf(context),
    visibility: context.visibility,
    seenWith: (visibility) => seenWith(context, visibility),
    visibilityIn: (place) => context.visibilityIn(place.subAccountId),
    ...(context.visibilityAcross ? { visibilityAcross: (places: readonly Place[]) => context.visibilityAcross?.(places.map((place) => place.subAccountId)) ?? Promise.resolve(new Map()) } : {}),
    registry: deps.registry,
    now: deps.now(),
    lookup: (tool, input, place) => context.tools.call(tool, input, place ? { subAccountId: place.subAccountId } : undefined),
    mayView: (module, place) => mayDo(context, place, module, 'view'),
    mayViewIn: (module, places) => mayDoIn(context, places, module, 'view'),
    ...(deps.rollups ? { rollups: deps.rollups } : {}),
    ...(context.tenant.principal.kind === 'member' ? { onlyContact: context.tenant.principal.id } : {}),
    ...(paths ? { paths } : {}),
  };
}

export function hereOf(context: ToolContext): Place | null {
  const { subAccountId, accountId } = context.tenant;
  return subAccountId === null ? null : { subAccountId, accountId };
}

export async function placesOf(context: ToolContext, clientIds: readonly string[] | undefined): Promise<Place[]> {
  const db = dbOf(context);
  const { accountId, subAccountId } = context.tenant;
  if (clientIds && clientIds.length === 0) throw invalid('clientIds', 'Choose at least one Sub-account to run it for, or leave the choice out for all of them.');
  if (clientIds && clientIds.length) {
    const ids = [...new Set(clientIds)];
    const found = await rows<{ id: string }>(db, 'SELECT id FROM sub_accounts WHERE account_id = $1 AND id = ANY ($2::uuid[])', [accountId, ids]);
    if (found.length !== ids.length) throw notFound();
    return ids.map((id) => ({ subAccountId: id, accountId }));
  }
  if (subAccountId !== null) return [{ subAccountId, accountId }];
  const all = await rows<{ id: string }>(db, 'SELECT id FROM sub_accounts WHERE account_id = $1 ORDER BY created_at, id', [accountId]);
  return all.map((r) => ({ subAccountId: r.id, accountId }));
}

export function scheduleSubject(reportName: string): string {
  return `Your report: ${reportName}`;
}

export function me(context: ToolContext): string | null {
  return actingUser(context.tenant);
}

export async function isReportingAdmin(context: ToolContext, place: Place): Promise<boolean> {
  return mayDo(context, place, MODULE, 'manage-settings');
}

export async function roleIdOf(db: ClientBase, place: Place, userId: string): Promise<string | null> {
  const sub = await one<{ role_id: string | null }>(db, 'SELECT role_id FROM sub_account_user_roles WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3', [
    place.subAccountId,
    place.accountId,
    userId,
  ]);
  if (sub) return sub.role_id;
  const account = await one<{ role_id: string | null }>(db, 'SELECT role_id FROM account_user_roles WHERE account_id = $1 AND user_id = $2', [place.accountId, userId]);
  return account?.role_id ?? null;
}

export async function userName(db: ClientBase, accountId: string, userId: string): Promise<string> {
  return (await one<{ name: string }>(db, 'SELECT name FROM users WHERE account_id = $1 AND id = $2', [accountId, userId]))?.name ?? '';
}

export async function subAccountName(db: ClientBase, place: Place): Promise<string> {
  return (await one<{ name: string }>(db, 'SELECT name FROM sub_accounts WHERE account_id = $1 AND id = $2', [place.accountId, place.subAccountId]))?.name ?? '';
}

export async function reaches(db: ClientBase, place: Place, userId: string): Promise<boolean> {
  return (await userInSubAccount(db, place, userId)).ok;
}

export function requireSubAccount(context: ToolContext): Place {
  const here = hereOf(context);
  if (!here) throw new ToolError({ code: 'invalid_input', message: 'Choose a Sub-account: this works in one Sub-account.' });
  return here;
}
