// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { controlJob, finishJobItem, jobStep } from '@mados/engine';
import { dbOf, invalid, notFound } from '@mados/record-core';
import { kept, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { MODULE, sharedTool } from '../define.ts';
import { PUSH_STEP, askForBulkPush, askForPermissionKinds, itemOut, liveItem, logPreview, placeVersion, previewOut, previewPush, pushOut, requireSavedInReach, runPush } from '../item.ts';
import { Id, Push, PushPreview, PushResult as PushResultOut, SharedItem } from '../schemas.ts';
import { loadCopy, loadItem, loadPush, logItem, logPush, reach, saveItem, savePush, saveVersion, withJob, type PushResult } from '../store.ts';
import { checkDefinition } from './items.ts';

const EXAMPLE_ID = '00000000-0000-4000-8000-000000000000';
const EXAMPLE_DEFINITION = { stages: [{ key: 'new', name: 'New' }, { key: 'negotiation', name: 'Negotiation' }] };

export function pushTools(): AnyTool[] {
  const publish = sharedTool({
    name: 'shared-items.publish',
    calls: 'any',
    nestedAuthority: true,
    title: "Publish a Shared item's next version",
    description:
      "Publishes the next version of a Shared item and pushes it to every copy that follows it, in the Sub-accounts you reach. The preview lists the Sub-accounts to update and those skipped (an overridden copy, in the trash, outside your reach). A copy keeps its ids, so Records that use it stay attached. With preview, changes nothing. Publishing a Role, or to more than 20 Sub-accounts, needs a person's approval when an agent does it.",
    input: z.object({ id: Id, definition: z.unknown(), stageSize: z.number().int().min(1).optional(), preview: z.boolean().optional() }),
    output: z.object({ item: SharedItem, preview: PushPreview, push: Push.nullable() }),
    tables: ['shared_items', 'shared_item_versions', 'shared_item_copies', 'shared_item_pushes'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, definition: EXAMPLE_DEFINITION }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await liveItem(context, input.id, true);
      const definition = checkDefinition(before, input.definition);
      const preview = await previewPush(context, before);
      if (input.preview) {
        logPreview(context, 'shared-items.publish.previewed', before, { version: before.version + 1 });
        return { item: await itemOut(context, before), preview: previewOut(preview), push: null };
      }
      askForPermissionKinds(context, before.kind, 'Publishing a Role');
      askForBulkPush(context, before, preview.targets.map((c) => c.subAccountId));
      const version = before.version + 1;
      await saveVersion(db, before.id, version, definition);
      const item = await saveItem(db, { ...before, version });
      logItem(context, before, item);
      const push = await runPush(context, item, version, preview, input.stageSize, 'shared-items.publish', true);
      return { item: await itemOut(context, item), preview: previewOut(preview), push: await pushOut(context, push) };
    },
  });

  const push = sharedTool({
    name: 'shared-items.push',
    calls: 'any',
    nestedAuthority: true,
    title: 'Push a Shared item version',
    description:
      "Pushes a version of a Shared item (the latest unless named) to its following copies, or to the Sub-accounts named, as one staged job. Overridden copies, Sub-accounts in the trash and those outside your reach are skipped and listed with why; a copy waiting for a binding fails with that reason and stays on its version.",
    input: z.object({ id: Id, version: z.number().int().optional(), subAccountIds: z.array(Id).optional(), stageSize: z.number().int().min(1).optional() }),
    output: z.object({ preview: PushPreview, push: Push }),
    tables: ['shared_item_copies', 'shared_item_pushes'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const item = await liveItem(context, input.id, true);
      const version = input.version ?? item.version;
      if (version < 1 || version > item.version) throw invalid('version', `${item.name} has no version ${version}; its latest is ${item.version}.`);
      await requireSavedInReach(context, item, 'push it');
      askForPermissionKinds(context, item.kind, 'Pushing a Role');
      const preview = await previewPush(context, item, input.subAccountIds ? new Set(input.subAccountIds) : undefined);
      askForBulkPush(context, item, preview.targets.map((c) => c.subAccountId));
      const done = await runPush(context, item, version, preview, input.stageSize, 'shared-items.push');
      return { preview: previewOut(preview), push: await pushOut(context, done) };
    },
  });

  const get = sharedTool({
    name: 'shared-items.pushes.get',
    title: "Read a push's progress",
    description: 'A push of a Shared item: its version, status, stage size, the result for each Sub-account you reach, and its Activity log entry.',
    input: z.object({ id: Id }),
    output: Push,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = await loadPush(dbOf(context), input.id);
      if (!found) throw notFound();
      return pushOut(context, found);
    },
  });

  const pause = sharedTool({
    name: 'shared-items.pushes.pause',
    title: 'Pause or resume a push',
    description: 'Pauses a running push before its next Sub-account (one it is placing now waits for the resume), or resumes a paused one with resume. A finished or rolled-back push cannot be paused.',
    input: z.object({ id: Id, resume: z.boolean().optional() }),
    output: Push,
    tables: ['shared_item_pushes'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await loadPush(db, input.id, true);
      if (!row) throw notFound();
      const before = await withJob(db, row);
      if (before.status === 'finished' || before.status === 'rolled-back') throw invalid('id', `This push is ${before.status === 'finished' ? 'finished' : 'rolled back'}, so it cannot be paused.`);
      const status = input.resume ? 'running' : 'paused';
      if (before.status === status) return kept(context, await pushOut(context, row));
      const moved = await controlJob(context, row.id, input.resume ? 'resume' : 'pause');
      if (!moved) throw notFound();
      if (moved.became === 'finished' || moved.became === 'stopped') throw invalid('id', 'This push is finished, so it cannot be paused.');
      const after = await savePush(db, { ...row, status });
      logPush(context, { ...row, status: before.status }, after);
      return pushOut(context, after);
    },
  });

  const step = sharedTool({
    name: PUSH_STEP,
    calls: 'any',
    nestedAuthority: true,
    nestedIn: ['shared-items.publish', 'shared-items.push'],
    title: "Push a version to one Sub-account's copy",
    description: "A push's step in one Sub-account, run by the job runner as part of the publish or push that started it: the copy takes the push's version, or is skipped (it no longer follows, or has the version already) or failed with why.",
    input: z.object({ jobId: Id, subAccountId: Id }),
    output: PushResultOut,
    tables: ['shared_item_copies'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ jobId: EXAMPLE_ID, subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const push = (await jobStep(context, input)) ? await loadPush(db, input.jobId) : null;
      if (!push) throw notFound();
      const item = await loadItem(db, push.itemId);
      const copy = await loadCopy(db, input.subAccountId, push.itemId, true);
      let out: { status: 'done' | 'failed' | 'skipped'; reason: string | null };
      if (!item) out = { status: 'failed', reason: 'The Shared item was deleted.' };
      else if (!copy || copy.state !== 'following') out = { status: 'skipped', reason: 'its copy no longer follows updates' };
      else if (copy.version === push.version) out = { status: 'skipped', reason: `already on version ${push.version}` };
      else {
        const placed = await placeVersion(context, item, copy, push.version);
        out = 'copy' in placed ? { status: 'done', reason: null } : { status: 'failed', reason: placed.error.message };
      }
      await finishJobItem(context, { ...input, status: out.status, reason: out.reason });
      const answer = { subAccountId: input.subAccountId, status: out.status === 'done' ? ('updated' as const) : out.status, reason: out.reason };
      return out.status === 'done' ? answer : kept(context, answer);
    },
  });

  const rollback = sharedTool({
    name: 'shared-items.pushes.rollback',
    calls: 'any',
    nestedAuthority: true,
    title: 'Roll back a push',
    description:
      'Rolls back a push: every Sub-account it updated that you reach goes back to the version it had before, in one logged step. A copy changed since (overridden, or pushed again) is left as it is. Copies outside your reach, or in a Sub-account in the trash, stay as they are and the push stays open to roll back, so someone who reaches them (or the same person, once it is restored) can finish it; it reads as rolled back once no copy it updated is left.',
    input: z.object({ id: Id }),
    output: Push,
    tables: ['shared_item_copies', 'shared_item_pushes'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await loadPush(db, input.id, true);
      if (!row) throw notFound();
      if (row.status === 'rolled-back') return kept(context, await pushOut(context, row));
      if (row.results.some((r) => r.status === 'pending')) await controlJob(context, row.id, 'stop');
      const before = await withJob(db, row);
      const item = await liveItem(context, before.itemId, true);
      const inReach = await reach(db);
      const results: PushResult[] = [];
      let handled = 0;
      for (const r of before.results) {
        if (r.status !== 'updated' || r.fromVersion === null || !inReach.has(r.subAccountId)) {
          results.push(r);
          continue;
        }
        handled += 1;
        const copy = await loadCopy(db, r.subAccountId, item.id, true);
        if (!copy || copy.state !== 'following' || copy.version !== before.version) {
          results.push({ ...r, status: 'skipped', reason: 'the copy changed since the push, so it was left as it is' });
          continue;
        }
        const placed = await placeVersion(context, item, copy, r.fromVersion);
        results.push('copy' in placed ? { ...r, status: 'rolled-back', reason: null } : { ...r, reason: placed.error.message });
      }
      const left = results.some((r) => r.status === 'updated');
      if (left && handled === 0) throw invalid('id', 'No copy this push updated is in your reach, so there is nothing for you to roll back.');
      const status = left ? before.status : 'rolled-back';
      const after = await savePush(db, { ...before, status, results });
      logPush(context, row, after);
      return pushOut(context, after);
    },
  });

  return [publish, push, get, pause, step, rollback];
}
