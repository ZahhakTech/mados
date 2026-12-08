// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { callerIn, isMissingTool, isSwitchedOff, setupKind } from '@mados/copying';
import { dbOf, invalid, notFound } from '@mados/record-core';
import { controlJob } from '@mados/engine';
import { kept, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { EXAMPLE_ID, MODULE, PRINCIPALS, snapshotTool } from '../define.ts';
import { BindingKind, Clash, Id, Job, Replace, Skip, SnapshotItemKind, SourceKinds } from '../schemas.ts';
import { JOB_STEP, askForSensitiveItems, byId, checkSkip, jobOut, liveSnap, placeHere, refusalOf, replaceKey, runJob, runJobStep, skipped, sourceKinds, sourceOf, updatePlan, versionOf, type SkipChoice, type Source } from '../snapshot.ts';
import { JOB_KIND, appliedOf, findJobs, loadApplied, loadJob, loadVersion, logRow, saveJob } from '../store.ts';
import { requireOrigin, requireReach } from './reach.ts';

const SourceInput = { id: Id.optional(), starterId: z.string().optional(), version: z.number().int().optional() };
const ReadSourceInput = { ...SourceInput, version: z.coerce.number().int().optional() };

const unique = (ids: readonly string[]) => [...new Set(ids)];

function targets(context: Parameters<AnyTool['handler']>[1], named: readonly string[] | undefined): string[] {
  const own = context.tenant.subAccountId;
  const ids = named ?? (own === null ? [] : [own]);
  if (ids.length === 0) throw invalid('subAccountIds', 'Name the Sub-accounts to apply it to.');
  return unique(ids);
}
const Targets = z.array(Id).min(1).optional().describe('The Sub-accounts to apply it to; from inside a Sub-account, that one when none are named.');
const replaceSet = (replace: z.output<typeof Replace>) => new Set((replace ?? []).map((r) => replaceKey(r.subAccountId, r.kind, r.name)));

type Kind = z.input<typeof SnapshotItemKind>;

export function applyTools(): AnyTool[] {
  const preview = snapshotTool({
    name: 'snapshots.apply.preview',
    scope: 'either',
    calls: 'any',
    title: 'Preview applying a Snapshot',
    description:
      "What applying a Snapshot version (the latest unless named), or one of our starters, to each Sub-account would add, which of its items the Sub-account already has under the same name (kept unless replaced), and the bindings to choose there. kinds lists every item of the version by kind (skip takes their sourceIds); with skip, the items left out are neither added nor clashes, and a skip that leaves out what a kept item uses is refused as the apply would refuse it.",
    input: z.object({ ...ReadSourceInput, subAccountIds: Targets, skip: Skip }),
    output: z.object({
      kinds: SourceKinds,
      results: z.array(
        z.object({
          subAccountId: Id,
          add: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })),
          clashes: z.array(Clash),
          bindings: z.array(z.object({ kind: BindingKind, name: z.string() })),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ starterId: 'plumbing', subAccountIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const subAccountIds = targets(context, input.subAccountIds);
      await requireReach(context, subAccountIds);
      const whole = await sourceOf(context, input);
      const skip = input.skip as SkipChoice[] | undefined;
      await checkSkip(context, whole, skip, subAccountIds);
      const source = skipped(whole, skip);
      const results = [];
      for (const subAccountId of subAccountIds) {
        const applied = await loadApplied(dbOf(context), subAccountId, source.key);
        const placed = new Set(applied && !applied.removed ? Object.values(applied.items).map((p) => p.newId) : []);
        const already = new Set(applied && !applied.removed ? Object.keys(applied.items) : []);
        const c = callerIn(context, subAccountId);
        const add: { kind: Kind; name: string }[] = [];
        const clashes: z.input<typeof Clash>[] = [];
        const lists = new Map<string, { id: string; name: string }[]>();
        for (const item of source.content) {
          if (already.has(item.sourceId)) continue;
          const kind = setupKind(item.kind);
          let own = lists.get(item.kind);
          if (!own) {
            try {
              own = kind ? await kind.list(c) : [];
            } catch (error) {
              if (!isMissingTool(error) && !isSwitchedOff(error)) throw refusalOf(error);
              own = [];
            }
            lists.set(item.kind, own);
          }
          const clash = own.find((o) => !placed.has(o.id) && o.name.trim().toLowerCase() === item.name.trim().toLowerCase());
          if (clash) clashes.push({ kind: item.kind as Kind, name: item.name, existingId: clash.id, editedLocally: true });
          else add.push({ kind: item.kind as Kind, name: item.name });
        }
        results.push({ subAccountId, add, clashes, bindings: source.bindings.map((b) => ({ kind: b.kind as z.input<typeof BindingKind>, name: b.name })) });
      }
      return { kinds: sourceKinds(whole) as z.input<typeof SourceKinds>, results };
    },
  });

  const apply = snapshotTool({
    name: 'snapshots.apply',
    scope: 'either',
    calls: 'any',
    title: 'Apply a Snapshot',
    description:
      "Applies a Snapshot version (the latest unless named), or one of our starters, to Sub-accounts as one job, one Sub-account at a time. Copied items get new ids and their references are rewritten; workflows and agents stay off until their bindings are chosen. An item the Sub-account has of its own under the same name is kept unless replace names it. skip leaves items of the version out, and they are not copied; leaving out an item a kept one refers to is refused naming both (a reference is rewritten only to an item placed here, so it would point at nothing), unless the Sub-account already has that item from this Snapshot. A later apply without skip adds what was left out. retryOf finishes a job that stopped part-way without copying anything twice. A Snapshot made from a Sub-account outside your reach cannot be applied. Answered at once; read the job back through snapshots.history.get.",
    input: z.object({ ...SourceInput, subAccountIds: Targets, replace: Replace, skip: Skip, retryOf: Id.optional() }),
    output: Job,
    tables: ['snapshot_jobs', 'snapshot_job_results', 'snapshot_applied'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    principals: [...PRINCIPALS, 'workflow'],
    examples: [{ starterId: 'plumbing', subAccountIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const subAccountIds = targets(context, input.subAccountIds);
      await requireReach(context, subAccountIds);
      const source = await sourceOf(context, input);
      let attempt = 1;
      if (input.retryOf !== undefined) {
        const earlier = await loadJob(dbOf(context), input.retryOf);
        if (!earlier || earlier.kind !== 'apply' || earlier.snapshotId !== source.snapshotId || earlier.starterId !== source.starterId) {
          throw invalid('retryOf', 'That job is not an apply of this Snapshot, so it cannot be retried with it.');
        }
        attempt = earlier.attempt + 1;
      }
      const skip = input.skip as SkipChoice[] | undefined;
      await checkSkip(context, source, skip, subAccountIds);
      askForSensitiveItems(context, skipped(source, skip).content, 'Applying this Snapshot');
      if (context.tenant.subAccountId !== null) return placeHere(context, skipped(source, skip), subAccountIds, replaceSet(input.replace));
      const job = await runJob(context, 'apply', source, subAccountIds, { replace: replaceSet(input.replace), attempt, retryOf: input.retryOf ?? null, skip });
      return jobOut(context, job);
    },
  });

  const history = snapshotTool({
    name: 'snapshots.history.get',
    title: 'Read where a Snapshot was applied',
    description: 'Apply and update jobs, newest first: one by jobId, those that reached a Sub-account, or those of a Snapshot, each with its result in every Sub-account you reach.',
    input: z.object({ jobId: Id.optional(), subAccountId: Id.optional(), snapshotId: Id.optional() }),
    output: z.object({ jobs: z.array(Job) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      if (input.subAccountId !== undefined) await requireReach(context, [input.subAccountId]);
      if (input.snapshotId !== undefined) await liveSnap(context, input.snapshotId);
      const jobs = await findJobs(dbOf(context), { ...(input.jobId ? { jobId: input.jobId } : {}), ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}), ...(input.subAccountId ? { subAccountId: input.subAccountId } : {}) });
      if (input.jobId !== undefined && jobs.length === 0) throw notFound();
      const out = [];
      for (const job of jobs) out.push(await jobOut(context, job));
      return { jobs: out };
    },
  });

  async function targetsOf(context: Parameters<AnyTool['handler']>[1], input: { id: string; version: number; subAccountIds?: string[] | undefined }) {
    const db = dbOf(context);
    const snap = await liveSnap(context, input.id);
    const to = await versionOf(context, snap, input.version);
    if (input.subAccountIds) await requireReach(context, input.subAccountIds);
    await requireOrigin(context, snap.name, [to], 'apply it');
    const named = input.subAccountIds ? new Set(input.subAccountIds) : null;
    const applied = (await appliedOf(db, snap.id)).filter((a) => !named || named.has(a.subAccountId));
    const due = applied.filter((a) => a.version !== to.version);
    const nothingDue = () => invalid('subAccountIds', `There is nothing to update: ${applied.length ? `every Sub-account named already runs version ${to.version}` : 'no Sub-account named has applied this Snapshot'}.`);
    const source: Source = { key: snap.id, snapshotId: snap.id, starterId: null, version: to.version, name: snap.name, content: to.content, bindings: to.bindings };
    const fromOf = async (subAccountId: string) => {
      const a = due.find((x) => x.subAccountId === subAccountId);
      const from = a ? await loadVersion(db, snap.id, a.version) : null;
      return byId(from?.content ?? []);
    };
    return { snap, to, due, source, fromOf, nothingDue };
  }

  const updatePreview = snapshotTool({
    name: 'snapshots.update-applied.preview',
    calls: 'any',
    title: 'Preview bringing Sub-accounts up to a version',
    description:
      "For each Sub-account that applied an earlier version of a Snapshot (those named, or every one in your reach), the version it has, what the new version adds or changes (changed: both; added: only the items new there), which of those items were edited there since (skipped unless replaced), and the warnings the update would give there: an item whose module is not here or is switched off in the Sub-account (left out), and what an added item uses that the Sub-account connects itself (a phone number, a Payment account).",
    input: z.object({ id: Id, version: z.coerce.number().int(), subAccountIds: z.array(Id).optional() }),
    output: z.object({
      results: z.array(
        z.object({
          subAccountId: Id,
          from: z.number().int(),
          changed: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })),
          added: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })),
          editedLocally: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })),
          warnings: z.array(z.string()),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID, version: 2 }],
    handler: async (input, context) => {
      const { due, to, fromOf } = await targetsOf(context, input);
      const results = [];
      for (const a of due) {
        const plan = await updatePlan(context, a, await fromOf(a.subAccountId), to.content);
        results.push({
          subAccountId: a.subAccountId,
          from: a.version,
          changed: plan.changed as { kind: Kind; name: string }[],
          added: plan.added as { kind: Kind; name: string }[],
          editedLocally: plan.editedLocally as { kind: Kind; name: string }[],
          warnings: plan.warnings,
        });
      }
      return { results };
    },
  });

  const updateApplied = snapshotTool({
    name: 'snapshots.update-applied',
    forAgencies: true,
    calls: 'any',
    title: 'Bring Sub-accounts up to a version',
    description:
      "Brings Sub-accounts that applied an earlier version of a Snapshot up to a new one, as one job: changed items are updated in place, keeping their ids; items edited in a Sub-account since are kept unless replace names them. Records already running an older workflow version finish on it.",
    input: z.object({ id: Id, version: z.number().int(), subAccountIds: z.array(Id).optional(), replace: Replace, stageSize: z.number().int().min(1).optional() }),
    output: Job,
    tables: ['snapshot_jobs', 'snapshot_job_results', 'snapshot_applied'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, version: 2 }],
    handler: async (input, context) => {
      const { due, source, nothingDue } = await targetsOf(context, input);
      if (due.length === 0) throw nothingDue();
      askForSensitiveItems(context, source.content, 'This version');
      const job = await runJob(context, 'update', source, due.map((a) => a.subAccountId), { replace: replaceSet(input.replace) });
      return jobOut(context, job);
    },
  });

  const step = snapshotTool({
    name: JOB_STEP,
    calls: 'any',
    title: "Place a Snapshot job in one Sub-account",
    description: "An apply's or an update's step in one Sub-account, run by the job runner as part of the call that started it: what it copied, what it kept and why any item failed.",
    input: z.object({ jobId: Id, subAccountId: Id }),
    output: Job.shape.results.element,
    tables: ['snapshot_job_results', 'snapshot_applied'],
    actionClass: 'reversible',
    nestedIn: ['snapshots.apply', 'snapshots.update-applied'],
    permission: { module: MODULE, action: 'edit' },
    principals: [...PRINCIPALS, 'workflow'],
    examples: [{ jobId: EXAMPLE_ID, subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => runJobStep(context, input) as Promise<z.input<typeof Job>['results'][number]>,
  });


  const pause = snapshotTool({
    name: 'snapshots.jobs.pause',
    title: 'Pause or resume a Snapshot job',
    description:
      "Pauses an apply or update job before its next Sub-account (one it is placing now finishes or waits for the resume), so the Sub-accounts after it stay unchanged; resume carries on where it stopped. A finished job cannot be paused.",
    input: z.object({ jobId: Id, resume: z.boolean().optional() }),
    output: Job,
    tables: ['snapshot_jobs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ jobId: EXAMPLE_ID }, { jobId: EXAMPLE_ID, resume: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const job = await loadJob(db, input.jobId, true);
      if (!job) throw notFound();
      const before = await jobOut(context, job);
      if (before.status === 'finished' || before.status === 'failed') throw invalid('jobId', `This job is ${before.status}, so it cannot be paused or resumed.`);
      const status = input.resume === true ? 'running' : 'paused';
      if (before.status === status) return kept(context, before);
      const moved = await controlJob(context, job.id, input.resume === true ? 'resume' : 'pause');
      if (!moved) throw notFound();
      if (moved.became === 'finished' || moved.became === 'stopped') throw invalid('jobId', 'This job is finished, so it cannot be paused or resumed.');
      const after = await saveJob(db, { ...job, status });
      logRow(context, JOB_KIND, job, after);
      return jobOut(context, after);
    },
  });

  return [preview, apply, history, updatePreview, updateApplied, step, pause];
}
