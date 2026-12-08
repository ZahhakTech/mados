// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantTransaction } from '@mados/db';
import { withOtherForms, type TenantContext } from '@mados/shared';
import type { Role } from './rights.ts';
import { actingUserId, roleOfUser } from './store.ts';

export interface Visibility {
  viewerId: string | null;
  onlyAssigned: boolean;
  hiddenFields: ReadonlySet<string>;
}

export interface Assignment {
  ownerIds: readonly string[];
  followerIds: readonly string[];
}

export function visibilityOf(role: Role, viewerId: string | null): Visibility {
  return { viewerId, onlyAssigned: role.onlyAssigned, hiddenFields: new Set(role.hiddenFields) };
}

export async function visibilityFor(tx: TenantTransaction, ctx: TenantContext): Promise<Visibility | null> {
  const userId = actingUserId(ctx);
  if (userId === null) return null;
  const role = await roleOfUser(tx, ctx.subAccountId, userId);
  return role ? visibilityOf(role, userId) : null;
}

export function canSeeRecord(visibility: Visibility, record: Assignment): boolean {
  if (!visibility.onlyAssigned) return true;
  const viewer = visibility.viewerId;
  if (viewer === null) return false;
  return record.ownerIds.includes(viewer) || record.followerIds.includes(viewer);
}

export function withoutHiddenFields<T extends Readonly<Record<string, unknown>>>(visibility: Visibility, fields: T): Partial<T> {
  const hidden = withOtherForms(visibility.hiddenFields);
  const out: Partial<T> = {};
  for (const key of Object.keys(fields) as (keyof T & string)[]) {
    if (!hidden.has(key)) out[key] = fields[key];
  }
  return out;
}
