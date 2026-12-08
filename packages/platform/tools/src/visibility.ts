// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolContext } from './define-tool.ts';
import type { Principal } from './shared-shapes.ts';

export interface RecordVisibility {
  viewerId: string | null;
  onlyAssigned: boolean;
  hiddenFields: readonly string[];
  modulesOff?: readonly string[];
  recordIds?: readonly string[];
  subAccounts?: readonly string[];
}

export interface RecordAssignment {
  id?: string;
  ownerIds: readonly string[];
  followerIds: readonly string[];
}

export const SEES_EVERYTHING: RecordVisibility = Object.freeze({ viewerId: null, onlyAssigned: false, hiddenFields: Object.freeze([]) });

export const SEES_NOTHING: RecordVisibility = Object.freeze({ viewerId: null, onlyAssigned: true, hiddenFields: Object.freeze([]) });

export function seesNothing(visibility: RecordVisibility): boolean {
  return visibility.onlyAssigned && visibility.viewerId === null && (visibility.recordIds?.length ?? 0) === 0;
}

export function isRecordVisible(visibility: RecordVisibility, record: RecordAssignment): boolean {
  if (record.id !== undefined && visibility.recordIds?.includes(record.id) === true) return true;
  if (!visibility.onlyAssigned) return true;
  const viewer = visibility.viewerId;
  if (viewer === null) return false;
  return record.ownerIds.includes(viewer) || record.followerIds.includes(viewer);
}

async function sightByCheck(checkFor: NonNullable<ToolContext['checkFor']>, principal: Principal, tool: string): Promise<RecordVisibility> {
  const decided = await checkFor({ tool, principal, queued: true });
  return decided.outcome === 'allow' ? decided.visibility : SEES_NOTHING;
}

export async function readerAs(context: ToolContext, principal: Principal, tool: string): Promise<ToolContext | null> {
  if (!context.checkFor) return null;
  const checkFor = context.checkFor.bind(context);
  const visibility = context.sightOf ? await context.sightOf(principal, tool) : await sightByCheck(checkFor, principal, tool);
  if (seesNothing(visibility)) return null;
  const here = context.tenant.subAccountId;
  const sightIn = (subAccountId: string): RecordVisibility => (subAccountId === here ? visibility : SEES_NOTHING);
  return {
    ...context,
    tenant: { ...context.tenant, principal },
    visibility,
    visibilityIn: (subAccountId) => Promise.resolve(sightIn(subAccountId)),
    visibilityAcross: (subAccountIds) => Promise.resolve(new Map(subAccountIds.map((id): [string, RecordVisibility] => [id, sightIn(id)]))),
    reaches: (subAccountId) => Promise.resolve(subAccountId === here),
    checkFor: (ask) => checkFor({ ...ask, principal: ask.principal ?? principal }),
    mayDo: async (module, action) => (await checkFor({ tool, permission: { module, action }, principal })).outcome === 'allow',
    mayDoAll: async (rights) => {
      const out: boolean[] = [];
      for (const { module, action } of rights) out.push((await checkFor({ tool, permission: { module, action }, principal })).outcome === 'allow');
      return out;
    },
  };
}
