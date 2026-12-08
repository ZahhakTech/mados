// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool, ToolContext } from '@mados/tools';
import * as z from 'zod';
import { dbOf, EXAMPLE_ID, FollowersOut, lockOwnerChange, OwnerOut, placeOf, recordLines, RecordId, recordTool, requireKindRight, requireStaff, saveStates, stateOf, kept, UserId, visibleRecord } from '@mados/record-core';
import type { Records } from '../types.ts';

function notify(context: ToolContext, type: string, record: { id: string; kind: string }, userIds: readonly string[]): void {
  for (const userId of userIds) {
    context.activity.event({ type, schemaVersion: 1, recordKind: record.kind, recordId: record.id, data: { userId, recordId: record.id, kind: record.kind } });
  }
}

export const OwnerInput = z.object({ recordId: RecordId, ownerId: UserId.nullable() });
export const Followers = z.object({ recordId: RecordId, userIds: z.array(UserId).min(1) });

export function peopleTools(records: Records): AnyTool[] {
  const owner = recordTool({
    name: 'records.owner.set',
    title: "Set a Record's owner",
    askedAs: ['make the owner', 'assign an owner', 'change the owner', 'assign a contact to', 'owner of a contact'],
    description: 'Use this to make a staff User (id from users_list) the owner of a Contact or other Record, or to clear the owner with ownerId null. The new owner gets a Notification. For an Opportunity, use opportunities.owner.set.',
    input: OwnerInput,
    output: OwnerOut,
    tables: ['record_state', 'record_followers'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ recordId: EXAMPLE_ID, ownerId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await lockOwnerChange(db, place, [input.recordId]);
      const record = await visibleRecord(context, place, input.recordId, { lock: true });
      await requireKindRight(context, place, record.kind, 'edit');
      if (input.ownerId !== null) await requireStaff(db, place, input.ownerId, 'ownerId');
      if (record.ownerId === input.ownerId) return kept(context, { recordId: record.id, ownerId: input.ownerId });
      const lines = await saveStates(db, place, [{ record, next: { ...stateOf(record), ownerId: input.ownerId } }], (kind) => records.defs(db, place, kind));
      recordLines(context, lines);
      if (input.ownerId !== null) notify(context, 'records.owner.assigned', record, [input.ownerId]);
      return { recordId: record.id, ownerId: input.ownerId };
    },
  });

  const followers = (name: 'records.followers.add' | 'records.followers.remove') =>
    recordTool({
      name,
      title: name.endsWith('add') ? 'Add followers' : 'Remove followers',
      description: name.endsWith('add')
        ? 'Adds staff Users who can work in the Sub-account as followers of a Record. Followers get the Notifications they chose for it. For an Opportunity, use opportunities.followers.add.'
        : 'Removes followers from a Record. For an Opportunity, use opportunities.followers.remove.',
      input: Followers,
      output: FollowersOut,
      tables: ['record_followers', 'record_state'],
      actionClass: 'reversible',
      permission: { module: 'contacts', action: 'edit' },
      examples: [{ recordId: EXAMPLE_ID, userIds: [EXAMPLE_ID] }],
      handler: async (input, context) => {
        const db = dbOf(context);
        const place = placeOf(context.tenant);
        const record = await visibleRecord(context, place, input.recordId, { lock: true });
        await requireKindRight(context, place, record.kind, 'edit');
        const adding = name.endsWith('add');
        if (adding) for (const [i, userId] of input.userIds.entries()) await requireStaff(db, place, userId, `userIds.${i}`);
        const next = stateOf(record);
        next.followerIds = adding ? [...new Set([...next.followerIds, ...input.userIds])].sort() : next.followerIds.filter((id) => !input.userIds.includes(id));
        const lines = await saveStates(db, place, [{ record, next }], (kind) => records.defs(db, place, kind));
        if (lines.length === 0) return kept(context, { recordId: record.id, followerIds: next.followerIds });
        recordLines(context, lines);
        if (adding) notify(context, 'records.follower.added', record, input.userIds.filter((id) => !record.followerIds.includes(id)));
        return { recordId: record.id, followerIds: next.followerIds };
      },
    });

  return [owner, followers('records.followers.add'), followers('records.followers.remove')];
}
