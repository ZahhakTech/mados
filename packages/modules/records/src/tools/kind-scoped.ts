// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { AGENT_PRINCIPALS, Id, jsonParam, dbOf, findRecords, followOnRecords, FollowersOut, notFound, OwnerOut, placeOf, recordTool, AGENT_BULK_LIMIT, EXAMPLE_ID } from '@mados/record-core';
import { queryBoolean, ToolError, type AnyTool, type RoleAction, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { BulkAction, BulkJob, BulkResult, Selection } from '../schemas.ts';
import { destructive, KindBulkInput } from './bulk.ts';
import { KIND_TOOL_NAMES, UNDO_TOOLS } from './kind-names.ts';
import { Followers, OwnerInput } from './people.ts';
import { RecordTags, RecordTagsOut } from './tags.ts';

export interface KindScope {
  kind: string;
  module: string;
  prefix: string;
  words: { one: string; many: string };
}

async function run<T>(context: ToolContext, name: string, input: unknown): Promise<T> {
  const result = await context.tools.call(name, input);
  if (!result.ok) throw new ToolError(result.error);
  return result.data as T;
}

async function ofKind(context: ToolContext, scope: KindScope, recordId: string): Promise<void> {
  const record = (await findRecords(dbOf(context), placeOf(context.tenant), [recordId])).get(recordId);
  if (!record || record.kind !== scope.kind) throw notFound();
}

export function kindScopedTools(scope: KindScope): AnyTool[] {
  const { prefix, module, words } = scope;
  const right = (action: RoleAction) => ({ module, action });

  const bulk = recordTool({
    name: `${prefix}.bulk.start`,
    title: `Change many ${words.many} at once`,
    description: `Use this to tag, untag, set one field on or delete many ${words.many} (chosen by id, matching a filter, or a smart list) in a background job, as records.bulk.start does for this kind alone. Follow it with ${prefix}.bulk.get; undo a change through its Activity log entry.`,
    input: KindBulkInput,
    output: BulkJob,
    tables: ['bulk_jobs', 'bulk_job_items', 'asked_selections'],
    actionClass: 'compensatable',
    permission: right('edit'),
    includes: ['records.bulk.start'],
    sensitive: { kind: 'bulk-delete', appliesTo: (input) => destructive(input.action) && 'ids' in input.selection && input.selection.ids.length > AGENT_BULK_LIMIT, agentsAtRunTime: true },
    examples: [{ selection: { filter: { field: 'status', op: 'is', value: 'open' } }, action: { type: 'tags.add', tags: ['hot'] } }],
    handler: (input, context) => run(context, 'records.bulk.start', { ...input, kind: scope.kind }),
  });
  KIND_TOOL_NAMES.add(bulk.name);

  const preview = recordTool({
    name: `${prefix}.bulk.preview`,
    title: `Count ${words.many} a bulk change would touch`,
    description: `How many ${words.many} a bulk change would touch (chosen, matching a filter, or a smart list), as records.bulk.preview answers for this kind alone.`,
    input: z.object({ selection: jsonParam(Selection), action: jsonParam(BulkAction).optional(), withIds: queryBoolean().optional() }),
    output: z.object({ count: z.number().int(), recordIds: z.array(z.uuid()).optional() }),
    tables: [],
    actionClass: 'read',
    permission: right('view'),
    includes: ['records.bulk.preview'],
    examples: [{ selection: { filter: { field: 'status', op: 'is', value: 'open' } } }],
    handler: (input, context) => run(context, 'records.bulk.preview', { ...input, kind: scope.kind }),
  });

  const get = recordTool({
    name: `${prefix}.bulk.get`,
    title: `Read a bulk change of ${words.many}`,
    description: `A bulk job on ${words.many}: its status and counts, and with results each one's outcome. A job on another kind answers not found.`,
    input: z.object({ id: Id, results: queryBoolean().optional() }),
    output: BulkJob.extend({ results: z.array(BulkResult).optional() }),
    tables: [],
    actionClass: 'read',
    permission: right('view'),
    includes: ['records.bulk.get'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const job = await run<z.infer<typeof BulkJob>>(context, 'records.bulk.get', input);
      if (job.kind !== scope.kind) throw notFound();
      return job;
    },
  });

  const cancel = recordTool({
    name: `${prefix}.bulk.cancel`,
    title: `Cancel a bulk change of ${words.many}`,
    description: `Stops a bulk job on ${words.many} between batches, or a scheduled one before it starts, as records.bulk.cancel does. ${words.many} already changed keep the change; the rest are listed as not started.`,
    input: z.object({ id: Id }),
    output: BulkJob,
    tables: ['bulk_jobs'],
    actionClass: 'compensatable',
    permission: right('edit'),
    includes: ['records.bulk.get', 'records.bulk.cancel'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const job = await run<z.infer<typeof BulkJob>>(context, 'records.bulk.get', { id: input.id });
      if (job.kind !== scope.kind) throw notFound();
      return run(context, 'records.bulk.cancel', input);
    },
  });

  const undo = recordTool({
    name: `${prefix}.undo`,
    title: `Undo a change to ${words.many}`,
    description: `Undoes one Activity log entry that changed ${words.many} as a new entry, as activity-log.undo does. Use it to undo a change made with an ${prefix}.* tool.`,
    input: z.object({ entryId: Id }),
    output: z.object({ entryId: Id, undoOf: Id, conflicts: z.array(z.object({ recordId: Id, reason: z.string() })) }),
    tables: ['activity_log', 'record_state', 'record_tags', 'record_followers', 'tags', 'field_definitions', 'smart_lists', 'record_notes', 'record_files', 'record_links'],
    actionClass: 'reversible',
    undo: { tool: `${prefix}.undo` },
    permission: right('edit'),
    includes: ['activity-log.undo'],
    examples: [{ entryId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const lines = await db.query<{ record_id: string; shared: boolean }>(
        `SELECT record_id, bool_and(coalesce(before->>'sharedState', '') = 'true' AND coalesce(after->>'sharedState', '') = 'true'
                   AND (before - 'ownerId' - 'followerIds') = (after - 'ownerId' - 'followerIds')) AS shared
         FROM activity_log_lines WHERE account_id = $1 AND sub_account_id = $2 AND entry_id = $3 GROUP BY record_id`,
        [place.accountId, place.subAccountId, input.entryId],
      );
      const found = [...(await findRecords(db, place, lines.rows.map((r) => r.record_id))).values()];
      const mine = found.filter((r) => r.kind === scope.kind).map((r) => r.id);
      if (mine.length === 0) throw notFound();
      const others = found.filter((r) => r.kind !== scope.kind);
      if (others.length) {
        const along = await followOnRecords(db, place, scope.kind, mine);
        const shared = new Set(lines.rows.filter((r) => r.shared).map((r) => r.record_id));
        if (others.some((r) => !along.has(r.id) || !shared.has(r.id))) throw notFound();
      }
      return run(context, 'activity-log.undo', input);
    },
  });

  UNDO_TOOLS.add(undo.name);

  const tags = (verb: 'add' | 'remove') =>
    recordTool({
      name: `${prefix}.tags.${verb}`,
      title: verb === 'add' ? `Tag ${words.one}` : `Untag ${words.one}`,
      principals: AGENT_PRINCIPALS,
      description: verb === 'add' ? `Use this to add tags to ${words.one}; a new tag name joins the Sub-account's tags.` : `Use this to take tags off ${words.one}.`,
      input: RecordTags,
      output: RecordTagsOut,
      tables: verb === 'add' ? ['record_tags', 'record_state', 'tags'] : ['record_tags', 'record_state'],
      actionClass: 'reversible',
      permission: right('edit'),
      includes: [`records.tags.${verb}`],
      examples: [{ recordId: EXAMPLE_ID, tags: ['hot'] }],
      handler: async (input, context) => {
        await ofKind(context, scope, input.recordId);
        return run(context, `records.tags.${verb}`, input);
      },
    });

  const owner = recordTool({
    name: `${prefix}.owner.set`,
    title: `Set the owner of ${words.one}`,
    description: `Use this to make a staff User (id from users_list) the owner of ${words.one}, or to clear the owner with ownerId null.`,
    input: OwnerInput,
    output: OwnerOut,
    tables: ['record_state', 'record_followers'],
    actionClass: 'reversible',
    permission: right('edit'),
    includes: ['records.owner.set'],
    examples: [{ recordId: EXAMPLE_ID, ownerId: EXAMPLE_ID }],
    handler: async (input, context) => {
      await ofKind(context, scope, input.recordId);
      return run(context, 'records.owner.set', input);
    },
  });

  const followers = (verb: 'add' | 'remove') =>
    recordTool({
      name: `${prefix}.followers.${verb}`,
      title: verb === 'add' ? `Add followers to ${words.one}` : `Remove followers from ${words.one}`,
      description: verb === 'add' ? `Adds staff Users who work in the Sub-account as followers of ${words.one}.` : `Removes followers from ${words.one}.`,
      input: Followers,
      output: FollowersOut,
      tables: ['record_followers', 'record_state'],
      actionClass: 'reversible',
      permission: right('edit'),
      includes: [`records.followers.${verb}`],
      examples: [{ recordId: EXAMPLE_ID, userIds: [EXAMPLE_ID] }],
      handler: async (input, context) => {
        await ofKind(context, scope, input.recordId);
        return run(context, `records.followers.${verb}`, input);
      },
    });

  return [bulk, preview, get, cancel, undo, tags('add'), tags('remove'), owner, followers('add'), followers('remove')];
}
