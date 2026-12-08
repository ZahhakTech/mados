// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { finishJobItem, jobStep, readJob, startJob, type Job } from '@mados/engine';
import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, dbOf, forbidden, invalid, kept, notFound, one, requireAccountPlanFeature } from '@mados/record-core';
import { rightInWords, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { BulkChange, BulkJob, Id, accountTool, jsonParam, listParam, type BulkChange as Change } from '../shapes.ts';
import { loadClient, logClient, mayDo, same, stateOf, writeClient } from '../store.ts';
import { checkModules, clientsInReach, withSwitches, withTags } from './clients.ts';
import { setRebilling } from './rebilling.ts';

type Item = z.output<typeof BulkJob>['items'][number];

function checkChange(change: Change): void {
  const given = (change.features && Object.keys(change.features).length > 0) || change.addTags?.length || change.removeTags?.length || change.rebilling !== undefined;
  if (!given) throw invalid('change', 'Choose a change to make: module switches, tags to add or remove, or a rebilling setting.');
  if (change.features && Object.keys(change.features).length > 0) checkModules(change.features, 'change.features');
}

const JOB_KIND = 'clients.bulk';
const STEP_TOOL = 'clients.bulk.step';

async function loadJob(db: ClientBase, id: string): Promise<z.output<typeof BulkJob>> {
  const row = await one<{ id: string; status: 'queued' | 'running' | 'finished'; change: Change; items: Item[] }>(
    db,
    'SELECT id, status, change, items FROM client_bulk_jobs WHERE account_id = tenancy.account_id() AND id = $1',
    [id],
  );
  if (!row) throw notFound();
  const job = await readJob(db, id);
  return job ? jobOut(row, job) : { id: row.id, status: row.status, change: row.change, items: row.items };
}

function jobOut(row: { id: string; change: Change; items: Item[] }, job: Job): z.output<typeof BulkJob> {
  const items = row.items.flatMap((named): Item[] => {
    const item = job.items.find((i) => i.subAccountId === named.subAccountId);
    if (!item) return [];
    return [{ subAccountId: named.subAccountId, name: named.name, status: item.status, reason: item.reason }];
  });
  return { id: row.id, status: job.status === 'finished' || job.status === 'stopped' ? 'finished' : 'running', change: row.change, items };
}

function wouldChange(client: Awaited<ReturnType<typeof loadClient>>, change: Change): boolean {
  if (change.rebilling !== undefined) return true;
  let next = stateOf(client);
  if (change.features) next = withSwitches(next, change.features, 'account');
  next = withTags(next, change.addTags ?? [], change.removeTags ?? []);
  return !same(stateOf(client), next);
}

async function changeOne(context: ToolContext, db: ClientBase, id: string, change: Change, progress: { changed: boolean }): Promise<boolean> {
  let changed = false;
  if (change.features || change.addTags || change.removeTags) {
    const before = await loadClient(db, id, { lock: true });
    let next = stateOf(before);
    if (change.features) next = withSwitches(next, change.features, 'account');
    next = withTags(next, change.addTags ?? [], change.removeTags ?? []);
    if (!same(stateOf(before), next)) {
      const version = await writeClient(db, id, next);
      logClient(context, id, { state: stateOf(before), version: before.version }, { state: next, version });
      changed = true;
      progress.changed = true;
    }
  }
  if (change.rebilling) {
    const r = change.rebilling;
    const result = await setRebilling(context, db, { target: { subAccountId: id }, item: r.item, rebill: r.rebill, markupBps: r.markupBps });
    changed ||= result.changed;
  }
  return changed;
}

export function bulkTools(): AnyTool[] {
  const preview = accountTool({
    name: 'clients.bulk.preview',
    title: 'Preview a change to many Sub-accounts',
    description: 'Checks every id and shows the Sub-accounts a bulk change would touch; nothing changes. An id out of reach is named, and nothing starts.',
    input: z.object({ subAccountIds: listParam(Id, 1), change: jsonParam(BulkChange) }),
    output: z.object({ items: z.array(z.object({ subAccountId: Id, name: z.string() })), change: BulkChange }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'edit' },
    examples: [{ subAccountIds: [EXAMPLE_ID], change: { addTags: ['dental'] } }],
    handler: async (input, context) => {
      checkChange(input.change);
      const found = await clientsInReach(dbOf(context), input.subAccountIds);
      return { items: [...new Set(input.subAccountIds)].map((id) => ({ subAccountId: id, name: found.get(id)?.name ?? '' })), change: input.change };
    },
  });

  const start = accountTool({
    name: 'clients.bulk.start',
    title: 'Change many Sub-accounts at once',
    description:
      'Applies one change to every Sub-account named: module switches, tags to add or remove, or a rebilling setting (which needs manage-settings in Rebilling, and a person\'s approval for an agent). Every id is checked first; the job then runs one Sub-account at a time and is read back with clients.bulk.get. A Sub-account moved to the trash before its turn is skipped. One Activity log entry, with a line per Sub-account, undone in one step.',
    input: z.object({ subAccountIds: z.array(Id).min(1), change: BulkChange }),
    output: BulkJob,
    tables: ['client_settings', 'rebilling_settings', 'client_bulk_jobs'],
    actionClass: 'reversible',
    sensitive: { kind: 'keys-permissions-payments', appliesTo: (input) => input.change.rebilling !== undefined },
    permission: { module: 'clients', action: 'edit' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ subAccountIds: [EXAMPLE_ID], change: { addTags: ['dental'] } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      checkChange(input.change);
      if (input.change.rebilling && !(await mayDo(context, db, 'rebilling', 'manage-settings'))) throw forbidden(`Your Role does not allow you to ${rightInWords('rebilling', 'manage-settings')}.`);
      if (input.change.rebilling?.rebill === true) await requireAccountPlanFeature(context, 'rebilling', 'change.rebilling.rebill');
      const ids = [...new Set(input.subAccountIds)];
      const found = await clientsInReach(db, ids);
      const jobId = uuidv7();
      const named: Item[] = ids.map((id) => ({ subAccountId: id, name: found.get(id)?.name ?? '', status: 'pending', reason: null }));
      const record = async (status: 'running' | 'finished', items: Item[]) =>
        db.query('INSERT INTO client_bulk_jobs (account_id, id, status, change, items, created_by) VALUES (tenancy.account_id(), $1, $2, $3, $4, $5)', [
          jobId,
          status,
          JSON.stringify(input.change),
          JSON.stringify(items),
          `${context.tenant.principal.kind}:${context.tenant.principal.id}`,
        ]);
      const due = [];
      for (const id of ids) if (wouldChange(await loadClient(db, id), input.change)) due.push(id);
      if (due.length === 0) {
        const items = named.map((i): Item => ({ ...i, status: 'skipped', reason: 'Already as asked.' }));
        await record('finished', items);
        return kept(context, { id: jobId, status: 'finished' as const, change: input.change, items });
      }
      await record('running', named);
      await startJob(context, { id: jobId, kind: JOB_KIND, startedBy: 'clients.bulk.start', permission: { module: 'clients', action: 'edit' }, stepTool: STEP_TOOL, subAccountIds: ids, data: { change: input.change } });
      context.activity.event({ type: 'clients.bulk.started', schemaVersion: 1, subAccountId: null, data: { jobId, subAccountIds: ids } });
      return { id: jobId, status: 'running' as const, change: input.change, items: named };
    },
  });

  const step = accountTool({
    name: STEP_TOOL,
    title: "Change one Sub-account in a bulk job",
    description: "A bulk job's change in one of its Sub-accounts, run by the job runner as part of clients.bulk.start: done, skipped (already as asked) or failed, with why.",
    input: z.object({ jobId: Id, subAccountId: Id }),
    output: BulkJob.shape.items.element,
    tables: ['client_settings', 'rebilling_settings'],
    actionClass: 'reversible',
    nestedIn: ['clients.bulk.start'],
    permission: { module: 'clients', action: 'edit' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ jobId: EXAMPLE_ID, subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const taken = await jobStep(context, input);
      if (!taken) throw notFound();
      const change = taken.job.data['change'] as Change;
      const name = (await clientsInReach(db, [input.subAccountId]).catch(() => new Map<string, { name: string }>())).get(input.subAccountId)?.name ?? '';
      let item: Item;
      const progress = { changed: false };
      try {
        const changed = await changeOne(context, db, input.subAccountId, change, progress);
        item = { subAccountId: input.subAccountId, name, status: changed ? 'done' : 'skipped', reason: changed ? null : 'Already as asked.' };
      } catch (error) {
        if (!(error instanceof ToolError) || error.body.code === 'approval_required') throw error;
        item = { subAccountId: input.subAccountId, name, status: 'failed', reason: error.body.message };
      }
      await finishJobItem(context, { ...input, status: item.status === 'pending' ? 'failed' : item.status, reason: item.reason });
      return item.status === 'done' || progress.changed ? item : kept(context, item);
    },
  });

  const get = accountTool({
    name: 'clients.bulk.get',
    title: "Read a bulk job's results",
    description: 'A bulk job and what happened to each Sub-account so far: pending, done, skipped (already as asked, or gone to the trash) or failed, with why.',
    input: z.object({ id: Id }),
    output: BulkJob,
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => loadJob(dbOf(context), input.id),
  });

  return [preview, start, step, get];
}
